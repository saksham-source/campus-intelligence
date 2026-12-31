import { forbidden } from './errors.js';

export const roles = Object.freeze({
  system_admin: ['users.manage', 'audit.read', 'system.jobs'],
  admissions: ['admissions.read', 'admissions.write', 'admissions.files', 'admissions.ai', 'admissions.jobs'],
  admissions_head: ['admissions.read', 'admissions.write', 'admissions.files', 'admissions.ai', 'admissions.jobs', 'admissions.export'],
  registrar: ['admissions.read', 'admissions.files', 'admissions.approve', 'admissions.export', 'admissions.jobs'],
  accounts: ['accounts.read', 'accounts.write', 'accounts.files', 'accounts.jobs'],
  finance_head: ['accounts.read', 'accounts.files', 'accounts.approve', 'accounts.export', 'accounts.jobs'],
  department_head: [],
  timetable_coordinator: [],
  teacher: [],
  campus_admin: [],
  placement: [],
  applicant: [],
  student: [],
  guardian: []
});

export function allows(ctx, capability, scope) {
  return ctx.grants.some(grant => Object.hasOwn(roles, grant.role) && roles[grant.role].includes(capability)
    && (!scope || ((!grant.campus_id || grant.campus_id === scope.campus_id)
      && (!grant.department_id || grant.department_id === scope.department_id))));
}

export function requirePermission(ctx, capability, { type = 'endpoint', id, scope } = {}) {
  if (!allows(ctx, capability, scope)) throw forbidden(type, id);
}

export function capabilities(ctx) {
  return [...new Set(ctx.grants.flatMap(grant => Object.hasOwn(roles, grant.role) ? roles[grant.role] : []))].sort();
}

// The same grant must match the capability, campus and department of a result.
export function permissionScopes(ctx, capability) {
  return JSON.stringify(ctx.grants
    .filter(grant => Object.hasOwn(roles, grant.role) && roles[grant.role].includes(capability))
    .map(({ campus_id, department_id }) => ({ campus_id, department_id })));
}

export const scopeSQL = (alias, index) => `EXISTS (
  SELECT FROM jsonb_to_recordset($${index}::jsonb) AS g(campus_id uuid, department_id uuid)
  WHERE (g.campus_id IS NULL OR g.campus_id=${alias}.campus_id)
    AND (g.department_id IS NULL OR g.department_id=${alias}.department_id)
)`;
