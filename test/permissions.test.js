import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allows, permissionScopes, requireIndependentApprover, requireResourcePermission, roles } from '../src/permissions.js';

const campus = { organization_id: 'institute', campus_id: 'main', department_id: 'computing' };
const department = { campus_id: 'main', department_id: 'computing' };
const actor = (role, grant = {}, attributes = {}) => ({
  organizationId: campus.organization_id,
  actorId: 'signed-in-user',
  grants: [{ role, ...grant }],
  ...attributes
});

test('staff roles have distinct duties for every office and workflow', () => {
  for (const [role, permissions] of Object.entries({
    admissions: ['enquiries.manage', 'applications.manage', 'documents.decide', 'offers.recommend'],
    registrar: ['applications.review', 'documents.review', 'admissions.history', 'reports.admissions.aggregate', 'reports.collection.aggregate'],
    accounts: ['fee_plans.manage', 'bank_statements.import', 'payments.candidates', 'payments.allocate', 'payment_adjustments.request'],
    finance_head: ['payments.candidates', 'reports.collection.aggregate'],
    timetable_coordinator: ['timetable.draft', 'timetable.check', 'timetable.repair', 'timetable.compare', 'timetable.submit'],
    department_head: ['assignments.manage', 'workload.approve', 'workload.shared_totals'],
    campus_admin: ['bookings.approve', 'service_requests.assign'],
    placement: ['openings.create']
  })) {
    for (const permission of permissions) assert.ok(allows(actor(role, department), permission, campus), role + ': ' + permission);
  }

  const only = (permission, ...expected) => {
    assert.deepEqual(Object.keys(roles).filter(role => roles[role].includes(permission)).sort(), expected.sort());
  };
  only('offers.decide', 'registrar');
  only('documents.decide', 'admissions', 'admissions_head');
  only('timetable.approve', 'registrar');
  only('timetable.publish', 'registrar');
  only('policies.approve', 'registrar');
  only('bank_statements.import', 'accounts');
  only('payments.allocate', 'accounts');
  only('payment_adjustments.decide', 'finance_head');
  only('admissions.files', 'admissions', 'admissions_head', 'registrar');
  only('accounts.files', 'accounts', 'finance_head');
  only('admissions.guardian_contact', 'admissions', 'admissions_head', 'registrar');
  only('accounts.guardian_contact', 'accounts');

  const admin = actor('system_admin');
  assert.ok(allows(admin, 'users.manage'));
  assert.ok(allows(admin, 'audit.read'));
  assert.ok(allows(admin, 'masters.manage'));
  assert.ok(allows(admin, 'settings.apply', { organization_id: 'institute', status: 'approved' }));
  assert.equal(allows(admin, 'settings.apply', { organization_id: 'institute', status: 'draft' }), false);
  assert.equal(allows(admin, 'admissions.files', campus), false);
  assert.equal(allows(admin, 'accounts.read', campus), false);
  assert.equal(allows(admin, 'unknown', campus), false);
});

test('one active grant must match the tenant, campus, department and action', () => {
  const ctx = actor('department_head', department);
  ctx.grants.push({ role: 'teacher', campus_id: 'east', department_id: 'accounts' });
  assert.ok(allows(ctx, 'assignments.manage', campus));
  assert.ok(allows(ctx, 'workload.shared_totals', campus));
  for (const scope of [undefined, { ...campus, organization_id: 'other' }, { ...campus, campus_id: null },
    { ...campus, department_id: 'accounts' }, { ...campus, campus_id: 'east', department_id: 'accounts' }]) {
    assert.equal(allows(ctx, 'assignments.manage', scope), false);
  }
  assert.deepEqual(JSON.parse(permissionScopes(ctx, 'assignments.manage')), [department]);
  assert.throws(() => requireResourcePermission(ctx, 'assignments.manage', {
    type: 'assignment', scope: { ...campus, department_id: 'accounts' }
  }), { status: 404 });
});

