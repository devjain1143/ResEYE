const nlqConfig = require('../../config/nlq.json');

/**
 * Cache key serializer for normalized, validated intent objects.
 * Format: INTENT:PARAM1=VAL1:PARAM2=VAL2 (keys sorted)
 * @param {{ intent: string, params: Object }} validatedIntent
 * @returns {string}
 */
function serializeKey(validatedIntent) {
  if (!validatedIntent || !validatedIntent.intent) return '';
  const intent = validatedIntent.intent.toUpperCase();
  const params = validatedIntent.params || {};

  const sortedParamKeys = Object.keys(params).sort();
  const paramParts = sortedParamKeys.map(k => `${k}=${String(params[k]).toLowerCase().trim()}`);
  return [intent, ...paramParts].join(':');
}

// In-memory cache store: key -> { result: any, expiresAt: number }
const cacheStore = new Map();

/**
 * Retrieve cached result for a validated intent.
 * @param {{ intent: string, params: Object }} validatedIntent
 * @returns {Object|null}
 */
function getCachedResult(validatedIntent) {
  const key = serializeKey(validatedIntent);
  if (!key || !cacheStore.has(key)) return null;

  const entry = cacheStore.get(key);
  if (Date.now() > entry.expiresAt) {
    cacheStore.delete(key);
    return null;
  }

  return entry.result;
}

/**
 * Store result in cache for a validated intent.
 * @param {{ intent: string, params: Object }} validatedIntent
 * @param {Object} result
 * @param {number} [ttlMs]
 */
function setCachedResult(validatedIntent, result, ttlMs = null) {
  const key = serializeKey(validatedIntent);
  if (!key) return;

  const ttl = ttlMs || nlqConfig.cacheTtlMs || 86400000;
  cacheStore.set(key, {
    result,
    expiresAt: Date.now() + ttl
  });
}

/**
 * Invalidate all cache entries (e.g. upon new data import).
 */
function clearCache() {
  cacheStore.clear();
}

module.exports = {
  serializeKey,
  getCachedResult,
  setCachedResult,
  clearCache
};
