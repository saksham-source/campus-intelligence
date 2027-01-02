import { forbidden, missing } from './errors.js';

const admissions = [
  'admissions.read', 'admissions.write', 'admissions.files', 'admissions.ai', 'admissions.jobs',
  'enquiries.manage', 'applications.manage', 'documents.review', 'documents.decide', 'offers.recommend',
  'admissions.guardian_contact'
];

const services = ['bookings.request', 'service_requests.create'];

export const roles = Object.freeze(Object.fromEntries(Object.entries({
  system_admin: ['users.manage', 'audit.read', 'system.jobs', 'masters.manage', 'rules.propose', 'settings.apply', 'structure.read'],
  admissions: [...admissions, 'structure.read', ...services],
  admissions_head: [...admissions, 'structure.read', 'admissions.export', 'reports.admissions.aggregate', ...services],
  registrar: ['overview.read', 'structure.read', 'admissions.read', 'admissions.files', 'admissions.approve', 'admissions.export',
    'admissions.jobs', 'admissions.history', 'admissions.guardian_contact', 'applications.review', 'applications.reject',
    'retention.read', 'retention.manage', 'rules.approve', 'offers.decide', 'documents.review',
    'timetable.check', 'timetable.approve', 'timetable.publish', 'policies.approve', 'workload.summary',
    'schedule_notices.send', 'schedule_notices.approve_large', 'schedule_guardians.verify', 'timetable.jobs',
    'reports.admissions.aggregate', 'reports.student_campuses', 'reports.collection.aggregate', 'reports.collection.history', ...services],
  accounts: ['structure.read', 'accounts.read', 'accounts.write', 'accounts.files', 'accounts.jobs',
    'accounts.guardian_contact', 'accounts.history', 'admissions.finance_review', 'fee_plans.manage', 'bank_statements.import', 'payments.candidates',
    'payments.allocate', 'payment_adjustments.request', 'reports.collection.aggregate', 'accounting_journal.export', 'legacy_exchange.import', ...services],
  finance_head: ['structure.read', 'accounts.read', 'accounts.files', 'accounts.approve', 'accounts.export',
    'accounts.jobs', 'accounts.history', 'admissions.finance_review', 'payments.candidates', 'payment_adjustments.decide', 'reports.collection.aggregate', 'accounting_journal.export', ...services],
  timetable_coordinator: ['structure.read', 'timetable.draft', 'timetable.check', 'timetable.repair',
    'timetable.compare', 'timetable.submit', 'schedule_notices.send', 'timetable.jobs', ...services],
  department_head: ['overview.read', 'structure.read', 'assignments.manage', 'workload.approve', 'workload.shared_totals', ...services],
  teacher: ['structure.read', 'timetable.teacher.read', 'availability.own.manage', 'timetable_changes.own.request', ...services],
  campus_admin: ['structure.read', 'bookings.approve', 'service_requests.assign', ...services],
  placement: ['structure.read', 'openings.create', 'placement_students.read', 'shortlists.propose', ...services],
  applicant: ['applications.own.create', 'applications.own.read', 'applications.own.edit', 'applications.own.upload', 'applications.own.accept', 'applications.own.withdraw', 'gateway.applicant.start'],
  student: ['applications.own.read', 'applications.own.upload', 'fees.own.read', 'consent.own.manage',
    'timetable.student.read', 'gateway.own.start', ...services],
  guardian: ['notices.linked.read', 'notices.linked.reply', 'fees.linked.read', 'consent.linked.manage', 'gateway.linked.start']
}).map(([role, permissions]) => [role, Object.freeze(permissions)])));

const organizationActions = new Set(['users.manage', 'audit.read', 'system.jobs', 'masters.manage', 'rules.propose', 'rules.approve', 'settings.apply',
  'schedule_guardians.verify']);

// These facts come from the authenticated session and the owning module's current database state.
const mobile = ctx => Boolean(ctx.actorId && ctx.verifiedMobileUserId === ctx.actorId);
const ownApplication = (ctx, row) => mobile(ctx) && row.owner_id === ctx.actorId;
const enrolledStudent = (ctx, row) => Boolean(ctx.actorId && row.student_user_id === ctx.actorId && row.enrollment_active === true);
const ownTeacher = (ctx, row) => Boolean(ctx.actorId && row.teacher_user_id === ctx.actorId);
const linkedChild = (ctx, row) => Boolean(ctx.actorId && row.guardian_user_id === ctx.actorId
  && row.guardian_link_verified === true && row.guardian_link_active === true);
