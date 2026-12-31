import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { audit } from './audit.js';
import { decisionView } from './admission-decisions.js';
import { applicationStatuses, closeWaitingSpot, documentReviewStates, expiryFor } from './admission-status.js';
import { ageOn, draftFields, mobile, mobileKey, nameKey, protect, reveal } from './admissions-fields.js';
import { effectiveProgrammeRules, findIntake, openIntake } from './campus-masters.js';
import { one } from './db.js';
import { checkVersion, forbidden, missing, page, paginate, parse, Problem, reason, uuid, wantedVersion } from './errors.js';
import { idempotent } from './idempotency.js';
import { allows, capabilities, requirePermission, requirePermissionScopes, requireResourcePermission, scopeSQL } from './permissions.js';

const type = 'application';
const duplicate = () => new Problem(409, 'POSSIBLE_DUPLICATE', 'An application already matches this intake, mobile and birth date.');
const editable = ['draft','submitted','in_review'];
const review = z.strictObject({ reason });
const merge = z.strictObject({ duplicate_id: uuid, duplicate_version: z.number().int().positive(), reason });

export function applicationPermission(ctx, action, row) {
  const own = ['read','edit','upload'].includes(action) && allows(ctx, 'applications.own.' + action, row);
  if (own) return true;
  const cap = { read: 'admissions.read', edit: 'applications.manage', upload: 'applications.manage',
    documents: 'documents.review', reject: 'applications.reject', manage: 'applications.manage' }[action];
  // Give applicants the same response for an inaccessible application and an unknown ID.
  if (ctx.verifiedMobileUserId && !ctx.grants.some(grant => grant.campus_id || ['registrar','admissions_head','accounts','finance_head'].includes(grant.role))) {
    throw missing(type, row.id);
  }
  requireResourcePermission(ctx, cap, { type, id: row.id, scope: row });
  return false;
}

