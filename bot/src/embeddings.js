/**
 * Semantic embedding generator for vector search.
 */

const GEMINI_KEYS = [
  'GEMINI_API_KEY',
  'GEMINI_API_KEY_2',
  'GEMINI_API_KEY_3',
  'GEMINI_API_KEY_4',
  'GEMINI_API_KEY_5',
  'GEMINI_API_KEY_6'
];

let keyIndex = 0;

/**
 * Generate 768-dimensional text embedding using Gemini embedding API.
 * Automatically rotates across available Gemini API keys on failure/rate limit.
 * 
 * @param {string} text
 * @returns {Promise<number[]|null>}
 */
async function getEmbedding(text) {
  if (!text || typeof text !== 'string' || !text.trim()) {
    return null;
  }

  const availableKeys = GEMINI_KEYS
    .map(envVar => process.env[envVar])
    .filter(Boolean);

  if (availableKeys.length === 0) {
    console.warn('[Embeddings] No Gemini API key found in environment.');
    return null;
  }

  // Try each available key starting from current index
  for (let attempt = 0; attempt < availableKeys.length; attempt++) {
    const activeKey = availableKeys[(keyIndex + attempt) % availableKeys.length];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent?key=${activeKey}`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: { parts: [{ text: text.trim() }] },
          outputDimensionality: 768
        }),
        signal: controller.signal
      });

      clearTimeout(timeout);

      if (res.ok) {
        const data = await res.json();
        const values = data.embedding?.values;
        if (Array.isArray(values) && values.length > 0) {
          keyIndex = (keyIndex + attempt) % availableKeys.length;
          return values;
        }
      } else {
        const errText = await res.text().catch(() => '');
        console.warn(`[Embeddings] Attempt with key index ${(keyIndex + attempt) % availableKeys.length} failed (${res.status}): ${errText}`);
      }
    } catch (err) {
      clearTimeout(timeout);
      console.warn(`[Embeddings] Network/timeout error on attempt ${attempt + 1}:`, err.message);
    }
  }

  console.error('[Embeddings] All Gemini embedding attempts failed.');
  return null;
}

module.exports = { getEmbedding };
