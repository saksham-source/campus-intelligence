import { z } from 'zod';
import { lockAdmissionForPayment, lockFinanceCampus } from './admission-enrollment.js';
import { flagFinance } from './admission-status.js';
import { audit } from './audit.js';
import { getBankPayment, markBankReversed } from './bank-reconciliation.js';
import { one } from './db.js';
import { checkVersion, forbidden, missing, parse, Problem, reason, uuid, wantedVersion } from './errors.js';
import { findPlan, lockLedger, recordFeeReversal } from './fee-ledger.js';
import { idempotent } from './idempotency.js';
import { allows, requireIndependentApprover, requireResourcePermission } from './permissions.js';

const correctionType = 'payment_reversal';
const approvalType = 'approval';
const requestSchema = z.strictObject({ approver_id:uuid,reason,confirm:z.literal(true) });
const bankRequestSchema = requestSchema.extend({ return_to_queue:z.boolean() });

async function targetScope(db,id,bank) {
  if (bank) return getBankPayment(db,id);
  const row = await one(db,'SELECT plan_id FROM fee_payments WHERE id=$1',[id]);
  if (!row) throw missing('fee_payment',id);
  return findPlan(db,row.plan_id);
}

async function correctionTarget(db,id,bank,scope) {
  if (!bank && await one(db,'SELECT bank_payment_id FROM bank_ledger_postings WHERE fee_payment_id=$1',[id])) {
    throw new Problem(409,'BANK_REVERSAL_REQUIRED','Request the correction from the bank payment to reverse its allocation as a unit.');
  }
  const { rows } = await db.query(`WITH source AS (
      SELECT p.id FROM fee_payments p WHERE $2=false AND p.id=$1
      UNION ALL SELECT fee_payment_id FROM bank_ledger_postings WHERE $2=true AND bank_payment_id=$1
    ), affected AS (
      SELECT id FROM source UNION
      SELECT payment_id FROM fee_credit_applications WHERE source_payment_id IN (SELECT id FROM source)
    )
    SELECT p.id,p.plan_id,p.posted_by,p.method,c.plan_id AS beneficiary_plan_id
    FROM affected JOIN fee_payments p USING (id)
    LEFT JOIN fee_credits c ON c.payment_id=p.id
    LEFT JOIN fee_reversals r ON r.payment_id=p.id WHERE r.payment_id IS NULL
    ORDER BY p.id`,[id,bank]);
  if (!rows.length || (bank && scope.state!=='receipted')) {
    throw new Problem(409,'INVALID_STATE','The payment has no current allocations to reverse.');
  }
  const plans = new Map();
  for (const planId of new Set(rows.flatMap(row => [row.plan_id,row.beneficiary_plan_id].filter(Boolean)))) {
    plans.set(planId,await findPlan(db,planId));
  }
  return { scope,plans,payments:rows };
}

function canApprove(candidate,target) {
  return target.payments.every(row => row.posted_by!==candidate.actorId)
    && [target.scope,...target.plans.values()].every(scope => allows(candidate,'accounts.approve',scope));
}

async function approvers(db,ctx,target) {
  const { rows } = await db.query(`SELECT u.id,u.name,jsonb_agg(jsonb_build_object(
    'role',g.role,'campus_id',g.campus_id,'department_id',g.department_id)) AS grants
    FROM users u JOIN role_grants g ON g.user_id=u.id
    WHERE u.status='active' AND g.role='finance_head' AND (g.ends_at IS NULL OR g.ends_at>clock_timestamp())
      AND u.id<>$1 GROUP BY u.id,u.name ORDER BY u.name,u.id`,[ctx.actorId]);
  return rows.filter(row => canApprove({ organizationId:ctx.organizationId,actorId:row.id,grants:row.grants },target));
}

function requireTargetAccess(ctx,capability,target,type,id) {
  for (const scope of [target.scope,...target.plans.values()]) requireResourcePermission(ctx,capability,{ type,id,scope });
}

export function paymentAdjustmentRoutes(router,secure,settings) {
  for (const bank of [false,true]) {
    const type = bank ? 'bank_payment' : 'fee_payment';
    const route = (bank ? '/payments' : '/fee-payments')+'/:id/reversal';
    router.get(route+'/approvers',secure(async (db,ctx,req) => {
      const id = parse(uuid,req.params.id);
      const scope = await targetScope(db,id,bank);
      requireResourcePermission(ctx,'payment_adjustments.request',{ type,id,scope });
      const target = await correctionTarget(db,id,bank,scope);
      requireTargetAccess(ctx,'payment_adjustments.request',target,type,id);
      const items = (await approvers(db,ctx,target)).map(({ id,name }) => ({ id,name }));
      await audit(db,ctx,'approval.candidates_read',type,id);
      return { items };
    }));
    router.post(route,secure(async (db,ctx,req) => {
      const id = parse(uuid,req.params.id);
      let scope = await targetScope(db,id,bank);
      requireResourcePermission(ctx,'payment_adjustments.request',{ type,id,scope });
      const body = parse(bank ? bankRequestSchema : requestSchema,req.body);
      if (body.approver_id===ctx.actorId) throw forbidden(type,id,'SELF_APPROVAL');
      const expected = wantedVersion(req);
      return idempotent(db,ctx,req,settings,'payment.reversal:'+id,{ bank,expected,body },async () => {
        await lockFinanceCampus(db,scope.campus_id);
        scope = await targetScope(db,id,bank);
        checkVersion(expected,scope);
        const target = await correctionTarget(db,id,bank,scope);
        requireTargetAccess(ctx,'payment_adjustments.request',target,type,id);
        if (!(await approvers(db,ctx,target)).some(row => row.id===body.approver_id)) {
          throw new Problem(422,'INVALID_APPROVER','Choose an independent finance approver for every affected ledger.');
        }
        const approval = await one(db,`INSERT INTO approvals
          (organization_id,record_version,kind,requester_id,approver_id,request_reason,fee_payment_id,bank_payment_id,
            return_to_queue,created_by,updated_by)
          VALUES ($1,$2,'payment_reversal',$3,$4,$5,$6,$7,$8,$3,$3)
          ON CONFLICT DO NOTHING RETURNING id,kind,status,version,approver_id`,
        [ctx.organizationId,scope.version,ctx.actorId,body.approver_id,body.reason,bank ? null : id,bank ? id : null,body.return_to_queue ?? null]);
        if (!approval) throw new Problem(409,'APPROVAL_PENDING','A correction is already awaiting approval.');
        await audit(db,ctx,'correction.requested',approvalType,approval.id,{
          changes:{ target_id:id,target_type:type,approver_id:approval.approver_id }
        });
        return { http:201,body:approval };
      },{ permanent:true });
    }));
  }
}

