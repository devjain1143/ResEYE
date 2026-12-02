const { getDb } = require('./db');
const query = require('./query');
const { isScholarNumber } = require('./utils');

/**
 * Normalizes batch text (e.g. "ece-28", "cse 26", "24U01", "Artificial Intelligence")
 * or structured filter object { degree, specialization, scholar_no_prefix, batch }
 * into SQL WHERE conditions and params.
 * @param {string|Object} filterInput
 * @returns {{ conditionSql: string, params: any[] }}
 */
function buildBatchFilter(filterInput) {
  if (!filterInput) {
    return { conditionSql: '1=1', params: [] };
  }

  // Handle structured object from NLQ LLM intent
  if (typeof filterInput === 'object') {
    const { degree, specialization, scholar_no_prefix, batch } = filterInput;
    const conditions = [];
    const params = [];

    if (degree) {
      params.push(degree);
      conditions.push(`degree ILIKE $${params.length}`);
    }
    if (specialization) {
      params.push(specialization);
      conditions.push(`specialization ILIKE $${params.length}`);
    }
    if (scholar_no_prefix) {
      params.push(`${scholar_no_prefix.toUpperCase()}%`);
      conditions.push(`scholar_no LIKE $${params.length}`);
    }

    if (conditions.length > 0) {
      return {
        conditionSql: conditions.join(' AND '),
        params
      };
    }

    if (batch && typeof batch === 'string') {
      return buildBatchFilter(batch);
    }

    return { conditionSql: '1=1', params: [] };
  }

  if (typeof filterInput !== 'string') {
    return { conditionSql: '1=1', params: [] };
  }

  const raw = filterInput.trim();
  // Exact scholar prefix like "24U01" or "25U" or "17U"
  if (/^\d{2}[A-Z]\d{0,3}$/i.test(raw)) {
    return {
      conditionSql: 'scholar_no LIKE $1',
      params: [`${raw.toUpperCase()}%`]
    };
  }

  // 1. Clean up noisy words
  let text = raw.toLowerCase();
  text = text.replace(/\b(batch\s+of|class\s+of|batch|students\s+in\s+the|students\s+in|students|the|of)\b/g, ' ').trim();

  // 2. Degree detection & course duration
  let degreeLike = null;
  let degreeCode = null; // 'U', 'P', 'D'
  let courseDuration = 4; // default BTech = 4 years

  if (/\bm\s*\.?\s*tech\b/i.test(text)) {
    degreeLike = '%M Tech%';
    degreeCode = 'P';
    courseDuration = 2; // M.Tech is 2 years
    text = text.replace(/\bm\s*\.?\s*tech\b/gi, ' ').trim();
  } else if (/\bmca\b/i.test(text)) {
    degreeLike = '%MCA%';
    degreeCode = 'P';
    courseDuration = 3; // MCA is 3 years
    text = text.replace(/\bmca\b/gi, ' ').trim();
  } else if (/\bb\s*\.?\s*tech\b/i.test(text)) {
    degreeLike = '%B Tech%';
    degreeCode = 'U';
    courseDuration = 4; // B.Tech is 4 years
    text = text.replace(/\bb\s*\.?\s*tech\b/gi, ' ').trim();
  } else if (/\bph\s*\.?\s*d\b/i.test(text)) {
    degreeLike = '%Ph. D.%';
    degreeCode = 'D';
    courseDuration = 5;
    text = text.replace(/\bph\s*\.?\s*d\b/gi, ' ').trim();
  } else {
    // Default course is B.Tech (4 years)
    degreeCode = 'U';
    courseDuration = 4;
  }

  // 3. Relative college year detection (e.g. "2nd year", "second year", "final year")
  const currentYear = new Date().getFullYear(); // 2026
  let admissionYear = null;

  const nthYearMatch = text.match(/\b(1st|first|2nd|second|3rd|third|4th|fourth|final)\s+year\b/i);
  if (nthYearMatch) {
    const yrStr = nthYearMatch[1].toLowerCase();
    let yearIdx = 1;
    if (yrStr === '1st' || yrStr === 'first') yearIdx = 1;
    else if (yrStr === '2nd' || yrStr === 'second') yearIdx = 2;
    else if (yrStr === '3rd' || yrStr === 'third') yearIdx = 3;
    else if (yrStr === '4th' || yrStr === 'fourth') yearIdx = 4;
    else if (yrStr === 'final') yearIdx = courseDuration;

    admissionYear = currentYear - (yearIdx - 1);
    text = text.replace(nthYearMatch[0], ' ').trim();
  }

  // 4. Extract year number if present (e.g. 2029, 29, 2026, 26)
  if (admissionYear === null) {
    const yearMatch = text.match(/\b(20\d{2}|\d{2})\b/);
    if (yearMatch) {
      let yr = parseInt(yearMatch[1], 10);
      if (yr < 100) yr += 2000;

      // If graduation year is in future (> currentYear), subtract course duration to find admission year
      // e.g. BTech 2029 => 2029 - 4 = 2025 ('25U')
      // e.g. MCA 2027 => 2027 - 3 = 2024 ('24P')
      // e.g. MTech 2026 => 2026 - 2 = 2024 ('24P')
      if (yr > currentYear) {
        admissionYear = yr - courseDuration;
      } else {
        // Year is <= currentYear: check both graduation year (yr - courseDuration) and direct admission year (yr)
        admissionYear = [yr - courseDuration, yr];
      }
      text = text.replace(yearMatch[0], ' ').trim();
    }
  }

  // Clean remaining punctuation / dashes
  const compact = text.replace(/[^a-z0-9]/g, '');

  const branchDefinitions = [
    { keys: ['cseds', 'ds', 'datascience'], specLike: '%Data Science%', code: null },
    { keys: ['cseai', 'ai', 'artificialintelligence'], specLike: '%Artificial Intelligence%', code: null },
    { keys: ['csecps', 'cps', 'cyberphysical', 'cyberphysicalsystem'], specLike: '%Cyber Physical System%', code: null },
    { keys: ['csecyber', 'cyber', 'cybersecurity'], specLike: '%Cyber Security%', code: null },
    { keys: ['csecs', 'cse', 'cs', 'computerscience', 'computerscienceengineering'], specLike: '%Computer Science%', code: '02' },
    { keys: ['ece', 'electronics', 'electronicscommunication'], specLike: '%Electronics%', code: '01' },
    { keys: ['it', 'informationtechnology'], specLike: '%Information Technology%', code: '03' },
    { keys: ['mnc', 'mac', 'mathematicsandcomputing', 'mathematicscomputing', 'maths', 'mathematics'], specLike: '%Mathematics and Computing%', code: '04' },
    { keys: ['pnc', 'pce', 'physicsandcomputationalengineering', 'physicscomputational', 'physics'], specLike: '%Physics and Computational Engineering%', code: '05' },
    { keys: ['mca', 'masterofcomputerapplication'], specLike: '%Master of Computer Application%', code: null }
  ];

  let matchedBranch = null;
  if (compact) {
    for (const b of branchDefinitions) {
      if (b.keys.includes(compact)) {
        matchedBranch = b;
        break;
      }
    }
    if (!matchedBranch) {
      for (const b of branchDefinitions) {
        if (b.keys.some(k => compact.startsWith(k) || k.startsWith(compact))) {
          matchedBranch = b;
          break;
        }
      }
    }
  }

  const conditions = [];
  const params = [];

  if (degreeLike) {
    params.push(degreeLike);
    conditions.push(`degree ILIKE $${params.length}`);
  }

  if (matchedBranch) {
    params.push(matchedBranch.specLike);
    conditions.push(`specialization ILIKE $${params.length}`);
  }

  if (admissionYear !== null) {
    const years = Array.isArray(admissionYear) ? admissionYear : [admissionYear];
    const scholarConditions = [];
    for (const y of years) {
      const pfx = String(y % 100).padStart(2, '0');
      if (degreeCode) {
        params.push(`${pfx}${degreeCode}%`);
        scholarConditions.push(`scholar_no LIKE $${params.length}`);
      } else {
        params.push(`${pfx}%`);
        scholarConditions.push(`scholar_no LIKE $${params.length}`);
      }
    }
    if (scholarConditions.length > 0) {
      conditions.push(`(${scholarConditions.join(' OR ')})`);
    }
  }

  if (conditions.length === 0) {
    return {
      conditionSql: '(specialization ILIKE $1 OR scholar_no ILIKE $2)',
      params: [`%${raw}%`, `${raw}%`]
    };
  }

  return {
    conditionSql: conditions.join(' AND '),
    params
  };
}