const permittedTopic = (ctx, row) => linkedChild(ctx, row) && row.topic_allowed === true;
const placementConsent = (_, row) => row.placement_consent_current === true;
const independentDecision = (ctx, row) => Boolean(ctx.actorId && row.approver_id === ctx.actorId
  && row.requester_id && row.requester_id !== ctx.actorId);

const conditions = new Map(Object.entries({
  'applications.own.create': mobile,
  'applications.own.read': ownApplication,
  'applications.own.edit': ownApplication,
  'applications.own.upload': ownApplication,
  'applications.own.accept': ownApplication,
  'applications.own.withdraw': ownApplication,
  'fees.own.read': enrolledStudent,
  'consent.own.manage': enrolledStudent,
  'gateway.applicant.start': ownApplication,
  'gateway.own.start': enrolledStudent,
  'timetable.student.read': (ctx, row) => enrolledStudent(ctx, row) && row.status === 'published',
  'timetable.teacher.read': (ctx, row) => ownTeacher(ctx, row) && row.status === 'published',
  'availability.own.manage': ownTeacher,
  'timetable_changes.own.request': ownTeacher,
  'notices.linked.read': permittedTopic,
  'notices.linked.reply': permittedTopic,
  'fees.linked.read': permittedTopic,
  'gateway.linked.start': permittedTopic,
  'consent.linked.manage': (ctx, row) => linkedChild(ctx, row) && row.can_manage_consent === true,
  'placement_students.read': placementConsent,
  'shortlists.propose': (ctx, row) => placementConsent(ctx, row) && Boolean(row.opening_id
    && row.application_opening_id === row.opening_id && row.application_status === 'submitted'),
  'offers.decide': independentDecision,
  'payment_adjustments.decide': independentDecision,
  'timetable.approve': independentDecision,
  'timetable.publish': (_, row) => row.status === 'approved',
  'policies.approve': independentDecision,
  'settings.apply': (_, row) => row.status === 'approved'
}));

function grantsFor(ctx, capability) {
  return ctx.grants.filter(grant => Object.hasOwn(roles, grant.role) && roles[grant.role].includes(capability));
}

export function hasStaffCampusAccess(ctx, campusId) {
  return grantsFor(ctx, 'structure.read').some(grant => !grant.campus_id || grant.campus_id === campusId);
}

export function allows(ctx, capability, scope) {
  const grants = grantsFor(ctx, capability);
  const organizationAction = organizationActions.has(capability);
  const condition = conditions.get(capability);
  if (!scope) return organizationAction && !condition && grants.some(g => !g.campus_id && !g.department_id);
  if (!ctx.organizationId || scope.organization_id !== ctx.organizationId || (!organizationAction && !scope.campus_id)) return false;
  return grants.some(grant => (!grant.campus_id || grant.campus_id === scope.campus_id)
    && (!grant.department_id || grant.department_id === scope.department_id))
    && (!condition || condition(ctx, scope));
}

export function requirePermission(ctx, capability, { type = 'endpoint', id, scope } = {}) {
  if (!allows(ctx, capability, scope)) throw forbidden(type, id);
}

export function requireResourcePermission(ctx, capability, { type, id, scope }) {
  if (!grantsFor(ctx, capability).length) throw forbidden(type, id);
  if (!allows(ctx, capability, scope)) throw missing(type, id);
}

export function requireIndependentApprover(ctx, request, type = 'approval') {
  if (request.requester_id === ctx.actorId) throw forbidden(type, request.id, 'SELF_APPROVAL');
  if (!independentDecision(ctx, request)) throw forbidden(type, request.id, 'NAMED_APPROVER_REQUIRED');
}

export function approverRoles(capability) {
  return Object.keys(roles).filter(role => roles[role].includes(capability));
}

export function capabilities(ctx) {
  return [...new Set(ctx.grants.flatMap(grant => Object.hasOwn(roles, grant.role) ? roles[grant.role] : []))].sort();
}

// Conditional capabilities need resource facts and cannot authorize a list using grant scope alone.
export function permissionScopes(ctx, capability) {
  const grants = conditions.has(capability) ? [] : grantsFor(ctx, capability);
  return JSON.stringify(grants.map(({ campus_id, department_id }) => ({ campus_id, department_id })));
}

export function requirePermissionScopes(ctx, capability, type) {
  const scopes = permissionScopes(ctx, capability);
  if (scopes === '[]') throw forbidden(type);
  return scopes;
}

export const scopeSQL = (alias, index) => `EXISTS (
  SELECT FROM jsonb_to_recordset($${index}::jsonb) AS g(campus_id uuid, department_id uuid)
  WHERE (g.campus_id IS NULL OR g.campus_id=${alias}.campus_id)
    AND (g.department_id IS NULL OR g.department_id=${alias}.department_id)
)`;
