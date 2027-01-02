import { z } from 'zod';
import { lockAcademics } from './academic-load.js';
import { recheckResource } from './timetable-records.js';
import { csvDownload } from './admissions-workspace.js';
import { audit, auditHistoryColumns } from './audit.js';
import { one } from './db.js';
import { checkVersion, email, forbidden, label, missing, page, paginate, parse, Problem, uuid, wantedVersion } from './errors.js';
import { permissionScopes, requirePermission, roles, scopeSQL } from './permissions.js';
import { digest, token } from './security.js';

const grantSchema = z.strictObject({
  role: z.enum(Object.keys(roles)),
  campus_id: uuid.nullable().default(null),
  department_id: uuid.nullable().default(null),
  ends_at: z.iso.datetime({ offset: true }).nullable().default(null)
});
const department = uuid.nullable();
const inviteSchema = z.strictObject({ email, name: label, department_id: department.default(null),
  grants: z.array(grantSchema).min(1).max(20) });
const updateSchema = z.strictObject({
  name: label.optional(), department_id: department.optional(), status: z.literal('disabled').optional(),
  grants: z.array(grantSchema).min(1).max(20).optional()
}).refine(body => Object.keys(body).length > 0);

async function validScopes(db, grants, departmentId) {
  if (departmentId && !await one(db, 'SELECT id FROM departments WHERE id=$1', [departmentId])) {
    throw new Problem(400, 'INVALID_DEPARTMENT', 'Choose a department in this organization.');
  }
  const campuses = new Set((await db.query('SELECT id FROM campuses')).rows.map(row => row.id));
  const departments = new Map((await db.query('SELECT id,campus_id FROM departments')).rows.map(row => [row.id, row.campus_id]));
  const seen = new Set();
  for (const grant of grants) {
    const { role, campus_id, department_id, ends_at } = grant;
    const key = JSON.stringify([role, campus_id, department_id]);
    const organizationOnly = ['applicant','student','guardian','system_admin'].includes(role);
    const scopeOptional = ['admissions_head','registrar','finance_head'].includes(role);
    if (seen.has(key) || (campus_id && !campuses.has(campus_id))
      || (department_id && (!campus_id || departments.get(department_id) !== campus_id))
      || (organizationOnly && campus_id) || (!organizationOnly && !scopeOptional && !campus_id)
      || (role === 'department_head' && !department_id)
      || (ends_at && !(new Date(ends_at) > new Date()))) {
      throw new Problem(400, 'INVALID_GRANT', 'Check the role, campus, department and access end date.');
    }
    seen.add(key);
  }
}

const grantColumns = 'role,campus_id,department_id,ends_at';
async function readGrantHistory(db, id) {
  return (await db.query('SELECT ' + grantColumns + ' FROM role_grants WHERE user_id=$1 ORDER BY role,campus_id,department_id', [id])).rows;
}

async function replaceGrants(db, ctx, user, grants) {
  if (user === ctx.actorId) throw forbidden('user', user, 'SELF_USER_ADMIN');
  await db.query(`DELETE FROM role_grants r WHERE r.user_id=$1 AND NOT EXISTS (
    SELECT FROM jsonb_to_recordset($2::jsonb) AS g(role text,campus_id uuid,department_id uuid)
    WHERE (r.role,r.campus_id,r.department_id) IS NOT DISTINCT FROM (g.role,g.campus_id,g.department_id)
  )`, [user, JSON.stringify(grants)]);
  await db.query(`INSERT INTO role_grants (organization_id,user_id,role,campus_id,department_id,ends_at,created_by,updated_by)
    SELECT $1,$2,role,campus_id,department_id,ends_at,$3,$3
    FROM jsonb_to_recordset($4::jsonb) AS g(role text,campus_id uuid,department_id uuid,ends_at timestamptz)
    ON CONFLICT (organization_id,user_id,role,campus_id,department_id) DO UPDATE SET
      ends_at=excluded.ends_at,version=role_grants.version+1,updated_by=excluded.updated_by,updated_at=clock_timestamp()
    WHERE role_grants.ends_at IS DISTINCT FROM excluded.ends_at`,
  [ctx.organizationId, user, ctx.actorId, JSON.stringify(grants)]);
}

