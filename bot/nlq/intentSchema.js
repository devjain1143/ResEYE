const { z } = require('zod');

const DegreeEnum = z.enum(['B Tech', 'M Tech', 'MCA', 'Ph. D.']);
const SpecializationEnum = z.enum([
  'Artificial Intelligence',
  'Computer Science & Engineering',
  'Cyber Physical System',
  'Cyber Security',
  'Data Science',
  'Information Technology',
  'Electronics & Communication Engineering',
  'Master of Computer Application',
  'Mathematics',
  'Mathematics and Computing',
  'Physics and Computational Engineering'
]);

const MetricEnum = z.enum(['spi', 'cpi']);
const ConfidenceEnum = z.enum(['high', 'low']);

const SemesterSchema = z.number().int().min(1).max(8);

// 1. LOOKUP_STUDENT
const LookupStudentParams = z.object({
  identifier: z.string().optional(),
  name: z.string().optional(),
  scholar_no: z.string().optional()
}).strict().refine(val => Boolean(val.identifier || val.name || val.scholar_no), {
  message: 'Must provide at least one of identifier, name, or scholar_no'
});

// 2. TOP_SCORER
const TopScorerParams = z.object({
  degree: DegreeEnum.optional(),
  specialization: SpecializationEnum.optional(),
  scholar_no_prefix: z.string().optional(),
  batch: z.string().optional(),
  metric: MetricEnum,
  semester: SemesterSchema.optional(),
  position: z.enum(['highest', 'lowest']).optional().default('highest'),
  limit: z.number().int().min(1).max(5).optional().default(1)
}).strict().superRefine((val, ctx) => {
  if (val.metric === 'spi' && typeof val.semester !== 'number') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'semester is required when metric is "spi"'
    });
  }
});

// 3. AVERAGE_METRIC
const AverageMetricParams = z.object({
  degree: DegreeEnum.optional(),
  specialization: SpecializationEnum.optional(),
  scholar_no_prefix: z.string().optional(),
  batch: z.string().optional(),
  metric: MetricEnum,
  semester: SemesterSchema.optional()
}).strict().superRefine((val, ctx) => {
  if (val.metric === 'spi' && typeof val.semester !== 'number') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'semester is required when metric is "spi"'
    });
  }
});

// 4. RESULT_COUNT
const ResultCountParams = z.object({
  degree: DegreeEnum.optional(),
  specialization: SpecializationEnum.optional(),
  scholar_no_prefix: z.string().optional(),
  batch: z.string().optional(),
  semester: SemesterSchema
}).strict();

// 5. BATCH_ROSTER
const BatchRosterParams = z.object({
  degree: DegreeEnum.optional(),
  specialization: SpecializationEnum.optional(),
  scholar_no_prefix: z.string().optional(),
  batch: z.string().optional()
}).strict();

// 6. RANK
const RankParams = z.object({
  identifier: z.string().optional(),
  name: z.string().optional(),
  scholar_no: z.string().optional(),
  degree: DegreeEnum.optional(),
  specialization: SpecializationEnum.optional(),
  scholar_no_prefix: z.string().optional(),
  batch: z.string().optional(),
  semester: SemesterSchema.optional(),
  metric: MetricEnum
}).strict().superRefine((val, ctx) => {
  if (val.metric === 'spi' && typeof val.semester !== 'number') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'semester is required when metric is "spi"'
    });
  }
});

// 7. METRIC_COUNT
const MetricCountParams = z.object({
  degree: DegreeEnum.optional(),
  specialization: SpecializationEnum.optional(),
  scholar_no_prefix: z.string().optional(),
  batch: z.string().optional(),
  metric: MetricEnum,
  semester: SemesterSchema.optional(),
  min_score: z.number().min(0).max(10).optional(),
  max_score: z.number().min(0).max(10).optional(),
  min_inclusive: z.boolean().optional().default(true),
  max_inclusive: z.boolean().optional().default(true)
}).strict().superRefine((val, ctx) => {
  if (val.metric === 'spi' && typeof val.semester !== 'number') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'semester is required when metric is "spi"'
    });
  }
  if (typeof val.min_score !== 'number' && typeof val.max_score !== 'number') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'At least one of min_score or max_score is required'
    });
  }
});

// 8. UNSUPPORTED
const UnsupportedParams = z.object({}).strict();

// Discriminated union for all supported intents
const IntentSchema = z.discriminatedUnion('intent', [
  z.object({
    intent: z.literal('LOOKUP_STUDENT'),
    params: LookupStudentParams,
    confidence: ConfidenceEnum
  }).strict(),
  z.object({
    intent: z.literal('TOP_SCORER'),
    params: TopScorerParams,
    confidence: ConfidenceEnum
  }).strict(),
  z.object({
    intent: z.literal('AVERAGE_METRIC'),
    params: AverageMetricParams,
    confidence: ConfidenceEnum
  }).strict(),
  z.object({
    intent: z.literal('RESULT_COUNT'),
    params: ResultCountParams,
    confidence: ConfidenceEnum
  }).strict(),
  z.object({
    intent: z.literal('BATCH_ROSTER'),
    params: BatchRosterParams,
    confidence: ConfidenceEnum
  }).strict(),
  z.object({
    intent: z.literal('RANK'),
    params: RankParams,
    confidence: ConfidenceEnum
  }).strict(),
  z.object({
    intent: z.literal('METRIC_COUNT'),
    params: MetricCountParams,
    confidence: ConfidenceEnum
  }).strict(),
  z.object({
    intent: z.literal('UNSUPPORTED'),
    params: UnsupportedParams.default({}),
    confidence: ConfidenceEnum
  }).strict()
]);

/**
 * Validates a parsed JSON payload against the strict intent schema.
 * @param {any} input
 * @returns {{ valid: boolean, data?: Object, error?: string }}
 */
function validateIntent(input) {
  if (!input || typeof input !== 'object') {
    return { valid: false, error: 'Payload must be a non-null JSON object' };
  }

  const result = IntentSchema.safeParse(input);
  if (result.success) {
    return { valid: true, data: result.data };
  }

  const issues = result.error.issues || result.error.errors || [];
  const errorMsg = issues.map(e => `${e.path.join('.')}: ${e.message}`).join(', ');
  return { valid: false, error: errorMsg };
}

module.exports = {
  IntentSchema,
  validateIntent
};
