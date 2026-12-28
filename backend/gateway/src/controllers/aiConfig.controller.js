import { z } from 'zod';
import {
  getWorkspaceAiConfig,
  resetWorkspaceAiConfig,
  testWorkspaceAiConfig,
  updateWorkspaceAiConfig,
} from '../services/aiConfig.service.js';

const modelFieldSchema = z
  .string()
  .trim()
  .max(120)
  .refine(
    (v) => v === '' || (!v.includes('..') && /^[a-zA-Z0-9._:/-]+$/.test(v)),
    'Model name may only contain letters, numbers, and . _ : / - characters.'
  );

const optionalKeySchema = z.string().max(512).optional().nullable();

export const updateAiConfigSchema = z.object({
  mode: z.enum(['platform_default', 'custom']).optional(),
  llm_provider: z.enum(['auto', 'gemini', 'groq']).optional(),
  gemini_model: modelFieldSchema.optional().nullable(),
  groq_model: modelFieldSchema.optional().nullable(),
  embedding_model: modelFieldSchema.optional().nullable(),
  gemini_api_key: optionalKeySchema,
  groq_api_key: optionalKeySchema,
  embedding_api_key: optionalKeySchema,
  clear_gemini_key: z.boolean().optional(),
  clear_groq_key: z.boolean().optional(),
  clear_embedding_key: z.boolean().optional(),
});

export const testAiConfigSchema = z.object({
  provider: z.enum(['auto', 'gemini', 'groq', 'embedding']).default('auto'),
  api_key: optionalKeySchema,
  model: modelFieldSchema.optional().nullable(),
  gemini_api_key: optionalKeySchema,
  gemini_model: modelFieldSchema.optional().nullable(),
  groq_api_key: optionalKeySchema,
  groq_model: modelFieldSchema.optional().nullable(),
  embedding_api_key: optionalKeySchema,
  embedding_model: modelFieldSchema.optional().nullable(),
});

/**
 * GET /api/v1/settings/ai-config
 */
export async function getAiConfigHandler(req, res, next) {
  try {
    const config = await getWorkspaceAiConfig(req.auth.workspaceId);
    return res.status(200).json(config);
  } catch (err) {
    return next(err);
  }
}

/**
 * PUT /api/v1/settings/ai-config
 */
export async function updateAiConfigHandler(req, res, next) {
  try {
    const updated = await updateWorkspaceAiConfig(req.auth.workspaceId, req.body ?? {}, {
      updatedBy: req.auth.userId ?? null,
    });
    return res.status(200).json(updated);
  } catch (err) {
    return next(err);
  }
}

/**
 * DELETE /api/v1/settings/ai-config
 */
export async function resetAiConfigHandler(req, res, next) {
  try {
    const reset = await resetWorkspaceAiConfig(req.auth.workspaceId);
    return res.status(200).json(reset);
  } catch (err) {
    return next(err);
  }
}

/**
 * POST /api/v1/settings/ai-config/test
 */
export async function testAiConfigHandler(req, res, next) {
  try {
    const result = await testWorkspaceAiConfig(req.auth.workspaceId, req.body ?? {});
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}
