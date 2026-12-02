const { getDb } = require('./db');
const { getEmbedding } = require('./embeddings');

/**
 * Fetch a single student by exact scholar number.
 * @param {string} scholarNo
 * @returns {Promise<Object|null>}
 */
async function getByScholarNo(scholarNo) {
  const db = getDb();
  const res = await db.query('SELECT * FROM students WHERE UPPER(scholar_no) = UPPER($1)', [scholarNo.trim()]);
  return res.rows[0] || null;
}

/**
 * Search students by partial name (case-insensitive) with pagination.
 * @param {string} name
 * @param {number} page
 * @param {number} limit
 * @returns {Promise<{ results: Array, total: number }>}
 */
async function searchByName(name, page = 1, limit = 10) {
  const db = getDb();
  const offset = (page - 1) * limit;
  const cleanedName = name.trim().toUpperCase();

  // Get total count
  const countRes = await db.query(
    "SELECT COUNT(*) as count FROM students WHERE name LIKE '%' || $1 || '%'",
    [cleanedName]
  );
  const total = parseInt(countRes.rows[0].count, 10);

  // Get paginated results
  const res = await db.query(
    "SELECT id, scholar_no, name, degree, specialization " +
    "FROM students " +
    "WHERE name LIKE '%' || $1 || '%' " +
    "ORDER BY id " +
    "LIMIT $2 OFFSET $3",
    [cleanedName, limit, offset]
  );

  return { results: res.rows, total };
}

/**
 * Unified search for students across database and registration data with accurate pagination.
 * @param {string} name
 * @param {number} page
 * @param {number} limit
 * @param {boolean} isUserAdmin
 * @returns {Promise<{ results: Array, total: number }>}
 */
async function searchUnifiedStudents(name, page = 1, limit = 10, isUserAdmin = false) {
  const db = getDb();
  const cleanedName = (name || '').trim().toUpperCase();
  if (!cleanedName) return { results: [], total: 0 };

  // 1. Total count in DB
  const countRes = await db.query(
    "SELECT COUNT(*) as count FROM students WHERE name LIKE '%' || $1 || '%'",
    [cleanedName]
  );
  const dbTotal = parseInt(countRes.rows[0].count, 10);

  // 2. Extra registration records (for admins)
  let extraRegs = [];
  if (isUserAdmin) {
    const { searchRegistrationByName } = require('./registration');
    const regMatches = searchRegistrationByName(name, null);
    if (regMatches.length > 0) {
      const scholarList = regMatches.map(r => r.scholarNo.toUpperCase());
      const dbExistingRes = await db.query(
        "SELECT scholar_no FROM students WHERE UPPER(scholar_no) = ANY($1::text[])",
        [scholarList]
      );
      const existingSet = new Set(dbExistingRes.rows.map(r => r.scholar_no.toUpperCase()));
      extraRegs = regMatches
        .filter(r => !existingSet.has(r.scholarNo.toUpperCase()))
        .map(r => ({
          scholar_no: r.scholarNo,
          name: r.name,
          isRegistrationOnly: true,
          regData: r
        }));
    }
  }

  const total = dbTotal + extraRegs.length;
  if (total === 0) {
    return { results: [], total: 0 };
  }

  // 3. Proper unified pagination slice across DB and registration
  const start = (page - 1) * limit;
  const end = page * limit;
  let pageResults = [];

  if (start < dbTotal) {
    const dbLimit = Math.min(limit, dbTotal - start);
    const dbOffset = start;
    const dbRes = await db.query(
      "SELECT id, scholar_no, name, degree, specialization " +
      "FROM students " +
      "WHERE name LIKE '%' || $1 || '%' " +
      "ORDER BY id " +
      "LIMIT $2 OFFSET $3",
      [cleanedName, dbLimit, dbOffset]
    );
    pageResults = dbRes.rows.map(r => ({
      scholar_no: r.scholar_no,
      name: r.name,
      isRegistrationOnly: false
    }));

    if (end > dbTotal && extraRegs.length > 0) {
      const regNeeded = end - dbTotal;
      const regSlice = extraRegs.slice(0, regNeeded);
      pageResults.push(...regSlice);
    }
  } else {
    const regStart = start - dbTotal;
    const regEnd = end - dbTotal;
    pageResults = extraRegs.slice(regStart, regEnd);
  }

  return { results: pageResults, total };
}

