import { z } from 'zod';

export const accessScopeSchema = z.enum(['public', 'internal', 'restricted']);

export const isoDateTimeSchema = z
  .string()
  .datetime({ offset: true, message: 'Must be a valid ISO-8601 timestamp with timezone offset or Z.' });

export const uuidSchema = z.string().uuid('Must be a valid UUID.');

export const ingestMultipartFieldsSchema = z.object({
  workspace_id: uuidSchema.optional(),
  source_uri: z.string().trim().min(1).max(500).optional(),
  title: z.string().trim().min(1).max(250).optional(),
  access_scope: accessScopeSchema.default('internal'),
  event_timestamp: isoDateTimeSchema.optional(),
  metadata: z.string().max(16000).optional(),
});

export const ingestPasteSchema = z
  .object({
    workspace_id: uuidSchema.optional(),
    source_uri: z.string().trim().min(1).max(500).optional(),
    title: z.string().trim().min(1).max(250).optional(),
    content: z.string().min(1, 'content must not be empty.').max(10 * 1024 * 1024),
    content_type: z
      .enum(['text/markdown', 'text/plain', 'application/json'])
      .default('text/markdown'),
    access_scope: accessScopeSchema.default('internal'),
    event_timestamp: isoDateTimeSchema.optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const ingestWebhookSchema = z
  .object({
    workspace_id: uuidSchema.optional(),
    source: z.string().trim().min(1).max(120),
    event_id: z.string().trim().min(1).max(200).optional(),
    source_uri: z.string().trim().min(1).max(500).optional(),
    title: z.string().trim().min(1).max(250).optional(),
    payload: z.string().max(10 * 1024 * 1024),
    access_scope: accessScopeSchema.default('internal'),
    event_timestamp: isoDateTimeSchema.optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const jobIdParamSchema = z.object({
  jobId: uuidSchema,
});

export const docIdParamSchema = z.object({
  docId: uuidSchema,
});

export const listDocumentsQuerySchema = z.object({
  workspace_id: uuidSchema.optional(),
  status: z
    .enum(['PENDING', 'PROCESSING', 'READY', 'FAILED', 'DEAD_LETTER', 'DELETED'])
    .optional(),
  access_scope: accessScopeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
