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

// Internal Finance handoff, in the allocation transaction. The caller derives the remaining
// first-instalment balance from current allocations and reversals while holding its ledger locks.
export async function completeAdmissionPayment(db, ctx, app, { receiptNo, firstInstalmentBalancePaise }) {
  const receipt = await one(db,`SELECT receipt_no FROM fee_records
    WHERE application_id=$1 AND receipt_no=$2 AND amount_paise>0`,[app.id,receiptNo]);
  if (!receipt || !Number.isSafeInteger(firstInstalmentBalancePaise) || firstInstalmentBalancePaise < 0) {
    throw new Error('Enrollment requires a posted receipt and a valid first-instalment balance.');
  }
  const current = await one(db,`SELECT e.student_id,e.section_id FROM section_enrollments e WHERE e.application_id=$1`,[app.id]);
  if (current) return { status:'enrolled',...current };
  if (app.status === 'withdrawn') {
    await flagFinance(db,ctx,app.id,'withdrawn_with_payment');
    return { status:'finance_review' };
  }
  const hold = await one(db,`SELECT h.section_id,h.status='active' AND h.expires_at>clock_timestamp() AS active,
    p.collectible_at IS NOT NULL AND p.closed_at IS NULL AS collectible
    FROM seat_holds h JOIN fee_plans p ON p.application_id=h.application_id WHERE h.application_id=$1`,[app.id]);
  if (app.status !== 'accepted' || !hold?.active || !hold.collectible) {
    await flagFinance(db,ctx,app.id,'late_payment');
    return { status:'finance_review' };
  }
  if (firstInstalmentBalancePaise > 0) return { status:'accepted' };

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
  await db.query(`UPDATE applications SET status='enrolled',updated_at=clock_timestamp(),updated_by=$2,version=version+1
    WHERE id=$1`,[app.id,ctx.actorId]);
  const result = { status:'enrolled',student_id:student.id,section_id:hold.section_id };
  await publish(db,ctx,{ ...app,office:'admissions' },'student_enrolled',app.id,'student_enrolled:'+app.id);
  await audit(db,ctx,'application.enrolled','application',app.id,{ changes:result });
  return result;
}
