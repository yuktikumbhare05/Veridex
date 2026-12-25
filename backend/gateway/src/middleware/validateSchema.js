import { ZodError } from 'zod';

function formatIssues(error) {
  return error.issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message,
  }));
}

/**
 * Validates req.body, req.query, and/or req.params against Zod schemas.
 * Returns HTTP 422 with structured field errors on failure (zero leaks).
 */
export function validateSchema(schemas = {}) {
  return function schemaValidator(req, res, next) {
    try {
      if (schemas.params) {
        req.params = schemas.params.parse(req.params);
      }
      if (schemas.query) {
        req.query = schemas.query.parse(req.query);
      }
      if (schemas.body) {
        req.body = schemas.body.parse(req.body);
      }
      return next();
    } catch (err) {
      if (err instanceof ZodError) {
        return res.status(422).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Request validation failed.',
            request_id: req.requestId ?? null,
            details: formatIssues(err),
          },
        });
      }
      return next(err);
    }
  };
}
