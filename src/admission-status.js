import { randomUUID } from 'node:crypto';
import { audit } from './audit.js';
import { one } from './db.js';

export const applicationStatuses = ['draft','submitted','in_review','eligible','not_eligible',
  'offered','accepted','enrolled','rejected','withdrawn','expired','merged'];
export const documentReviewStates = ['submitted','in_review','eligible','not_eligible'];
export const withdrawable = ['draft',...documentReviewStates,'offered','accepted'];

export const documentNames = {
  mark_sheet:'Class 12 mark sheet', photo:'Applicant photo', identity:'Non-Aadhaar identification',
  transfer_certificate:'Transfer certificate'
};

export async function closeWaitingSpot(db, id) {
  await db.query('UPDATE admissions_waitlist SET closed_at=clock_timestamp() WHERE application_id=$1 AND closed_at IS NULL', [id]);
}

export async function invalidateRecommendation(db, ctx, app) {
  if (!app.recommended_by) return;
  await db.query(`UPDATE applications SET status='in_review',recommended_by=NULL,offer_approver_id=NULL,eligibility_result=NULL,
    updated_at=clock_timestamp(),updated_by=$2,version=version+1 WHERE id=$1`, [app.id,ctx.actorId]);
  await closeWaitingSpot(db,app.id);
  await audit(db,ctx,'application.recommendation_invalidated','application',app.id);
}

export async function flagFinance(db, ctx, id, code) {
  const row = await one(db, `INSERT INTO admission_finance_reviews (organization_id,application_id,reason)
    VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING reason`, [ctx.organizationId,id,code]);
  if (row) await audit(db,ctx,'application.finance_review_opened','application',id,{ changes:{ reason:code } });
}

export async function closeApplication(db, ctx, app, status, reason, deadline = null) {
  const hold = await one(db, 'SELECT section_id,status FROM seat_holds WHERE application_id=$1', [app.id]);
  if (hold?.status === 'active') {
    await db.query('SELECT id FROM sections WHERE id=$1 FOR UPDATE', [hold.section_id]);
    await db.query(`UPDATE seat_holds SET status=$2,closed_at=clock_timestamp()
      WHERE application_id=$1 AND status='active'`, [app.id,status === 'expired' ? 'expired' : 'released']);
  }
  await db.query('UPDATE fee_plans SET closed_at=clock_timestamp() WHERE application_id=$1 AND closed_at IS NULL', [app.id]);
  await closeWaitingSpot(db,app.id);
  if (await one(db,`SELECT 1 FROM fee_records WHERE application_id=$1 AND amount_paise>0
    UNION ALL SELECT 1 FROM fee_payments WHERE application_id=$1
    UNION ALL SELECT 1 FROM fee_credits c JOIN fee_plans p ON p.id=c.plan_id WHERE p.application_id=$1 LIMIT 1`,[app.id])) {
    await flagFinance(db,ctx,app.id,status + '_with_payment');
  }
  const result = await one(db, `UPDATE applications SET status=$2,closure_reason=$3,closure_deadline=$4,
    version=version+1,updated_at=clock_timestamp(),updated_by=$5 WHERE id=$1 RETURNING id,status,version`,
  [app.id,status,reason,deadline,ctx.actorId]);
  await audit(db,ctx,'application.'+status,'application',app.id, {
    changes: { reason,deadline,section_id:hold?.section_id ?? null }
  });
  return result;
}

// Intake dates are inclusive in the organization's time zone. Offer deadlines are exact instants.
const expiryFrom = `FROM applications a JOIN intakes i ON i.id=a.intake_id
  JOIN organizations o ON o.id=a.organization_id
  LEFT JOIN seat_holds h ON h.application_id=a.id
  CROSS JOIN LATERAL (SELECT CASE
    WHEN a.status='draft' THEN ((i.closes_on+1)::timestamp AT TIME ZONE o.timezone)
    WHEN a.status IN ('submitted','in_review') AND EXISTS (
      SELECT FROM admission_checklist c WHERE c.application_id=a.id AND c.status IN ('missing','returned','failed','unavailable','deleted')
    ) THEN ((coalesce(i.documents_due_on,i.closes_on)+1)::timestamp AT TIME ZONE o.timezone)
    WHEN a.status IN ('offered','accepted') AND h.status='active' THEN h.expires_at
  END AS deadline) x`;

export async function expiryFor(db, id) {
  return one(db,`SELECT x.deadline,a.status ${expiryFrom}
    WHERE a.id=$1 AND x.deadline<=clock_timestamp()`,[id]);
}

const expiryReasons = {
  draft:'The application was not submitted by the intake deadline.',
  submitted:'Required documents were missing or needed replacement at the document deadline.',
  in_review:'Required documents were missing or needed replacement at the document deadline.',
  offered:'The offer was not accepted by the reply deadline.',
  accepted:'The first instalment was not paid in full by the seat hold deadline.'
};

export async function expireDueAdmissions(run, workerCtx, limit = 100) {
  let cursor = null;
  while (true) {
    const { rows } = await run(db => db.query(`SELECT a.id ${expiryFrom}
      WHERE a.status IN ('draft','submitted','in_review','offered','accepted') AND x.deadline<=clock_timestamp()
        AND ($1::uuid IS NULL OR a.id>$1) ORDER BY a.id LIMIT $2`,[cursor,limit]));
    for (const { id } of rows) {
      await run(async db => {
        const app = await one(db,'SELECT * FROM applications WHERE id=$1 FOR UPDATE SKIP LOCKED',[id]);
        if (!app) return;
        const expiry = await expiryFor(db,id);
        if (expiry) await closeApplication(db,{ ...workerCtx,requestId:randomUUID() },app,'expired',expiryReasons[expiry.status],expiry.deadline);
      });
    }
    if (rows.length < limit) return;
    cursor = rows.at(-1).id;
  }
}
