import { z } from 'zod';
import { isoDateTimeSchema, uuidSchema } from './ingest.schema.js';

export const entityTypeSchema = z.enum([
  'service',
  'package',
  'person_team',
  'configuration',
  'incident',
  'document_concept',
]);

export const relationTypeSchema = z.enum([
  'HOSTED_ON',
  'CURRENT_VERSION',
  'HAS_BUDGET',
  'OWNED_BY',
  'DEPENDS_ON',
  'MODIFIED_BY',
  'CAUSED',
  'SUPERSEDES',
]);

export const temporalConfidenceSchema = z.enum(['HIGH', 'MEDIUM', 'LOW']);
export const sourceKindSchema = z.enum(['DOCUMENT_CHUNK', 'HUMAN_VERIFIED']);

export const chunkIdParamSchema = z.object({
  chunkId: uuidSchema,
});

export const edgeIdParamSchema = z.object({
  edgeId: uuidSchema,
});

export const blastRadiusSchema = z
  .object({
    workspace_id: uuidSchema.optional(),
    entity_id: uuidSchema,
    as_of: isoDateTimeSchema.nullable().optional(),
    max_depth: z.coerce.number().int().min(1).max(3).default(3),
    fan_out: z.coerce.number().int().min(1).max(10).default(10),
  })
  .strict();

export const conflictsQuerySchema = z.object({
  workspace_id: uuidSchema.optional(),
  as_of: isoDateTimeSchema.optional(),
});

export const patchEdgeSchema = z
  .object({
    action: z.enum(['invalidate', 'verify']),
    reason: z.string().trim().min(3).max(500),
    invalid_at: isoDateTimeSchema.nullable().optional(),
  })
  .strict();

export const createFactSchema = z
  .object({
    workspace_id: uuidSchema.optional(),
    source_entity_id: uuidSchema,
    target_entity_id: uuidSchema,
    relation_type: relationTypeSchema,
    valid_from: isoDateTimeSchema,
    invalid_at: isoDateTimeSchema.nullable().optional(),
    temporal_confidence: temporalConfidenceSchema.default('HIGH'),
    confidence: z.number().min(0).max(1).default(1.0),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export const getGraphQuerySchema = z.object({
  workspace_id: uuidSchema.optional(),
  as_of: isoDateTimeSchema.optional(),
  entity: z.string().trim().min(1).max(200).optional(),
  include_inactive: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v !== 'false'),
});
