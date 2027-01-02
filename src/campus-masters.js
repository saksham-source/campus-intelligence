import { z } from 'zod';
import { lockAcademics } from './academic-load.js';
import { audit } from './audit.js';
import { feeTerms } from './admission-fees.js';
import { checklist, mark } from './admissions-fields.js';
import { one } from './db.js';
import { checkVersion, forbidden, label, missing, parse, Problem, reason, uuid, wantedVersion } from './errors.js';
import { requirePermission, requirePermissionScopes, requireResourcePermission, scopeSQL } from './permissions.js';
import { recheckResource } from './timetable-records.js';

export const intakeColumns = `i.*,i.starts_on::text AS starts_on,coalesce(i.documents_due_on,i.closes_on)::text AS documents_due_on,
  (clock_timestamp() AT TIME ZONE o.timezone)::date::text AS today,
  (i.public_open AND (clock_timestamp() AT TIME ZONE o.timezone)::date BETWEEN i.opens_on AND i.closes_on) AS is_open`;

export async function findIntake(db, id, lock = false) {
  const intake = await one(db, `SELECT ${intakeColumns} FROM intakes i
    JOIN organizations o ON o.id=i.organization_id WHERE i.id=$1${lock ? ' FOR SHARE OF i' : ''}`, [id]);
  if (!intake) throw missing('intake', id);
  return intake;
}

export function openIntake(intake) {
  if (!intake.is_open) throw new Problem(422, 'INTAKE_CLOSED', 'This intake is closed.');
}

const code = z.string().trim().regex(/^[A-Z0-9][A-Z0-9_-]{0,29}$/);
const capacity = z.number().int().positive().max(100000);
const dates = { starts_on: z.iso.date(), opens_on: z.iso.date(), closes_on: z.iso.date() };
const masters = {
  campuses: { schema: z.strictObject({ name: label }) },
  departments: { schema: z.strictObject({ campus_id: uuid, name: label }), parent: ['campuses','campus_id'] },
  programmes: { schema: z.strictObject({ department_id: uuid, code, name: label }), parent: ['departments','department_id'] },
  intakes: { schema: z.strictObject({ programme_id: uuid, name: label, ...dates, checklist, public_open: z.boolean(),
    documents_due_on:z.iso.date().optional() })
    .refine(row => row.opens_on <= row.closes_on && row.closes_on <= row.starts_on, { path: ['closes_on'] })
    .refine(row => !row.documents_due_on || row.documents_due_on >= row.closes_on, { path:['documents_due_on'] })
    .refine(row => row.checklist.includes('mark_sheet'), { path:['checklist'] }),
  parent: ['programmes','programme_id'] },
  sections: { schema: z.strictObject({ intake_id: uuid, name: label, capacity }), parent: ['intakes','intake_id'] },
  rooms: { schema: z.strictObject({ campus_id: uuid, name: label, kind: z.enum(['classroom','lab','hall']), capacity,
    equipment:z.array(label).max(30).optional(),location:label.optional(),active:z.boolean().optional(),bookable:z.boolean().optional() }),
    parent: ['campuses','campus_id'] },
  courses: { schema: z.strictObject({ programme_id: uuid, name: label, code,
    meeting_minutes:z.number().int().min(1).max(720).optional(),weekly_minutes:z.number().int().min(1).max(2400).optional(),
    room_kind:z.enum(['classroom','lab','hall']).optional(),equipment:z.array(label).max(30).optional()
  }).refine(value=>{
    const duration=value.meeting_minutes ?? 60;
    const weekly=value.weekly_minutes ?? 60;
    return weekly>=duration && weekly%duration===0;
  },{ path:['weekly_minutes'] }), parent: ['programmes','programme_id'] }
};

const categoryCode = z.string().regex(/^[A-Za-z0-9_-]{1,30}$/);
const distinct = values => new Set(values).size === values.length;
const retentionTerms = z.strictObject({ months: z.number().int().min(1).max(1200) });
const terms = {
  eligibility: z.strictObject({ minimum_age: z.number().int().min(1).max(100),
    maximum_age: z.number().int().min(1).max(120), minimum_result: mark, requires_pass: z.boolean(), age_on:z.iso.date().optional() })
    .refine(data => data.minimum_age <= data.maximum_age, { path: ['maximum_age'] }),
  category: z.strictObject({ codes: z.array(categoryCode).min(1).max(40).refine(distinct) }),
  reservation: z.strictObject({ shares: z.array(z.strictObject({ code: categoryCode, percent: mark })).max(40) })
    .refine(data => distinct(data.shares.map(share => share.code)) &&
      data.shares.reduce((sum, share) => sum + Math.round(share.percent * 100), 0) <= 10000, { path: ['shares'] }),
  fee: feeTerms,
  rejected_application: retentionTerms, student: retentionTerms, fee_record: retentionTerms
};

