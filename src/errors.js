import { z } from 'zod';

export class Problem extends Error {
  constructor(status, code, message, { fields = {}, denial, retryAfter } = {}) {
    super(message);
    Object.assign(this, { status, code, fields, denial, retryAfter });
  }
}

export const forbidden = (object_type, object_id, code = 'FORBIDDEN') => new Problem(
  403, code, 'You do not have permission for this action.', { denial: { object_type, object_id } }
);
export const missing = (object_type, object_id) => new Problem(
  404, 'NOT_FOUND', 'This item could not be found.', { denial: { object_type, object_id } }
);
export const unauthenticated = () => new Problem(401, 'SESSION_REQUIRED', 'Sign in to continue.');
export const uuid = z.uuid().transform(value => value.toLowerCase());
export const label = z.string().trim().min(2).max(120).regex(/^[^\p{Cc}]+$/u);
export const reason = z.string().trim().min(5).max(500).regex(/^[^\p{Cc}]+$/u);
export const password = z.string().min(12).max(128);
export const email = z.email().max(254).transform(value => value.toLowerCase());
export const tenantSlug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
export const page = z.strictObject({
  limit: z.string().regex(/^(?:[1-9]|[1-9][0-9]|100)$/).transform(Number).optional(),
  cursor: uuid.optional()
});

export function parse(schema, input) {
  const result = schema.safeParse(input);
  if (!result.success) {
    const fields = Object.fromEntries(result.error.issues.flatMap(issue =>
      (issue.code === 'unrecognized_keys' ? issue.keys : [issue.path.join('.') || 'body'])
        .map(field => [field, issue.code])
    ));
    throw new Problem(400, 'INVALID_REQUEST', 'Check the submitted fields.', { fields });
  }
  return result.data;
}

export function wantedVersion(req) {
  const value = req.get('If-Match');
  if (!value) throw new Problem(428, 'VERSION_REQUIRED', 'Send the current version in If-Match.');
  const match = /^"(\d{1,10})"$/.exec(value);
  if (!match || Number(match[1]) < 1 || Number(match[1]) >= 2147483647) {
    throw new Problem(400, 'INVALID_VERSION', 'If-Match must contain a quoted version number.');
  }
  return Number(match[1]);
}

export function checkVersion(expected, row) {
  if (row.version !== expected) throw new Problem(409, 'VERSION_CHANGED', 'This item changed. Refresh and try again.', {
    fields: { version: row.version }
  });
}

export function paginate(rows, limit) {
  const items = rows.slice(0, limit);
  return { items, next_cursor: rows.length > limit ? items.at(-1).id : null };
}
