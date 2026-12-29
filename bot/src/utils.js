const fs = require('fs');
const path = require('path');
const { getDb } = require('./db');
require('dotenv').config({ override: true });

// ─────────────────────────────────────────────
// INPUT DETECTION
// ─────────────────────────────────────────────

/**
 * Determine if input looks like a scholar number.
 * Scholar numbers are alphanumeric and typically 8+ characters.
 * @param {string} input
 * @returns {boolean}
 */
function isScholarNumber(input) {
  const cleaned = input.trim();
  return /^[0-9]{2}/.test(cleaned);
}

// ─────────────────────────────────────────────
// WHITELIST
// ─────────────────────────────────────────────

const WHITELIST_PATH = path.resolve(__dirname, '../whitelist.json');

/**
 * Load the current whitelist from SQLite.
 * @returns {Promise<number[]>}
 */
async function getWhitelist() {
  try {
    const db = getDb();
    const res = await db.query('SELECT user_id FROM whitelist');
    return res.rows.map(r => parseInt(r.user_id, 10));
  } catch (err) {
    console.error('[Whitelist] Failed to read whitelist from DB:', err.message);
    return [];
  }
}

/**
 * Check if a Telegram user ID is on the whitelist.
 * @param {number} userId
 * @returns {Promise<boolean>}
 */
async function isAllowed(userId) {
  try {
    const db = getDb();
    const res = await db.query('SELECT 1 FROM whitelist WHERE user_id = $1', [userId]);
    return res.rowCount > 0;
  } catch (err) {
    console.error('[Whitelist] Failed to check whitelist in DB:', err.message);
    return false;
  }
}

/**
 * Add a Telegram user ID to the whitelist.
 * @param {number} userId
 * @returns {Promise<boolean>} True if added, false if already exists or failed.
 */
async function addToWhitelist(userId) {
  try {
    const db = getDb();
    const res = await db.query(
      'INSERT INTO whitelist (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING',
      [userId]
    );
    return res.rowCount > 0;
  } catch (err) {
    console.error('[Whitelist] Failed to add to whitelist in DB:', err.message);
    return false;
  }
}

/**
 * Remove a Telegram user ID from the whitelist.
 * @param {number} userId
 * @returns {Promise<boolean>} True if removed, false if not found or failed.
 */
async function removeFromWhitelist(userId) {
  try {
    const db = getDb();
    const res = await db.query('DELETE FROM whitelist WHERE user_id = $1', [userId]);
    return res.rowCount > 0;
  } catch (err) {
    console.error('[Whitelist] Failed to remove from whitelist in DB:', err.message);
    return false;
  }
}

// ─────────────────────────────────────────────
// SPECIAL SCHOLARS
// ─────────────────────────────────────────────

let specialScholarsCache = null;
let specialScholarsLoadPromise = null;

/**
 * Load all special scholar numbers into the in-memory Set cache.
 * @returns {Promise<Set<string>>}
 */
async function loadSpecialScholarsCache() {
  if (specialScholarsLoadPromise) return specialScholarsLoadPromise;
  specialScholarsLoadPromise = (async () => {
    try {
      const db = getDb();
      const res = await db.query('SELECT UPPER(scholar_no) AS scholar_no FROM special_scholars');
      specialScholarsCache = new Set(res.rows.map(r => r.scholar_no));
    } catch (err) {
      console.error('[Special] Failed to load special scholars cache from DB:', err.message);
      if (!specialScholarsCache) specialScholarsCache = new Set();
    } finally {
      specialScholarsLoadPromise = null;
    }
    return specialScholarsCache;
  })();
  return specialScholarsLoadPromise;
}

/**
 * Check if a scholar number is marked as special.
 * Queries the DB directly so entries added via the web admin panel are detected immediately.
 * @param {string} scholarNo
 * @returns {Promise<boolean>}
 */
async function isSpecialScholar(scholarNo) {
  if (!scholarNo) return false;
  try {
    const db = getDb();
    const res = await db.query(
      'SELECT 1 FROM special_scholars WHERE UPPER(scholar_no) = UPPER($1)',
      [scholarNo.trim()]
    );
    return res.rowCount > 0;
  } catch (err) {
    console.error('[Special] Failed to check special scholar in DB:', err.message);
    if (!specialScholarsCache) return false;
    return specialScholarsCache.has(scholarNo.trim().toUpperCase());
  }
}

/**
 * Add a scholar number to the special list.
 * @param {string} scholarNo
 * @returns {Promise<boolean>}
 */
