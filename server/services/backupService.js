import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config({ override: true });

const { Pool } = pg;

let backupTimer = null;
let isRunning = false;

function getNext4AmIstDelayMs() {
  // 04:00 AM IST = 22:30 UTC (previous day or same day)
  const now = new Date();
  const target = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    22,
    30,
    0,
    0
  ));
  if (target.getTime() <= now.getTime()) {
    target.setUTCDate(target.getUTCDate() + 1);
  }
  return target.getTime() - now.getTime();
}

async function getTableColumns(pool, schema, table) {
  const res = await pool.query(
    `SELECT column_name, data_type, udt_name
     FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = $2
     ORDER BY ordinal_position`,
    [schema, table]
  );
  return res.rows;
}

async function getTablesInOrder(pool) {
  const res = await pool.query(`
    SELECT table_schema, table_name
    FROM information_schema.tables
    WHERE table_type = 'BASE TABLE'
      AND table_schema IN ('auth', 'public')
      AND table_name NOT LIKE '_prisma_%'
    ORDER BY
      CASE table_schema WHEN 'auth' THEN 0 ELSE 1 END,
      CASE table_name
        WHEN 'User' THEN 0
        WHEN 'Session' THEN 1
        WHEN 'Token' THEN 2
        ELSE 10
      END,
      table_name
  `);
  return res.rows;
}

async function ensureBackupTables(backupPool) {
  await backupPool.query(`
    CREATE TABLE IF NOT EXISTS public.pdf_downloads (
      id             SERIAL PRIMARY KEY,
      token          VARCHAR(64) UNIQUE NOT NULL,
      web_user_id    TEXT,
      tg_user_id     BIGINT,
      tg_username    TEXT,
      tg_first_name  TEXT,
      scholar_no     VARCHAR(50) NOT NULL,
      student_name   TEXT,
      semester       INTEGER NOT NULL,
      status         TEXT,
      drive_file_id  TEXT NOT NULL,
      random_name    VARCHAR(16) NOT NULL,
      source         VARCHAR(16) DEFAULT 'WEB',
      created_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      expires_at     TIMESTAMP NOT NULL,
      downloaded_at  TIMESTAMP DEFAULT NULL
    );
  `).catch(() => {});
}

export async function runDatabaseBackup() {
  const backupUrl = (process.env.BACKUP_DATABASE_URL || '').trim();
  const primaryUrl = (process.env.RESBOT_DATABASE_URL || process.env.DATABASE_URL || '').trim();

  if (!backupUrl) {
    throw new Error('BACKUP_DATABASE_URL is not configured.');
  }
  if (!primaryUrl) {
    throw new Error('Primary DATABASE_URL / RESBOT_DATABASE_URL is not configured.');
  }
  if (isRunning) {
    console.warn('[Backup] Sync already in progress, skipping overlapping run.');
    return { skipped: true };
  }

  isRunning = true;
  const primaryPool = new Pool({
    connectionString: primaryUrl,
    ssl: primaryUrl.includes('sslmode=disable') ? false : { rejectUnauthorized: false },
  });
  const backupPool = new Pool({
    connectionString: backupUrl,
    ssl: backupUrl.includes('sslmode=disable') ? false : { rejectUnauthorized: false },
  });

  const summary = [];
  try {
    await ensureBackupTables(backupPool);

    const primaryTables = await getTablesInOrder(primaryPool);
    const backupTables = await getTablesInOrder(backupPool);
    const backupSet = new Set(backupTables.map((t) => `${t.table_schema}.${t.table_name}`));

    const syncTables = primaryTables.filter((t) => backupSet.has(`${t.table_schema}.${t.table_name}`));

    const client = await backupPool.connect();
    try {
      await client.query('BEGIN');

      // Truncate in reverse order (children before parents) to respect FKs cleanly
      for (let i = syncTables.length - 1; i >= 0; i--) {
        const { table_schema, table_name } = syncTables[i];
        await client.query(`TRUNCATE TABLE "${table_schema}"."${table_name}" RESTART IDENTITY CASCADE`);
      }

      for (const { table_schema, table_name } of syncTables) {
        const srcCols = await getTableColumns(primaryPool, table_schema, table_name);
        const dstCols = await getTableColumns(backupPool, table_schema, table_name);
        const dstColSet = new Set(dstCols.map((c) => c.column_name));
        const commonCols = srcCols.filter((c) => dstColSet.has(c.column_name));

        if (commonCols.length === 0) continue;

        const colList = commonCols.map((c) => `"${c.column_name}"`).join(', ');
        const srcData = await primaryPool.query(`SELECT ${colList} FROM "${table_schema}"."${table_name}"`);
        const rows = srcData.rows;

        const batchSize = 300;
        for (let i = 0; i < rows.length; i += batchSize) {
          const chunk = rows.slice(i, i + batchSize);
          const values = [];
          const placeholders = [];
          let pIdx = 1;

          for (const row of chunk) {
            const rowPh = [];
            for (const col of commonCols) {
              let val = row[col.column_name];
              if (col.data_type === 'jsonb' || col.data_type === 'json') {
                val = val !== null && val !== undefined ? JSON.stringify(val) : null;
                rowPh.push(`$${pIdx++}::${col.data_type}`);
              } else if (col.udt_name === 'vector') {
                rowPh.push(`$${pIdx++}::vector`);
              } else if (col.data_type === 'USER-DEFINED') {
                rowPh.push(`$${pIdx++}::${col.udt_name.startsWith('_') ? col.udt_name : `"${table_schema}"."${col.udt_name}"`}`);
              } else {
                rowPh.push(`$${pIdx++}`);
              }
              values.push(val ?? null);
            }
            placeholders.push(`(${rowPh.join(', ')})`);
          }

          await client.query(
            `INSERT INTO "${table_schema}"."${table_name}" (${colList}) VALUES ${placeholders.join(', ')}`,
            values
          );
        }

        // Advance sequence if table has serial/bigserial id
        if (commonCols.some((c) => c.column_name === 'id')) {
          await client.query(
            `SELECT setval(pg_get_serial_sequence('"${table_schema}"."${table_name}"', 'id'), COALESCE((SELECT MAX(id) FROM "${table_schema}"."${table_name}"), 1), (SELECT COUNT(*) > 0 FROM "${table_schema}"."${table_name}"))`
          ).catch(() => {});
        }

        summary.push({ table: `${table_schema}.${table_name}`, rows: rows.length });
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    console.log(`[Backup] Completed 4:00 AM IST sync (${summary.length} tables).`);
    return { skipped: false, tables: summary };
  } finally {
    isRunning = false;
    await primaryPool.end().catch(() => {});
    await backupPool.end().catch(() => {});
  }
}

export const backupService = {
  startDailyBackupScheduler() {
    if (!process.env.BACKUP_DATABASE_URL) {
      return;
    }
    if (backupTimer) {
      clearTimeout(backupTimer);
    }

    const scheduleNext = () => {
      const delayMs = getNext4AmIstDelayMs();
      const nextDate = new Date(Date.now() + delayMs);
      console.log(`[Backup] Next daily backup scheduled for ${nextDate.toISOString()} (04:00 AM IST)`);

      backupTimer = setTimeout(async () => {
        try {
          await runDatabaseBackup();
        } catch (err) {
          console.error('[Backup] Daily backup failed:', err.message);
        } finally {
          scheduleNext();
        }
      }, delayMs);

      if (backupTimer.unref) backupTimer.unref();
    };

    scheduleNext();
  },
};