export async function withdrawPaymentApproval(db,ctx,req,reference,why) {
  const approval = await one(db,'SELECT * FROM approvals WHERE id=$1 FOR UPDATE',[reference.id]);
  if (approval.requester_id!==ctx.actorId) throw forbidden(approvalType,approval.id,'REQUESTER_REQUIRED');
  checkVersion(wantedVersion(req),approval);
  if (approval.status!=='pending') throw new Problem(409,'INVALID_STATE','The correction is no longer pending.');
  await setDecision(db,ctx,approval,'withdrawn',why);
  return { http:204 };
}

async function setDecision(db,ctx,approval,status,why) {
  const result = await one(db,`UPDATE approvals SET status=$2,decision_reason=$3,decided_at=clock_timestamp(),
    updated_at=clock_timestamp(),updated_by=$4,version=version+1 WHERE id=$1
    RETURNING id,kind,status,version,decided_at`,[approval.id,status,why ?? null,ctx.actorId]);
  await audit(db,ctx,'correction.'+status,approvalType,approval.id,{
    changes:{ target_id:approval.bank_payment_id ?? approval.fee_payment_id,kind:correctionType }
  });
  return result;
}

export async function decidePaymentApproval(db,ctx,req,reference,body) {
  requireIndependentApprover(ctx,reference);
  const bank = Boolean(reference.bank_payment_id);
  const id = reference.bank_payment_id ?? reference.fee_payment_id;
  let scope = await targetScope(db,id,bank);
  await lockFinanceCampus(db,scope.campus_id);
  const approval = await one(db,'SELECT * FROM approvals WHERE id=$1 FOR UPDATE',[reference.id]);
  scope = bank ? await getBankPayment(db,id,{ lock:true }) : await targetScope(db,id,bank);
  requireResourcePermission(ctx,'payment_adjustments.decide',{ type:approvalType,id:approval.id,scope:{ ...scope,...approval } });
  if (approval.status==='approved' && body.decision==='approve') {
    return { approval:{ id:approval.id,kind:approval.kind,status:approval.status,version:approval.version,decided_at:approval.decided_at } };
  }
  checkVersion(wantedVersion(req),approval);
  if (approval.status!=='pending') throw new Problem(409,'INVALID_STATE','The correction is no longer pending.');
  if (body.decision==='reject') return { approval:await setDecision(db,ctx,approval,'rejected',body.reason) };
  const target = await correctionTarget(db,id,bank,scope);
  requireTargetAccess(ctx,'accounts.approve',target,approvalType,approval.id);
  if (!canApprove(ctx,target)) throw forbidden(approvalType,approval.id,'SELF_APPROVAL');
  const lockedPlans = [...target.plans.values()].sort((a,b) => a.application_id.localeCompare(b.application_id));
  for (const plan of lockedPlans) await lockAdmissionForPayment(db,plan.application_id);
  checkVersion(approval.record_version,bank ? scope : await findPlan(db,scope.id));
  const result = await setDecision(db,ctx,approval,'approved',body.reason);
  for (const payment of target.payments) {
    const plan = target.plans.get(payment.plan_id);
    await recordFeeReversal(db,ctx,payment,plan,approval.request_reason,approval.id);
    if (payment.method==='credit') await audit(db,ctx,'fee_credit.application_reversed','fee_plan',plan.id,{
      changes:{ payment_id:payment.id,approval_id:approval.id }
    });
    if (payment.beneficiary_plan_id && payment.beneficiary_plan_id!==payment.plan_id) {
      await flagFinance(db,ctx,target.plans.get(payment.beneficiary_plan_id).application_id,'payment_reversed');
    }
  }
  await lockLedger(db,null,[...target.plans.keys()]);
  await db.query('UPDATE fee_plans SET ledger_version=ledger_version+1 WHERE id=ANY($1)',[[...target.plans.keys()]]);
  const payment = bank ? await markBankReversed(db,ctx,scope,approval) : undefined;
  return { approval:result,payment };
}
