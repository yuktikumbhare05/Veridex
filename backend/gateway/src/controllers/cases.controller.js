import { AppError } from '../middleware/errorHandler.js';
import {
  listCases as fetchCases,
  createCase as insertCase,
  getCaseById,
  updateCase,
  addCasePin,
  exportCaseMarkdown as renderCaseMarkdown,
} from '../services/cases.service.js';

/**
 * GET /api/v1/cases
 */
export async function listCases(req, res, next) {
  try {
    const cases = await fetchCases({
      workspaceId: req.auth.workspaceId,
      status: req.query.status ?? null,
      limit: req.query.limit,
      offset: req.query.offset,
    });

    return res.status(200).json({ cases });
  } catch (err) {
    return next(err);
  }
}

/**
 * POST /api/v1/cases
 */
export async function createCase(req, res, next) {
  try {
    const created = await insertCase({
      workspaceId: req.auth.workspaceId,
      title: req.body.title,
      notes: req.body.notes ?? null,
    });

    return res.status(201).json({ case: created });
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /api/v1/cases/:caseId
 */
export async function getCase(req, res, next) {
  try {
    const found = await getCaseById({
      workspaceId: req.auth.workspaceId,
      caseId: req.params.caseId,
    });
    if (!found) {
      return next(new AppError(404, 'CASE_NOT_FOUND', 'Case not found in workspace.'));
    }

    return res.status(200).json({ case: found });
  } catch (err) {
    return next(err);
  }
}

/**
 * PATCH /api/v1/cases/:caseId
 */
export async function patchCase(req, res, next) {
  try {
    const updated = await updateCase({
      workspaceId: req.auth.workspaceId,
      caseId: req.params.caseId,
      title: req.body.title,
      status: req.body.status,
      notes: req.body.notes,
    });
    if (!updated) {
      return next(new AppError(404, 'CASE_NOT_FOUND', 'Case not found in workspace.'));
    }

    return res.status(200).json({ case: updated });
  } catch (err) {
    return next(err);
  }
}

/**
 * POST /api/v1/cases/:caseId/pins
 */
export async function addPin(req, res, next) {
  try {
    const pin = await addCasePin({
      workspaceId: req.auth.workspaceId,
      allowedScopes: req.auth.allowedScopes,
      caseId: req.params.caseId,
      itemType: req.body.item_type,
      itemId: req.body.item_id,
      label: req.body.label ?? null,
      note: req.body.note ?? null,
    });

    return res.status(201).json({ pin });
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /api/v1/cases/:caseId/export
 * Returns deterministic Markdown RCA export.
 */
export async function exportCaseMarkdown(req, res, next) {
  try {
    const result = await renderCaseMarkdown({
      workspaceId: req.auth.workspaceId,
      caseId: req.params.caseId,
    });
    if (!result) {
      return next(new AppError(404, 'CASE_NOT_FOUND', 'Case not found in workspace.'));
    }

    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="case-${req.params.caseId}.md"`);
    return res.status(200).send(result.markdown);
  } catch (err) {
    return next(err);
  }
}