test('applicant, student and teacher access needs the signed-in owner and the correct record state', () => {
  const applicant = actor('applicant');
  const app = { ...campus, owner_id: applicant.actorId };
  assert.equal(allows(applicant, 'applications.own.read', app), false);
  applicant.verifiedMobileUserId = 'unrelated-user';
  assert.equal(allows(applicant, 'applications.own.create', campus), false);
  applicant.verifiedMobileUserId = applicant.actorId;
  assert.ok(allows(applicant, 'applications.own.create', campus));
  assert.ok(allows(applicant, 'applications.own.read', app));
  assert.ok(allows(applicant, 'applications.own.upload', app));
  assert.equal(allows(applicant, 'applications.own.upload', { ...app, owner_id: 'another-applicant' }), false);
  assert.equal(allows(applicant, 'admissions.read', app), false);
  assert.equal(permissionScopes(applicant, 'applications.own.read'), '[]');

  const student = actor('student');
  const enrollment = { ...campus, student_user_id: student.actorId, enrollment_active: true, status: 'published' };
  for (const permission of ['fees.own.read', 'consent.own.manage', 'timetable.student.read', 'gateway.own.start']) {
    assert.ok(allows(student, permission, enrollment));
    assert.equal(allows(student, permission, { ...enrollment, enrollment_active: false }), false);
    assert.equal(allows(student, permission, { ...enrollment, student_user_id: 'another-student' }), false);
  }
  assert.equal(allows(student, 'timetable.student.read', { ...enrollment, status: 'draft' }), false);
  assert.equal(allows(student, 'payments.allocate', enrollment), false);

  const teacher = actor('teacher', department);
  const lesson = { ...campus, teacher_user_id: teacher.actorId, status: 'published' };
  assert.ok(allows(teacher, 'timetable.teacher.read', lesson));
  assert.ok(allows(teacher, 'availability.own.manage', lesson));
  assert.ok(allows(teacher, 'timetable_changes.own.request', lesson));
  assert.equal(allows(teacher, 'timetable.teacher.read', { ...lesson, status: 'review' }), false);
  assert.equal(allows(teacher, 'timetable.teacher.read', { ...lesson, teacher_user_id: 'another-teacher' }), false);
  assert.equal(allows(teacher, 'timetable.draft', lesson), false);
});

test('guardian and placement access recheck current relationship and consent facts', () => {
  const guardian = actor('guardian');
  const link = { ...campus, guardian_user_id: guardian.actorId, guardian_link_verified: true,
    guardian_link_active: true, topic_allowed: true, can_manage_consent: true };
  for (const permission of ['notices.linked.read', 'notices.linked.reply', 'fees.linked.read', 'gateway.linked.start']) {
    assert.ok(allows(guardian, permission, link));
    assert.equal(allows(guardian, permission, { ...link, topic_allowed: false }), false);
    assert.equal(allows(guardian, permission, { ...link, guardian_link_active: false }), false);
    assert.equal(allows(guardian, permission, { ...link, guardian_link_verified: false }), false);
    assert.equal(allows(guardian, permission, { ...link, guardian_user_id: 'other-guardian' }), false);
  }
  assert.ok(allows(guardian, 'consent.linked.manage', { ...link, topic_allowed: false }));
  assert.equal(allows(guardian, 'consent.linked.manage', { ...link, can_manage_consent: false }), false);
  assert.equal(allows(guardian, 'accounts.guardian_contact', link), false);

  const placement = actor('placement', department);
  const candidate = { ...campus, placement_consent_current: true, opening_id: 'opening',
    application_opening_id: 'opening', application_status: 'submitted' };
  assert.ok(allows(placement, 'placement_students.read', candidate));
  assert.ok(allows(placement, 'shortlists.propose', candidate));
  assert.equal(allows(placement, 'placement_students.read', { ...candidate, placement_consent_current: false }), false);
  assert.equal(allows(placement, 'shortlists.propose', { ...candidate, placement_consent_current: false }), false);
  assert.equal(allows(placement, 'shortlists.propose', { ...candidate, application_status: 'withdrawn' }), false);
  assert.equal(allows(placement, 'shortlists.propose', { ...candidate, application_opening_id: 'different-opening' }), false);
  assert.equal(permissionScopes(placement, 'placement_students.read'), '[]');
});

test('only the assigned second person can decide, including when they hold both roles', () => {
  const finance = actor('finance_head');
  finance.grants.push({ role: 'accounts', ...department });
  const request = { ...campus, id: 'request', requester_id: 'person-in-accounts', approver_id: finance.actorId };
  assert.ok(allows(finance, 'payment_adjustments.decide', request));
  assert.doesNotThrow(() => requireIndependentApprover(finance, request));
  assert.equal(allows(finance, 'payment_adjustments.decide', { ...request, requester_id: finance.actorId }), false);
  assert.throws(() => requireIndependentApprover(finance, { ...request, requester_id: finance.actorId }), { code: 'SELF_APPROVAL' });
  assert.throws(() => requireIndependentApprover(finance, { ...request, approver_id: 'different-finance-head' }),
    { code: 'NAMED_APPROVER_REQUIRED' });
  const registrar = actor('registrar');
  for (const permission of ['offers.decide', 'timetable.approve', 'policies.approve']) {
    assert.ok(allows(registrar, permission, request));
    assert.equal(allows(registrar, permission, { ...request, requester_id: registrar.actorId }), false);
  }
  assert.ok(allows(registrar, 'timetable.publish', { ...campus, status: 'approved' }));
  assert.equal(allows(registrar, 'timetable.publish', { ...campus, status: 'draft' }), false);
});