export async function getApplication(db, ctx, id, action, lock = false) {
  const row = await one(db, `SELECT * FROM applications WHERE id=$1${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!row) throw missing(type, id);
  const own = applicationPermission(ctx, action, row);
  if (own && (row.anonymized_at || row.status === 'merged')) throw missing(type, id);
  return { row, own };
}

const summary = row => ({
  id: row.id, application_no: row.application_no, full_name: row.full_name, status: row.status, campus_id: row.campus_id,
  intake_id: row.intake_id, assigned_to: row.assigned_to, updated_at: row.updated_at, version: row.version,
  campus: row.campus, programme: row.programme, intake: row.intake, anonymized: Boolean(row.anonymized_at)
});

function appDetails(settings, row) {
  return { ...summary(row), birth_date: row.birth_date, address: row.address, result: row.result === null ? null : Number(row.result),
    category: row.category, contact: reveal(settings,row,'contact_secret'), mobile: reveal(settings,row,'mobile_secret'),
    closure_reason: row.closure_reason, closure_deadline: row.closure_deadline, information_request: row.information_request,
    rejection_reason: row.rejection_reason, rejected_at: row.rejected_at, merged_into: row.merged_into,
    checklist: row.checklist, rule_snapshot: row.rule_snapshot };
}

export async function checkedDraft(db, settings, intake, data, complete = false) {
  const date = data.birth_date;
  if (date && (date < '1900-01-01' || date >= intake.today)) {
    throw new Problem(422, 'INVALID_BIRTH_DATE', 'Enter a birth date in the past.', { fields: { birth_date: 'past_date_required' } });
  }
  const rules = await effectiveProgrammeRules(db, intake.programme_id,intake.today,settings.production);
  if (data.category && !rules.category.codes.includes(data.category)) {
    throw new Problem(422, 'INVALID_CATEGORY', 'Choose a category approved for this programme.', { fields: { category: 'not_configured' } });
  }
  if (complete) {
    const mandatory = ['full_name','birth_date','address','result','category'];
    if (date && ageOn(date, intake.today) < 18) mandatory.push('contact');
    const absent = mandatory.filter(key => data[key] == null);
    if (!data.owner_id || !data.mobile_key) absent.push('verified_mobile');
    if (absent.length) throw new Problem(422, 'APPLICATION_INCOMPLETE', 'Complete the required fields and verify the applicant’s mobile.',
      { fields: Object.fromEntries(absent.map(field => [field,'required'])) });
  }
  return rules;
}

function editableDraft(row) {
  if (row.status !== 'draft' || row.anonymized_at) throw new Problem(409, 'INVALID_STATE', 'Only a draft can be edited.');
}

async function matchByMobileAndBirth(db, intakeId, mobile, dob) {
  if (!mobile || !dob) return null;
  return one(db, `SELECT * FROM applications WHERE intake_id=$1 AND mobile_key=$2 AND birth_date=$3
    AND merged_into IS NULL FOR UPDATE`, [intakeId,mobile,dob]);
}

export async function createDraft(db, ctx, settings, intake, data, { owner = null, assigned = null, key = null, reuse = false } = {}) {
  const id = randomUUID();
  const fullName = data.full_name ?? null;
  const insert = await one(db, `INSERT INTO applications
    (id,organization_id,campus_id,department_id,programme_id,intake_id,owner_id,assigned_to,full_name,name_key,birth_date,
      mobile_key,mobile_secret,address,result,category,contact_secret,checklist,created_by,updated_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$19)
    ON CONFLICT DO NOTHING RETURNING *`, [
    id,ctx.organizationId,intake.campus_id,intake.department_id,intake.programme_id,intake.id,owner,assigned,
    fullName,fullName && nameKey(settings,ctx.organizationId,fullName),data.birth_date ?? null,key,
    protect(settings,ctx.organizationId,id,'mobile_secret',data.mobile),data.address ?? null,data.result ?? null,
    data.category ?? null,protect(settings,ctx.organizationId,id,'contact_secret',data.contact),intake.checklist,ctx.actorId
  ]);
  if (insert) {
    await audit(db, ctx, 'application.draft_created', type, insert.id, { changes: { intake_id: intake.id } });
    return insert;
  }
  const existing = await matchByMobileAndBirth(db,intake.id,key,data.birth_date) ??
    (!data.birth_date && owner && await one(db, `SELECT * FROM applications WHERE intake_id=$1
      AND owner_id=$2 AND status='draft' AND birth_date IS NULL FOR UPDATE`, [intake.id,owner]));
  if (!existing || !reuse) throw duplicate();
  if (owner && existing.owner_id !== owner) {
    if (existing.full_name && (!fullName || !existing.name_key.equals(nameKey(settings,ctx.organizationId,fullName)))) {
      throw new Problem(422,'CLAIM_DETAILS_REQUIRED','Enter the name used on this application or contact admissions to recover it.',
        { fields:{ full_name:'confirmation_required' } });
    }
    if (existing.owner_id || existing.status !== 'draft' || !existing.mobile_key?.equals(key)) throw duplicate();
    const claimed = await one(db, `UPDATE applications SET owner_id=$2,updated_at=clock_timestamp(),updated_by=$2,
      version=version+1 WHERE id=$1 RETURNING *`, [existing.id,owner]);
    await audit(db, ctx, 'application.claimed_by_verified_mobile', type, existing.id);
    return claimed;
  }
  return existing;
}

function stateMessage(app, docs, decision, own) {
  if (app.anonymized_at) return 'Personal data has been removed under the retention policy.';
  if (app.status === 'merged') return 'Review the primary application for current actions.';
  if (app.status === 'rejected') return 'Review the registrar’s decision.';
  if (app.status === 'expired') return own ? 'Contact admissions about future intakes or waiting list options.' : 'Review the waiting list for the next eligible applicant.';
  if (app.status === 'withdrawn') return 'Your application is closed.';
  if (app.status === 'enrolled') return 'Your enrollment is confirmed.';
  if (decision.deadline_passed) return 'The deadline has passed. This application is awaiting closure.';
  if (app.status === 'offered') return 'Review the offer and fee plan, then respond by the reply deadline.';
  if (app.status === 'accepted') return 'Pay the first instalment in full before the seat hold deadline to confirm enrollment.';
  if (decision.waiting_list) return 'Admissions will contact you if the registrar can offer you a seat.';
  if (app.status === 'draft') return 'Save your details, upload the checklist files and submit when ready.';
  if (docs.some(doc => ['returned','unavailable','failed'].includes(doc.status))) return 'Replace the files marked for reupload.';
  if (app.checklist.some(kind => !docs.find(doc => doc.kind === kind))) return 'Upload the missing checklist files.';
  if (app.information_request) return 'Contact admissions with the information requested by the registrar.';
  return docs.some(doc => doc.status !== 'verified') ? 'Admissions will review the uploaded files.' : 'Your documents are verified. Wait for the registrar’s decision.';
}

export function applicationRoutes(router, secure, settings, documentView) {
  router.get('/applications', secure(async (db, ctx, req) => {
    const filters = parse(page.extend({ own: z.literal('true').optional(), campus_id: uuid.optional(), programme_id: uuid.optional(),
      status: z.enum(applicationStatuses).optional(), owner: z.union([uuid,z.literal('me')]).optional(),
      waiting_days_gt: z.string().regex(/^\d{1,4}$/).transform(Number).optional(),
      q: z.string().trim().min(2).max(120).optional() }), req.query);
    const { limit = 25, own, cursor, campus_id, programme_id, status, owner, waiting_days_gt, q } = filters;
    const scopes = own ? null : requirePermissionScopes(ctx, 'admissions.read', type);
    if (own && (!ctx.verifiedMobileUserId || !capabilities(ctx).includes('applications.own.read'))) throw missing(type);
    const rows = (await db.query(`SELECT a.*,c.name AS campus,p.name AS programme,i.name AS intake FROM applications a
      JOIN campuses c ON c.id=a.campus_id JOIN programmes p ON p.id=a.programme_id JOIN intakes i ON i.id=a.intake_id
      WHERE (${own ? 'a.owner_id=$1::uuid AND a.merged_into IS NULL AND a.anonymized_at IS NULL' : scopeSQL('a',1)})
        AND ($2::uuid IS NULL OR a.id>$2) AND ($3::uuid IS NULL OR a.campus_id=$3)
        AND ($4::uuid IS NULL OR a.programme_id=$4) AND ($5::text IS NULL OR a.status=$5)
        AND ($6::uuid IS NULL OR a.assigned_to=$6) AND ($7::int IS NULL OR a.updated_at<clock_timestamp()-$7*interval '1 day')
        AND ($8::text IS NULL OR position(lower($8) IN lower(a.application_no))>0 OR position(lower($8) IN lower(a.full_name))>0)
      ORDER BY a.id LIMIT $9`, [own ? ctx.actorId : scopes,cursor ?? null,campus_id ?? null,programme_id ?? null,
      status ?? null,owner === 'me' ? ctx.actorId : owner ?? null,waiting_days_gt ?? null,q ?? null,limit+1])).rows;
    await audit(db, ctx, 'application.list_read', type, null, { changes: { count: Math.min(rows.length,limit) } });
    return paginate(rows.map(summary),limit);
  }));

  router.post('/applications', secure(async (db, ctx, req) => {
    const body = parse(z.strictObject({ ...draftFields, intake_id: uuid, programme_id: uuid.optional(), mobile: mobile.optional() }), req.body);
    const intake = await findIntake(db, body.intake_id, true);
    const own = Boolean(ctx.verifiedMobileUserId);
    if (own) requirePermission(ctx,'applications.own.create',{ type, scope: intake });
    else requireResourcePermission(ctx,'applications.manage',{ type, scope: intake });
    if (body.programme_id && body.programme_id !== intake.programme_id) throw missing('intake', intake.id);
    const key = body.mobile ? mobileKey(settings,ctx.organizationId,body.mobile) : ctx.user.verified_mobile_key;
    if (own && (!key || !key.equals(ctx.user.verified_mobile_key))) {
      throw new Problem(422, 'MOBILE_NOT_VERIFIED', 'Use the mobile number verified for this session.');
    }
    const result = await idempotent(db,ctx,req,settings,'application.create',body,async () => {
      openIntake(intake);
      await checkedDraft(db,settings,intake,body);
      const app = await createDraft(db,ctx,settings,intake,body,{ key, owner: own ? ctx.actorId : null,
        assigned: own ? null : ctx.actorId, reuse: own });
      return { id: app.id };
    });
    const { row } = await getApplication(db,ctx,result.id,'read');
    return { http: 201, body: { ...summary(row), missing_documents: row.checklist } };
  }));

  router.get('/applications/:id', secure(async (db, ctx, req) => {
    const { row, own } = await getApplication(db,ctx,parse(uuid,req.params.id),'read',true);
    const intake = await findIntake(db,row.intake_id);
    const { current, history } = await documentView(db,settings,row,own);
    const category = await one(db, `SELECT terms FROM rule_versions WHERE programme_id=$1 AND kind='category'
      AND approved_at IS NOT NULL AND effective_on<=$2 AND (NOT demo_only OR NOT $3) ORDER BY effective_on DESC LIMIT 1`,
    [intake.programme_id,intake.today,settings.production]);
    const related = !own && (await db.query(`WITH RECURSIVE lineage AS (
      SELECT id,application_no FROM applications WHERE merged_into=$1
      UNION ALL SELECT a.id,a.application_no FROM applications a JOIN lineage l ON a.merged_into=l.id
    ) SELECT * FROM lineage ORDER BY application_no`,[row.id])).rows;
    const decision = await decisionView(db,ctx,settings,row,intake,own,current);
    await audit(db,ctx,'application.read',type,row.id);
    return { ...appDetails(settings,row), documents: current, document_history: history, merged_applications: related || [], merge_reason: own ? undefined : row.merge_reason,
      categories: category?.terms.codes ?? [], today: intake.today, is_open: intake.is_open, ...decision, next_action: stateMessage(row,current,decision,own) };
  }));

  router.patch('/applications/:id', secure(async (db, ctx, req) => {
    const { row } = await getApplication(db,ctx,parse(uuid,req.params.id),'edit',true);
    checkVersion(wantedVersion(req),row);
    editableDraft(row);
    const body = parse(z.strictObject(draftFields).refine(value => Object.keys(value).length > 0),req.body);
    const intake = await findIntake(db,row.intake_id,true);
    openIntake(intake);
    const fields = { ...appDetails(settings,row), ...body };
    await checkedDraft(db,settings,intake,fields);
    const updated = await one(db, `UPDATE applications SET full_name=$2,name_key=$3,birth_date=$4,address=$5,
      result=$6,category=$7,contact_secret=$8,version=version+1,updated_by=$9,updated_at=clock_timestamp()
      WHERE id=$1 RETURNING *`, [row.id,fields.full_name,fields.full_name && nameKey(settings,ctx.organizationId,fields.full_name),
      fields.birth_date,fields.address,fields.result,fields.category,protect(settings,ctx.organizationId,row.id,'contact_secret',fields.contact),
      ctx.actorId]).catch(error => { if (error.code === '23505') throw duplicate(); throw error; });
    await audit(db,ctx,'application.draft_saved',type,row.id,{ changes: { fields: Object.keys(body) } });
    return summary(updated);
  }));

  router.post('/applications/:id/submit', secure(async (db, ctx, req) => {
    const { row } = await getApplication(db,ctx,parse(uuid,req.params.id),'edit',true);
    if (row.status === 'submitted') return summary(row);
    checkVersion(wantedVersion(req),row);
    editableDraft(row);
    const intake = await findIntake(db,row.intake_id,true);
    openIntake(intake);
    const snapshot = await checkedDraft(db,settings,intake,{ ...row, contact: reveal(settings,row,'contact_secret') },true);
    const result = await one(db, `UPDATE applications SET status='submitted',rule_snapshot=$2,version=version+1,
      updated_at=clock_timestamp(),updated_by=$3 WHERE id=$1 RETURNING *`, [row.id,snapshot,ctx.actorId]);
    await audit(db,ctx,'application.submitted',type,row.id);
    return summary(result);
  }));

  router.post('/applications/:id/reject', secure(async (db, ctx, req) => {
    const { row } = await getApplication(db,ctx,parse(uuid,req.params.id),'reject',true);
    const body = parse(review,req.body);
    checkVersion(wantedVersion(req),row);
    if (!documentReviewStates.includes(row.status)) {
      throw new Problem(409,'INVALID_STATE','Only a submitted application can receive a final rejection.');
    }
    if (row.recommended_by === ctx.actorId) throw forbidden(type,row.id,'SELF_APPROVAL');
    if (await expiryFor(db,row.id)) throw new Problem(409,'DEADLINE_PASSED','The document deadline has passed.');
    if (await one(db, "SELECT id FROM private_files WHERE application_id=$1 AND status='pending' LIMIT 1", [row.id])) {
      throw new Problem(409,'UPLOAD_PENDING','Wait for the pending file checks before finalizing the decision.');
    }
    const updated = await one(db, `UPDATE applications SET status='rejected',rejected_at=clock_timestamp(),rejection_reason=$2,
      updated_at=clock_timestamp(),updated_by=$3,version=version+1 WHERE id=$1 RETURNING *`, [row.id,body.reason,ctx.actorId]);
    await closeWaitingSpot(db,row.id);
    await audit(db,ctx,'application.final_rejection',type,row.id,{ changes:body });
    return summary(updated);
  }));

  router.get('/applications/:id/duplicates', secure(async (db, ctx, req) => {
    const { row } = await getApplication(db,ctx,parse(uuid,req.params.id),'manage');
    const matches = await db.query(`SELECT * FROM applications WHERE intake_id=$1 AND id<>$2 AND merged_into IS NULL
      AND ($3::bytea=mobile_key OR (name_key=$4 AND birth_date=$5))
      ORDER BY created_at,id LIMIT 25`,[row.intake_id,row.id,row.mobile_key,row.name_key,row.birth_date]);
    await audit(db,ctx,'application.duplicates_reviewed',type,row.id,{ changes: { count: matches.rowCount } });
    return { items: matches.rows.map(match => ({ ...summary(match), birth_date: match.birth_date,
      mobile: reveal(settings,match,'mobile_secret') })) };
  }));

  router.post('/applications/:id/merge', secure(async (db, ctx, req) => {
    const id = parse(uuid,req.params.id);
    const body = parse(merge,req.body);
    const rows = (await db.query('SELECT * FROM applications WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
      [[id,body.duplicate_id]])).rows;
    const primary = rows.find(row => row.id === id);
    const other = rows.find(row => row.id === body.duplicate_id);
    if (!primary || !other || primary.id === other.id) throw missing(type,id);
    for (const row of rows) applicationPermission(ctx,'manage',row);
    if (other.merged_into === id) return { id, merged_id: other.id, version: primary.version };
    checkVersion(wantedVersion(req),primary);
    checkVersion(body.duplicate_version,other);
    if (primary.intake_id !== other.intake_id || !editable.includes(primary.status) || !editable.includes(other.status)
      || (primary.owner_id && other.owner_id && primary.owner_id !== other.owner_id)
      || (other.owner_id && primary.owner_id !== other.owner_id)
      || (other.status !== 'draft' && primary.status === 'draft')) {
      throw new Problem(422,'MERGE_NOT_ALLOWED','Keep the verified or further-advanced application as the primary record. Confirm both refer to the same applicant and intake.');
    }
    if (!primary.mobile_key?.equals(other.mobile_key ?? Buffer.alloc(0))
      && !(primary.birth_date && primary.birth_date === other.birth_date && primary.name_key?.equals(other.name_key ?? Buffer.alloc(0)))) {
      throw new Problem(422,'MERGE_NOT_ALLOWED','These applications do not share matching contact or identity details.');
    }
    await db.query(`UPDATE applications SET status='merged',merged_into=$2,version=version+1,
      updated_at=clock_timestamp(),updated_by=$3,merge_reason=$4 WHERE id=$1`,[other.id,id,ctx.actorId,body.reason]);
    const winner = await one(db,`UPDATE applications SET version=version+1,updated_at=clock_timestamp(),
      updated_by=$2 WHERE id=$1 RETURNING version`,[id,ctx.actorId]);
    await audit(db,ctx,'application.merged',type,id,{ changes: { merged_id: other.id } });
    return { id, merged_id: other.id, version: winner.version };
  }));
}
