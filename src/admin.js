import { z } from 'zod';
import { audit } from './audit.js';
import { one } from './db.js';
import { checkVersion, email, forbidden, label, missing, page, paginate, parse, Problem, uuid, wantedVersion } from './errors.js';
import { requirePermission, roles } from './permissions.js';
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
    const body = parse(updateSchema, req.body);
    // Self-profile changes belong in a separate profile service. The admin entry point can change permissions.
    if (id === ctx.actorId) throw forbidden('user', id, 'SELF_USER_ADMIN');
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

  router.get('/admin/audit', secure(async (db, ctx, req) => {
    requirePermission(ctx, 'audit.read', { type: 'audit' });
    const { limit = 25, cursor, actor, object } = parse(page.extend({ actor: uuid.optional(), object: uuid.optional() }), req.query);
    const rows = (await db.query(`SELECT id,actor_id,occurred_at,action,object_type,object_id,request_id,changes,purpose
      FROM audit_events e WHERE ($1::uuid IS NULL OR (e.occurred_at,e.id) <
        (SELECT a.occurred_at,a.id FROM audit_events a WHERE a.id=$1))
        AND ($2::uuid IS NULL OR actor_id=$2) AND ($3::uuid IS NULL OR object_id=$3)
      ORDER BY occurred_at DESC,id DESC LIMIT $4`, [cursor ?? null, actor ?? null, object ?? null, limit + 1])).rows;
    await audit(db, ctx, 'audit.history_read', 'audit', null, { changes: { count: Math.min(rows.length, limit) } });
    return paginate(rows, limit);
  }));
}
