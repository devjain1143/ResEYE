/**
 * Intelligent parser for admin feedback corrections.
 * Supports:
 *  1. Raw JSON objects
 *  2. Quick keywords ('unsupported', 'out of scope', etc.)
 *  3. Concise shorthand syntax (e.g., 'topper cse-26 sem 2 spi', 'avg cpi it-28')
 *  4. Natural language descriptions (routed via LLM intent parser)
 */

const { validateIntent } = require('./intentSchema');

const BRANCH_MAP = [
  { keys: ['cseds', 'ds', 'datascience'], spec: 'Data Science' },
  { keys: ['cseai', 'ai', 'artificialintelligence'], spec: 'Artificial Intelligence' },
  { keys: ['csecps', 'cps', 'cyberphysical', 'cyberphysicalsystem'], spec: 'Cyber Physical System' },
  { keys: ['csecyber', 'cyber', 'cybersecurity'], spec: 'Cyber Security' },
  { keys: ['csecs', 'cse', 'cs', 'computerscience', 'computerscienceengineering'], spec: 'Computer Science & Engineering' },
  { keys: ['ece', 'electronics', 'electronicscommunication'], spec: 'Electronics & Communication Engineering' },
  { keys: ['it', 'informationtechnology'], spec: 'Information Technology' },
  { keys: ['mnc', 'mac', 'mathematicsandcomputing', 'mathematicscomputing', 'maths', 'mathematics'], spec: 'Mathematics and Computing' },
  { keys: ['pnc', 'pce', 'physicsandcomputationalengineering', 'physicscomputational', 'physics'], spec: 'Physics and Computational Engineering' },
  { keys: ['mca', 'masterofcomputerapplication'], spec: 'Master of Computer Application' }
];

function extractBranchAndBatch(text) {
  const clean = text.toLowerCase().replace(/[^a-z0-9]/g, ' ');
  let foundSpec = null;
  let foundBatch = null;

  const batchMatch = text.match(/\b(20\d{2}|\d{2})\b/);
  if (batchMatch) {
    foundBatch = batchMatch[1];
  }

  const tokens = clean.split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    for (const b of BRANCH_MAP) {
      if (b.keys.includes(token)) {
        foundSpec = b.spec;
        break;
      }
    }
    if (foundSpec) break;
  }

  return { specialization: foundSpec, batch: foundBatch };
}

/**
 * Parses user input into a validated JSON intent string.
 * @param {string} input - User's correction text
 * @returns {Promise<{ success: boolean, intentJson?: string, intentObj?: Object, error?: string }>}
 */
async function parseCorrectionInput(input) {
  if (!input || typeof input !== 'string') {
    return { success: false, error: 'Input cannot be empty.' };
  }

  const trimmed = input.trim();
  const lower = trimmed.toLowerCase();

  // 1. Keyword check for UNSUPPORTED
  if (
    lower === 'unsupported' ||
    lower === 'out of scope' ||
    lower === 'reject' ||
    lower === 'invalid' ||
    lower === 'off topic' ||
    lower === 'none'
  ) {
    const intentObj = { intent: 'UNSUPPORTED', params: {}, confidence: 'high' };
    return { success: true, intentJson: JSON.stringify(intentObj, null, 2), intentObj };
  }

  // 2. Direct JSON parsing
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed.confidence) parsed.confidence = 'high';
      const val = validateIntent(parsed);
      if (val.valid) {
        return { success: true, intentJson: JSON.stringify(val.data, null, 2), intentObj: val.data };
      }
      return { success: false, error: `Invalid schema: ${val.error}` };
    } catch (err) {
      return { success: false, error: `Malformed JSON: ${err.message}` };
    }
  }

  // 3. Shorthand syntax parsing
  const shorthandResult = parseShorthand(trimmed);
  if (shorthandResult) {
    const val = validateIntent(shorthandResult);
    if (val.valid) {
      return { success: true, intentJson: JSON.stringify(val.data, null, 2), intentObj: val.data };
    }
  }

  // 4. Natural language parsing via LLM routeToIntent
  try {
    const { routeToIntent } = require('./providerRouter');
    const routeRes = await routeToIntent(trimmed);
    if (routeRes && routeRes.rawIntent) {
      const val = validateIntent(routeRes.rawIntent);
      if (val.valid) {
        return { success: true, intentJson: JSON.stringify(val.data, null, 2), intentObj: val.data };
      }
    }
  } catch (err) {
    console.warn('[FeedbackParser] Natural language routing fallback failed:', err.message);
  }

  return {
    success: false,
    error: 'Could not understand correction. Provide valid JSON, shorthand (e.g. "topper cse-26 sem 2 spi"), or keyword "unsupported".'
  };
}

/**
 * Fast deterministic shorthand regex parser.
 * @param {string} text
 * @returns {Object|null}
 */
