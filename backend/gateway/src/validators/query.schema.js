import { z } from 'zod';
import { isoDateTimeSchema, uuidSchema } from './ingest.schema.js';

export const queryTierSchema = z.enum([
  'TIER_0_DIRECT',
  'TIER_1_RERANKED',
  'TIER_2_AGENTIC',
]);

export const queryRequestSchema = z
  .object({
    workspace_id: uuidSchema.optional(),
    query: z.string().trim().min(1, 'query is required.').max(4000),
    case_id: uuidSchema.nullable().optional(),
    as_of: isoDateTimeSchema.nullable().optional(),
    tier_override: queryTierSchema.nullable().optional(),
  })
  .strict();

export const traceIdParamSchema = z.object({
  traceId: uuidSchema,
});

export const listTracesQuerySchema = z.object({
  workspace_id: uuidSchema.optional(),
  status: z
    .enum(['completed', 'insufficient_evidence', 'partial_result', 'timeout', 'budget_exceeded'])
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const evalRunRequestSchema = z
  .object({
    workspace_id: uuidSchema.optional(),
    dataset_name: z.string().trim().min(1).max(120).default('direct_and_synthesis'),
  })
  .strict();

export const workspaceCreateSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2)
      .max(80)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, 'Workspace name must be alphanumeric with _ or -.'),
  })
  .strict();