/**
 * Fetch full student record by scholar number (used on callback).
 * Same as getByScholarNo — kept separate for clarity.
 * @param {string} scholarNo
 * @returns {Promise<Object|null>}
 */
async function getByCallback(scholarNo) {
  return getByScholarNo(scholarNo);
}

/**
 * Log a student search result query to the database.
 * @param {Object} fromUser
 * @param {Object} student
 */
async function logSearch(fromUser, student) {
  if (!fromUser || !student) return;
  const db = getDb();
  await db.query(
    "INSERT INTO search_history (user_id, username, first_name, scholar_no, student_name) " +
    "VALUES ($1, $2, $3, $4, $5)",
    [
      fromUser.id,
      fromUser.username || null,
      fromUser.first_name || null,
      student.scholar_no,
      student.name
    ]
  ).catch(err => console.error('[Query] Failed to log search:', err.message));
}

/**
 * Retrieve recent search logs.
 * @param {number} limit
 * @returns {Promise<Array>}
 */
async function getSearchHistory(limit = 20) {
  const db = getDb();
  const res = await db.query(
    "SELECT user_id, username, first_name, scholar_no, student_name, " +
    "TO_CHAR(timestamp + interval '5 hours 30 minutes', 'YYYY-MM-DD HH12:MI:SS AM') as timestamp " +
    "FROM search_history " +
    "ORDER BY id DESC " +
    "LIMIT $1",
    [limit]
  );
  return res.rows;
}

/**
 * Retrieve all search logs.
 * @returns {Promise<Array>}
 */
async function getAllSearchHistory() {
  const db = getDb();
  const res = await db.query(
    "SELECT user_id, username, first_name, scholar_no, student_name, " +
    "TO_CHAR(timestamp + interval '5 hours 30 minutes', 'YYYY-MM-DD HH12:MI:SS AM') as timestamp " +
    "FROM search_history " +
    "ORDER BY id DESC"
  );
  return res.rows;
}

/**
 * Retrieve search logs with optional timeframe filter and pagination.
 * @param {string} timeframe - '1h' | '24h' | '7d' | '30d' | 'all'
 * @param {number} page - 1-based page index
 * @param {number} pageSize - default 30
 * @returns {Promise<{ results: Array, total: number }>}
 */
async function getHistoryByFilter(timeframe = 'all', page = 1, pageSize = 30) {
  const db = getDb();
  let whereClause = '';
  if (timeframe === '1h') {
    whereClause = "WHERE timestamp >= NOW() - INTERVAL '1 hour'";
  } else if (timeframe === '24h') {
    whereClause = "WHERE timestamp >= NOW() - INTERVAL '24 hours'";
  } else if (timeframe === '7d') {
    whereClause = "WHERE timestamp >= NOW() - INTERVAL '7 days'";
  } else if (timeframe === '30d') {
    whereClause = "WHERE timestamp >= NOW() - INTERVAL '30 days'";
  }

  const countQuery = `SELECT COUNT(*) as count FROM search_history ${whereClause}`;
  const countRes = await db.query(countQuery);
  const total = parseInt(countRes.rows[0]?.count || '0', 10);

  const offset = (page - 1) * pageSize;
  const dataQuery = `
    SELECT user_id, username, first_name, scholar_no, student_name,
           TO_CHAR(timestamp + interval '5 hours 30 minutes', 'YYYY-MM-DD HH12:MI:SS AM') as timestamp
    FROM search_history
    ${whereClause}
    ORDER BY id DESC
    LIMIT $1 OFFSET $2
  `;

  const res = await db.query(dataQuery, [pageSize, offset]);
  return { results: res.rows, total };
}

/**
 * Retrieve search logs for a specific scholar number.
 * @param {string} scholarNo
 * @returns {Promise<Array>}
 */