export const programmeRuleKinds = ['eligibility','category','reservation','fee'];
const ruleKind = z.enum(Object.keys(terms));
const proposedRule = z.strictObject({
  programme_id: uuid.nullable().default(null), kind: ruleKind, effective_on: z.iso.date(),
  source: reason, terms: z.unknown()
});
const ruleColumns = `r.id,r.programme_id,r.kind,r.effective_on::text,r.source,r.terms,r.approved_by,
  r.approved_at,r.approval_reference,r.demo_only,r.version,r.created_by`;

export async function effectiveProgrammeRules(db, programme, today, production) {
  const rules = (await db.query(`SELECT DISTINCT ON (kind) id,kind,terms FROM rule_versions
    WHERE programme_id=$1 AND approved_at IS NOT NULL AND effective_on <= $2 AND (NOT demo_only OR NOT $3)
    ORDER BY kind,effective_on DESC`, [programme,today,Boolean(production)])).rows;
  const snapshot = Object.fromEntries(rules.map(({ id, kind, terms }) => [kind, { id, ...terms }]));
  const absent = programmeRuleKinds.filter(kind => !snapshot[kind]);
  if (absent.length) throw new Problem(422, 'RULES_NOT_APPROVED', 'This programme needs approved admissions rules.', {
    fields: Object.fromEntries(absent.map(kind => [kind,'approval_required']))
  });
  return snapshot;
}

function duplicate(error) {
  if (error.code === '23505') throw new Problem(409, 'MASTER_EXISTS', 'A record with this name, code or effective date already exists.');
  throw error;
}

