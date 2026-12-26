import { queryWithTimeout, withTransaction } from '../config/db.js';
import { AppError } from '../middleware/errorHandler.js';

const DB_TIMEOUT_MS = 2500;

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.trunc(num), min), max);
}

/**
 * List cases for a workspace, optionally filtered by status.
 */
export async function listCases({ workspaceId, status = null, limit = 50, offset = 0 }) {
  const boundedLimit = clampInt(limit, 50, 1, 100);
  const boundedOffset = clampInt(offset, 0, 0, 10000);

  const params = [workspaceId];
  let statusFilter = '';
  if (status) {
    params.push(status);
    statusFilter = `AND c.status = $${params.length}`;
  }
  params.push(boundedLimit, boundedOffset);

  const res = await queryWithTimeout(
    `SELECT c.id, c.workspace_id, c.title, c.status, c.notes, c.created_at, c.updated_at,
            (SELECT COUNT(*)::int FROM case_pins cp WHERE cp.case_id = c.id) AS pin_count,
            (SELECT COUNT(*)::int FROM case_messages cm WHERE cm.case_id = c.id) AS message_count
     FROM cases c
     WHERE c.workspace_id = $1 ${statusFilter}
     ORDER BY c.updated_at DESC, c.created_at DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
    DB_TIMEOUT_MS
  );

  return res.rows;
}

/**
 * Create a new investigation case inside the authenticated workspace.
 */
export async function createCase({ workspaceId, title, notes = null }) {
  const res = await queryWithTimeout(
    `INSERT INTO cases (workspace_id, title, status, notes)
     VALUES ($1, $2, 'OPEN', $3)
     RETURNING id, workspace_id, title, status, notes, created_at, updated_at`,
    [workspaceId, title, notes ?? null],
    DB_TIMEOUT_MS
  );
  return res.rows[0];
}

/**
 * Fetch a case with all pinned items and chronological message/carry-forward history.
 */
export async function getCaseById({ workspaceId, caseId }) {
  return withTransaction(async (client) => {
    const caseRes = await client.query(
      `SELECT id, workspace_id, title, status, notes, created_at, updated_at
       FROM cases
       WHERE id = $1 AND workspace_id = $2`,
      [caseId, workspaceId]
    );
    if (caseRes.rows.length === 0) return null;

    const pinsRes = await client.query(
      `SELECT id, case_id, item_type, item_id, label, note, created_at
       FROM case_pins
       WHERE case_id = $1
       ORDER BY created_at ASC, id ASC`,
      [caseId]
    );

    const messagesRes = await client.query(
      `SELECT id, case_id, role, content, trace_id, resolved_entities_json, created_at
       FROM case_messages
       WHERE case_id = $1
       ORDER BY created_at ASC, id ASC`,
      [caseId]
    );

    return {
      ...caseRes.rows[0],
      pins: pinsRes.rows,
      messages: messagesRes.rows,
    };
  }, DB_TIMEOUT_MS);
}

/**
 * Fetch recent case messages for multi-turn carry-forward context.
 */
export async function getCaseMessages({ workspaceId, caseId, limit = 20 }) {
  const boundedLimit = clampInt(limit, 20, 1, 100);
  const res = await queryWithTimeout(
    `SELECT cm.id, cm.case_id, cm.role, cm.content, cm.trace_id,
            cm.resolved_entities_json, cm.created_at
     FROM case_messages cm
     INNER JOIN cases c ON c.id = cm.case_id
     WHERE cm.case_id = $1 AND c.workspace_id = $2
     ORDER BY cm.created_at DESC, cm.id DESC
     LIMIT $3`,
    [caseId, workspaceId, boundedLimit],
    DB_TIMEOUT_MS
  );
  return res.rows.reverse();
}

/**
 * Update title, status, and/or notes on an existing workspace case.
 */
export async function updateCase({ workspaceId, caseId, title, status, notes }) {
  const sets = ['updated_at = NOW()'];
  const params = [caseId, workspaceId];

  if (title !== undefined) {
    params.push(title);
    sets.push(`title = $${params.length}`);
  }
  if (status !== undefined) {
    params.push(status);
    sets.push(`status = $${params.length}`);
  }
  if (notes !== undefined) {
    params.push(notes);
    sets.push(`notes = $${params.length}`);
  }

  const res = await queryWithTimeout(
    `UPDATE cases
     SET ${sets.join(', ')}
     WHERE id = $1 AND workspace_id = $2
     RETURNING id, workspace_id, title, status, notes, created_at, updated_at`,
    params,
    DB_TIMEOUT_MS
  );

  return res.rows[0] ?? null;
}

/**
 * Pin a chunk or graph edge to a case after verifying workspace & scope isolation.
 */
export async function addCasePin({
  workspaceId,
  allowedScopes,
  caseId,
  itemType,
  itemId,
  label = null,
  note = null,
}) {
  return withTransaction(async (client) => {
    const caseRes = await client.query(
      `SELECT id FROM cases WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [caseId, workspaceId]
    );
    if (caseRes.rows.length === 0) {
      throw new AppError(404, 'CASE_NOT_FOUND', 'Case not found in workspace.');
    }

    if (itemType === 'chunk') {
      const chunkRes = await client.query(
        `SELECT c.id
         FROM chunks c
         INNER JOIN documents d ON d.id = c.document_id AND d.workspace_id = $1
         WHERE c.id = $2
           AND c.workspace_id = $1
           AND d.access_scope = ANY($3::text[])`,
        [workspaceId, itemId, allowedScopes]
      );
      if (chunkRes.rows.length === 0) {
        throw new AppError(404, 'CHUNK_NOT_FOUND', 'Chunk not found or not accessible in workspace.');
      }
    } else if (itemType === 'edge') {
      const edgeRes = await client.query(
        `SELECT id FROM edges WHERE id = $1 AND workspace_id = $2`,
        [itemId, workspaceId]
      );
      if (edgeRes.rows.length === 0) {
        throw new AppError(404, 'EDGE_NOT_FOUND', 'Edge not found in workspace.');
      }
    }

    const insertRes = await client.query(
      `INSERT INTO case_pins (case_id, item_type, item_id, label, note)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, case_id, item_type, item_id, label, note, created_at`,
      [caseId, itemType, itemId, label ?? null, note ?? null]
    );

    await client.query(`UPDATE cases SET updated_at = NOW() WHERE id = $1`, [caseId]);

    return insertRes.rows[0];
  }, DB_TIMEOUT_MS);
}

