import { enrollmentState } from './admission-enrollment.js';
import { z } from 'zod';
import { ageOn } from './admissions-fields.js';
import { audit } from './audit.js';
import { effectiveProgrammeRules, findIntake } from './campus-masters.js';
import { one } from './db.js';
import { checkVersion, forbidden, missing, page, paginate, parse, Problem, reason, uuid, wantedVersion } from './errors.js';
import { allows, requirePermissionScopes, requireResourcePermission, scopeSQL } from './permissions.js';
import { ensureFeePlan, quoteFeePlan } from './admission-fees.js';
import { closeApplication, closeWaitingSpot, documentNames, documentReviewStates, expiryFor, withdrawable } from './admission-status.js';

const lookup = z.union([uuid,z.string().regex(/^APP-[1-9][0-9]{0,19}$/)]);
const reply = z.iso.datetime({ offset:true }).transform(value => new Date(value).toISOString());
const scholarship = z.string().regex(/^[A-Z0-9_-]{1,30}$/).nullish();
const terms = z.strictObject({ section_id:uuid,reply_by:reply,fee_structure_id:uuid,scholarship_code:scholarship,
  reason:reason.default('The registrar approved admission to the selected section.') });
const confirmation = z.strictObject({ confirm:z.literal(true) });
const application = 'application';
const invalid = message => new Problem(409,'INVALID_STATE',message);
const expired = () => new Problem(409,'DEADLINE_PASSED','The deadline has passed. Refresh for the application status.');

const sectionCounts = `
  (SELECT count(*)::int FROM section_enrollments e WHERE e.section_id=s.id) AS enrolled,
  (SELECT count(*)::int FROM seat_holds h WHERE h.section_id=s.id AND h.status='active'
    AND h.expires_at>statement_timestamp()) AS active_holds`;

const seats = row => ({ ...row,free_seats:Math.max(0,row.capacity-row.enrolled-row.active_holds) });

async function lockSection(db, app, id) {
  const section = await one(db,'SELECT id FROM sections WHERE id=$1 AND intake_id=$2 FOR UPDATE',[id,app.intake_id]);
  if (!section) throw missing('section',id);
  // Take a new statement snapshot after acquiring the row lock so it includes the previous approval's hold.
  return seats(await one(db,`SELECT s.id,s.name,s.capacity,${sectionCounts} FROM sections s WHERE s.id=$1`,[id]));
}

async function applicationFor(db, ctx, req, cap, own = false, lock = true) {
  const ref = parse(lookup,req.params.id);
  const row = await one(db,`SELECT * FROM applications WHERE ${ref.startsWith('APP-') ? 'application_no' : 'id'}=$1${lock ? ' FOR UPDATE' : ''}`,[ref]);
  if (!row || row.anonymized_at) throw missing(application,ref);
  if (own) {
    if (!allows(ctx,cap,row) || row.status === 'merged') throw missing(application,ref);
  } else {
    if (ctx.verifiedMobileUserId && allows(ctx,'applications.own.read',row)) throw forbidden(application,row.id);
    if (ctx.verifiedMobileUserId && !ctx.grants.some(grant => ['registrar','admissions','admissions_head'].includes(grant.role))) {
      throw missing(application,ref);
    }
    requireResourcePermission(ctx,cap,{ type:application,id:row.id,scope:row });
  }
  return row;
}

async function checklistFor(db, id) {
  const { rows } = await db.query('SELECT kind,status,verified_fields FROM admission_checklist WHERE application_id=$1',[id]);
  return rows;
}

function blockers(docs) {
  return docs.filter(doc => doc.status !== 'verified').map(({ kind,status }) => ({ kind,status,name:documentNames[kind] }));
}

function documentGate(docs) {
  const blocked = blockers(docs);
  if (blocked.length) throw new Problem(422,'DOCUMENT_MISSING',
    'Required documents need verification: '+blocked.map(doc => doc.name).join(', ')+'.',
    { fields:{ documents:blocked.map(doc => doc.name), ...Object.fromEntries(blocked.map(doc => [doc.kind,doc.status])) } });
}