export function campusMasterRoutes(router, secure) {
  router.get('/masters', secure(async (db, ctx) => {
    const scopes = requirePermissionScopes(ctx, 'structure.read', 'master');
    const result = {};
    for (const table of Object.keys(masters)) {
      const campus = table === 'campuses' ? 'm.id' : 'm.campus_id';
      const department = table === 'departments' ? 'm.id' : table === 'campuses' || table === 'rooms' ? 'NULL::uuid' : 'm.department_id';
      const rows = await db.query(`SELECT m.* FROM ${table} m
        CROSS JOIN LATERAL (SELECT ${campus} AS campus_id,${department} AS department_id) s
        WHERE ${scopeSQL('s', 1)} ORDER BY m.name,m.id LIMIT 500`, [scopes]);
      result[table] = rows.rows;
    }
    return result;
  }));

  router.post('/masters/:kind', secure(async (db, ctx, req) => {
    requirePermission(ctx, 'masters.manage', { type: 'master' });
    const kind = parse(z.enum(Object.keys(masters)), req.params.kind);
    const { schema, parent } = masters[kind];
    const data = parse(schema, req.body);
    if (kind==='rooms') await lockAcademics(db,ctx.organizationId);
    if (parent) {
      const [table, field] = parent;
      const row = await one(db, `SELECT * FROM ${table} WHERE id=$1`, [data[field]]);
      if (!row) throw missing(table, data[field]);
      for (const key of ['campus_id','department_id','programme_id']) {
        if (row[key]) data[key] = row[key];
      }
    }
    const columns = Object.keys(data);
    const row = await one(db, `INSERT INTO ${kind} (organization_id,created_by,updated_by,${columns.join(',')})
      VALUES ($1,$2,$2,${columns.map((_, index) => '$' + (index + 3)).join(',')}) RETURNING *`,
    [ctx.organizationId,ctx.actorId,...Object.values(data)]).catch(duplicate);
    await audit(db, ctx, 'master.created', kind, row.id);
    return { http: 201, body: row };
  }));

  router.patch('/masters/rooms/:id', secure(async (db,ctx,req)=>{
    const id = parse(uuid,req.params.id);
    requirePermission(ctx,'masters.manage',{ type:'room',id });
    const version = wantedVersion(req);
    const schema = masters.rooms.schema.omit({ campus_id:true }).partial().refine(data=>Object.keys(data).length>0);
    const data = parse(schema,req.body);
    await lockAcademics(db,ctx.organizationId);
    const room = await one(db,'SELECT * FROM rooms WHERE id=$1 FOR UPDATE',[id]);
    if (!room) throw missing('room',id);
    checkVersion(version,room);
    const columns = Object.keys(data).map((key,i)=>key+'=$'+(i+3));
    const row = await one(db,`UPDATE rooms SET ${columns.join(',')},version=version+1,
      updated_at=clock_timestamp(),updated_by=$2 WHERE id=$1 RETURNING *`,
    [id,ctx.actorId,...Object.values(data)]).catch(duplicate);
    await recheckResource(db,'room_id',id);
    await audit(db,ctx,'master.updated','room',id,{ changes:{ fields:Object.keys(data) } });
    return row;
  }));

  router.get('/intakes', secure(async (db, ctx, req) => {
    const { own, purpose } = parse(z.strictObject({ own: z.literal('true').optional(),
      purpose: z.enum(['applications.manage','enquiries.manage']).optional() }), req.query);
    const scopes = own ? null : requirePermissionScopes(ctx, purpose ?? 'applications.manage', 'intake');
    if (own) {
      const org = { organization_id: ctx.organizationId, campus_id: ctx.organizationId };
      requirePermission(ctx, 'applications.own.create', { type: 'intake', scope: org });
    }
    const rows = await db.query(`SELECT ${intakeColumns}, p.name AS programme,c.name AS campus FROM intakes i
      JOIN organizations o ON o.id=i.organization_id JOIN programmes p ON p.id=i.programme_id
      JOIN campuses c ON c.id=i.campus_id
      WHERE ${own ? 'i.public_open AND (now() AT TIME ZONE o.timezone)::date BETWEEN i.opens_on AND i.closes_on' : scopeSQL('i', 1)}
      ORDER BY c.name,i.starts_on,p.name,i.id LIMIT 100`, own ? [] : [scopes]);
    return { items: rows.rows };
  }));

  router.get('/settings/rules', secure(async (db, ctx, req) => {
    const { after } = parse(z.strictObject({ after: uuid.optional() }), req.query);
    const scope = { organization_id: ctx.organizationId };
    if (ctx.grants.some(g => g.role === 'system_admin')) requirePermission(ctx, 'rules.propose', { type: 'rule' });
    else if (!ctx.grants.some(g => g.role === 'registrar')) throw forbidden('rule');
    const grants = JSON.stringify(ctx.grants.filter(g => g.role === 'registrar' || g.role === 'system_admin'));
    const rows = await db.query(`SELECT ${ruleColumns},p.name AS programme,c.name AS campus
      FROM rule_versions r LEFT JOIN programmes p ON p.id=r.programme_id LEFT JOIN campuses c ON c.id=p.campus_id
      WHERE r.organization_id=$1 AND ${scopeSQL('p', 2)} AND ($3::uuid IS NULL OR r.id>$3)
      ORDER BY r.id LIMIT 101`, [scope.organization_id,grants,after ?? null]);
    return { items: rows.rows.slice(0,100), next_cursor: rows.rows.length > 100 ? rows.rows[99].id : null };
  }));

  router.post('/settings/rules', secure(async (db, ctx, req) => {
    requirePermission(ctx, 'rules.propose', { type: 'rule' });
    const body = parse(proposedRule, req.body);
    const institutional = !programmeRuleKinds.includes(body.kind);
    if (institutional !== (body.programme_id === null)) {
      throw new Problem(400, 'INVALID_RULE_SCOPE', 'Choose the programme for admissions rules and organization scope for retention.');
    }
    const value = parse(terms[body.kind], body.terms);
    const today = (await one(db, "SELECT (now() AT TIME ZONE timezone)::date::text AS today FROM organizations")).today;
    if (body.effective_on < today) throw new Problem(422, 'EFFECTIVE_DATE_PAST', 'Choose today or a future effective date.');
    if (!institutional && !await one(db, 'SELECT id FROM programmes WHERE id=$1', [body.programme_id])) {
      throw missing('programme', body.programme_id);
    }
    const row = await one(db, `INSERT INTO rule_versions (organization_id,programme_id,kind,effective_on,source,terms,created_by,updated_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$7) RETURNING id,version`,
    [ctx.organizationId,body.programme_id,body.kind,body.effective_on,body.source,value,ctx.actorId]).catch(duplicate);
    await audit(db, ctx, 'rule.proposed', 'rule', row.id, { changes: { kind: body.kind } });
    return { http: 201, body: row };
  }));

  router.post('/settings/rules/:id/approve', secure(async (db, ctx, req) => {
    const id = parse(uuid, req.params.id);
    const { approval_reference } = parse(z.strictObject({ approval_reference: reason }), req.body);
    const row = await one(db, `SELECT r.*,p.campus_id,p.department_id,
      r.effective_on >= (now() AT TIME ZONE o.timezone)::date AS current_date_valid
      FROM rule_versions r LEFT JOIN programmes p ON p.id=r.programme_id JOIN organizations o ON o.id=r.organization_id
      WHERE r.id=$1 FOR UPDATE OF r`, [id]);
    if (!row) throw missing('rule', id);
    if (row.programme_id) requireResourcePermission(ctx, 'rules.approve', { type: 'rule', id, scope: row });
    else requirePermission(ctx, 'rules.approve', { type: 'rule', id });
    if (row.created_by === ctx.actorId) throw forbidden('rule', id, 'SELF_APPROVAL');
    checkVersion(wantedVersion(req), row);
    if (row.approved_at) throw new Problem(409, 'ALREADY_APPROVED', 'This version has already been approved.');
    if (!row.current_date_valid) throw new Problem(422, 'EFFECTIVE_DATE_PAST', 'Propose a version with a current effective date.');
    const approved = await one(db, `UPDATE rule_versions SET approved_at=clock_timestamp(),approved_by=$2,approval_reference=$3,
      updated_by=$2,updated_at=clock_timestamp(),version=version+1 WHERE id=$1 RETURNING id,version,approved_at`, [id,ctx.actorId,approval_reference]);
    await audit(db, ctx, 'rule.approved', 'rule', id, { changes: { kind: row.kind } });
    return approved;
  }));
}