/**
 * Fetch a student by identifier (name or scholar no). Reuses Direct Lookup logic.
 * @param {string} identifier
 * @returns {Promise<Object|null>}
 */
async function getStudentByIdentifier(identifier) {
  if (!identifier) return null;
  const trimmed = identifier.trim();
  if (isScholarNumber(trimmed)) {
    return query.getByScholarNo(trimmed);
  }
  const { results } = await query.searchByName(trimmed, 1, 1);
  if (results && results.length > 0) {
    return query.getByScholarNo(results[0].scholar_no);
  }
  return null;
}

/**
 * Fetch students belonging to a batch.
 * @param {string} batch
 * @returns {Promise<Array>}
 */
async function getStudentsByBatch(batch) {
  const db = getDb();
  const filter = buildBatchFilter(batch);
  // Hard security ceiling: strictly return at most 5 records, deterministic order
  const sql = `
    SELECT id, scholar_no, name, degree, specialization, cpi_final
    FROM students
    WHERE ${filter.conditionSql}
    ORDER BY scholar_no ASC
    LIMIT 5
  `;
  const res = await db.query(sql, filter.params);

  const countSql = `SELECT count(*) as total FROM students WHERE ${filter.conditionSql}`;
  const countRes = await db.query(countSql, filter.params);
  const total = parseInt(countRes.rows[0]?.total || '0', 10);

  return { students: res.rows, total };
}