function parseShorthand(text) {
  const t = text.trim();
  const lower = t.toLowerCase();

  // A. Student Lookup: 'lookup 25U020130' or 'lookup Anubhav'
  const lookupMatch = lower.match(/^(?:lookup|student|find)\s+(.+)$/i);
  if (lookupMatch) {
    const target = lookupMatch[1].trim();
    if (/^[0-9]{2}[a-z0-9]{4,10}$/i.test(target)) {
      return { intent: 'LOOKUP_STUDENT', params: { scholar_no: target.toUpperCase() }, confidence: 'high' };
    }
    return { intent: 'LOOKUP_STUDENT', params: { name: target }, confidence: 'high' };
  }

  // Scholar number directly provided
  if (/^[0-9]{2}[a-z0-9]{4,10}$/i.test(t)) {
    return { intent: 'LOOKUP_STUDENT', params: { scholar_no: t.toUpperCase() }, confidence: 'high' };
  }

  // B. Top Scorer: 'topper [branch-batch] [sem N] [spi|cpi] [top N]'
  if (lower.startsWith('top') || lower.startsWith('topper') || lower.startsWith('highest') || lower.startsWith('lowest')) {
    const isLowest = lower.includes('lowest');
    const semMatch = lower.match(/(?:sem|semester|term)\s*([1-8])/i);
    const semester = semMatch ? parseInt(semMatch[1], 10) : null;
    const limitMatch = lower.match(/(?:top|limit|count)\s*([1-5])/i);
    const limit = limitMatch ? parseInt(limitMatch[1], 10) : 1;
    const isSpi = lower.includes('spi') || (semester !== null && !lower.includes('cpi'));
    const metric = isSpi ? 'spi' : 'cpi';

    const { specialization, batch } = extractBranchAndBatch(t);

    const params = {
      metric,
      position: isLowest ? 'lowest' : 'highest',
      limit
    };
    if (specialization) params.specialization = specialization;
    if (batch) params.batch = batch;
    if (metric === 'spi' && semester) params.semester = semester;
    if (metric === 'spi' && !semester) params.semester = 1;

    return { intent: 'TOP_SCORER', params, confidence: 'high' };
  }

  // C. Average Metric: 'avg [cpi|spi] [branch-batch] [sem N]'
  if (lower.startsWith('avg') || lower.startsWith('average') || lower.startsWith('mean')) {
    const semMatch = lower.match(/(?:sem|semester|term)\s*([1-8])/i);
    const semester = semMatch ? parseInt(semMatch[1], 10) : null;
    const isSpi = lower.includes('spi') || (semester !== null && !lower.includes('cpi'));
    const metric = isSpi ? 'spi' : 'cpi';

    const { specialization, batch } = extractBranchAndBatch(t);

    const params = { metric };
    if (specialization) params.specialization = specialization;
    if (batch) params.batch = batch;
    if (metric === 'spi' && semester) params.semester = semester;
    if (metric === 'spi' && !semester) params.semester = 1;

    return { intent: 'AVERAGE_METRIC', params, confidence: 'high' };
  }

  // D. Pass / Fail Results: 'results [branch-batch] sem N'
  if (lower.startsWith('result') || lower.startsWith('results') || lower.startsWith('pass') || lower.startsWith('fail')) {
    const semMatch = lower.match(/(?:sem|semester|term)\s*([1-8])/i);
    const semester = semMatch ? parseInt(semMatch[1], 10) : 1;

    const { specialization, batch } = extractBranchAndBatch(t);

    const params = { semester };
    if (specialization) params.specialization = specialization;
    if (batch) params.batch = batch;

    return { intent: 'RESULT_COUNT', params, confidence: 'high' };
  }

  // E. Batch Roster: 'roster [branch-batch]' or 'list [branch-batch]'
  if (lower.startsWith('roster') || lower.startsWith('list') || lower.startsWith('students')) {
    const { specialization, batch } = extractBranchAndBatch(t);

    const params = {};
    if (specialization) params.specialization = specialization;
    if (batch) params.batch = batch;

    return { intent: 'BATCH_ROSTER', params, confidence: 'high' };
  }

  // F. Rank: 'rank [scholar_no] sem N [spi|cpi]'
  if (lower.startsWith('rank')) {
    const semMatch = lower.match(/(?:sem|semester|term)\s*([1-8])/i);
    const semester = semMatch ? parseInt(semMatch[1], 10) : 1;
    const isCpi = lower.includes('cpi');
    const metric = isCpi ? 'cpi' : 'spi';

    const scholarMatch = t.match(/[0-9]{2}[a-z0-9]{4,10}/i);

    const params = {
      semester,
      metric
    };
    if (scholarMatch) {
      params.scholar_no = scholarMatch[0].toUpperCase();
    }

    return { intent: 'RANK', params, confidence: 'high' };
  }

  return null;
}

module.exports = {
  parseCorrectionInput,
  parseShorthand
};
