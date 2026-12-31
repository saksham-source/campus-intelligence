import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { audit } from './audit.js';
import { birthDate, mobile, mobileKey, nameKey, protect, reveal } from './admissions-fields.js';
import { applicationPermission, createDraft } from './applications.js';
import { findIntake, openIntake } from './campus-masters.js';
import { one } from './db.js';
import { checkVersion, label, missing, page, paginate, parse, Problem, reason, uuid, wantedVersion } from './errors.js';
import { requirePermissionScopes, requireResourcePermission, scopeSQL } from './permissions.js';

const type = 'enquiry';
const capability = 'enquiries.manage';
export const enquiryInput = { intake_id: uuid, full_name: label, mobile, birth_date: birthDate.optional() };
const followUp = { owner_id: uuid, next_contact: z.iso.date() };
const staffEnquiry = z.strictObject({ ...enquiryInput, ...followUp,
  channel: z.enum(['call','walk_in']) }).partial({ owner_id: true });
const mergeInput = z.strictObject({ duplicate_id: uuid, duplicate_version: z.number().int().positive(), reason });

async function ownersFor(db, intake, owner) {
  const available = await db.query(`SELECT u.id,u.name,bool_or(g.campus_id IS NOT NULL) AS campus_specific,
    bool_or(g.department_id IS NOT NULL) AS department_specific
    FROM users u JOIN role_grants g ON g.user_id=u.id
    WHERE u.status='active' AND g.role IN ('admissions','admissions_head') AND ($3::uuid IS NULL OR u.id=$3)
      AND (g.campus_id IS NULL OR g.campus_id=$1) AND (g.department_id IS NULL OR g.department_id=$2)
      AND (g.ends_at IS NULL OR g.ends_at>clock_timestamp())
    GROUP BY u.id,u.name ORDER BY campus_specific DESC,department_specific DESC,u.name,u.id LIMIT 100`,
  [intake.campus_id,intake.department_id,owner ?? null]);
  return available.rows.map(({ id,name }) => ({ id,name }));
}

async function ownerFor(db,intake,owner) {
  const [available] = await ownersFor(db,intake,owner);
  if (!available) throw new Problem(422,'ENQUIRY_OWNER_UNAVAILABLE','An active admissions owner is required for this intake.');
  return available.id;
}

export async function captureEnquiry(db, ctx, intake, data, settings) {
  const id = randomUUID();
  if (data.birth_date && data.birth_date >= intake.today) {
    throw new Problem(422,'INVALID_BIRTH_DATE','Enter a birth date in the past.',{ fields: { birth_date: 'past_date_required' } });
  }
  const owner = await ownerFor(db,intake,data.owner_id ?? (data.channel !== 'public' ? ctx.actorId : null));
  if (data.next_contact && data.next_contact < intake.today) {
    throw new Problem(422,'FOLLOWUP_IN_PAST','Choose today or a future follow-up date.');
  }
  const row = await one(db, `INSERT INTO enquiries (id,organization_id,campus_id,department_id,programme_id,intake_id,
    owner_id,channel,full_name,name_key,mobile_key,mobile_secret,birth_date,next_contact,created_by,updated_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,coalesce($14::date,$15::date+1),$16,$16) RETURNING *`,
  [id,ctx.organizationId,intake.campus_id,intake.department_id,intake.programme_id,intake.id,owner,data.channel,data.full_name,
    nameKey(settings,ctx.organizationId,data.full_name),mobileKey(settings,ctx.organizationId,data.mobile),
    protect(settings,ctx.organizationId,id,'mobile_secret',data.mobile),data.birth_date ?? null,data.next_contact ?? null,
    intake.today,ctx.actorId]);
  await audit(db,ctx,'enquiry.captured',type,id,{ changes: { channel: row.channel, owner_id: owner, next_contact: row.next_contact } });
  return row;
}

function authorize(ctx, row) {
  requireResourcePermission(ctx,capability,{ type, id: row.id, scope: row });
}

async function getEnquiry(db, ctx, id, lock = false) {
  const row = await one(db,`SELECT * FROM enquiries WHERE id=$1${lock ? ' FOR UPDATE' : ''}`,[id]);
  if (!row) throw missing(type,id);
  authorize(ctx,row);
  return row;
}

const view = (settings, row) => ({
  id: row.id, full_name: row.full_name, mobile: reveal(settings,row,'mobile_secret'), birth_date: row.birth_date,
  owner_id: row.owner_id, next_contact: row.next_contact, channel: row.channel, version: row.version,
  intake_id: row.intake_id, campus_id: row.campus_id, merged_into: row.merged_into, merge_reason:row.merge_reason, owner: row.owner,
  campus: row.campus, programme: row.programme, has_duplicates: row.has_duplicates, anonymized: Boolean(row.anonymized_at)
});

const similarSQL = (a,b) => `(${a}.mobile_key=${b}.mobile_key OR
  (${a}.name_key=${b}.name_key AND ${a}.birth_date=${b}.birth_date))`;

