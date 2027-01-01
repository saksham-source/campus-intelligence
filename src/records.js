import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { decideAdmissionApproval } from './admission-decisions.js';
import { audit, auditHistoryColumns } from './audit.js';
import { getActiveGrants } from './auth.js';
import { one } from './db.js';
import { checkVersion, forbidden, label, missing, page, paginate, parse, Problem, reason, uuid, wantedVersion } from './errors.js';
import { idempotent } from './idempotency.js';
import { publish } from './jobs.js';
import { decidePaymentAdjustment } from './finance-corrections.js';
import {
  allows, approverRoles, hasStaffCampusAccess, permissionScopes, requireIndependentApprover, requirePermission,
  requirePermissionScopes, requireResourcePermission, scopeSQL
} from './permissions.js';
import { fieldAAD, seal, unseal } from './security.js';

const office = z.enum(['admissions', 'accounts']);
const fields = {
  identity_digits: z.string().regex(/^\d{4}$/).nullable().optional(),
  guardian_phone: z.string().regex(/^\+[1-9]\d{7,14}$/).nullable().optional(),
  bank_reference: z.string().trim().regex(/^[A-Za-z0-9./_-]{3,64}$/).nullable().optional()
};
const createSchema = z.strictObject({ office, campus_id: uuid, department_id: uuid, title: label, ...fields });
const editSchema = z.strictObject({ title: label, ...fields });
const requestSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('initial'), approver_id: uuid }),
  z.strictObject({ kind: z.literal('correction'), approver_id: uuid, reason, changes: editSchema })
]);
const decisionSchema = z.discriminatedUnion('decision', [
  z.strictObject({ decision: z.literal('approve'), reason: reason.optional() }),
  z.strictObject({ decision: z.literal('reject'), reason })
]);
const exportPurposes = ['Admissions operations', 'Finance reconciliation', 'Management review', 'Compliance review'];
const recordColumns = 'id,campus_id,department_id,office,owner_id,title,status,version,created_at,updated_at';
const staleState = message => new Problem(409, 'INVALID_STATE', message);

function view(record) {
  const { identity_digits, guardian_phone, bank_reference, organization_id, created_by, updated_by, ...data } = record;
  return data;
}

export async function getRecord(db, ctx, id, action, lock = false) {
  const record = await one(db, 'SELECT * FROM office_records WHERE id=$1 AND status<>\'deleted\'' + (lock ? ' FOR UPDATE' : ''), [id]);
  if (!record || !hasStaffCampusAccess(ctx, record.campus_id)) {
    throw missing('office_record', id);
  }
  requireResourcePermission(ctx, record.office + '.' + action, { type: 'office_record', id, scope: record });
  return record;
}

export function requireOwner(ctx, record) {
  if (record.owner_id !== ctx.actorId) throw forbidden('office_record', record.id, 'OWNER_REQUIRED');
}

function encryptedChanges(settings, ctx, record, body) {
  const encrypted = {};
  for (const key of Object.keys(fields)) {
    if (!Object.hasOwn(body, key)) continue;
    if ((key === 'identity_digits' && record.office !== 'admissions')
      || (key === 'bank_reference' && record.office !== 'accounts')) {
      throw new Problem(400, 'FIELD_OUT_OF_SCOPE', 'This field belongs to a different office.');
    }
    if (key === 'guardian_phone') {
      requirePermission(ctx, record.office + '.guardian_contact', { type: 'office_record', id: record.id, scope: record });
    }
    encrypted[key] = body[key] === null ? null : seal(settings, body[key], fieldAAD(ctx.organizationId, record.id, key));
  }
  return encrypted;
}

function updateValues(record, overrides) {
  return Object.keys(fields).map(key => Object.hasOwn(overrides, key) ? overrides[key] : record[key]);
}

async function writeRecord(db, ctx, record, status, title, overrides = {}) {
  return one(db, `UPDATE office_records SET status=$2,title=$3,identity_digits=$4,guardian_phone=$5,bank_reference=$6,
    version=version+1,updated_at=clock_timestamp(),updated_by=$7 WHERE id=$1 RETURNING ${recordColumns}`,
  [record.id, status, title, ...updateValues(record, overrides), ctx.actorId]);
}

