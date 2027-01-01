import { lockAcademics } from './academic-load.js';
import { audit } from './audit.js';
import { flagFinance } from './admission-status.js';
import { one } from './db.js';
import { missing } from './errors.js';
import { publish } from './jobs.js';

export async function lockFinanceCampus(db, campusId) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('finance-campus:'||$1::text,0))",[campusId]);
}

// Finance takes this lock before adding allocations or a receipt linked to an application.
// It serializes ledger posting with withdrawal, expiry and the eventual conversion of the hold.
export async function lockAdmissionForPayment(db, applicationId) {
  const app = await one(db,'SELECT * FROM applications WHERE id=$1 FOR UPDATE',[applicationId]);
  if (!app) throw missing('application',applicationId);
  return app;
}

export async function enrollmentState(db, app) {
  if (app.status!=='accepted') {
    if (['withdrawn','expired'].includes(app.status) && await one(db,`SELECT application_id FROM admission_finance_reviews
      WHERE application_id=$1 AND reason IN ('late_payment','withdrawn_with_payment','expired_with_payment')`,[app.id])) return 'finance_review';
    return app.status;
  }
  const current = await one(db,`SELECT b.balance_paise,j.status AS job_status,
      h.status='active' AND h.expires_at>clock_timestamp() AS entitled,
      EXISTS (SELECT FROM admission_finance_reviews r WHERE r.application_id=$1
        AND r.reason IN ('late_payment','enrollment_conflict')) AS finance_review
    FROM fee_plans p JOIN fee_demand_balances b ON b.plan_id=p.id AND b.number=1
    LEFT JOIN seat_holds h ON h.application_id=p.application_id
    LEFT JOIN LATERAL (
      SELECT coalesce(jobs.status,'queued') AS status FROM outbox o LEFT JOIN jobs ON jobs.event_id=o.id
      WHERE o.event_type='first_instalment_paid' AND o.object_id=p.application_id
      ORDER BY o.created_at DESC,o.id DESC LIMIT 1
    ) j ON true WHERE p.application_id=$1`,[app.id]);
  if (Number(current?.balance_paise)!==0) return app.status;
  if (!current.entitled || current.finance_review || current.job_status==='failed') return 'finance_review';
  return current.job_status===null ? 'accepted' : 'enrollment_pending';
}

export async function enrollmentAdapter({ job,run }) {
  return run(async db => {
    const event = await one(db,`SELECT o.organization_id,o.request_id,d.system_actor_id
      FROM jobs j JOIN outbox o ON o.id=j.event_id JOIN tenant_directory d ON d.id=o.organization_id
      WHERE j.id=$1 AND j.lease_token=$2 AND j.status='running' FOR UPDATE OF j`,[job.id,job.lease_token]);
    if (!event) return;
    const ctx = { organizationId:event.organization_id,actorId:event.system_actor_id,requestId:event.request_id };
    const app = await lockAdmissionForPayment(db,job.object_id);
    await completeAdmissionPayment(db,ctx,app);
  });
}

export async function completeAdmissionPayment(db, ctx, app) {
  const ledger = await one(db,`SELECT b.balance_paise,p.collectible_at,p.closed_at
    FROM fee_plans p JOIN fee_demand_balances b ON b.plan_id=p.id AND b.number=1
    WHERE p.application_id=$1`,[app.id]);
  const current = await one(db,`SELECT e.student_id,e.section_id FROM section_enrollments e WHERE e.application_id=$1`,[app.id]);
  if (current) return { status:'enrolled',...current };
  if (app.status === 'withdrawn') {
    await flagFinance(db,ctx,app.id,'withdrawn_with_payment');
    return { status:'finance_review' };
  }
  if (app.status==='expired' && await one(db,'SELECT id FROM fee_records WHERE application_id=$1 AND amount_paise>0',[app.id])) {
    await flagFinance(db,ctx,app.id,'late_payment');
    return { status:'finance_review' };
  }
  if (!ledger || Number(ledger.balance_paise)!==0) return { status:app.status };
  const hold = await one(db,`SELECT h.section_id,h.status='active' AND h.expires_at>clock_timestamp() AS active FROM seat_holds h WHERE h.application_id=$1`,[app.id]);
  if (app.status !== 'accepted' || !hold?.active || !ledger.collectible_at || ledger.closed_at) {
    await flagFinance(db,ctx,app.id,'late_payment');
    return { status:'finance_review' };
  }

  await lockAcademics(db,ctx.organizationId);
  await db.query('SELECT id FROM sections WHERE id=$1 FOR UPDATE',[hold.section_id]);
  // Serialize enrollment through two applications owned by the same person.
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('admission-enrollment:'||$1::text,0))",[app.owner_id]);
  let student = await one(db,'SELECT id FROM students WHERE user_id=$1',[app.owner_id]);
  if (student && await one(db,'SELECT student_id FROM section_enrollments WHERE student_id=$1 AND intake_id=$2',[student.id,app.intake_id])) {
    await flagFinance(db,ctx,app.id,'enrollment_conflict');
    return { status:'finance_review' };
  }
  const consumed = await one(db,`UPDATE seat_holds SET status='used',closed_at=clock_timestamp()
    WHERE application_id=$1 AND status='active' AND expires_at>clock_timestamp() RETURNING section_id`,[app.id]);
  if (!consumed) {
    await flagFinance(db,ctx,app.id,'late_payment');
    return { status:'finance_review' };
  }
  student ??= await one(db,`INSERT INTO students (organization_id,user_id,student_no,identity_profile,created_by,updated_by)
    VALUES ($1,$2,$3,$4,$5,$5) ON CONFLICT (organization_id,user_id) DO NOTHING RETURNING id`,
  [ctx.organizationId,app.owner_id,app.application_no.replace('APP-','STU-APP-'),{ name:app.full_name },ctx.actorId])
    ?? await one(db,'SELECT id FROM students WHERE user_id=$1',[app.owner_id]);
  await db.query(`INSERT INTO section_enrollments (organization_id,intake_id,section_id,student_id,application_id)
    VALUES ($1,$2,$3,$4,$5)`,[ctx.organizationId,app.intake_id,hold.section_id,student.id,app.id]);
  await db.query(`INSERT INTO student_campus_records (organization_id,student_id,campus_id,department_id,created_by,updated_by)
    VALUES ($1,$2,$3,$4,$5,$5) ON CONFLICT (organization_id,student_id,campus_id,department_id)
    DO UPDATE SET left_on=NULL,updated_by=excluded.updated_by,updated_at=clock_timestamp(),version=student_campus_records.version+1
    WHERE student_campus_records.left_on IS NOT NULL`,[ctx.organizationId,student.id,app.campus_id,app.department_id,ctx.actorId]);
  await db.query(`INSERT INTO role_grants (organization_id,user_id,role,created_by,updated_by)
    VALUES ($1,$2,'student',$3,$3) ON CONFLICT DO NOTHING`,[ctx.organizationId,app.owner_id,ctx.actorId]);
  await db.query(`UPDATE applications SET status='enrolled',updated_at=clock_timestamp(),updated_by=$2,version=version+1
    WHERE id=$1`,[app.id,ctx.actorId]);
  const result = { status:'enrolled',student_id:student.id,section_id:hold.section_id };
  await publish(db,ctx,{ ...app,office:'admissions' },'student_enrolled',app.id,'student_enrolled:'+app.id,{ payload:{ section_id:hold.section_id,student_id:student.id } });
  await audit(db,ctx,'application.enrolled','application',app.id,{ changes:result });
  return result;
}