function evaluate(app, intake, docs) {
  const policy = app.rule_snapshot?.eligibility;
  const marks = docs.find(doc => doc.kind === 'mark_sheet')?.verified_fields;
  if (!policy || !app.birth_date || !Number.isFinite(marks?.result) || typeof marks?.passed !== 'boolean') {
    throw new Problem(422,'ELIGIBILITY_DATA_MISSING','This application needs approved rules and a verified Class 12 mark sheet with result and pass status.');
  }
  const ageDate = policy.age_on ?? intake.starts_on;
  const age = ageOn(app.birth_date,ageDate);
  const checks = [
    { rule:'Class 12 pass',required:policy.requires_pass ? 'Passed' : 'Any outcome',
      measured:marks.passed ? 'Passed' : 'Did not pass',passed:!policy.requires_pass || marks.passed },
    { rule:'Class 12 percentage',required:'At least '+policy.minimum_result+'%',measured:marks.result+'%',passed:marks.result>=policy.minimum_result },
    { rule:'Minimum age on '+ageDate,required:policy.minimum_age+' years',measured:age+' years',passed:age>=policy.minimum_age },
    { rule:'Maximum age on '+ageDate,required:policy.maximum_age+' years',measured:age+' years',passed:age<=policy.maximum_age }
  ];
  return { rule_version_id:policy.id,status:checks.every(check => check.passed) ? 'eligible' : 'not_eligible',checks };
}

async function updateStatus(db, ctx, id, status) {
  return one(db,`UPDATE applications SET status=$2,version=version+1,updated_at=clock_timestamp(),updated_by=$3
    WHERE id=$1 RETURNING id,application_no,status,version`,[id,status,ctx.actorId]);
}

async function offerFor(db, id) {
  return (await one(db,`SELECT o.id,o.section_id,s.name AS section,o.reply_by,o.reason,h.status AS hold_status,
    h.expires_at AS hold_expires_at,h.status='active' AND h.expires_at>clock_timestamp() AS hold_active,
    to_jsonb(p)-'organization_id'-'application_id' AS fee_plan
    FROM admission_offers o JOIN seat_holds h ON h.application_id=o.application_id JOIN sections s ON s.id=o.section_id
    JOIN fee_plans p ON p.application_id=o.application_id WHERE o.application_id=$1`,[id])) ?? null;
}

