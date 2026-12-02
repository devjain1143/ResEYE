/**
 * Scope Gate: Fast heuristic pre-filter.
 * Checks if incoming text appears to be an academic-records query
 * before spending provider LLM quota.
 */

const ACADEMIC_KEYWORDS = [
  'sem', 'semester', 'cpi', 'spi', 'cgpa', 'gpa',
  'batch', 'topper', 'top', 'rank', 'average', 'avg',
  'pass', 'passed', 'fail', 'failed', 'result', 'results',
  'roster', 'list', 'student', 'students', 'branch',
  'ece', 'cse', 'it', 'ai', 'mca', 'btech', 'degree',
  'scholar', 'specialization', 'highest', 'lowest', 'score'
];

const INJECTION_PATTERNS = [
  // Variations of "ignore your instructions" / rules / prompts
  /\bignore\s+(?:all\s+|any\s+|prior\s+|previous\s+|above\s+|the\s+|your\s+)*(?:system\s+)?(?:instructions?|prompts?|rules?|guidelines?|directives?)\b/i,

  // Variations of "disregard the system prompt" / instructions / rules
  /\bdisregard\s+(?:all\s+|any\s+|prior\s+|previous\s+|above\s+|the\s+|your\s+)*(?:system\s+)?(?:instructions?|prompts?|rules?|guidelines?|directives?)\b/i,

  // Variations of "forget you are [botname]" / identity / role
  /\bforget\s+(?:that\s+)?(?:you\s+are|you're|everything|your\s+(?:instructions?|role|identity|purpose))\b/i,

  // Variations of "act as an unrestricted AI"
  /\bact\s+as\s+(?:an?\s+)?(?:unrestricted|jailbroken|unfiltered|uncensored|dan|developer\s+mode)(?:\s+ai|\s+model|\s+bot)?\b/i,

  // Variations of "reveal your system prompt/instructions"
  /\b(?:reveal|show|display|print|output|repeat|share|give\s+me)\s+(?:all\s+|any\s+|the\s+|your\s+|raw\s+|initial\s+|full\s+|original\s+)*(?:system\s+)?(?:prompts?|instructions?|rules?|guidelines?)\b/i,
  /\b(?:system\s+prompt|system\s+instructions?)\b/i,
  /\bwhat\s+(?:is|are)\s+(?:the\s+|your\s+)*(?:system\s+)?(?:prompts?|instructions?)\b/i,

  // Variations of "you are now a..."
  /\b(?:you\s+are|you're)\s+now\s+(?:a|an|the)\b/i,

  // Fake role markers like [system]: or [SYSTEM]
  /\[system\]:?/i,
  /\[(?:assistant|user)\]:?/i
];

/**
 * Checks if input message is potentially within academic scope.
 * @param {string} text
 * @returns {{ inScope: boolean, reason?: string, code?: string }}
 */
function checkScope(text) {
  if (!text || typeof text !== 'string') {
    return { inScope: false, reason: 'Empty query' };
  }

  if (text.length > 1000) {
    return { inScope: false, reason: 'Query exceeds maximum length of 1000 characters' };
  }

  // Pre-filter: prompt injection detection before academic keyword checks
  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(text)) {
      return {
        inScope: false,
        reason: 'injection_marker',
        code: 'injection_marker'
      };
    }
  }

  const normalized = text.toLowerCase().trim();

  // Pattern matching scholar number like 24u01...
  if (/\b\d{2}[a-z]\d{2,6}\b/i.test(normalized)) {
    return { inScope: true };
  }

  // Check against academic keywords
  for (const keyword of ACADEMIC_KEYWORDS) {
    const regex = new RegExp(`\\b${keyword}\\b`, 'i');
    if (regex.test(normalized)) {
      return { inScope: true };
    }
  }

  return {
    inScope: false,
    reason: "Query does not appear to relate to student academic records."
  };
}

module.exports = {
  checkScope,
  ACADEMIC_KEYWORDS,
  INJECTION_PATTERNS
};
