const { getDb } = require('./db');

// RAM stores ONLY user IDs and target scholar numbers
const illusionBotUserIds = new Set();
const illusionScholarNos = new Set();

function normalizeScholarNo(scholarNo) {
  return String(scholarNo || '').trim().toUpperCase();
}

async function loadIllusionCache() {
  try {
    const db = getDb();
    const [entriesRes, usersRes] = await Promise.all([
      db.query('SELECT UPPER(scholar_no) AS scholar_no FROM illusion_entries'),
      db.query('SELECT user_id FROM illusion_bot_users')
    ]);

    illusionScholarNos.clear();
    for (const row of entriesRes.rows) {
      if (row.scholar_no) illusionScholarNos.add(row.scholar_no);
    }

    illusionBotUserIds.clear();
    for (const row of usersRes.rows) {
      if (row.user_id !== null && row.user_id !== undefined) {
        illusionBotUserIds.add(String(row.user_id));
      }
    }
  } catch (err) {
    console.error('[Bot Illusion] Failed to load RAM cache:', err.message);
  }
}

function isIllusionBotUser(telegramUserId) {
  if (!telegramUserId) return false;
  return illusionBotUserIds.has(String(telegramUserId));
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

async function applyIllusionToStudent(student, telegramUserId) {
  if (!student || !isIllusionBotUser(telegramUserId)) return student;
  const cleanNo = normalizeScholarNo(student.scholar_no);
  if (!cleanNo || !illusionScholarNos.has(cleanNo)) return student;

  const db = getDb();
  const res = await db.query(
    'SELECT * FROM illusion_entries WHERE UPPER(scholar_no) = $1',
    [cleanNo]
  );
  return mergeEntryOntoStudent(student, res.rows[0]);
}

async function applyIllusionToResults(results, telegramUserId) {
  if (!Array.isArray(results) || results.length === 0 || !isIllusionBotUser(telegramUserId)) {
    return results;
  }

  const matchedNos = [];
  for (const item of results) {
    const cleanNo = normalizeScholarNo(item.scholar_no);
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
    const entry = entryByNo.get(normalizeScholarNo(item.scholar_no));
    return entry ? mergeEntryOntoStudent(item, entry) : item;
  });
}

// Periodically refresh bot RAM cache every 60s so edits made in web admin sync automatically
setInterval(() => {
  loadIllusionCache().catch(() => {});
}, 60 * 1000).unref();

async function addIllusionBotUser(telegramUserId) {
  const idStr = String(telegramUserId || '').trim();
  if (!/^\d+$/.test(idStr)) throw new Error('Valid numeric Telegram user ID is required.');
  const db = getDb();
  const res = await db.query(
    'INSERT INTO illusion_bot_users (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING',
    [idStr]
  );
  illusionBotUserIds.add(idStr);
  return res.rowCount > 0;
}

async function removeIllusionBotUser(telegramUserId) {
  const idStr = String(telegramUserId || '').trim();
  if (!/^\d+$/.test(idStr)) return false;
  const db = getDb();
  const res = await db.query('DELETE FROM illusion_bot_users WHERE user_id = $1', [idStr]);
  illusionBotUserIds.delete(idStr);
  return res.rowCount > 0;
}

async function upsertIllusionEntry(payload) {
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
    parseText(payload.note)
  ];

  const res = await db.query(
    `INSERT INTO illusion_entries (
      scholar_no, fake_name, degree, specialization,
      spi_sem_1, spi_sem_2, spi_sem_3, spi_sem_4,
      spi_sem_5, spi_sem_6, spi_sem_7, spi_sem_8,
      result_sem_1, result_sem_2, result_sem_3, result_sem_4,
      result_sem_5, result_sem_6, result_sem_7, result_sem_8,
      cpi_final, note, updated_at
    ) VALUES (
      $1, $2, $3, $4,
      $5, $6, $7, $8,
      $9, $10, $11, $12,
      $13, $14, $15, $16,
      $17, $18, $19, $20,
      $21, $22, CURRENT_TIMESTAMP
    )
    ON CONFLICT (scholar_no) DO UPDATE SET
      fake_name = COALESCE(EXCLUDED.fake_name, illusion_entries.fake_name),
      degree = COALESCE(EXCLUDED.degree, illusion_entries.degree),
      specialization = COALESCE(EXCLUDED.specialization, illusion_entries.specialization),
      spi_sem_1 = COALESCE(EXCLUDED.spi_sem_1, illusion_entries.spi_sem_1),
      spi_sem_2 = COALESCE(EXCLUDED.spi_sem_2, illusion_entries.spi_sem_2),
      spi_sem_3 = COALESCE(EXCLUDED.spi_sem_3, illusion_entries.spi_sem_3),
      spi_sem_4 = COALESCE(EXCLUDED.spi_sem_4, illusion_entries.spi_sem_4),
      spi_sem_5 = COALESCE(EXCLUDED.spi_sem_5, illusion_entries.spi_sem_5),
      spi_sem_6 = COALESCE(EXCLUDED.spi_sem_6, illusion_entries.spi_sem_6),
      spi_sem_7 = COALESCE(EXCLUDED.spi_sem_7, illusion_entries.spi_sem_7),
      spi_sem_8 = COALESCE(EXCLUDED.spi_sem_8, illusion_entries.spi_sem_8),
      result_sem_1 = COALESCE(EXCLUDED.result_sem_1, illusion_entries.result_sem_1),
      result_sem_2 = COALESCE(EXCLUDED.result_sem_2, illusion_entries.result_sem_2),
      result_sem_3 = COALESCE(EXCLUDED.result_sem_3, illusion_entries.result_sem_3),
      result_sem_4 = COALESCE(EXCLUDED.result_sem_4, illusion_entries.result_sem_4),
      result_sem_5 = COALESCE(EXCLUDED.result_sem_5, illusion_entries.result_sem_5),
      result_sem_6 = COALESCE(EXCLUDED.result_sem_6, illusion_entries.result_sem_6),
      result_sem_7 = COALESCE(EXCLUDED.result_sem_7, illusion_entries.result_sem_7),
      result_sem_8 = COALESCE(EXCLUDED.result_sem_8, illusion_entries.result_sem_8),
      cpi_final = COALESCE(EXCLUDED.cpi_final, illusion_entries.cpi_final),
      note = COALESCE(EXCLUDED.note, illusion_entries.note),
      updated_at = CURRENT_TIMESTAMP
    RETURNING *`,
    params
  );

  illusionScholarNos.add(cleanNo);
  return res.rows[0];
}

async function removeIllusionEntry(scholarNo) {
  const cleanNo = normalizeScholarNo(scholarNo);
  if (!cleanNo) return false;
  const db = getDb();
  const res = await db.query('DELETE FROM illusion_entries WHERE UPPER(scholar_no) = $1', [cleanNo]);
  illusionScholarNos.delete(cleanNo);
  return res.rowCount > 0;
}

async function listIllusionEntries() {
  const db = getDb();
  const res = await db.query('SELECT * FROM illusion_entries ORDER BY updated_at DESC');
  return res.rows;
}

function listIllusionBotUsers() {
  return Array.from(illusionBotUserIds.values());
}

module.exports = {
  loadIllusionCache,
  isIllusionBotUser,
  applyIllusionToStudent,
  applyIllusionToResults,
  addIllusionBotUser,
  removeIllusionBotUser,
  upsertIllusionEntry,
  removeIllusionEntry,
  listIllusionEntries,
  listIllusionBotUsers
};