function maskChange(body) {
  return Object.fromEntries(Object.keys(body).map(key => [key, { before: '[masked]', after: '[masked]' }]));
}

export function csvText(value) {
  let text = String(value ?? '');
  if (/^\s*[=+\-@\t\r\n＝＋－＠]/u.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

function csv(rows) {
  const columns = ['id','title','status','office','campus','department','version','created_at'];
  return columns.join(',') + '\r\n' + rows.map(row => columns.map(key => csvText(
    row[key] instanceof Date ? row[key].toISOString() : row[key]
  )).join(',')).join('\r\n') + '\r\n';
}

export function recordRoutes(router, secure, settings, paymentApproval) {
  router.get('/structure', secure(async (db, ctx) => {
    const scopes = requirePermissionScopes(ctx, 'structure.read', 'structure');
    return { departments: (await db.query(`SELECT d.id,d.name,d.campus_id,c.name AS campus FROM departments d
      JOIN campuses c ON (c.organization_id,c.id)=(d.organization_id,d.campus_id)
      WHERE EXISTS (SELECT FROM jsonb_to_recordset($1::jsonb) g(campus_id uuid,department_id uuid)
        WHERE (g.campus_id IS NULL OR g.campus_id=d.campus_id) AND (g.department_id IS NULL OR g.department_id=d.id))
      ORDER BY c.name,d.name`, [scopes])).rows };
  }));

  router.get('/records', secure(async (db, ctx, req) => {
    const query = parse(page.extend({ office, campus_id: uuid.optional(), status: z.enum(['draft','review','approved']).optional() }), req.query);
    const cap = query.office + '.read';
    const scopes = requirePermissionScopes(ctx, cap, 'office_record');
    const limit = query.limit ?? 25;
    const rows = (await db.query(`SELECT ${recordColumns} FROM office_records r
      WHERE r.office=$1 AND r.status<>'deleted' AND ${scopeSQL('r', 2)}
        AND ($3::uuid IS NULL OR r.id>$3) AND ($4::uuid IS NULL OR r.campus_id=$4) AND ($5::text IS NULL OR r.status=$5)
      ORDER BY r.id LIMIT $6`, [query.office, scopes, query.cursor ?? null, query.campus_id ?? null,
      query.status ?? null, limit + 1])).rows;
    await audit(db, ctx, 'record.list_read', 'office_record', null, { changes: { office: query.office, count: Math.min(limit, rows.length) } });
    return paginate(rows, limit);
  }));

  router.post('/records', secure(async (db, ctx, req) => {
    const body = parse(createSchema, req.body);
    const cap = body.office + '.write';
    const scope = { ...body, organization_id: ctx.organizationId };
    requirePermission(ctx, cap, { type: 'office_record', scope });
    const department = await one(db, 'SELECT id FROM departments WHERE id=$1 AND campus_id=$2', [body.department_id, body.campus_id]);
    if (!department) throw missing('department', body.department_id);
    return idempotent(db, ctx, req, settings, 'record.create', body, async () => {
      const id = randomUUID();
      const encrypted = encryptedChanges(settings, ctx, { ...scope, id }, body);
      const data = await one(db, `INSERT INTO office_records
        (id,organization_id,campus_id,department_id,office,owner_id,title,identity_digits,guardian_phone,bank_reference,created_by,updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$6,$6) RETURNING ${recordColumns}`,
      [id,ctx.organizationId,body.campus_id,body.department_id,body.office,ctx.actorId,body.title,
        encrypted.identity_digits ?? null,encrypted.guardian_phone ?? null,encrypted.bank_reference ?? null]);
      await audit(db, ctx, 'record.created', 'office_record', id, { changes: { office: body.office, ...maskChange(encrypted) } });
      return { http: 201, body: data };
    });
  }));

  router.get('/records/:id', secure(async (db, ctx, req) => {
    const id = parse(uuid, req.params.id);
    const record = await getRecord(db, ctx, id, 'read');
    const canReadFiles = allows(ctx, record.office + '.files', record);
    const attachments = canReadFiles ? (await db.query(`SELECT id,content_type,status,version,created_at FROM private_files
      WHERE record_id=$1 AND status <> 'deleted' ORDER BY created_at,id LIMIT 100`, [id])).rows : [];
    const approvals = (await db.query(`SELECT id,kind,status,requester_id,approver_id,request_reason,decision_reason,version,created_at
      FROM approvals WHERE record_id=$1 ORDER BY created_at DESC,id LIMIT 100`, [id])).rows;
    await audit(db, ctx, 'record.read', 'office_record', id);
    return { ...view(record), attachments, approvals, access: {
      edit: record.owner_id === ctx.actorId && allows(ctx, record.office + '.write', record),
      private_fields: canReadFiles,
      history: allows(ctx, record.office + '.history', record)
    } };
  }));

  router.get('/records/:id/private-fields', secure(async (db, ctx, req) => {
    const id = parse(uuid, req.params.id);
    const record = await getRecord(db, ctx, id, 'files');
    const data = {};
    for (const field of Object.keys(fields)) {
      if (!record[field] || (field === 'guardian_phone' && !allows(ctx, record.office + '.guardian_contact', record))) continue;
      const value = unseal(settings, record[field], fieldAAD(ctx.organizationId, id, field)).toString();
      data[field] = field === 'identity_digits' ? '•••• ' + value : value;
    }
    await audit(db, ctx, 'record.private_fields_read', 'office_record', id, { changes: { fields: Object.keys(data) } });
    return data;
  }));

  router.get('/records/:id/history', secure(async (db, ctx, req) => {
    const id = parse(uuid, req.params.id);
    await getRecord(db, ctx, id, 'history');
    const { limit = 25, cursor } = parse(page, req.query);
    const rows = (await db.query(`SELECT ${auditHistoryColumns}
      FROM audit_events e WHERE (
        (e.object_type='office_record' AND e.object_id=$1) OR
        (e.object_type='approval' AND e.object_id IN (SELECT id FROM approvals WHERE record_id=$1)) OR
        (e.object_type='private_file' AND e.object_id IN (SELECT id FROM private_files WHERE record_id=$1))
      ) AND ($2::uuid IS NULL OR (e.occurred_at,e.id) <
        (SELECT a.occurred_at,a.id FROM audit_events a WHERE a.id=$2))
      ORDER BY e.occurred_at DESC,e.id DESC LIMIT $3`, [id, cursor ?? null, limit + 1])).rows;
    await audit(db, ctx, 'record.history_read', 'office_record', id);
    return paginate(rows, limit);
  }));

  router.patch('/records/:id', secure(async (db, ctx, req) => {
    const id = parse(uuid, req.params.id);
    const body = parse(editSchema, req.body);
    const record = await getRecord(db, ctx, id, 'write', true);
    requireOwner(ctx, record);
    checkVersion(wantedVersion(req), record);
    if (record.status !== 'draft') throw staleState('Only draft records can be edited. Request a correction for an approved record.');
    const encrypted = encryptedChanges(settings, ctx, record, body);
    const updated = await writeRecord(db, ctx, record, 'draft', body.title, encrypted);
    await audit(db, ctx, 'record.updated', 'office_record', id, { changes: maskChange(body) });
    return updated;
  }));

  router.delete('/records/:id', secure(async (db, ctx, req) => {
    const id = parse(uuid, req.params.id);
    const record = await getRecord(db, ctx, id, 'write', true);
    requireOwner(ctx, record);
    checkVersion(wantedVersion(req), record);
    if (record.status !== 'draft') throw staleState('Only draft records can be removed here.');
    const files = (await db.query('SELECT id,status FROM private_files WHERE record_id=$1 ORDER BY id FOR UPDATE', [id])).rows;
    if (files.some(file => file.status === 'pending')) throw staleState('Wait for pending files before deleting this record.');
    await writeRecord(db, ctx, record, 'deleted', 'Removed draft', { identity_digits: null, guardian_phone: null, bank_reference: null });
    for (const file of files) {
      if (file.status === 'deleted') continue;
      await db.query(`UPDATE private_files SET status='deleted',version=version+1,
        updated_at=clock_timestamp(),updated_by=$2 WHERE id=$1`, [file.id,ctx.actorId]);
      await db.query('DELETE FROM file_staging WHERE file_id=$1', [file.id]);
      await publish(db, ctx, record, 'file.delete', file.id, 'file.delete:' + file.id, { dispatch: true });
    }
    await audit(db, ctx, 'record.deleted', 'office_record', id, { changes: { files_queued: files.length } });
    return { http: 204 };
  }));

  router.get('/records/:id/approvers', secure(async (db, ctx, req) => {
    const id = parse(uuid, req.params.id);
    const record = await getRecord(db, ctx, id, 'write');
    requireOwner(ctx, record);
    const roles = approverRoles(record.office + '.approve');
    const result = (await db.query(`SELECT u.id,u.name FROM users u WHERE u.id<>$1 AND u.status='active' AND EXISTS (
      SELECT FROM role_grants g WHERE g.user_id=u.id AND g.role=ANY($2::text[]) AND (ends_at IS NULL OR ends_at>clock_timestamp())
        AND (g.campus_id IS NULL OR g.campus_id=$3) AND (g.department_id IS NULL OR g.department_id=$4))
      ORDER BY u.name,u.id LIMIT 100`, [ctx.actorId, roles, record.campus_id, record.department_id])).rows;
    await audit(db, ctx, 'approval.candidates_read', 'office_record', id);
    return { items: result };
  }));

  router.post('/records/:id/approvals', secure(async (db, ctx, req) => {
    const id = parse(uuid, req.params.id);
    const body = parse(requestSchema, req.body);
    const record = await getRecord(db, ctx, id, 'write', true);
    requireOwner(ctx, record);
    if (body.approver_id === ctx.actorId) throw forbidden('office_record', id, 'SELF_APPROVAL');
    const expected = wantedVersion(req);
    return idempotent(db, ctx, req, settings, 'record.approval:' + id, { expected, body }, async () => {
      checkVersion(expected, record);
      const isCorrection = body.kind === 'correction';
      if (record.status !== (isCorrection ? 'approved' : 'draft')) throw staleState('This record is not ready for that approval request.');
      const candidate = await one(db, "SELECT id FROM users WHERE id=$1 AND status='active'", [body.approver_id]);
      const grants = candidate ? await getActiveGrants(db, candidate.id) : [];
      if (!allows({ organizationId: ctx.organizationId, grants }, record.office + '.approve', record)) {
        throw new Problem(422, 'INVALID_APPROVER', 'Choose an active approver for this office and campus.');
      }
      const changed = isCorrection ? encryptedChanges(settings, ctx, record, body.changes) : {};
      const current = isCorrection ? record : await writeRecord(db, ctx, record, 'review', record.title);
      const approval = await one(db, `INSERT INTO approvals (
          organization_id,record_id,record_version,requester_id,approver_id,kind,correction_title,
          correction_fields,request_reason,created_by,updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$4,$4)
        ON CONFLICT (organization_id,record_id) WHERE status='pending' DO NOTHING
        RETURNING id,record_id,kind,status,approver_id,version`,
      [ctx.organizationId,id,current.version,ctx.actorId,body.approver_id,body.kind,body.changes?.title ?? null,changed,body.reason ?? null]);
      if (!approval) throw staleState('This record already has a pending approval.');
      await audit(db, ctx, isCorrection ? 'correction.requested' : 'approval.requested', 'approval', approval.id, {
        changes: { record_id: id, approver_id: body.approver_id, ...(isCorrection && { change: maskChange(body.changes), reason: '[masked]' }) }
      });
      return { http: 201, body: { ...approval, record_version: current.version } };
    });
  }));

  router.get('/approvals', secure(async (db, ctx, req) => {
    const { limit = 25, cursor } = parse(page, req.query);
    const admissions = permissionScopes(ctx, 'admissions.approve');
    const accounts = permissionScopes(ctx, 'accounts.approve');
    if (admissions === '[]' && accounts === '[]') throw forbidden('approval');
    const rows = (await db.query(`SELECT a.id,a.record_id,a.kind,a.status,a.version,a.created_at,a.request_reason,
        a.correction_title,r.title,r.office,r.campus_id,r.department_id
      FROM approvals a JOIN office_records r ON (a.organization_id,a.record_id)=(r.organization_id,r.id)
      WHERE a.approver_id=$1 AND a.status='pending' AND ($2::uuid IS NULL OR a.id>$2)
        AND ((r.office='admissions' AND ${scopeSQL('r', 3)}) OR (r.office='accounts' AND ${scopeSQL('r', 4)}))
      UNION ALL
      SELECT a.id,a.id,'admission_offer','pending',a.version,a.stage_entered_at,NULL,NULL,
        coalesce(a.full_name,a.application_no),'admissions',a.campus_id,a.department_id
      FROM applications a WHERE a.offer_approver_id=$1 AND a.status IN ('eligible','not_eligible')
        AND a.anonymized_at IS NULL AND ($2::uuid IS NULL OR a.id>$2) AND ${scopeSQL('a',3)}
      UNION ALL
      SELECT j.id,j.plan_id,('payment_'||j.kind),j.status,j.version,j.created_at,j.request_reason,NULL,
        a.application_no,'accounts',a.campus_id,a.department_id
      FROM payment_adjustments j JOIN fee_plans f ON f.id=j.plan_id JOIN applications a ON a.id=f.application_id
      WHERE j.approver_id=$1 AND j.status='pending' AND ($2::uuid IS NULL OR j.id>$2) AND ${scopeSQL('a',4)}
      UNION ALL
      SELECT approval.id,coalesce(f.id,approval.bank_payment_id),approval.kind,approval.status,
        approval.version,approval.created_at,approval.request_reason,
        CASE WHEN approval.bank_payment_id IS NOT NULL THEN 'bank_payment' ELSE 'fee_receipt' END,
        coalesce(f.receipt_no,'Bank payment') || ' reversal','accounts',
        coalesce(app.campus_id,bank_account.campus_id),coalesce(app.department_id,bank_account.department_id)
      FROM approvals approval
      LEFT JOIN fee_payments p ON p.id=approval.fee_payment_id
      LEFT JOIN fee_records f ON f.payment_id=p.id LEFT JOIN applications app ON app.id=p.application_id
      LEFT JOIN bank_payments bank ON bank.id=approval.bank_payment_id
      LEFT JOIN bank_accounts bank_account ON bank_account.id=bank.account_id
      CROSS JOIN LATERAL (SELECT coalesce(app.campus_id,bank_account.campus_id) AS campus_id,
        coalesce(app.department_id,bank_account.department_id) AS department_id) finance
      WHERE approval.kind='payment_reversal' AND approval.approver_id=$1
        AND approval.status='pending' AND ($2::uuid IS NULL OR approval.id>$2) AND ${scopeSQL('finance',4)}
      ORDER BY id LIMIT $5`, [ctx.actorId, cursor ?? null, admissions, accounts, limit + 1])).rows;
    await audit(db, ctx, 'approval.inbox_read', 'approval', null, { changes: { count: Math.min(limit, rows.length) } });
    return paginate(rows, limit);
  }));

  router.post('/approvals/:id/withdraw', secure(async (db, ctx, req) => {
    const id = parse(uuid, req.params.id);
    const body = parse(z.strictObject({ reason }), req.body);
    const reference = await one(db, 'SELECT id,kind,record_id FROM approvals WHERE id=$1', [id]);
    if (!reference) throw missing('approval', id);
    if (reference.kind==='payment_reversal') return paymentApproval.withdraw(db,ctx,req,reference,body.reason);
    const record = await getRecord(db, ctx, reference.record_id, 'write', true);
    requireOwner(ctx, record);
    const approval = await one(db, 'SELECT * FROM approvals WHERE id=$1 FOR UPDATE', [id]);
    if (approval.requester_id !== ctx.actorId) throw forbidden('approval', id, 'REQUESTER_REQUIRED');
    checkVersion(wantedVersion(req), approval);
    if (approval.status !== 'pending' || approval.record_version !== record.version) {
      throw staleState('This approval is no longer pending.');
    }
    const initial = approval.kind === 'initial';
    if (initial) await writeRecord(db, ctx, record, 'draft', record.title);
    await db.query(`UPDATE approvals SET status='withdrawn',decision_reason=$2,decided_at=clock_timestamp(),
      updated_at=clock_timestamp(),updated_by=$3,version=version+1 WHERE id=$1`, [id,body.reason,ctx.actorId]);
    await audit(db, ctx, (initial ? 'approval.' : 'correction.') + 'withdrawn', 'approval', id, {
      changes: { record_id: record.id, status: { before: 'pending', after: 'withdrawn' }, reason: '[masked]' }
    });
    return { http: 204 };
  }));

  router.post('/approvals/:id/decision', secure(async (db, ctx, req) => {
    const id = parse(uuid, req.params.id);
    const admission = await decideAdmissionApproval(db,ctx,req,settings,id);
    if (admission) return admission;
    const adjustment = await decidePaymentAdjustment(db,ctx,req,settings,id);
    if (adjustment) return adjustment;
    const body = parse(decisionSchema, req.body);
    const reference = await one(db, 'SELECT id,kind,record_id,requester_id,approver_id,fee_payment_id,bank_payment_id FROM approvals WHERE id=$1', [id]);
    if (!reference) throw missing('approval', id);
    if (reference.kind==='payment_reversal') return paymentApproval.decide(db,ctx,req,reference,body);
    const record = await getRecord(db, ctx, reference.record_id, 'approve', true);
    const approval = await one(db, 'SELECT * FROM approvals WHERE id=$1 FOR UPDATE', [id]);
    requireIndependentApprover(ctx, approval);
    checkVersion(wantedVersion(req), approval);
    if (approval.status !== 'pending' || approval.record_version !== record.version) throw staleState('This approval is out of date.');
    const accepted = body.decision === 'approve';
    const initial = approval.kind === 'initial';
    if (record.status !== (initial ? 'review' : 'approved')) throw staleState('The record is no longer ready for a decision.');
    const updated = (initial || accepted)
      ? await writeRecord(db, ctx, record, accepted ? 'approved' : 'draft',
        accepted && !initial ? approval.correction_title : record.title,
        accepted && !initial ? approval.correction_fields : {})
      : view(record);
    const decision = await one(db, `UPDATE approvals SET status=$2,decision_reason=$3,decided_at=clock_timestamp(),
      updated_at=clock_timestamp(),updated_by=$4,version=version+1 WHERE id=$1
      RETURNING id,record_id,kind,status,version,decided_at`, [id, accepted ? 'approved' : 'rejected', body.reason ?? null, ctx.actorId]);
    if (accepted) await publish(db, ctx, record, initial ? 'record.approved' : 'record.corrected', record.id, 'approval:' + id);
    await audit(db, ctx, (initial ? 'approval.' : 'correction.') + decision.status, 'approval', id,
      { changes: { record_id: record.id, status: { before: 'pending', after: decision.status }, ...(body.reason && { reason: '[masked]' }) } });
    return { approval: decision, record: updated };
  }));

  router.post('/exports/records', secure(async (db, ctx, req) => {
    const body = parse(z.strictObject({ office, purpose: z.enum(exportPurposes), campus_id: uuid.optional() }), req.body);
    const capability = body.office + '.export';
    const scopes = requirePermissionScopes(ctx, capability, 'office_record');
    const rows = (await db.query(`SELECT r.id,r.title,r.status,r.office,c.name AS campus,d.name AS department,r.version,r.created_at
      FROM office_records r JOIN campuses c ON (c.organization_id,c.id)=(r.organization_id,r.campus_id)
      JOIN departments d ON (d.organization_id,d.id)=(r.organization_id,r.department_id)
      WHERE r.office=$1 AND r.status<>'deleted' AND ${scopeSQL('r', 2)}
        AND ($3::uuid IS NULL OR r.campus_id=$3) ORDER BY r.id LIMIT 50001`,
    [body.office, scopes, body.campus_id ?? null])).rows;
    if (rows.length > 50000) throw new Problem(422, 'EXPORT_LIMIT', 'Filter the export to at most 50,000 records.');
    await audit(db, ctx, 'record.exported', 'office_record', null, { purpose: body.purpose,
      changes: { office: body.office, campus_id: body.campus_id ?? null, count: rows.length } });
    return { http: 200, body: csv(rows), headers: { 'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="campus-records.csv"' } };
  }));
}
