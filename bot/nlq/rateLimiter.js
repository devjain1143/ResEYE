const { getDb } = require('../src/db');
const nlqConfig = require('../../config/nlq.json');

const AGGREGATE_INTENTS = new Set([
  'TOP_SCORER',
  'AVERAGE_METRIC',
  'RESULT_COUNT',
  'BATCH_ROSTER',
  'METRIC_COUNT'
]);

/**
 * Checks if user has exceeded their limits (burst and daily provider quota).
 * @param {number|string} userId
 * @param {string} [intent]
 * @param {string} [batch]
 * @param {number} [semester]
 * @returns {Promise<{ allowed: boolean, cooldownMsg?: string, remaining?: number, isSweepingAnomaly?: boolean, anomalyReason?: string }>}
 */
async function checkRateLimit(userId, intent = null, batch = null, semester = null) {
  const now = Date.now();
  const uid = String(userId);
  const dailyConfig = nlqConfig.rateLimits.daily;
  const burstConfig = nlqConfig.rateLimits.burst || { windowMs: 60000, max: 5 };

  const db = getDb();
  
  // Fetch records from the last 24 hours
  const result = await db.query(`
    SELECT is_aggregate AS "isAggregate", 
           batch, 
           semester, 
           is_cache_hit AS "isCacheHit", 
           CAST(extract(epoch from timestamp)*1000 AS BIGINT) as timestamp 
    FROM user_ai_usage 
    WHERE user_id = $1 AND timestamp >= NOW() - INTERVAL '24 hours'
  `, [uid]);
  
  const records = result.rows.map(r => ({
    ...r,
    timestamp: parseInt(r.timestamp, 10)
  }));

  const providerCalls = records.filter(r => !r.isCacheHit);
  const remainingCalculated = Math.max(0, dailyConfig.max - providerCalls.length);

  // 1. Rapid-fire burst limit check (e.g. 5 queries per minute)
  const recentBurst = records.filter(r => now - r.timestamp < burstConfig.windowMs);
  if (recentBurst.length >= burstConfig.max) {
    return {
      allowed: false,
      cooldownMsg: `⏳ *Too Many Requests*\n\nPlease slow down\\. You can make at most ${burstConfig.max} AI requests per minute\\. Please wait a moment\\.`,
      remaining: remainingCalculated,
      isSweepingAnomaly: false
    };
  }

  // 2. Daily Provider Calls check (only non-cache queries count against daily quota)
  if (providerCalls.length >= dailyConfig.max) {
    // oldest timestamp in the 24h window
    const oldestTimestamp = Math.min(...providerCalls.map(r => r.timestamp));
    const hoursLeft = Math.ceil((oldestTimestamp + dailyConfig.windowMs - now) / 3600000);
    return {
      allowed: false,
      cooldownMsg: `⏳ *Daily Limit Reached*\n\nYou have used your *${dailyConfig.max}* daily \`/ai\` queries\\. Your quota will refresh in about *${hoursLeft} hour\\(s\\)*\\.`,
      remaining: 0,
      isSweepingAnomaly: false
    };
  }

  // 3. Sweeping Anomaly Detection (Layer 4)
  let isSweepingAnomaly = false;
  let anomalyReason = '';
  const isAggregate = intent && AGGREGATE_INTENTS.has(intent);

  if (isAggregate) {
    const sweepingConfig = nlqConfig.sweepingThreshold;
    const recentAgg = records.filter(r => r.isAggregate && (now - r.timestamp < sweepingConfig.windowMs));

    // A. Distinct batch sweep check
    if (batch) {
      const distinctBatches = new Set(recentAgg.map(r => r.batch).filter(Boolean));
      distinctBatches.add(batch.toLowerCase());

      if (distinctBatches.size >= sweepingConfig.maxDistinctBatches) {
        isSweepingAnomaly = true;
        anomalyReason = `Repeated batch sweep: queried ${distinctBatches.size} distinct batches in ${Math.round(sweepingConfig.windowMs / 60000)}m (${Array.from(distinctBatches).join(', ')})`;
      }
    }

    // B. Distinct semester sweep check within same batch
    if (batch && semester) {
      const sameBatchRecords = recentAgg.filter(r => r.batch === batch.toLowerCase());
      const distinctSemesters = new Set(sameBatchRecords.map(r => r.semester).filter(Boolean));
      distinctSemesters.add(parseInt(semester, 10));

      if (distinctSemesters.size >= sweepingConfig.maxDistinctSemesters) {
        isSweepingAnomaly = true;
        anomalyReason = `Semester sweep: queried ${distinctSemesters.size} distinct semesters for batch ${batch} (${Array.from(distinctSemesters).sort().join(', ')})`;
      }
    }
  }

  return {
    allowed: true,
    remaining: remainingCalculated,
    isSweepingAnomaly,
    anomalyReason
  };
}

/**
 * Records a query.
 * @param {number|string} userId
 * @param {string} intent
 * @param {string} [batch]
 * @param {number} [semester]
 * @param {boolean} [isCacheHit=false]
 */
async function recordQuery(userId, intent, batch = null, semester = null, isCacheHit = false) {
  const uid = String(userId);
  const isAggregate = AGGREGATE_INTENTS.has(intent);
  
  await getDb().query(
    'INSERT INTO user_ai_usage (user_id, is_aggregate, batch, semester, is_cache_hit) VALUES ($1, $2, $3, $4, $5)', 
    [
      uid, 
      isAggregate, 
      batch ? batch.toLowerCase() : null, 
      semester ? parseInt(semester, 10) : null, 
      isCacheHit
    ]
  );
}

/**
 * Gets remaining non-cache daily provider queries.
 * @param {number|string} userId
 * @returns {Promise<number>}
 */
async function getRemainingDailyQueries(userId) {
  const uid = String(userId);
  const dailyConfig = nlqConfig.rateLimits.daily;
  
  const result = await getDb().query(`
    SELECT COUNT(*) as count 
    FROM user_ai_usage 
    WHERE user_id = $1 
      AND is_cache_hit = false 
      AND timestamp >= NOW() - INTERVAL '24 hours'
  `, [uid]);
  
  const providerCalls = parseInt(result.rows[0].count, 10);
  return Math.max(0, dailyConfig.max - providerCalls);
}

/**
 * Resets limits for a specific user ID.
 * @param {number|string} userId
 */
async function resetUserLimit(userId) {
  const uid = String(userId);
  await getDb().query('DELETE FROM user_ai_usage WHERE user_id = $1', [uid]);
}

/**
 * Resets limits for all users.
 */
async function resetAllLimits() {
  await getDb().query('TRUNCATE TABLE user_ai_usage');
}

module.exports = {
  checkRateLimit,
  recordQuery,
  getRemainingDailyQueries,
  resetUserLimit,
  resetAllLimits,
  AGGREGATE_INTENTS
};
