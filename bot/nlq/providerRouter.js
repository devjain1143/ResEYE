const providers = require('../../config/providers.json');
const { getDb } = require('../src/db');

// Adapters registry
const adapters = {
  openaiCompatible: require('./providers/openaiCompatible'),
  gemini: require('./providers/gemini')
};

// Cooldown tracking for temporary provider failures
const temporaryCooldowns = new Map(); // providerName -> expiresAt

async function getProviderHeadroom(provider) {
  const now = Date.now();
  if (temporaryCooldowns.has(provider.name)) {
    if (now < temporaryCooldowns.get(provider.name)) {
      return -1; // Cooling down
    }
    temporaryCooldowns.delete(provider.name);
  }

  // Must have API key in env
  if (!process.env[provider.apiKeyEnv]) {
    return -1;
  }

  // Fetch from DB
  const result = await getDb().query(`
    SELECT CAST(extract(epoch from timestamp)*1000 AS BIGINT) as timestamp
    FROM provider_usage
    WHERE provider_name = $1 AND timestamp >= NOW() - INTERVAL '24 hours'
  `, [provider.name]);
  
  const timestamps = result.rows.map(r => parseInt(r.timestamp, 10));
  
  const minuteCount = timestamps.filter(t => now - t < 60 * 1000).length;
  const dayCount = timestamps.length;

  let minRatio = 1.0;
  for (const limit of provider.limits) {
    const count = limit.window === 'minute' ? minuteCount : dayCount;
    const remaining = limit.max - count;
    if (remaining <= 0) return -1;
    const ratio = remaining / limit.max;
    if (ratio < minRatio) minRatio = ratio;
  }

  return minRatio;
}

async function recordProviderSuccess(providerName) {
  await getDb().query('INSERT INTO provider_usage (provider_name) VALUES ($1)', [providerName]);
}

function markProviderCooldown(providerName, cooldownMs = 60000) {
  temporaryCooldowns.set(providerName, Date.now() + cooldownMs);
}

async function routeToIntent(question) {
  // Fetch headrooms concurrently
  const headrooms = await Promise.all(providers.map(p => getProviderHeadroom(p)));
  
  // Sort candidate providers by headroom descending
  const candidates = providers
    .map((p, i) => ({ provider: p, headroom: headrooms[i] }))
    .filter(c => c.headroom > 0)
    .sort((a, b) => b.headroom - a.headroom)
    .map(c => c.provider);

  if (candidates.length === 0) {
    throw new Error('No LLM providers currently available or within quota limits.');
  }

  // Lookup similar past corrections for dynamic few-shot in-context guidance
  let systemPromptToUse = null;
  try {
    const { findSimilarCorrections } = require('../src/query');
    const { getSystemPromptWithCorrections } = require('./systemPrompt');
    const similarCorrections = await findSimilarCorrections(question, 3);
    if (similarCorrections.length > 0) {
      systemPromptToUse = getSystemPromptWithCorrections(similarCorrections);
    }
  } catch (err) {
    console.warn('[ProviderRouter] Failed to retrieve feedback corrections:', err.message);
  }

  let lastError = null;
  for (const provider of candidates) {
    const adapter = adapters[provider.adapter];
    if (!adapter || !adapter.translateToIntent) continue;

    try {
      const rawIntent = await adapter.translateToIntent(question, provider, systemPromptToUse);
      await recordProviderSuccess(provider.name);
      return { rawIntent, providerUsed: provider.name };
    } catch (err) {
      console.warn(`[ProviderRouter] Provider ${provider.name} failed:`, err.message);
      lastError = err;
      markProviderCooldown(provider.name, err.isRateLimit ? 120000 : 30000);
    }
  }

  throw new Error(`All candidate providers failed. Last error: ${lastError ? lastError.message : 'Unknown error'}`);
}

async function routeToConversationalResponse(intent, dataResult) {
  const headrooms = await Promise.all(providers.map(p => getProviderHeadroom(p)));
  
  const candidates = providers
    .map((p, i) => ({ provider: p, headroom: headrooms[i] }))
    .filter(c => c.headroom > 0)
    .sort((a, b) => b.headroom - a.headroom)
    .map(c => c.provider);

  if (candidates.length === 0) {
    throw new Error('No LLM providers currently available or within quota limits.');
  }

  let lastError = null;
  for (const provider of candidates) {
    const adapter = adapters[provider.adapter];
    if (!adapter || !adapter.generateConversationalResponse) continue;

    try {
      const response = await adapter.generateConversationalResponse(intent, dataResult, provider);
      await recordProviderSuccess(provider.name);
      return { response, providerUsed: provider.name };
    } catch (err) {
      console.warn(`[ProviderRouter] Provider ${provider.name} conversational generation failed:`, err.message);
      lastError = err;
      markProviderCooldown(provider.name, err.isRateLimit ? 120000 : 30000);
    }
  }

  throw new Error(`All candidate providers failed to generate conversational response. Last error: ${lastError ? lastError.message : 'Unknown error'}`);
}

module.exports = {
  routeToIntent,
  routeToConversationalResponse,
  getProviderHeadroom
};