async function issueInvitation(db, ctx, user, settings) {
  const secret = token();
  const invitation = await one(db, `INSERT INTO invitations (token_hash,organization_id,user_id,auth_epoch,expires_at)
    VALUES ($1,$2,$3,$4,clock_timestamp()+interval '24 hours') RETURNING expires_at`,
  [digest(secret), ctx.organizationId, user.id, user.auth_epoch]);
  return { expires_at: invitation.expires_at, url: settings.APP_ORIGIN + '/#invite=' + ctx.organizationId + '.' + secret };
}

const userColumns = 'id,name,email,status,department_id,version,created_at,updated_at';

export function adminRoutes(router, secure, settings) {
  router.get('/admin/users', secure(async (db, ctx, req) => {
    requirePermission(ctx, 'users.manage', { type: 'user' });
    const { limit = 25, cursor } = parse(page, req.query);
    const users = (await db.query(`SELECT ${userColumns},
      coalesce((SELECT jsonb_agg(to_jsonb(g) ORDER BY role,campus_id,department_id)
        FROM (SELECT ${grantColumns} FROM role_grants WHERE user_id=u.id) AS g),'[]') AS grants
      FROM users u WHERE status <> 'system' AND ($1::uuid IS NULL OR id > $1)
      ORDER BY id LIMIT $2`, [cursor ?? null, limit + 1])).rows;
    await audit(db, ctx, 'user.directory_read', 'user', null, { changes: { count: Math.min(limit, users.length) } });
    return paginate(users, limit);
  }));

  router.post('/admin/users', secure(async (db, ctx, req) => {
    requirePermission(ctx, 'users.manage', { type: 'user' });
    const body = parse(inviteSchema, req.body);
    await validScopes(db, body.grants, body.department_id);
    const user = await one(db, `INSERT INTO users (organization_id,name,email,department_id,created_by,updated_by)
      VALUES ($1,$2,$3,$4,$5,$5) ON CONFLICT (organization_id,email) DO NOTHING RETURNING ${userColumns},auth_epoch`,
    [ctx.organizationId, body.name, body.email, body.department_id, ctx.actorId]);
    if (!user) throw new Problem(409, 'EMAIL_EXISTS', 'A user with this email already exists.');
    await replaceGrants(db, ctx, user.id, body.grants);
    const invitation = await issueInvitation(db, ctx, user, settings);
    await audit(db, ctx, 'user.invited', 'user', user.id, { changes: { department_id: user.department_id, grants: body.grants } });
    delete user.auth_epoch;
    return { http: 201, body: { user, invitation } };
  }));

  async function getManagedUser(db, ctx, id) {
    requirePermission(ctx, 'users.manage', { type: 'user', id });
    const user = await one(db, `SELECT ${userColumns},auth_epoch FROM users WHERE id=$1 AND status<>'system' FOR UPDATE`, [id]);
    if (!user) throw missing('user', id);
    return user;
  }

  router.patch('/admin/users/:id', secure(async (db, ctx, req) => {
    const id = parse(uuid, req.params.id);
    if (id === ctx.actorId) throw forbidden('user', id, 'SELF_USER_ADMIN');
    const body = parse(updateSchema, req.body);
    if (body.status==='disabled') await lockAcademics(db,ctx.organizationId);
    const user = await getManagedUser(db, ctx, id);
    checkVersion(wantedVersion(req), user);
    await validScopes(db, body.grants ?? [], body.department_id);
    const before = body.grants && await readGrantHistory(db, id);
    if (body.grants) await replaceGrants(db, ctx, id, body.grants);
    const updated = await one(db, `UPDATE users SET name=$2,department_id=$3,status=$4,
      auth_epoch=auth_epoch+CASE WHEN $4='disabled' AND status<>'disabled' THEN 1 ELSE 0 END,
      updated_at=clock_timestamp(),updated_by=$5,version=version+1 WHERE id=$1 RETURNING ${userColumns}`,
    [id, body.name ?? user.name, body.department_id === undefined ? user.department_id : body.department_id,
      body.status ?? user.status, ctx.actorId]);
    if (updated.status === 'disabled') {
      await db.query('DELETE FROM invitations WHERE user_id=$1', [id]);
      if (user.status==='active') await recheckResource(db,'teacher_id',id);
      // Keep expired/revoked session hashes briefly so subsequent use can be attributed in audit.
    }
    const grants = await readGrantHistory(db, id);
    const action = body.status ? 'user.disabled' : body.grants ? 'user.permissions_changed' : 'user.updated';
    await audit(db, ctx, action, 'user', id, { changes: {
      status: { before: user.status, after: updated.status },
      department_id: { before: user.department_id, after: updated.department_id },
      ...(body.name && { name: '[masked]' }),
      ...(before && { grants: { before, after: grants } })
    } });
    return { ...updated, grants };
  }));

  router.post('/admin/users/:id/invite', secure(async (db, ctx, req) => {
    const id = parse(uuid, req.params.id);
    parse(z.strictObject({}), req.body);
    const user = await getManagedUser(db, ctx, id);
    checkVersion(wantedVersion(req), user);
    if (user.status !== 'invited') throw new Problem(409, 'INVITE_STATE', 'Only an invited user can get a replacement invitation.');
    await db.query('DELETE FROM invitations WHERE user_id=$1', [id]);
    const next = await one(db, `UPDATE users SET version=version+1,auth_epoch=auth_epoch+1,
      updated_at=clock_timestamp(),updated_by=$2 WHERE id=$1 RETURNING id,auth_epoch,version`, [id, ctx.actorId]);
    const invitation = await issueInvitation(db, ctx, next, settings);
    await audit(db, ctx, 'user.invitation_replaced', 'user', id);
    return { version: next.version, invitation };
  }));

  router.get('/admin/audit',secure(async (db,ctx,req) => {
    const access = historyAccess(ctx);
    const filters = checkedHistoryFilters(page.extend(historyFilters),req.query);
    const { limit=25,cursor } = filters;
    const rows = await historyRows(db,access,filters,cursor,limit+1);
    await audit(db,ctx,'audit.history_read','audit',null,{ changes:{ count:Math.min(rows.length,limit) } });
    return paginate(rows,limit);
  }));

  router.post('/admin/audit/export',secure(async (db,ctx,req) => {
    const access = historyAccess(ctx);
    const { purpose,...filters } = checkedHistoryFilters(z.strictObject({ ...historyFilters,
      purpose:z.enum(['Management review','Compliance review']) }),req.body);
    const rows = await historyRows(db,access,filters,null,50001);
    if (rows.length>50000) throw new Problem(422,'EXPORT_LIMIT','Filter history to at most 50,000 rows.');
    await audit(db,ctx,'audit.history_exported','audit',null,{ purpose,changes:{ count:rows.length } });
    const columns = ['occurred_at','actor','actor_id','office','action','object_type','object_id','changes','purpose','request_id'];
    return csvDownload('audit-history.csv',columns,rows.map(row => ({ ...row,
      occurred_at:row.occurred_at.toISOString(),changes:JSON.stringify(row.changes) })));
  }));
}