/**
 * Fetch the top scorer in a batch by semester SPI or final CPI.
 * @param {string} batch
 * @param {number|null} semester (1-8)
 * @param {'spi'|'cpi'} metric
 * @returns {Promise<Object|null>}
 */
async function getTopScorer(batch, semester, metric = 'spi', position = 'highest', limit = 1) {
  const db = getDb();
  const filter = buildBatchFilter(batch);

  let sortCol = 'cpi_final';
  if (metric.toLowerCase() === 'spi') {
    const sem = parseInt(semester, 10);
    if (isNaN(sem) || sem < 1 || sem > 8) {
      throw new Error(`Invalid semester ${semester} for SPI metric`);
    }
    sortCol = `spi_sem_${sem}`;
  }

  const direction = position === 'lowest' ? 'ASC' : 'DESC';
  const fetchLimit = Math.min(Math.max(parseInt(limit, 10) || 1, 1), 5);

  const sql = `
    SELECT id, scholar_no, name, degree, specialization, cpi_final,
           spi_sem_1, spi_sem_2, spi_sem_3, spi_sem_4,
           spi_sem_5, spi_sem_6, spi_sem_7, spi_sem_8
    FROM students
    WHERE ${filter.conditionSql} AND ${sortCol} IS NOT NULL
    ORDER BY ${sortCol} ${direction} NULLS LAST
    LIMIT ${fetchLimit}
  `;
  const res = await db.query(sql, filter.params);
  if (fetchLimit === 1) {
    return res.rows[0] || null;
  }
  return res.rows;
}

/**
 * Fetch average metric (SPI for a semester or final CPI) for a batch.
 * @param {string} batch
 * @param {number|null} semester
 * @param {'spi'|'cpi'} metric
 * @returns {Promise<{ average: number|null, count: number }>}
 */
async function getAverageMetric(batch, semester, metric = 'cpi') {
  const db = getDb();
  const filter = buildBatchFilter(batch);

  let targetCol = 'cpi_final';
  if (metric.toLowerCase() === 'spi') {
    const sem = parseInt(semester, 10);
    if (isNaN(sem) || sem < 1 || sem > 8) {
      throw new Error(`Invalid semester ${semester} for SPI metric`);
    }
    targetCol = `spi_sem_${sem}`;
  }

  const sql = `
    SELECT AVG(${targetCol}) as average, COUNT(${targetCol}) as count
    FROM students
    WHERE ${filter.conditionSql} AND ${targetCol} IS NOT NULL
  `;
  const res = await db.query(sql, filter.params);
  const row = res.rows[0];
  return {
    average: row && row.average !== null ? parseFloat(row.average) : null,
    count: row ? parseInt(row.count, 10) : 0
  };
}

/**
 * Get pass/fail counts for a given semester in a batch.
 * @param {string} batch
 * @param {number} semester (1-8)
 * @returns {Promise<{ pass: number, fail: number, withheld: number, total: number }>}
 */
async function getResultCounts(batch, semester) {
  const sem = parseInt(semester, 10);
  if (isNaN(sem) || sem < 1 || sem > 8) {
    throw new Error(`Invalid semester ${semester}`);
  }

  const db = getDb();
  const filter = buildBatchFilter(batch);
  const resultCol = `result_sem_${sem}`;

  const sql = `
    SELECT ${resultCol} as result_status, COUNT(*) as count
    FROM students
    WHERE ${filter.conditionSql} AND ${resultCol} IS NOT NULL
    GROUP BY ${resultCol}
  `;
  const res = await db.query(sql, filter.params);

  let pass = 0;
  let fail = 0;
  let withheld = 0;
  let total = 0;

  for (const row of res.rows) {
    const count = parseInt(row.count, 10);
    total += count;
    const status = (row.result_status || '').trim().toLowerCase();
    if (status.startsWith('pass')) {
      pass += count;
    } else if (status.startsWith('fail')) {
      fail += count;
    } else if (status.startsWith('wh')) {
      withheld += count;
    } else {
      fail += count;
    }
  }

  return { pass, fail, withheld, total };
}