async function getHistoryByScholarNo(scholarNo) {
  const db = getDb();
  const res = await db.query(
    "SELECT user_id, username, first_name, scholar_no, student_name, " +
    "TO_CHAR(timestamp + interval '5 hours 30 minutes', 'YYYY-MM-DD HH12:MI:SS AM') as timestamp " +
    "FROM search_history " +
    "WHERE UPPER(scholar_no) = UPPER($1) " +
    "ORDER BY id DESC",
    [scholarNo.trim()]
  );
  return res.rows;
}

/**
 * Retrieve search logs for a specific user ID with pagination.
 * @param {number|string} userId
 * @param {number} page
 * @param {number} pageSize
 * @returns {Promise<{ results: Array, total: number }>}
 */
async function getHistoryByUserId(userId, page = 1, pageSize = 30) {
  const db = getDb();
  const countRes = await db.query(
    'SELECT COUNT(*) as count FROM search_history WHERE user_id = $1',
    [userId]
  );
  const total = parseInt(countRes.rows[0]?.count || '0', 10);

  const offset = (page - 1) * pageSize;
  const res = await db.query(
    `SELECT user_id, username, first_name, scholar_no, student_name,
            TO_CHAR(timestamp + interval '5 hours 30 minutes', 'YYYY-MM-DD HH12:MI:SS AM') as timestamp
     FROM search_history
     WHERE user_id = $1
     ORDER BY id DESC
     LIMIT $2 OFFSET $3`,
    [userId, pageSize, offset]
  );
  return { results: res.rows, total };
}

/**
 * Log an AI query to the database (whether answered, rejected, or cached).
 * @param {Object} entry
 * @returns {Promise<Object>}
 */
async function logAiQuery({
  userId,
  username = null,
  firstName = null,
  queryText,
  intent = null,
  batch = null,
  semester = null,
  isAnswered = true,
  rejectionReason = null,
  isCacheHit = false
}) {
  const db = getDb();
  const sql = `
    INSERT INTO ai_query_history (
      user_id, username, first_name, query_text, intent, batch, semester,
      is_answered, rejection_reason, is_cache_hit
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    RETURNING id
  `;
  const res = await db.query(sql, [
    userId,
    username,
    firstName,
    queryText,
    intent,
    batch,
    semester ? parseInt(semester, 10) : null,
    Boolean(isAnswered),
    rejectionReason,
    Boolean(isCacheHit)
  ]).catch(err => {
    console.error('[Query] Failed to log AI query:', err.message);
    return { rows: [] };
  });

  return res.rows[0] || null;
}

/**
 * Count unanswerable AI questions asked by a user in the last 24 hours.
 * @param {number|string} userId
 * @returns {Promise<number>}
 */
async function getUnanswerableCountToday(userId) {
  const db = getDb();
  const res = await db.query(
    "SELECT COUNT(*) as count FROM ai_query_history WHERE user_id = $1 AND is_answered = false AND timestamp >= NOW() - INTERVAL '24 hours'",
    [userId]
  );
  return parseInt(res.rows[0]?.count || '0', 10);
}

/**
 * Count non-cache AI queries asked by a user in the last 24 hours.
 * @param {number|string} userId
 * @returns {Promise<number>}
 */
async function getAiQueryCountToday(userId) {
  const db = getDb();
  const res = await db.query(
    "SELECT COUNT(*) as count FROM ai_query_history WHERE user_id = $1 AND is_cache_hit = false AND timestamp >= NOW() - INTERVAL '24 hours'",
    [userId]
  );
  return parseInt(res.rows[0]?.count || '0', 10);
}

/**
 * Retrieve AI query history with timeframe filter and pagination.
 * @param {string} timeframe - '1h' | '24h' | '7d' | '30d' | 'all'
 * @param {number} page
 * @param {number} pageSize
 * @returns {Promise<{ results: Array, total: number }>}
 */