function activeEnquiry(row) {
  if (row.merged_into || row.anonymized_at) throw new Problem(409,'INVALID_STATE','Open the active enquiry to continue.');
}

async function canonicalApplication(db, applicationId) {
  return one(db,`WITH RECURSIVE lineage AS (
    SELECT * FROM applications WHERE id=$1
    UNION ALL SELECT a.* FROM applications a JOIN lineage l ON a.id=l.merged_into
  ) SELECT * FROM lineage WHERE merged_into IS NULL`,[applicationId]);
}

export function enquiryRoutes(router, secure, settings) {
  router.get('/enquiries',secure(async (db,ctx,req) => {
    const { limit=25,cursor,campus_id } = parse(page.extend({ campus_id: uuid.optional() }),req.query);
    const scopes = requirePermissionScopes(ctx,capability,type);
    const rows = await db.query(`SELECT e.*,u.name AS owner,c.name AS campus,p.name AS programme,
      EXISTS (SELECT FROM enquiries d WHERE d.id<>e.id AND d.merged_into IS NULL
        AND ${scopeSQL('d',1)} AND ${similarSQL('d','e')}) AS has_duplicates
      FROM enquiries e JOIN users u ON u.id=e.owner_id JOIN campuses c ON c.id=e.campus_id
      JOIN programmes p ON p.id=e.programme_id
      WHERE e.merged_into IS NULL AND e.anonymized_at IS NULL AND ${scopeSQL('e',1)}
        AND ($2::uuid IS NULL OR e.id>$2) AND ($3::uuid IS NULL OR e.campus_id=$3)
      ORDER BY e.id LIMIT $4`,[scopes,cursor ?? null,campus_id ?? null,limit+1]);
    await audit(db,ctx,'enquiry.list_read',type,null,{ changes: { count: Math.min(rows.rowCount,limit) } });
    return paginate(rows.rows.map(row => view(settings,row)),limit);
  }));

  router.post('/enquiries',secure(async (db,ctx,req) => {
    const body = parse(staffEnquiry,req.body);
    const intake = await findIntake(db,body.intake_id,true);
    requireResourcePermission(ctx,capability,{ type, scope: intake });
    return { http: 201, body: view(settings,await captureEnquiry(db,ctx,intake,body,settings)) };
  }));

  router.get('/enquiries/:id',secure(async (db,ctx,req) => {
    const row = await getEnquiry(db,ctx,parse(uuid,req.params.id),true);
    const scopes = requirePermissionScopes(ctx,capability,type);
    const duplicates = await db.query(`SELECT d.*,u.name AS owner,c.name AS campus,p.name AS programme
      FROM enquiries e JOIN enquiries d ON d.id<>e.id AND d.merged_into IS NULL AND ${similarSQL('d','e')}
      JOIN users u ON u.id=d.owner_id JOIN campuses c ON c.id=d.campus_id JOIN programmes p ON p.id=d.programme_id
      WHERE e.id=$1 AND ${scopeSQL('d',2)}
      ORDER BY (d.intake_id=e.intake_id) DESC,d.created_at,d.id LIMIT 25`,[row.id,scopes]);
    const histories = await db.query(`WITH RECURSIVE lineage AS (
      SELECT * FROM enquiries WHERE id=$1 UNION ALL SELECT e.* FROM enquiries e JOIN lineage l ON e.merged_into=l.id
    ) SELECT l.*,u.name AS owner FROM lineage l JOIN users u ON u.id=l.owner_id ORDER BY created_at,id`,[row.id]);
    const historyIds = histories.rows.map(record => record.id);
    const activity = await db.query(`SELECT action,object_id,actor_id,occurred_at,changes FROM audit_events
      WHERE object_type='enquiry' AND object_id=ANY($1::uuid[]) AND action IN
        ('enquiry.captured','enquiry.followup_updated','enquiry.merged','enquiry.converted')
      ORDER BY occurred_at,id`,[historyIds]);
    const linked = await one(db,'SELECT application_id FROM enquiry_applications WHERE enquiry_id=$1',[row.id]);
    const application = linked && await canonicalApplication(db,linked.application_id);
    const owners = !row.merged_into && !row.anonymized_at ? await ownersFor(db,row) : [];
    await audit(db,ctx,'enquiry.read',type,row.id);
    return { ...view(settings,row), duplicates: duplicates.rows.map(match => view(settings,match)),
      history: histories.rows.map(record => view(settings,record)), activity: activity.rows, owners,
      application: application ? { id: application.id, application_no: application.application_no } : null };
  }));

  router.patch('/enquiries/:id/follow-up',secure(async (db,ctx,req) => {
    const row = await getEnquiry(db,ctx,parse(uuid,req.params.id),true);
    activeEnquiry(row);
    checkVersion(wantedVersion(req),row);
    const body = parse(z.strictObject({ ...followUp, birth_date:birthDate }).partial().refine(data => Object.keys(data).length > 0),req.body);
    const intake = await findIntake(db,row.intake_id);
    const owner = await ownerFor(db,intake,body.owner_id ?? row.owner_id);
    const next = body.next_contact ?? row.next_contact;
    const dob = body.birth_date ?? row.birth_date;
    if (dob && dob >= intake.today) throw new Problem(422,'INVALID_BIRTH_DATE','Enter a birth date in the past.');
    if (body.birth_date && await one(db,'SELECT application_id FROM enquiry_applications WHERE enquiry_id=$1',[row.id])) {
      throw new Problem(409,'APPLICATION_LINKED','The birth date cannot change after conversion.');
    }
    if (next < intake.today) throw new Problem(422,'FOLLOWUP_IN_PAST','Choose today or a future follow-up date.');
    const updated = await one(db,`UPDATE enquiries SET owner_id=$2,next_contact=$3,updated_by=$4,birth_date=$5,
      updated_at=clock_timestamp(),version=version+1 WHERE id=$1 RETURNING *`,[row.id,owner,next,ctx.actorId,dob]);
    await audit(db,ctx,'enquiry.followup_updated',type,row.id,{ changes: { owner_id: owner,next_contact: next } });
    return view(settings,updated);
  }));

  router.post('/enquiries/:id/merge',secure(async (db,ctx,req) => {
    const id = parse(uuid,req.params.id);
    const body = parse(mergeInput,req.body);
    const rows = (await db.query('SELECT * FROM enquiries WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
      [[id,body.duplicate_id]])).rows;
    const primary = rows.find(row => row.id === id);
    const other = rows.find(row => row.id === body.duplicate_id);
    if (!primary || !other || primary.id === other.id) throw missing(type,id);
    for (const row of rows) authorize(ctx,row);
    if (other.merged_into === id) return view(settings,primary);
    for (const row of rows) activeEnquiry(row);
    checkVersion(wantedVersion(req),primary);
    checkVersion(body.duplicate_version,other);
    const linked = await one(db,'SELECT enquiry_id FROM enquiry_applications WHERE enquiry_id=ANY($1::uuid[])',[[id,other.id]]);
    if (linked || primary.intake_id !== other.intake_id
      || (!primary.mobile_key.equals(other.mobile_key) && !(primary.birth_date && primary.birth_date === other.birth_date
        && primary.name_key.equals(other.name_key)))) {
      throw new Problem(422,'MERGE_NOT_ALLOWED','Join matching enquiries for the same intake before conversion.');
    }
    await db.query(`UPDATE enquiries SET merged_into=$2,updated_by=$3,updated_at=clock_timestamp(),
      merge_reason=$4,version=version+1 WHERE id=$1`,[other.id,id,ctx.actorId,body.reason]);
    const updated = await one(db,`UPDATE enquiries SET updated_by=$2,updated_at=clock_timestamp(),
      version=version+1 WHERE id=$1 RETURNING *`,[id,ctx.actorId]);
    await audit(db,ctx,'enquiry.merged',type,id,{ changes: { merged_id: other.id,owner_id: primary.owner_id,next_contact: primary.next_contact } });
    return view(settings,updated);
  }));

  router.post('/enquiries/:id/convert',secure(async (db,ctx,req) => {
    const row = await getEnquiry(db,ctx,parse(uuid,req.params.id),true);
    activeEnquiry(row);
    applicationPermission(ctx,'manage',row);
    const linked = await one(db,'SELECT application_id FROM enquiry_applications WHERE enquiry_id=$1',[row.id]);
    if (linked) {
      const existing = await canonicalApplication(db,linked.application_id);
      return { id: existing.id, application_no: existing.application_no };
    }
    checkVersion(wantedVersion(req),row);
    const { reviewed_matches } = parse(z.strictObject({ reviewed_matches:z.boolean().optional() }),req.body ?? {});
    if (!reviewed_matches && await one(db,`SELECT d.id FROM enquiries e JOIN enquiries d
      ON d.intake_id=e.intake_id AND d.id<>e.id AND d.merged_into IS NULL AND ${similarSQL('d','e')} WHERE e.id=$1 LIMIT 1`,[row.id])) {
      throw new Problem(409,'ENQUIRY_DUPLICATES','Review the matching enquiries before converting this record.');
    }
    if (!row.birth_date) throw new Problem(422,'BIRTH_DATE_REQUIRED','Record the applicant’s birth date before converting this enquiry.');
    const intake = await findIntake(db,row.intake_id,true);
    openIntake(intake);
    const app = await createDraft(db,ctx,settings,intake,{
      full_name: row.full_name,birth_date: row.birth_date,mobile: reveal(settings,row,'mobile_secret')
    },{ assigned: row.owner_id,key: row.mobile_key,reuse: true });
    if (app.anonymized_at || app.status === 'rejected') {
      throw new Problem(409,'APPLICATION_CLOSED','An application already exists and has a final decision.');
    }
    await db.query(`INSERT INTO enquiry_applications (organization_id,intake_id,enquiry_id,application_id)
      VALUES ($1,$2,$3,$4)`,[ctx.organizationId,row.intake_id,row.id,app.id]);
    await audit(db,ctx,'enquiry.converted',type,row.id,{ changes: { application_id: app.id } });
    return { id: app.id,application_no: app.application_no };
  }));
}
