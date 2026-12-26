import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../middleware/auth.js';
import {
  hybridSearch,
  traverseGraph,
  getBlastRadius,
} from '../services/retrieval.service.js';
import { uuidSchema, isoDateTimeSchema } from '../validators/ingest.schema.js';

const router = Router();

const jsonRpcRequestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.record(z.string(), z.any()).optional().default({}),
});

const searchVeridexArgsSchema = z.object({
  query: z.string().trim().min(1).max(2000),
  limit: z.coerce.number().int().min(1).max(25).default(10),
});

const traceIncidentArgsSchema = z.object({
  entity_id: uuidSchema,
  as_of: isoDateTimeSchema.optional(),
  max_depth: z.coerce.number().int().min(1).max(3).default(3),
  fan_out: z.coerce.number().int().min(1).max(10).default(10),
});

const checkBlastRadiusArgsSchema = z.object({
  entity_id: uuidSchema,
  as_of: isoDateTimeSchema.optional(),
  max_depth: z.coerce.number().int().min(1).max(3).default(3),
  fan_out: z.coerce.number().int().min(1).max(10).default(10),
});

const MCP_TOOLS = [
  {
    name: 'search_veridex',
    description: 'Run workspace- and scope-isolated hybrid RRF (k=60) search over active Veridex chunks.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Search query text' },
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 10 },
      },
    },
  },
  {
    name: 'trace_incident',
    description: 'Traverse the bi-temporal entity graph forward from an incident or service entity (depth <= 3, fan-out <= 10).',
    inputSchema: {
      type: 'object',
      required: ['entity_id'],
      properties: {
        entity_id: { type: 'string', format: 'uuid' },
        as_of: { type: 'string', format: 'date-time' },
        max_depth: { type: 'integer', minimum: 1, maximum: 3, default: 3 },
        fan_out: { type: 'integer', minimum: 1, maximum: 10, default: 10 },
      },
    },
  },
  {
    name: 'check_blast_radius',
    description: 'Compute reverse-dependency blast radius for a target entity (depth <= 3, fan-out <= 10).',
    inputSchema: {
      type: 'object',
      required: ['entity_id'],
      properties: {
        entity_id: { type: 'string', format: 'uuid' },
        as_of: { type: 'string', format: 'date-time' },
        max_depth: { type: 'integer', minimum: 1, maximum: 3, default: 3 },
        fan_out: { type: 'integer', minimum: 1, maximum: 10, default: 10 },
      },
    },
  },
];

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function rpcError(id, code, message, data = undefined) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error };
}

/**
 * POST /mcp
 * JSON-RPC 2.0 bridge exposing search_veridex, trace_incident, and check_blast_radius
 * behind SHA-256 auth, workspace isolation, and access_scope filtering.
 */
router.post('/', authenticate, async (req, res, next) => {
  const parsed = jsonRpcRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res
      .status(400)
      .json(rpcError(req.body?.id ?? null, -32600, 'Invalid JSON-RPC 2.0 request.'));
  }

  const { id = null, method, params } = parsed.data;

  try {
    if (method === 'initialize') {
      return res.status(200).json(
        rpcResult(id, {
          protocolVersion: '2024-11-05',
          serverInfo: { name: 'veridex-gateway', version: '1.0.0' },
          capabilities: { tools: {} },
        })
      );
    }

    if (method === 'tools/list') {
      return res.status(200).json(rpcResult(id, { tools: MCP_TOOLS }));
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments ?? {};

      if (toolName === 'search_veridex') {
        const argCheck = searchVeridexArgsSchema.safeParse(toolArgs);
        if (!argCheck.success) {
          return res.status(200).json(rpcError(id, -32602, 'Invalid arguments for search_veridex.'));
        }
        const results = await hybridSearch({
          workspaceId: req.auth.workspaceId,
          queryText: argCheck.data.query,
          allowedScopes: req.auth.allowedScopes,
          limit: argCheck.data.limit,
        });
        return res.status(200).json(
          rpcResult(id, {
            content: [{ type: 'text', text: JSON.stringify({ results }) }],
          })
        );
      }

      if (toolName === 'trace_incident') {
        const argCheck = traceIncidentArgsSchema.safeParse(toolArgs);
        if (!argCheck.success) {
          return res.status(200).json(rpcError(id, -32602, 'Invalid arguments for trace_incident.'));
        }
        const paths = await traverseGraph({
          workspaceId: req.auth.workspaceId,
          startEntityId: argCheck.data.entity_id,
          asOf: argCheck.data.as_of ?? null,
          maxDepth: argCheck.data.max_depth,
          fanOut: argCheck.data.fan_out,
        });
        return res.status(200).json(
          rpcResult(id, {
            content: [{ type: 'text', text: JSON.stringify({ paths }) }],
          })
        );
      }

      if (toolName === 'check_blast_radius') {
        const argCheck = checkBlastRadiusArgsSchema.safeParse(toolArgs);
        if (!argCheck.success) {
          return res.status(200).json(rpcError(id, -32602, 'Invalid arguments for check_blast_radius.'));
        }
        const impacted = await getBlastRadius({
          workspaceId: req.auth.workspaceId,
          targetEntityId: argCheck.data.entity_id,
          asOf: argCheck.data.as_of ?? null,
          maxDepth: argCheck.data.max_depth,
          fanOut: argCheck.data.fan_out,
        });
        return res.status(200).json(
          rpcResult(id, {
            content: [{ type: 'text', text: JSON.stringify({ impacted }) }],
          })
        );
      }

      return res.status(200).json(rpcError(id, -32601, `Unknown tool: ${String(toolName)}`));
    }

    return res.status(200).json(rpcError(id, -32601, `Method not found: ${method}`));
  } catch (err) {
    return next(err);
  }
});

export default router;