async function getAiHistoryByFilter(timeframe = '24h', page = 1, pageSize = 20) {
  const db = getDb();
  let whereClause = '';
  if (timeframe === '1h') {
    whereClause = "WHERE timestamp >= NOW() - INTERVAL '1 hour'";
  } else if (timeframe === '24h') {
    whereClause = "WHERE timestamp >= NOW() - INTERVAL '24 hours'";
  } else if (timeframe === '7d') {
    whereClause = "WHERE timestamp >= NOW() - INTERVAL '7 days'";
  } else if (timeframe === '30d') {
    whereClause = "WHERE timestamp >= NOW() - INTERVAL '30 days'";
  }

  const countQuery = `SELECT COUNT(*) as count FROM ai_query_history ${whereClause}`;
  const countRes = await db.query(countQuery);
  const total = parseInt(countRes.rows[0]?.count || '0', 10);

  const offset = (page - 1) * pageSize;
  const dataQuery = `
    SELECT user_id, username, first_name, query_text, intent, batch, semester,
           is_answered, rejection_reason, is_cache_hit,
           TO_CHAR(timestamp + interval '5 hours 30 minutes', 'YYYY-MM-DD HH12:MI:SS AM') as timestamp
    FROM ai_query_history
    ${whereClause}
    ORDER BY id DESC
    LIMIT $1 OFFSET $2
  `;

  const res = await db.query(dataQuery, [pageSize, offset]);
  return { results: res.rows, total };
}

/**
 * Retrieve AI query history for a specific user ID with pagination.
 * @param {number|string} userId
 * @param {number} page
 * @param {number} pageSize
 * @returns {Promise<{ results: Array, total: number }>}
 */
async function getAiHistoryByUserId(userId, page = 1, pageSize = 20) {
  const db = getDb();
  const countRes = await db.query(
    'SELECT COUNT(*) as count FROM ai_query_history WHERE user_id = $1',
    [userId]
  );
  const total = parseInt(countRes.rows[0]?.count || '0', 10);

  const offset = (page - 1) * pageSize;
  const res = await db.query(
    `SELECT user_id, username, first_name, query_text, intent, batch, semester,
            is_answered, rejection_reason, is_cache_hit,
            TO_CHAR(timestamp + interval '5 hours 30 minutes', 'YYYY-MM-DD HH12:MI:SS AM') as timestamp
     FROM ai_query_history
     WHERE user_id = $1
     ORDER BY id DESC
     LIMIT $2 OFFSET $3`,
    [userId, pageSize, offset]
  );
  return { results: res.rows, total };
}

/**
 * Retrieve unrated AI queries with pagination.
 * @param {number} page
 * @param {number} pageSize
 * @returns {Promise<{ results: Array, total: number }>}
 */
async function getUnratedAiQueries(page = 1, pageSize = 1) {
  const db = getDb();
  const countRes = await db.query(
    'SELECT COUNT(*) as count FROM ai_query_history WHERE rating IS NULL'
  );
  const total = parseInt(countRes.rows[0]?.count || '0', 10);

  const offset = (page - 1) * pageSize;
  const res = await db.query(
    `SELECT id, user_id, username, first_name, query_text, intent, batch, semester,
            is_answered, rejection_reason, is_cache_hit,
            TO_CHAR(timestamp + interval '5 hours 30 minutes', 'YYYY-MM-DD HH12:MI:SS AM') as timestamp
     FROM ai_query_history
     WHERE rating IS NULL
     ORDER BY id ASC
     LIMIT $1 OFFSET $2`,
    [pageSize, offset]
  );
  return { results: res.rows, total };
}

/**
 * Fetch a single AI query by ID.
 * @param {number} id
 * @returns {Promise<Object|null>}
 */
async function getAiQueryById(id) {
  const db = getDb();
  const res = await db.query(
    `SELECT id, user_id, username, first_name, query_text, intent, batch, semester,
            is_answered, rejection_reason, is_cache_hit, rating,
            TO_CHAR(timestamp + interval '5 hours 30 minutes', 'YYYY-MM-DD HH12:MI:SS AM') as timestamp
     FROM ai_query_history
     WHERE id = $1`,
    [id]
  );
  return res.rows[0] || null;
}

/**
 * Mark rating on an AI query ('good' or 'bad').
 * @param {number} id
 * @param {'good'|'bad'} rating
 * @returns {Promise<boolean>}
 */