export async function decisionView(db, ctx, settings, app, intake, own, docs) {
  const staff = !own && !app.anonymized_at
    && (allows(ctx,'offers.recommend',app) || allows(ctx,'applications.review',app));
  const active = documentReviewStates.includes(app.status);
  const blocking_documents = active ? blockers(app.checklist.map(kind => docs.find(doc => doc.kind===kind) ?? { kind,status:'missing' })) : [];
  let eligibility = app.eligibility_result;
  let eligibility_issue;
  if (staff && active && !blocking_documents.length) {
    try { eligibility = evaluate(app,intake,docs); }
    catch (error) {
      if (error.code !== 'ELIGIBILITY_DATA_MISSING') throw error;
      eligibility_issue = error.message;
    }
  }
  if (blocking_documents.length) eligibility = null;
  const offer = await offerFor(db,app.id);
  const waiting = (await one(db,`SELECT w.id,w.section_id,s.name AS section,w.reason,w.joined_at FROM admissions_waitlist w
    JOIN sections s ON s.id=w.section_id WHERE w.application_id=$1 AND w.closed_at IS NULL`,[app.id])) ?? null;
  const enrollment = app.status === 'enrolled' ? await one(db,`SELECT s.id AS student_id,s.student_no FROM section_enrollments e
    JOIN students s ON s.id=e.student_id WHERE e.application_id=$1`,[app.id]) : null;
  const result = { blocking_documents,eligibility,eligibility_issue,recommended:Boolean(app.recommended_by),
    offer,waiting_list:waiting,enrollment,enrollment_state:await enrollmentState(db,app),documents_due_on:intake.documents_due_on,submission_due_on:intake.closes_on,
    deadline_passed:withdrawable.includes(app.status) && Boolean(await expiryFor(db,app.id)) };
  if (!staff) return result;
  if (active && allows(ctx,'offers.recommend',app)) {
    result.registrars = await availableApprovers(db,app,ctx.actorId);
  }
  if (app.offer_approver_id) {
    result.offer_approval = { id:app.id,can_decide:ctx.actorId===app.offer_approver_id };
  }
  if (active || app.status === 'expired' || offer) {
    result.sections = (await db.query(`SELECT s.id,s.name,s.capacity,${sectionCounts},
      CASE WHEN candidate.id IS NOT NULL THEN to_jsonb(candidate) END AS next_candidate
      FROM sections s LEFT JOIN LATERAL (
        SELECT a.id,a.application_no FROM admissions_waitlist w JOIN applications a ON a.id=w.application_id
        WHERE w.section_id=s.id AND w.closed_at IS NULL AND a.status='eligible'
          AND NOT EXISTS (SELECT FROM admission_checklist c WHERE c.application_id=a.id AND c.status<>'verified')
        ORDER BY w.joined_at,w.id LIMIT 1
      ) candidate ON true WHERE s.intake_id=$1 ORDER BY s.name,s.id`,[app.intake_id])).rows.map(row => {
      const section = seats(row);
      return { ...section,next_candidate:section.free_seats > 0 ? section.next_candidate : null };
    });
  }
  if (app.status === 'eligible' && allows(ctx,'applications.review',app)) {
    const fee = await one(db,`SELECT id,terms FROM rule_versions WHERE programme_id=$1 AND kind='fee'
      AND approved_at IS NOT NULL AND effective_on<=$2 AND (NOT demo_only OR NOT $3) ORDER BY effective_on DESC LIMIT 1`,
    [app.programme_id,intake.today,settings.production]);
    result.fee_structure = fee && { id:fee.id,...fee.terms };
  }
  return result;
}

async function availableApprovers(db,row,actorId) {
  return (await db.query(`SELECT u.id,u.name,min(u.created_at) AS created_at FROM users u
    JOIN role_grants g ON g.user_id=u.id WHERE g.role='registrar' AND u.status='active' AND u.id<>$1
    AND (g.campus_id IS NULL OR g.campus_id=$2) AND (g.department_id IS NULL OR g.department_id=$3)
    AND (g.ends_at IS NULL OR g.ends_at>statement_timestamp())
    GROUP BY u.id,u.name ORDER BY created_at,u.id LIMIT 100`,[actorId,row.campus_id,row.department_id])).rows;
}

export async function decideAdmissionApproval(db,ctx,req,settings,id) {
  const row = await one(db,'SELECT * FROM applications WHERE id=$1 AND offer_approver_id IS NOT NULL FOR UPDATE',[id]);
  if (!row) return null;
  if (row.anonymized_at) throw missing('approval',id);
  requireResourcePermission(ctx,'applications.review',{ type:'approval',id,scope:row });
  independentRegistrar(ctx,row);
  if (req.body?.decision==='approve') {
    const { decision,...body } = req.body;
    return makeAdmissionOffer(db,ctx,row,req,settings,body);
  }
  const { reason:why } = parse(z.strictObject({ decision:z.literal('reject'),reason }),req.body);
  checkVersion(wantedVersion(req),row);
  if (!['eligible','not_eligible'].includes(row.status)) throw invalid('This recommendation has already been decided.');
  if (await one(db,"SELECT id FROM private_files WHERE application_id=$1 AND status='pending' LIMIT 1",[id])) {
    throw new Problem(409,'UPLOAD_PENDING','Wait for pending file checks before finalizing the decision.');
  }
  const updated = await one(db,`UPDATE applications SET status='rejected',rejected_at=clock_timestamp(),
    rejection_reason=$2,version=version+1,updated_at=clock_timestamp(),updated_by=$3 WHERE id=$1
    RETURNING id,application_no,status,version`,[id,why,ctx.actorId]);
  await closeWaitingSpot(db,id);
  await audit(db,ctx,'application.final_rejection',application,id,{ changes:{ approval_id:id,reason:'[masked]' } });
  return { application:updated };
}