function toIsoString(value) {
  if (!value) return 'N/A';
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

/**
 * Deterministically render a case board investigation as a Markdown RCA report.
 */
export function buildCaseMarkdown(caseRecord) {
  const lines = [];
  lines.push(`# RCA Report: ${caseRecord.title}`);
  lines.push('');
  lines.push(`- **Case ID:** \`${caseRecord.id}\``);
  lines.push(`- **Workspace ID:** \`${caseRecord.workspace_id}\``);
  lines.push(`- **Status:** \`${caseRecord.status}\``);
  lines.push(`- **Created:** ${toIsoString(caseRecord.created_at)}`);
  lines.push(`- **Updated:** ${toIsoString(caseRecord.updated_at)}`);
  lines.push('');

  lines.push('## Investigation Notes');
  lines.push('');
  if (caseRecord.notes && caseRecord.notes.trim().length > 0) {
    lines.push(caseRecord.notes.trim());
  } else {
    lines.push('_No investigation notes recorded._');
  }
  lines.push('');

  lines.push('## Pinned Evidence & Citations');
  lines.push('');
  const pins = Array.isArray(caseRecord.pins) ? caseRecord.pins : [];
  if (pins.length === 0) {
    lines.push('_No pinned chunks or edges._');
  } else {
    for (const pin of pins) {
      const label = pin.label ? ` — ${pin.label}` : '';
      lines.push(`- **[${pin.item_type}]** \`${pin.item_id}\`${label} _(pinned ${toIsoString(pin.created_at)})_`);
      if (pin.note && pin.note.trim().length > 0) {
        lines.push(`  - Note: ${pin.note.trim()}`);
      }
    }
  }
  lines.push('');

  lines.push('## Investigation Timeline');
  lines.push('');
  const messages = Array.isArray(caseRecord.messages) ? caseRecord.messages : [];
  if (messages.length === 0) {
    lines.push('_No messages recorded._');
  } else {
    for (const msg of messages) {
      const roleLabel = msg.role === 'assistant' ? 'Assistant' : 'User';
      const traceSuffix = msg.trace_id ? ` | trace: \`${msg.trace_id}\`` : '';
      lines.push(`### ${roleLabel} (${toIsoString(msg.created_at)}${traceSuffix})`);
      lines.push('');
      lines.push(String(msg.content ?? '').trim());
      if (Array.isArray(msg.resolved_entities_json) && msg.resolved_entities_json.length > 0) {
        const entityList = msg.resolved_entities_json
          .map((e) => (typeof e === 'string' ? e : e?.canonical_name ?? e?.id ?? ''))
          .filter(Boolean)
          .map((name) => `\`${name}\``)
          .join(', ');
        if (entityList) {
          lines.push('');
          lines.push(`_Resolved entities:_ ${entityList}`);
        }
      }
      lines.push('');
    }
  }

  return lines.join('\n').trimEnd() + '\n';
}

/**
 * Fetch a case and render its deterministic Markdown RCA export.
 */
export async function exportCaseMarkdown({ workspaceId, caseId }) {
  const caseRecord = await getCaseById({ workspaceId, caseId });
  if (!caseRecord) return null;
  return {
    caseRecord,
    markdown: buildCaseMarkdown(caseRecord),
  };
}
