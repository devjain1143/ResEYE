const { Pool } = require('pg');
const path = require('path');
const fs = require('fs');
require('dotenv').config({ override: true });

let pool;
let externalGetDb = null;

function setDbGetter(fn) {
  externalGetDb = fn;
}

function getDb() {
  if (externalGetDb) return externalGetDb();
  if (!pool) {
    const connectionString = process.env.RESBOT_DATABASE_URL || process.env.DATABASE_URL;
    pool = new Pool({
      connectionString,
      ssl: connectionString && connectionString.includes('sslmode=disable') ? false : {
        rejectUnauthorized: false
      }
    });
  }
  return pool;
}

async function initSchema() {
  const db = getDb();
  await db.query(`
    CREATE TABLE IF NOT EXISTS students (
      id                SERIAL PRIMARY KEY,
      degree            TEXT,
      specialization    TEXT,
      scholar_no        VARCHAR(50) UNIQUE NOT NULL,
      name              TEXT NOT NULL,

      spi_sem_1         REAL,
      spi_sem_2         REAL,
      spi_sem_3         REAL,
      spi_sem_4         REAL,
      spi_sem_5         REAL,
      spi_sem_6         REAL,
      spi_sem_7         REAL,
      spi_sem_8         REAL,

      result_sem_1      TEXT,
      result_sem_2      TEXT,
      result_sem_3      TEXT,
      result_sem_4      TEXT,
      result_sem_5      TEXT,
      result_sem_6      TEXT,
      result_sem_7      TEXT,
      result_sem_8      TEXT,

      cpi_final         REAL
    );

    CREATE INDEX IF NOT EXISTS idx_scholar ON students(scholar_no);
    CREATE INDEX IF NOT EXISTS idx_name    ON students(name);

    CREATE TABLE IF NOT EXISTS search_history (
      id            SERIAL PRIMARY KEY,
      user_id       BIGINT NOT NULL,
      username      TEXT,
      first_name    TEXT,
      scholar_no    VARCHAR(50) NOT NULL,
      student_name  TEXT NOT NULL,
      timestamp     TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_history_user ON search_history(user_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_history_unique ON search_history(user_id, scholar_no, timestamp);

    CREATE TABLE IF NOT EXISTS whitelist (
      user_id       BIGINT PRIMARY KEY,
      added_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS special_scholars (
      scholar_no    VARCHAR(50) PRIMARY KEY,
      added_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS student_registrations (
      id              SERIAL PRIMARY KEY,
      scholar_no      VARCHAR(50) NOT NULL,
      semester        TEXT,
      course          TEXT,
      candidate_name  TEXT,
      father_name     TEXT,
      category        TEXT,
      email           TEXT,
      contact_no      TEXT,
      present_address TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_reg_scholar ON student_registrations(scholar_no);

    CREATE TABLE IF NOT EXISTS ai_query_history (
      id                SERIAL PRIMARY KEY,
      user_id           BIGINT NOT NULL,
      username          TEXT,
      first_name        TEXT,
      query_text        TEXT NOT NULL,
      intent            TEXT,
      batch             TEXT,
      semester          INTEGER,
      is_answered       BOOLEAN NOT NULL,
      rejection_reason  TEXT,
      is_cache_hit      BOOLEAN DEFAULT FALSE,
      timestamp         TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_ai_history_user ON ai_query_history(user_id);
    CREATE INDEX IF NOT EXISTS idx_ai_history_time ON ai_query_history(timestamp);

    CREATE TABLE IF NOT EXISTS provider_usage (
      id SERIAL PRIMARY KEY,
      provider_name TEXT NOT NULL,
      timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_provider_usage_time ON provider_usage(timestamp);

    CREATE TABLE IF NOT EXISTS user_ai_usage (
      id SERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL,
      is_aggregate BOOLEAN DEFAULT FALSE,
      batch TEXT,
      semester INTEGER,
      is_cache_hit BOOLEAN DEFAULT FALSE,
      timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_user_ai_usage_time ON user_ai_usage(timestamp);
    CREATE INDEX IF NOT EXISTS idx_user_ai_usage_user ON user_ai_usage(user_id);

    ALTER TABLE ai_query_history ADD COLUMN IF NOT EXISTS rating VARCHAR(10) DEFAULT NULL;

    CREATE EXTENSION IF NOT EXISTS vector;

    CREATE TABLE IF NOT EXISTS feedback_corrections (
      id              SERIAL PRIMARY KEY,
      query_text      TEXT NOT NULL,
      wrong_output    TEXT,
      correct_output  TEXT NOT NULL,
      embedding       vector(768),
      created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    ALTER TABLE feedback_corrections ADD COLUMN IF NOT EXISTS embedding vector(768);
    CREATE INDEX IF NOT EXISTS idx_feedback_corrections_time ON feedback_corrections(created_at);
    CREATE INDEX IF NOT EXISTS idx_feedback_corrections_embedding ON feedback_corrections USING hnsw (embedding vector_cosine_ops);
  `);

  // Seed whitelist table if empty
  const countRes = await db.query('SELECT COUNT(*) as count FROM whitelist');
  const count = parseInt(countRes.rows[0].count, 10);
  if (count === 0) {
    const whitelistPath = path.resolve(__dirname, '../whitelist.json');
    let initialIds = [
      870333231, 1237378363, 1840649069, 1906019789, 2039378514,
      3693692435, 5002406771, 5682583510, 5991103673, 6933467437,
      7770794108, 8589114026, 8703332310, 8977928715
    ];
    try {
      if (fs.existsSync(whitelistPath)) {
        const raw = fs.readFileSync(whitelistPath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (parsed.allowed_users && Array.isArray(parsed.allowed_users)) {
          initialIds = [...new Set([...initialIds, ...parsed.allowed_users])];
        }
      }
    } catch (err) {
      console.error('[Whitelist] Error reading whitelist.json for seeding:', err.message);
    }

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      for (const id of initialIds) {
        await client.query('INSERT INTO whitelist (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [id]);
      }
      await client.query('COMMIT');
      console.log(`[Whitelist] Seeded ${initialIds.length} users into Neon database.`);
    } catch (err) {
      await client.query('ROLLBACK');
      console.error('[Whitelist] Failed to seed whitelist:', err.message);
    } finally {
      client.release();
    }
  }
}

module.exports = { getDb, setDbGetter, initSchema };