function independentRegistrar(ctx, row) {
  if (row.recommended_by === ctx.actorId) throw forbidden(application,row.id,'SELF_APPROVAL');
  if (row.offer_approver_id && row.offer_approver_id!==ctx.actorId) {
    throw forbidden(application,row.id,'NAMED_APPROVER_REQUIRED');
  }
  requireResourcePermission(ctx,'offers.decide',{ type:application,id:row.id,
    scope:{ ...row,requester_id:row.recommended_by,approver_id:ctx.actorId } });
}

async function makeAdmissionOffer(db,ctx,row,req,settings,body) {
  const data = parse(terms,body);
  const previous = await offerFor(db,row.id);
  if (previous) {
    independentRegistrar(ctx,row);
    if (previous.section_id !== data.section_id || previous.reply_by.toISOString() !== data.reply_by
      || previous.fee_plan.fee_structure_id !== data.fee_structure_id || previous.reason !== data.reason
      || (previous.fee_plan.terms.scholarship?.code ?? null) !== (data.scholarship_code ?? null)) {
      throw new Problem(409,'OFFER_EXISTS','This application already has an offer with different terms.');
    }
    return { id:row.id,status:row.status,version:row.version,offer:previous };
  }
  if (!documentReviewStates.includes(row.status)) throw invalid('Only eligible applications can receive offers.');
  const docs = await checklistFor(db,row.id);
  documentGate(docs);
  checkVersion(wantedVersion(req),row);
  if (row.status !== 'eligible') throw invalid('An eligible recommendation is required before the registrar can make an offer.');
  independentRegistrar(ctx,row);
  const intake = await findIntake(db,row.intake_id);
  if (evaluate(row,intake,docs).status !== 'eligible') throw invalid('The current verified results need a fresh recommendation.');
  const rules = await effectiveProgrammeRules(db,row.programme_id,intake.today,settings.production);
  if (rules.fee.id !== data.fee_structure_id) {
    throw new Problem(422,'FEE_STRUCTURE_NOT_APPROVED','Select the current approved fee structure for this programme.');
  }
  const section = await lockSection(db,row,data.section_id);
  const clock = await one(db,`SELECT $1::timestamptz>clock_timestamp() AS future,
    ($1::timestamptz AT TIME ZONE timezone)::date::text AS reply_date FROM organizations`,[data.reply_by]);
  if (!clock.future) throw new Problem(422,'INVALID_REPLY_DEADLINE','Choose a future reply deadline.');
  const { id:structureId,...fee } = rules.fee;
  const quote = quoteFeePlan(fee,data.scholarship_code,clock.reply_date);
  if (section.free_seats === 0) throw new Problem(409,'NO_SEAT','This section has no free seats. You can add the application to the waiting list.',
    { fields:{ section_id:section.id } });
  const keys = [ctx.organizationId,row.intake_id,row.id,section.id,data.reply_by];
  const newOffer = await one(db,`INSERT INTO admission_offers (organization_id,intake_id,application_id,section_id,reply_by,reason,decided_by,decided_at)
    SELECT $1,$2,$3,$4,$5,$6,$7,statement_timestamp() WHERE $5::timestamptz>statement_timestamp() RETURNING id`,[...keys,data.reason,ctx.actorId]);
  if (!newOffer) throw new Problem(422,'INVALID_REPLY_DEADLINE','Choose a future reply deadline.');
  await db.query(`INSERT INTO seat_holds (organization_id,intake_id,application_id,section_id,expires_at)
    VALUES ($1,$2,$3,$4,$5)`,keys);
  const plan = await ensureFeePlan(db,ctx,row.id,structureId,quote);
  await closeWaitingSpot(db,row.id);
  const updated = await updateStatus(db,ctx,row.id,'offered');
  await audit(db,ctx,'application.offered',application,row.id,{
    changes:{ offer_id:newOffer.id,section_id:section.id,reply_by:data.reply_by,fee_plan_id:plan.id,free_seats_before:section.free_seats }
  });
  return { http:201,body:{ ...updated,offer:await offerFor(db,row.id) } };
}