const historyFilters = {
  actor:uuid.optional(),object:uuid.optional(),
  office:z.enum(['administration','admissions','accounts','timetable','campus_desk','placement','system']).optional(),
  from:z.iso.date().optional(),to:z.iso.date().optional()
};

function checkedHistoryFilters(schema,data) {
  const filters = parse(schema,data);
  if (filters.from && filters.to && filters.to<filters.from) {
    throw new Problem(400,'INVALID_DATE_RANGE','The end date must be on or after the start date.');
  }
  return filters;
}

function historyAccess(ctx) {
  const scope = permissionScopes(ctx,'admissions.history');
  const financeScope = permissionScopes(ctx,'reports.collection.history');
  if (ctx.grants.some(g => g.role==='system_admin' && !g.campus_id && !g.department_id)) {
    requirePermission(ctx,'audit.read',{ type:'audit' });
    return { all:true,scope,financeScope,actor:ctx.actorId };
  }
  if (scope==='[]' && financeScope==='[]') throw forbidden('audit');
  return { all:false,scope,financeScope,actor:ctx.actorId };
}

async function historyRows(db,access,filters,cursor,limit) {
  return (await db.query(`SELECT ${auditHistoryColumns},u.name AS actor, classification.office
    FROM audit_events e JOIN users u ON u.id=e.actor_id JOIN organizations org ON org.id=e.organization_id
    LEFT JOIN approvals ap ON e.object_type='approval' AND ap.id=e.object_id
    LEFT JOIN office_records r ON r.id=ap.record_id OR (e.object_type='office_record' AND r.id=e.object_id)
    LEFT JOIN application_documents doc ON e.object_type='application_document' AND doc.id=e.object_id
    LEFT JOIN applications a ON a.id=doc.application_id OR (e.object_type='application' AND a.id=e.object_id)
    LEFT JOIN payment_adjustments pj ON e.object_type='payment_adjustment' AND pj.id=e.object_id
    LEFT JOIN fee_payments reversal_fee ON ap.kind='payment_reversal' AND reversal_fee.id=ap.fee_payment_id
    LEFT JOIN fee_plans fp ON fp.id=coalesce(pj.plan_id,reversal_fee.plan_id) OR (e.object_type='fee_plan' AND fp.id=e.object_id)
    LEFT JOIN applications fa ON fa.id=fp.application_id
    LEFT JOIN accounting_journal_exports journal ON e.object_type='accounting_journal' AND journal.id=e.object_id
    LEFT JOIN bank_payments bp ON bp.id=CASE WHEN e.object_type='bank_payment' THEN e.object_id ELSE ap.bank_payment_id END
    LEFT JOIN bank_imports bi ON e.object_type='bank_import' AND bi.id=e.object_id
    LEFT JOIN bank_accounts ba ON ba.id=coalesce(bp.account_id,bi.account_id)
    LEFT JOIN enquiries en ON e.object_type='enquiry' AND en.id=e.object_id
    CROSS JOIN LATERAL (SELECT CASE
      WHEN r.office IS NOT NULL THEN r.office
      WHEN e.object_type IN ('application','application_document','enquiry','admissions_report','deletion_request')
        OR split_part(e.action,'.',1) IN ('application','document','enquiry','ai','official_verification') THEN 'admissions'
      WHEN ap.kind='payment_reversal' OR e.object_type IN ('payment_adjustment','fee_plan','accounting_journal','collection_report','bank_payment','bank_import','bank_import_line')
        OR split_part(e.action,'.',1) IN ('payment','fee','bank','ledger','receipt') THEN 'accounts'
      WHEN split_part(e.action,'.',1) IN ('timetable','workload','schedule_guardian','schedule_notice') THEN 'timetable'
      WHEN split_part(e.action,'.',1) IN ('booking','service_request') THEN 'campus_desk'
      WHEN split_part(e.action,'.',1) IN ('opening','shortlist') THEN 'placement'
      WHEN split_part(e.action,'.',1) IN ('user','master','rule','setting','audit') THEN 'administration'
      ELSE 'system' END AS office) classification
    WHERE ($1::uuid IS NULL OR (e.occurred_at,e.id) <
      (SELECT x.occurred_at,x.id FROM audit_events x WHERE x.id=$1))
    AND ($2::uuid IS NULL OR e.actor_id=$2) AND ($3::uuid IS NULL OR e.object_id=$3)
    AND ($4::text IS NULL OR classification.office=$4)
    AND ($5::date IS NULL OR e.occurred_at >= $5::timestamp AT TIME ZONE org.timezone)
    AND ($6::date IS NULL OR e.occurred_at < ($6::date+1)::timestamp AT TIME ZONE org.timezone)
    AND ($7::bool OR e.actor_id=$8 OR (classification.office='admissions' AND
      ((a.id IS NOT NULL AND ${scopeSQL('a',9)}) OR (r.id IS NOT NULL AND ${scopeSQL('r',9)})
       OR (en.id IS NOT NULL AND ${scopeSQL('en',9)}))) OR (classification.office='accounts' AND
      ((fa.id IS NOT NULL AND ${scopeSQL('fa',10)}) OR (journal.id IS NOT NULL AND ${scopeSQL('journal',10)})
        OR (ba.id IS NOT NULL AND ${scopeSQL('ba',10)}))))
    ORDER BY e.occurred_at DESC,e.id DESC LIMIT $11`,
  [cursor ?? null,filters.actor ?? null,filters.object ?? null,filters.office ?? null,filters.from ?? null,filters.to ?? null,
    access.all,access.actor,access.scope,access.financeScope,limit])).rows;
}
