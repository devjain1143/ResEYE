import { getDb } from '../core/db.js';
import prisma from '../kit/lib/prisma.js';

// In-memory RAM caches: ONLY user IDs and target scholar numbers
const illusionWebUserIds = new Set();
const illusionBotUserIds = new Set();
const illusionScholarNos = new Set(); // UPPER(scholar_no)

let cacheInitialized = false;

function normalizeScholarNo(scholarNo) {
  return String(scholarNo || '').trim().toUpperCase();
}

export async function initIllusionCache() {
  try {
    const db = getDb();
    const [entriesRes, botUsersRes, webUsers] = await Promise.all([
      db.query('SELECT UPPER(scholar_no) AS scholar_no FROM illusion_entries'),
      db.query('SELECT user_id FROM illusion_bot_users'),
      prisma.user.findMany({
        where: { role: 'ILLUSION' },
        select: { id: true }
      }).catch(() => [])
    ]);

    illusionScholarNos.clear();
    for (const row of entriesRes.rows) {
      if (row.scholar_no) illusionScholarNos.add(row.scholar_no);
    }

    illusionBotUserIds.clear();
    for (const row of botUsersRes.rows) {
      if (row.user_id !== null && row.user_id !== undefined) {
        illusionBotUserIds.add(String(row.user_id));
      }
    }

    illusionWebUserIds.clear();
    for (const u of webUsers) {
      illusionWebUserIds.add(u.id);
    }

    cacheInitialized = true;
    console.log(
      `[Illusion] RAM cache loaded: ${illusionWebUserIds.size} web user(s), ` +
      `${illusionBotUserIds.size} bot user(s), ${illusionScholarNos.size} scholar number(s).`
    );
  } catch (err) {
    console.error('[Illusion] Failed to load RAM cache:', err.message);
  }
}

export function isIllusionUser(user) {
  if (!user) return false;
  if (user.role === 'ILLUSION') return true;
  if (user.id && illusionWebUserIds.has(user.id)) return true;
  return false;
}

export function isIllusionBotUser(telegramUserId) {
  if (!telegramUserId) return false;
  return illusionBotUserIds.has(String(telegramUserId));
}

export function hasIllusionEntry(scholarNo) {
  if (!scholarNo) return false;
  return illusionScholarNos.has(normalizeScholarNo(scholarNo));
}

export async function getIllusionEntry(scholarNo) {
  const cleanNo = normalizeScholarNo(scholarNo);
  if (!cleanNo || !illusionScholarNos.has(cleanNo)) return null;
  const db = getDb();
  const res = await db.query(
    'SELECT * FROM illusion_entries WHERE UPPER(scholar_no) = $1',
    [cleanNo]
  );
  return res.rows[0] || null;
}

export function syncWebUserRole(userId, role) {
  if (!userId) return;
  if (role === 'ILLUSION') {
    illusionWebUserIds.add(userId);
  } else {
    illusionWebUserIds.delete(userId);
  }
}

function mergeEntryOntoStudent(student, entry) {
  if (!entry) return student;
  const overlaid = { ...student };
  if (entry.fake_name) overlaid.name = entry.fake_name;
  if (entry.degree) overlaid.degree = entry.degree;
  if (entry.specialization) overlaid.specialization = entry.specialization;
  if (entry.cpi_final !== null && entry.cpi_final !== undefined) {
    overlaid.cpi_final = entry.cpi_final;
  }

  for (let i = 1; i <= 8; i++) {
    const spiKey = `spi_sem_${i}`;
    const resKey = `result_sem_${i}`;
    if (entry[spiKey] !== null && entry[spiKey] !== undefined) {
      overlaid[spiKey] = entry[spiKey];
    }
    if (entry[resKey] !== null && entry[resKey] !== undefined && entry[resKey] !== '') {
      overlaid[resKey] = entry[resKey];
    }
  }

  return overlaid;
}

export async function applyIllusionToStudentRow(student, user) {
  if (!student || !isIllusionUser(user)) return student;
  const cleanNo = normalizeScholarNo(student.scholar_no || student.scholarNo);
  if (!cleanNo || !illusionScholarNos.has(cleanNo)) return student;

  const entry = await getIllusionEntry(cleanNo);
  return mergeEntryOntoStudent(student, entry);
}

export async function applyIllusionToSearchResults(results, user) {
  if (!Array.isArray(results) || results.length === 0 || !isIllusionUser(user)) {
    return results;
  }

  const matchedNos = [];
  for (const item of results) {
    const cleanNo = normalizeScholarNo(item.scholar_no || item.scholarNo);
    if (cleanNo && illusionScholarNos.has(cleanNo)) {
      matchedNos.push(cleanNo);
    }
  }

  if (matchedNos.length === 0) return results;

  const db = getDb();
  const res = await db.query(
    'SELECT * FROM illusion_entries WHERE UPPER(scholar_no) = ANY($1::text[])',
    [matchedNos]
  );
  const entryByNo = new Map();
  for (const row of res.rows) {
    entryByNo.set(normalizeScholarNo(row.scholar_no), row);
  }

  return results.map((item) => {
    const cleanNo = normalizeScholarNo(item.scholar_no || item.scholarNo);
    const entry = entryByNo.get(cleanNo);
    return entry ? mergeEntryOntoStudent(item, entry) : item;
  });
}

