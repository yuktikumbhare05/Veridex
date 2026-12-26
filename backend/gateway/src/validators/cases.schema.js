import { z } from 'zod';
import { uuidSchema } from './ingest.schema.js';

export const caseStatusSchema = z.enum(['OPEN', 'INVESTIGATING', 'RESOLVED', 'CLOSED']);
export const casePinItemTypeSchema = z.enum(['chunk', 'edge']);

export const caseIdParamSchema = z.object({
  caseId: uuidSchema,
});

export const listCasesQuerySchema = z.object({
  workspace_id: uuidSchema.optional(),
  status: caseStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const createCaseSchema = z
  .object({
    workspace_id: uuidSchema.optional(),
    title: z.string().trim().min(3).max(200),
    notes: z.string().max(4000).optional(),
  })
  .strict();

export const patchCaseSchema = z
  .object({
    title: z.string().trim().min(3).max(200).optional(),
    status: caseStatusSchema.optional(),
    notes: z.string().max(4000).optional(),
  })
  .strict()
  .refine(
    (data) => data.title !== undefined || data.status !== undefined || data.notes !== undefined,
    'At least one of title, status, or notes must be provided.'
  );

export const createPinSchema = z
  .object({
    item_type: casePinItemTypeSchema,
    item_id: uuidSchema,
    label: z.string().trim().min(1).max(200).optional(),
    note: z.string().max(1000).optional(),
  })
  .strict();
