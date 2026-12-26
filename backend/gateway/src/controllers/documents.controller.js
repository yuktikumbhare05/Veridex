import { AppError } from '../middleware/errorHandler.js';
import { assertScopeAllowed } from '../middleware/auth.js';
import { listDocuments, softDeleteDocument } from '../services/documents.service.js';

/**
 * GET /api/v1/documents
 */
export async function getDocuments(req, res, next) {
  try {
    let scopes = req.auth.allowedScopes;
    if (req.query.access_scope) {
      assertScopeAllowed(req, req.query.access_scope);
      scopes = [req.query.access_scope];
    }

    const docs = await listDocuments({
      workspaceId: req.auth.workspaceId,
      allowedScopes: scopes,
      status: req.query.status ?? null,
      limit: req.query.limit,
      offset: req.query.offset,
    });

    return res.status(200).json({ documents: docs });
  } catch (err) {
    return next(err);
  }
}

/**
 * DELETE /api/v1/documents/:docId (soft-delete tombstone: chunks.is_active = FALSE)
 */
export async function deleteDocument(req, res, next) {
  try {
    const deleted = await softDeleteDocument({
      workspaceId: req.auth.workspaceId,
      documentId: req.params.docId,
    });
    if (!deleted) {
      return next(new AppError(404, 'DOCUMENT_NOT_FOUND', 'Active document not found in workspace.'));
    }
    return res.status(200).json(deleted);
  } catch (err) {
    return next(err);
  }
}