export const illusionService = {
  isReady: () => cacheInitialized,
  initCache: initIllusionCache,
  isIllusionUser,
  isIllusionBotUser,
  hasEntry: hasIllusionEntry,
  getEntry: getIllusionEntry,
  syncWebUserRole,
  applyToStudentRow: applyIllusionToStudentRow,
  applyToSearchResults: applyIllusionToSearchResults,

  async listEntries() {
    const db = getDb();
    const res = await db.query('SELECT * FROM illusion_entries ORDER BY updated_at DESC');
    return res.rows;
  },

  listBotUsers() {
    return Array.from(illusionBotUserIds.values());
  },

  async upsertEntry(payload, adminUserId = null) {
    const cleanNo = normalizeScholarNo(payload.scholarNo || payload.scholar_no);
    if (!cleanNo) throw new Error('Scholar number is required.');

    const parseNum = (v) => {
      if (v === '' || v === null || v === undefined) return null;
      const n = parseFloat(v);
      return Number.isFinite(n) ? n : null;
    };

    const parseText = (v) => {
      if (v === null || v === undefined) return null;
      const s = String(v).trim();
      return s.length > 0 ? s : null;
    };

    const db = getDb();
    const params = [
      cleanNo,
      parseText(payload.fakeName ?? payload.fake_name),
      parseText(payload.degree),
      parseText(payload.specialization),
      parseNum(payload.spi_sem_1),
      parseNum(payload.spi_sem_2),
      parseNum(payload.spi_sem_3),
      parseNum(payload.spi_sem_4),
      parseNum(payload.spi_sem_5),
      parseNum(payload.spi_sem_6),
      parseNum(payload.spi_sem_7),
      parseNum(payload.spi_sem_8),
      parseText(payload.result_sem_1),
      parseText(payload.result_sem_2),
      parseText(payload.result_sem_3),
      parseText(payload.result_sem_4),
      parseText(payload.result_sem_5),
      parseText(payload.result_sem_6),
      parseText(payload.result_sem_7),
      parseText(payload.result_sem_8),
      parseNum(payload.cpiFinal ?? payload.cpi_final),
      adminUserId,
      parseText(payload.note)
    ];

    const res = await db.query(
      `INSERT INTO illusion_entries (
        scholar_no, fake_name, degree, specialization,
        spi_sem_1, spi_sem_2, spi_sem_3, spi_sem_4,
        spi_sem_5, spi_sem_6, spi_sem_7, spi_sem_8,
        result_sem_1, result_sem_2, result_sem_3, result_sem_4,
        result_sem_5, result_sem_6, result_sem_7, result_sem_8,
        cpi_final, added_by_web_user_id, note, updated_at
      ) VALUES (
        $1, $2, $3, $4,
        $5, $6, $7, $8,
        $9, $10, $11, $12,
        $13, $14, $15, $16,
        $17, $18, $19, $20,
        $21, $22, $23, CURRENT_TIMESTAMP
      )
      ON CONFLICT (scholar_no) DO UPDATE SET
        fake_name = EXCLUDED.fake_name,
        degree = EXCLUDED.degree,
        specialization = EXCLUDED.specialization,
        spi_sem_1 = EXCLUDED.spi_sem_1,
        spi_sem_2 = EXCLUDED.spi_sem_2,
        spi_sem_3 = EXCLUDED.spi_sem_3,
        spi_sem_4 = EXCLUDED.spi_sem_4,
        spi_sem_5 = EXCLUDED.spi_sem_5,
        spi_sem_6 = EXCLUDED.spi_sem_6,
        spi_sem_7 = EXCLUDED.spi_sem_7,
        spi_sem_8 = EXCLUDED.spi_sem_8,
        result_sem_1 = EXCLUDED.result_sem_1,
        result_sem_2 = EXCLUDED.result_sem_2,
        result_sem_3 = EXCLUDED.result_sem_3,
        result_sem_4 = EXCLUDED.result_sem_4,
        result_sem_5 = EXCLUDED.result_sem_5,
        result_sem_6 = EXCLUDED.result_sem_6,
        result_sem_7 = EXCLUDED.result_sem_7,
        result_sem_8 = EXCLUDED.result_sem_8,
        cpi_final = EXCLUDED.cpi_final,
        added_by_web_user_id = EXCLUDED.added_by_web_user_id,
        note = EXCLUDED.note,
        updated_at = CURRENT_TIMESTAMP
      RETURNING *`,
      params
    );

    illusionScholarNos.add(cleanNo);
    return res.rows[0];
  },

  async removeEntry(scholarNo) {
    const cleanNo = normalizeScholarNo(scholarNo);
    if (!cleanNo) return false;
    const db = getDb();
    const res = await db.query(
      'DELETE FROM illusion_entries WHERE UPPER(scholar_no) = $1',
      [cleanNo]
    );
    illusionScholarNos.delete(cleanNo);
    return res.rowCount > 0;
  },

  async addBotUser(telegramUserId) {
    const idStr = String(telegramUserId || '').trim();
    if (!/^\d+$/.test(idStr)) throw new Error('Valid numeric Telegram user ID is required.');
    const db = getDb();
    await db.query(
      'INSERT INTO illusion_bot_users (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING',
      [idStr]
    );
    illusionBotUserIds.add(idStr);
    return idStr;
  },

  async removeBotUser(telegramUserId) {
    const idStr = String(telegramUserId || '').trim();
    if (!/^\d+$/.test(idStr)) return false;
    const db = getDb();
    const res = await db.query('DELETE FROM illusion_bot_users WHERE user_id = $1', [idStr]);
    illusionBotUserIds.delete(idStr);
    return res.rowCount > 0;
  }
};