async function rateAiQuery(id, rating) {
  const db = getDb();
  const res = await db.query(
    'UPDATE ai_query_history SET rating = $2 WHERE id = $1',
    [id, rating]
  );
  return res.rowCount > 0;
}

/**
 * Store feedback correction.
 * @param {string} queryText
 * @param {string} wrongOutput
 * @param {string} correctOutput
 * @returns {Promise<Object>}
 */
async function addFeedbackCorrection(queryText, wrongOutput, correctOutput) {
  const db = getDb();
  let embedding = null;
  try {
    embedding = await getEmbedding(queryText);
  } catch (err) {
    console.warn('[Feedback] Failed to generate embedding for correction:', err.message);
  }

  if (embedding) {
    const vecStr = `[${embedding.join(',')}]`;
    const res = await db.query(
      'INSERT INTO feedback_corrections (query_text, wrong_output, correct_output, embedding) VALUES ($1, $2, $3, $4::vector) RETURNING id',
      [queryText, wrongOutput, correctOutput, vecStr]
    );
    return res.rows[0];
  }

  const res = await db.query(
    'INSERT INTO feedback_corrections (query_text, wrong_output, correct_output) VALUES ($1, $2, $3) RETURNING id',
    [queryText, wrongOutput, correctOutput]
  );
  return res.rows[0];
}

/**
 * Find 2-3 most similar feedback corrections based on semantic vector search.
 * Matches on intent meaning rather than shared words, with token overlap fallback.
 * @param {string} queryText
 * @param {number} maxResults
 * @returns {Promise<Array<{ query_text: string, correct_output: string, wrong_output: string }>>}
 */
async function findSimilarCorrections(queryText, maxResults = 3) {
  if (!queryText || typeof queryText !== 'string') return [];
  const db = getDb();

  // Attempt semantic vector search first
  try {
    const embedding = await getEmbedding(queryText);
    if (embedding) {
      const vecStr = `[${embedding.join(',')}]`;
      const res = await db.query(
        `SELECT id, query_text, wrong_output, correct_output,
                1 - (embedding <=> $1::vector) as similarity
         FROM feedback_corrections
         WHERE embedding IS NOT NULL
         ORDER BY embedding <=> $1::vector
         LIMIT $2`,
        [vecStr, maxResults]
      );

      const relevant = (res.rows || []).filter(r => r.similarity >= 0.5);
      if (relevant.length > 0) {
        return relevant;
      }
    }
  } catch (err) {
    console.warn('[Feedback] Semantic vector search error, falling back to token overlap:', err.message);
  }

  // Fallback: token overlap keyword matching
  try {
    const res = await db.query(
      'SELECT id, query_text, wrong_output, correct_output FROM feedback_corrections ORDER BY id DESC LIMIT 100'
    );
    if (!res.rows || res.rows.length === 0) return [];

    const tokenize = s => new Set(
      s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length > 2)
    );
    const queryTokens = tokenize(queryText);
    if (queryTokens.size === 0) return [];

    const scored = res.rows.map(row => {
      const rowTokens = tokenize(row.query_text);
      if (rowTokens.size === 0) return { ...row, score: 0 };
      let overlap = 0;
      for (const t of queryTokens) {
        if (rowTokens.has(t)) overlap++;
      }
      const score = overlap / (queryTokens.size + rowTokens.size - overlap);
      return { ...row, score };
    });

    return scored
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, maxResults);
  } catch (err) {
    console.error('[Feedback] Error finding similar corrections via keyword fallback:', err.message);
    return [];
  }
}

module.exports = {
  getByScholarNo,
  searchByName,
  searchUnifiedStudents,
  getByCallback,
  logSearch,
  getSearchHistory,
  getAllSearchHistory,
  getHistoryByFilter,
  getHistoryByScholarNo,
  getHistoryByUserId,
  logAiQuery,
  getUnanswerableCountToday,
  getAiQueryCountToday,
  getAiHistoryByFilter,
  getAiHistoryByUserId,
  getUnratedAiQueries,
  getAiQueryById,
  rateAiQuery,
  addFeedbackCorrection,
  findSimilarCorrections
};