async function addSpecialScholar(scholarNo) {
  if (!scholarNo) return false;
  const normalized = scholarNo.trim().toUpperCase();
  try {
    const db = getDb();
    const res = await db.query(
      'INSERT INTO special_scholars (scholar_no) VALUES ($1) ON CONFLICT (scholar_no) DO NOTHING',
      [normalized]
    );
    if (specialScholarsCache) {
      specialScholarsCache.add(normalized);
    }
    return res.rowCount > 0;
  } catch (err) {
    console.error('[Special] Failed to add special scholar from DB:', err.message);
    return false;
  }
}

/**
 * Remove a scholar number from the special list.
 * @param {string} scholarNo
 * @returns {Promise<boolean>}
 */
async function removeSpecialScholar(scholarNo) {
  if (!scholarNo) return false;
  const normalized = scholarNo.trim().toUpperCase();
  try {
    const db = getDb();
    const res = await db.query(
      'DELETE FROM special_scholars WHERE UPPER(scholar_no) = $1',
      [normalized]
    );
    if (specialScholarsCache) {
      specialScholarsCache.delete(normalized);
    }
    return res.rowCount > 0;
  } catch (err) {
    console.error('[Special] Failed to remove special scholar from DB:', err.message);
    return false;
  }
}

/**
 * Get all special scholars.
 * @returns {Promise<Array<{ scholar_no: string, added_at: string }>>}
 */
async function getSpecialScholars() {
  try {
    const db = getDb();
    const res = await db.query(
      "SELECT scholar_no, TO_CHAR(added_at + interval '5 hours 30 minutes', 'YYYY-MM-DD HH12:MI:SS AM') as added_at FROM special_scholars ORDER BY added_at DESC"
    );
    return res.rows;
  } catch (err) {
    console.error('[Special] Failed to get special scholars from DB:', err.message);
    return [];
  }
}

// ─────────────────────────────────────────────
// RATE LIMITING
// ─────────────────────────────────────────────

const RATE_LIMIT = parseInt(process.env.RATE_LIMIT || '10', 10); // per minute
const userQueryLog = new Map(); // userId → [timestamps]

/**
 * Check if a user has exceeded the rate limit.
 * Uses a sliding 60-second window.
 * @param {number} userId
 * @returns {{ allowed: boolean, remaining: number }}
 */
function checkRateLimit(userId) {
  const now = Date.now();
  const windowMs = 60 * 1000; // 1 minute

  if (!userQueryLog.has(userId)) {
    userQueryLog.set(userId, []);
  }

  // Filter out timestamps older than 1 minute
  const timestamps = userQueryLog.get(userId).filter(t => now - t < windowMs);
  userQueryLog.set(userId, timestamps);

  if (timestamps.length >= RATE_LIMIT) {
    return { allowed: false, remaining: 0 };
  }

  timestamps.push(now);
  return { allowed: true, remaining: RATE_LIMIT - timestamps.length };
}

// Clean up old entries every 5 minutes to prevent memory leak
setInterval(() => {
  const now = Date.now();
  for (const [userId, timestamps] of userQueryLog.entries()) {
    const fresh = timestamps.filter(t => now - t < 60 * 1000);
    if (fresh.length === 0) {
      userQueryLog.delete(userId);
    } else {
      userQueryLog.set(userId, fresh);
    }
  }
}, 5 * 60 * 1000);

const botEnumTracker = new Map();

function trackBotLookup(userId, scholarNo) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const entries = (botEnumTracker.get(userId) || []).filter(e => now - e.timestamp < windowMs);
  entries.push({ scholarNo: String(scholarNo).trim().toUpperCase(), timestamp: now });
  botEnumTracker.set(userId, entries);

  if (entries.length >= 15) {
    const numericParts = entries
      .map(e => {
        const m = e.scholarNo.match(/\d+$/);
        return m ? parseInt(m[0], 10) : null;
      })
      .filter(n => n !== null);
    let nearSeq = 0;
    for (let i = 1; i < numericParts.length; i++) {
      if (Math.abs(numericParts[i] - numericParts[i - 1]) <= 20) nearSeq++;
    }
    if (nearSeq >= 8) {
      return {
        scraping: true,
        reason: `Sequential scanning detected: ${nearSeq} near-sequential lookups in 10 minutes`,
        recentQueries: entries.map(e => e.scholarNo),
      };
    }
  }
  return { scraping: false };
}

module.exports = {
  isScholarNumber,
  isAllowed,
  checkRateLimit,
  trackBotLookup,
  getWhitelist,
  addToWhitelist,
  removeFromWhitelist,
  isSpecialScholar,
  addSpecialScholar,
  removeSpecialScholar,
  getSpecialScholars,
  loadSpecialScholarsCache
};