export function admissionDecisionRoutes(router, secure, settings) {
  router.get('/admission-finance-reviews',secure(async (db,ctx,req) => {
    const scopes = requirePermissionScopes(ctx,'admissions.finance_review','admission_finance_review');
    const { limit=25,cursor } = parse(page,req.query);
    const { rows } = await db.query(`SELECT a.id,a.application_no,c.name AS campus,
      jsonb_agg(jsonb_build_object('reason',r.reason,'opened_at',r.opened_at) ORDER BY r.opened_at,r.reason) AS flags
      FROM admission_finance_reviews r JOIN applications a ON a.id=r.application_id
      JOIN campuses c ON c.id=a.campus_id WHERE ${scopeSQL('a',1)} AND ($2::uuid IS NULL OR a.id>$2)
      GROUP BY a.id,c.name ORDER BY a.id LIMIT $3`,[scopes,cursor ?? null,limit+1]);
    await audit(db,ctx,'application.finance_reviews_read','admission_finance_review',null,{ changes:{ count:Math.min(rows.length,limit) } });
    return paginate(rows,limit);
  }));

  router.post('/applications/:id/start-review', secure(async (db,ctx,req) => {
    const row = await applicationFor(db,ctx,req,'offers.recommend');
    parse(z.strictObject({}),req.body);
    if (row.status === 'in_review') return { id:row.id,status:row.status,version:row.version };
    checkVersion(wantedVersion(req),row);
    if (row.status !== 'submitted') throw invalid('Only a submitted application can enter document review.');
    if (await expiryFor(db,row.id)) throw expired();
    const updated = await updateStatus(db,ctx,row.id,'in_review');
    await audit(db,ctx,'application.review_started',application,row.id);
    return updated;
  }));

  router.post('/applications/:id/recommend', secure(async (db,ctx,req) => {
    const row = await applicationFor(db,ctx,req,'offers.recommend');
    const { approver_id } = parse(z.strictObject({ approver_id:uuid.optional() }),req.body);
    if (!documentReviewStates.includes(row.status)) throw invalid('Recommendation is available during document review.');
    const docs = await checklistFor(db,row.id);
    documentGate(docs);
    checkVersion(wantedVersion(req),row);
    if (!['in_review','eligible','not_eligible'].includes(row.status)) throw invalid('Start document review first.');
    if (approver_id===ctx.actorId) throw forbidden(application,row.id,'SELF_APPROVAL');
    const [first,...other] = await availableApprovers(db,row,ctx.actorId);
    const approver = approver_id ? [first,...other].find(person => person?.id===approver_id) : first;
    if (!approver) throw new Problem(422,'APPROVER_NOT_AVAILABLE','Choose an active registrar for this campus and department.');
    const result = evaluate(row,await findIntake(db,row.intake_id),docs);
    const updated = await one(db,`UPDATE applications SET status=$2,recommended_by=$3,eligibility_result=$4,
      offer_approver_id=$5,information_request=NULL,version=version+1,updated_at=clock_timestamp(),updated_by=$3
      WHERE id=$1 RETURNING id,application_no,status,version`,[row.id,result.status,ctx.actorId,result,approver.id]);
    await audit(db,ctx,'application.recommended',application,row.id,{ changes:{ eligibility:result,approver_id:approver.id } });
    return { ...updated,eligibility:result };
  }));

  router.post('/applications/:id/request-information', secure(async (db,ctx,req) => {
    const row = await applicationFor(db,ctx,req,'applications.review');
    const body = parse(z.strictObject({ reason }),req.body);
    checkVersion(wantedVersion(req),row);
    if (!documentReviewStates.includes(row.status)) throw invalid('Information can be requested before an admission offer.');
    if (await expiryFor(db,row.id)) throw expired();
    if (row.offer_approver_id) independentRegistrar(ctx,row);
    const updated = await one(db,`UPDATE applications SET status='in_review',information_request=$2,recommended_by=NULL,offer_approver_id=NULL,
      eligibility_result=NULL,version=version+1,updated_at=clock_timestamp(),updated_by=$3
      WHERE id=$1 RETURNING id,application_no,status,version`,[row.id,body.reason,ctx.actorId]);
    await closeWaitingSpot(db,row.id);
    await audit(db,ctx,'application.information_requested',application,row.id,{ changes:body });
    return updated;
  }));

  router.post('/applications/:id/offer', secure(async (db,ctx,req) => {
    const row = await applicationFor(db,ctx,req,'applications.review');
    return makeAdmissionOffer(db,ctx,row,req,settings,req.body);
  }));

  router.post('/applications/:id/waitlist', secure(async (db,ctx,req) => {
    const row = await applicationFor(db,ctx,req,'applications.review');
    const data = parse(z.strictObject({ section_id:uuid,reason }),req.body);
    checkVersion(wantedVersion(req),row);
    if (row.status !== 'eligible') throw invalid('Only eligible applications can be placed on the waiting list.');
    documentGate(await checklistFor(db,row.id));
    independentRegistrar(ctx,row);
    const section = await one(db,'SELECT id FROM sections WHERE id=$1 AND intake_id=$2',[data.section_id,row.intake_id]);
    if (!section) throw missing('section',data.section_id);
    const entry = await one(db,`INSERT INTO admissions_waitlist
      (organization_id,intake_id,application_id,section_id,reason,decided_by) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (organization_id,application_id) WHERE closed_at IS NULL DO NOTHING RETURNING id`,
    [ctx.organizationId,row.intake_id,row.id,section.id,data.reason,ctx.actorId]);
    if (!entry) throw new Problem(409,'ALREADY_WAITLISTED','The application is already on a waiting list.');
    const updated = await updateStatus(db,ctx,row.id,row.status);
    await audit(db,ctx,'application.waitlisted',application,row.id,{ changes:{ waitlist_id:entry.id,...data } });
    return { ...updated,waitlist_id:entry.id };
  }));

  router.post('/applications/:id/accept', secure(async (db,ctx,req) => {
    const row = await applicationFor(db,ctx,req,'applications.own.accept',true);
    parse(confirmation,req.body);
    const offer = await offerFor(db,row.id);
    if ((row.status === 'accepted' && offer?.hold_active) || row.status === 'enrolled') {
      return { id:row.id,status:row.status,version:row.version,offer };
    }
    checkVersion(wantedVersion(req),row);
    if (!['offered','accepted'].includes(row.status)) throw invalid('There is no open offer to accept.');
    if (!offer?.hold_active) throw expired();
    const collectible = await one(db,`UPDATE fee_plans p SET collectible_at=clock_timestamp()
      FROM seat_holds h WHERE p.application_id=$1 AND h.application_id=p.application_id AND p.closed_at IS NULL
        AND h.status='active' AND h.expires_at>clock_timestamp() RETURNING p.id`,[row.id]);
    if (!collectible) throw expired();
    const updated = await updateStatus(db,ctx,row.id,'accepted');
    await audit(db,ctx,'application.accepted',application,row.id,{ changes:{ offer_id:offer.id,fee_plan_id:collectible.id } });
    return { ...updated,offer:await offerFor(db,row.id) };
  }));

  router.post('/applications/:id/withdraw', secure(async (db,ctx,req) => {
    const row = await applicationFor(db,ctx,req,'applications.own.withdraw',true);
    const data = parse(confirmation.extend({ reason }),req.body);
    if (row.status === 'withdrawn' && row.closure_reason === data.reason) return { id:row.id,status:row.status,version:row.version };
    checkVersion(wantedVersion(req),row);
    if (!withdrawable.includes(row.status)) throw invalid('This application can no longer be withdrawn.');
    if (await expiryFor(db,row.id)) throw expired();
    return closeApplication(db,ctx,row,'withdrawn',data.reason);
  }));
}