/**
 * Optional v1: Get rank of a specific student within a batch.
 * @param {string} scholarNo
 * @param {string} batch
 * @param {number|null} semester
 * @param {'spi'|'cpi'} metric
 * @returns {Promise<{ rank: number, total: number, score: number|null, student: Object }|null>}
 */
async function getRank(scholarNo, batch, semester, metric = 'cpi') {
  const db = getDb();
  const filter = buildBatchFilter(batch);

  let targetCol = 'cpi_final';
  if (metric.toLowerCase() === 'spi') {
    const sem = parseInt(semester, 10);
    if (isNaN(sem) || sem < 1 || sem > 8) {
      throw new Error(`Invalid semester ${semester}`);
    }
    targetCol = `spi_sem_${sem}`;
  }

  const cleanIdent = (scholarNo || '').trim();

  // Check if student exists in the batch
  const studentSql = `
    WITH ranked AS (
      SELECT scholar_no, name, degree, specialization, ${targetCol} as score,
             RANK() OVER (ORDER BY ${targetCol} DESC NULLS LAST) as rank,
             COUNT(*) OVER () as total
      FROM students
      WHERE ${filter.conditionSql} AND ${targetCol} IS NOT NULL
    )
    SELECT * FROM ranked 
    WHERE UPPER(scholar_no) = UPPER($${filter.params.length + 1}) 
       OR UPPER(name) LIKE '%' || UPPER($${filter.params.length + 1}) || '%'
    LIMIT 1
  `;

  const res = await db.query(studentSql, [...filter.params, cleanIdent]);
  if (!res.rows || res.rows.length === 0) return null;

  const row = res.rows[0];
  return {
    rank: parseInt(row.rank, 10),
    total: parseInt(row.total, 10),
    score: row.score !== null ? parseFloat(row.score) : null,
    student: {
      scholar_no: row.scholar_no,
      name: row.name,
      degree: row.degree,
      specialization: row.specialization
    }
  };
}

/**
 * Count students in a cohort matching an SPI/CPI threshold or range.
 * @param {string|Object} batch
 * @param {{ metric: 'spi'|'cpi', semester?: number, min_score?: number, max_score?: number, min_inclusive?: boolean, max_inclusive?: boolean }} opts
 * @returns {Promise<{ matching: number, total: number }>}
 */
async function getMetricCount(batch, opts) {
  const db = getDb();
  const filter = buildBatchFilter(batch);
  const {
    metric = 'cpi',
    semester = null,
    min_score = null,
    max_score = null,
    min_inclusive = true,
    max_inclusive = true
  } = opts || {};

  let targetCol = 'cpi_final';
  if (metric.toLowerCase() === 'spi') {
    const sem = parseInt(semester, 10);
    if (isNaN(sem) || sem < 1 || sem > 8) {
      throw new Error(`Invalid semester ${semester}`);
    }
    targetCol = `spi_sem_${sem}`;
  }

  const params = [...filter.params];
  const scoreConds = [];

  if (typeof min_score === 'number') {
    params.push(min_score);
    const op = min_inclusive ? '>=' : '>';
    scoreConds.push(`${targetCol} ${op} $${params.length}`);
  }
  if (typeof max_score === 'number') {
    params.push(max_score);
    const op = max_inclusive ? '<=' : '<';
    scoreConds.push(`${targetCol} ${op} $${params.length}`);
  }

  if (scoreConds.length === 0) {
    throw new Error('At least one of min_score or max_score is required');
  }

  const sql = `
    SELECT
      COUNT(*) FILTER (WHERE ${scoreConds.join(' AND ')}) AS matching,
      COUNT(*) AS total
    FROM students
    WHERE ${filter.conditionSql} AND ${targetCol} IS NOT NULL
  `;

  const res = await db.query(sql, params);
  const row = res.rows[0] || {};
  return {
    matching: parseInt(row.matching || '0', 10),
    total: parseInt(row.total || '0', 10)
  };
}

module.exports = {
  ...query,
  buildBatchFilter,
  getStudentByIdentifier,
  getStudentsByBatch,
  getTopScorer,
  getAverageMetric,
  getResultCounts,
  getRank,
  getMetricCount
};
