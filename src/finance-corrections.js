import { z } from 'zod';
import { lockAdmissionForPayment, lockFinanceCampus } from './admission-enrollment.js';
import { audit } from './audit.js';
import { getActiveGrants } from './auth.js';
import { one } from './db.js';
import { checkVersion, forbidden, missing, page, paginate, parse, Problem, reason, uuid, wantedVersion } from './errors.js';
import { feeDemands, findPlan, lockLedger } from './fee-ledger.js';
import { isSandboxTenant } from './gateway-permissions.js';
import { AdapterFailure, publish } from './jobs.js';
import { idempotent } from './idempotency.js';
import { allows, requireIndependentApprover, requirePermissionScopes, requireResourcePermission, scopeSQL } from './permissions.js';

const type = 'payment_adjustment';
const request = 'payment_adjustments.request';
const decide = 'payment_adjustments.decide';
const money = z.number().int().min(1).max(30000000000);
const common = { approver_id:uuid,reason,amount_paise:money,confirm:z.literal(true) };
const requestSchema = z.discriminatedUnion('kind',[
  z.strictObject({ ...common,kind:z.literal('waiver'),instalment_number:z.number().int().min(1).max(12) }),
  z.strictObject({ ...common,kind:z.literal('refund'),payment_id:uuid })
]);
const decisionSchema = z.discriminatedUnion('decision',[
  z.strictObject({ decision:z.literal('approve'),reason:reason.optional() }),
  z.strictObject({ decision:z.literal('reject'),reason })
]);
const select = `SELECT j.*,a.campus_id,a.department_id,a.application_no,a.full_name,
  u.name AS approver_name,v.name AS requester_name,f.receipt_no,f.id AS receipt_id,refund.job_id,job.status AS refund_job_status,
  job.attempts AS refund_attempts,job.last_error AS refund_last_error
  FROM payment_adjustments j JOIN fee_plans p ON p.id=j.plan_id JOIN applications a ON a.id=p.application_id
  JOIN users u ON u.id=j.approver_id JOIN users v ON v.id=j.requester_id
  LEFT JOIN fee_receipt_payments linked ON linked.payment_id=j.payment_id LEFT JOIN fee_records f ON f.id=linked.receipt_id
  LEFT JOIN gateway_refunds refund ON refund.adjustment_id=j.id LEFT JOIN jobs job ON job.id=refund.job_id`;
const conflict = message => new Problem(409,'ADJUSTMENT_NOT_AVAILABLE',message);
const view = (row,ctx) => ({
  id:row.id,kind:row.kind,plan_id:row.plan_id,payment_id:row.payment_id,receipt_no:row.receipt_no,receipt_id:row.receipt_id,
  amount_paise:Number(row.amount_paise),instalment_number:row.instalment_number,version:row.version,
  application_no:row.application_no,full_name:row.full_name,requester_name:row.requester_name,approver_name:row.approver_name,
  request_reason:row.request_reason,decision_reason:row.decision_reason,status:row.status,created_at:row.created_at,
  decided_at:row.decided_at,executed_at:row.executed_at,settlement_reference:row.settlement_reference,
  refund_route:row.kind==='refund' ? (row.job_id ? 'sandbox_original' : 'finance_review') : undefined,
  refund_job:row.job_id ? { id:row.job_id,status:row.refund_job_status,attempts:row.refund_attempts,error:row.refund_last_error } : undefined,
  can_decide:row.status==='pending' && allows(ctx,decide,row),
  can_settle:row.kind==='refund' && row.status==='approved' &&
    (!row.job_id || row.refund_job_status==='failed') && allows(ctx,decide,row)
});

async function refundableParts(db,planId,paymentId) {
  const active = await one(db,`SELECT p.id FROM fee_payments p LEFT JOIN fee_reversals r ON r.payment_id=p.id
    WHERE p.id=$1 AND p.plan_id=$2 AND p.method<>'credit' AND r.payment_id IS NULL`,[paymentId,planId]);
  if (!active) throw conflict('The selected receipt has no active refundable payment.');
  const { rows } = await db.query(`WITH original AS (
    SELECT instalment_number,amount_paise FROM fee_allocations WHERE payment_id=$1
    UNION ALL
    SELECT NULL::smallint,c.amount_paise-coalesce((
      SELECT sum(p.amount_paise) FROM fee_credit_applications a JOIN fee_payments p ON p.id=a.payment_id
      LEFT JOIN fee_reversals r ON r.payment_id=p.id WHERE a.source_payment_id=c.payment_id AND r.payment_id IS NULL
    ),0) FROM fee_credits c WHERE c.payment_id=$1 AND c.plan_id=$2 AND c.verified_by IS NULL
  ), returned AS (
    SELECT r.instalment_number,sum(r.amount_paise) AS total FROM fee_refund_entries r
    JOIN payment_adjustments j ON j.id=r.adjustment_id WHERE j.payment_id=$1 GROUP BY r.instalment_number
  )
  SELECT o.instalment_number,greatest(o.amount_paise-coalesce(r.total,0),0) AS available FROM original o
  LEFT JOIN returned r ON r.instalment_number IS NOT DISTINCT FROM o.instalment_number
  ORDER BY o.instalment_number DESC NULLS FIRST`,[paymentId,planId]);
  return rows;
}

async function eligible(db,plan,data,excluded=null) {
  if (data.kind==='waiver') {
    const instalment = (await feeDemands(db,plan.id)).find(row => row.number===data.instalment_number);
    if (!plan.collectible_at || plan.closed_at || plan.legacy_receipts || !instalment || instalment.balance_paise<Number(data.amount_paise)) {
      throw conflict('The waiver exceeds the current collectible instalment balance.');
    }
    return [];
  }
  const parts = await refundableParts(db,plan.id,data.payment_id);
  const reserved = await one(db,`SELECT coalesce(sum(amount_paise),0) AS total FROM payment_adjustments
    WHERE payment_id=$1 AND kind='refund' AND status='approved' AND id IS DISTINCT FROM $2`,[data.payment_id,excluded]);
  const total = parts.reduce((sum,row) => sum+Number(row.available),0);
  if (Number(data.amount_paise)>total-Number(reserved.total)) throw conflict('The amount exceeds the refundable balance of this receipt.');
  return parts;
}

async function lockedAdjustment(db,ctx,id) {
  let row = await one(db,select+' WHERE j.id=$1',[id]);
  if (!row) return null;
  if (row.requester_id===ctx.actorId) throw forbidden(type,id,'SELF_APPROVAL');
  requireResourcePermission(ctx,'accounts.approve',{ type,id,scope:row });
  requireIndependentApprover(ctx,row,type);
  requireResourcePermission(ctx,decide,{ type,id,scope:row });
  await lockFinanceCampus(db,row.campus_id);
  const plan = await findPlan(db,row.plan_id);
  await lockAdmissionForPayment(db,plan.application_id);
  await lockLedger(db,row.payment_id,[row.plan_id]);
  row = await one(db,select+' WHERE j.id=$1 FOR UPDATE OF j',[id]);
  return { row,plan:await findPlan(db,plan.id) };
}

export async function decidePaymentAdjustment(db,ctx,req,settings,id) {
  const current = await lockedAdjustment(db,ctx,id);
  if (!current) return null;
  const { row,plan } = current;
  const body = parse(decisionSchema,req.body);
  const version = wantedVersion(req);
  return idempotent(db,ctx,req,settings,'finance.decision:'+id,{ body,version },async () => {
    checkVersion(version,row);
    if (row.status!=='pending') throw conflict('This request has already been decided.');
    let status = 'rejected';
    if (body.decision==='approve') {
      await eligible(db,plan,row,row.id);
      status = row.kind==='refund' ? 'approved' : 'executed';
      if (row.kind==='waiver') await db.query('UPDATE fee_plans SET ledger_version=ledger_version+1 WHERE id=$1',[plan.id]);
    }
    await db.query(`UPDATE payment_adjustments SET status=$2,decision_reason=$3,decided_at=clock_timestamp(),
      executed_at=CASE WHEN $2='executed' THEN clock_timestamp() END,version=version+1 WHERE id=$1`,[id,status,body.reason ?? null]);
    if (status==='approved') {
      const order = await one(db,'SELECT id FROM gateway_orders WHERE payment_id=$1',[row.payment_id]);
      if (order) {
        const { job_id } = await publish(db,ctx,{ ...plan,office:'accounts' },'gateway_refund',row.id,
          'gateway.refund:'+row.id,{ dispatch:true });
        await db.query(`INSERT INTO gateway_refunds (organization_id,adjustment_id,plan_id,order_id,job_id)
          VALUES ($1,$2,$3,$4,$5)`,[ctx.organizationId,row.id,row.plan_id,order.id,job_id]);
      }
    }
    await audit(db,ctx,'payment_adjustment.'+status,type,id,{ changes:{ kind:row.kind,amount_paise:Number(row.amount_paise) } });
    return view(await one(db,select+' WHERE j.id=$1',[id]),ctx);
  });
}

export function financeCorrectionRoutes(router,secure,settings) {
  router.get('/fee-plans/:id/adjustment-approvers',secure(async (db,ctx,req) => {
    const plan = await findPlan(db,parse(uuid,req.params.id));
    requireResourcePermission(ctx,request,{ type,id:plan.id,scope:plan });
    const { rows } = await db.query(`SELECT u.id,u.name FROM users u WHERE u.id<>$1 AND u.status='active' AND EXISTS (
      SELECT FROM role_grants g WHERE g.user_id=u.id AND g.role='finance_head' AND (g.ends_at IS NULL OR g.ends_at>clock_timestamp())
      AND (g.campus_id IS NULL OR g.campus_id=$2) AND (g.department_id IS NULL OR g.department_id=$3))
      ORDER BY u.name,u.id LIMIT 100`,[ctx.actorId,plan.campus_id,plan.department_id]);
    return { items:rows };
  }));

  router.post('/fee-plans/:id/adjustments',secure(async (db,ctx,req) => {
    const plan = await findPlan(db,parse(uuid,req.params.id));
    requireResourcePermission(ctx,request,{ type,id:plan.id,scope:plan });
    const data = parse(requestSchema,req.body);
    if (data.approver_id===ctx.actorId) throw forbidden(type,plan.id,'SELF_APPROVAL');
    return idempotent(db,ctx,req,settings,'finance.request:'+plan.id,data,async () => {
      const candidate = await one(db,`SELECT id FROM users WHERE id=$1 AND status='active'`,[data.approver_id]);
      const approver = { organizationId:ctx.organizationId,actorId:data.approver_id,grants:candidate ? await getActiveGrants(db,candidate.id) : [] };
      if (!allows(approver,decide,{ ...plan,approver_id:data.approver_id,requester_id:ctx.actorId })) {
        throw new Problem(422,'INVALID_APPROVER','Choose an active finance head authorized for this ledger.');
      }
      await lockFinanceCampus(db,plan.campus_id);
      await lockAdmissionForPayment(db,plan.application_id);
      await lockLedger(db,data.payment_id ?? null,[plan.id]);
      await eligible(db,await findPlan(db,plan.id),data);
      const row = await one(db,`INSERT INTO payment_adjustments
        (organization_id,plan_id,payment_id,instalment_number,kind,amount_paise,requester_id,approver_id,request_reason)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [ctx.organizationId,plan.id,data.payment_id ?? null,data.instalment_number ?? null,data.kind,data.amount_paise,
        ctx.actorId,data.approver_id,data.reason]);
      await audit(db,ctx,'payment_adjustment.requested',type,row.id,{ changes:{ kind:data.kind,amount_paise:data.amount_paise } });
      return { http:201,body:view(await one(db,select+' WHERE j.id=$1',[row.id]),ctx) };
    },{ permanent:true });
  }));

  router.get('/payment-adjustments',secure(async (db,ctx,req) => {
    const scopes = requirePermissionScopes(ctx,'accounts.read',type);
    const { cursor,limit=20,plan_id } = parse(page.extend({ plan_id:uuid.optional() }),req.query);
    const { rows } = await db.query(select+` WHERE ${scopeSQL('a',1)} AND ($2::uuid IS NULL OR j.plan_id=$2)
      AND ($3::uuid IS NULL OR (j.created_at,j.id)<(SELECT created_at,id FROM payment_adjustments WHERE id=$3))
      ORDER BY j.created_at DESC,j.id DESC LIMIT $4`,[scopes,plan_id ?? null,cursor ?? null,limit+1]);
    return paginate(rows.map(row => view(row,ctx)),limit);
  }));

  router.get('/payment-adjustments/reversals',secure(async (db,ctx,req) => {
    const scopes = requirePermissionScopes(ctx,'accounts.read',type);
    const { cursor,limit=20,plan_id } = parse(page.extend({ plan_id:uuid.optional() }),req.query);
    const { rows } = await db.query(`SELECT j.id,'reversal' AS kind,j.status,j.version,j.created_at,j.decided_at,
        j.request_reason,j.decision_reason,v.name AS requester_name,u.name AS approver_name,
        b.id AS bank_payment_id,p.plan_id,f.id AS receipt_id,f.receipt_no,
        coalesce(b.amount_paise,p.amount_paise) AS amount_paise,
        scope.campus_id,scope.department_id,j.organization_id,j.requester_id,j.approver_id
      FROM approvals j JOIN users u ON u.id=j.approver_id JOIN users v ON v.id=j.requester_id
      LEFT JOIN fee_payments p ON p.id=j.fee_payment_id
      LEFT JOIN fee_receipt_payments l ON l.payment_id=p.id LEFT JOIN fee_records f ON f.id=l.receipt_id
      LEFT JOIN applications a ON a.id=p.application_id
      LEFT JOIN bank_payments b ON b.id=j.bank_payment_id LEFT JOIN bank_accounts bank ON bank.id=b.account_id
      CROSS JOIN LATERAL (SELECT coalesce(a.campus_id,bank.campus_id) AS campus_id,
        coalesce(a.department_id,bank.department_id) AS department_id) scope
      WHERE j.kind='payment_reversal' AND ${scopeSQL('scope',1)}
        AND ($2::uuid IS NULL OR p.plan_id=$2 OR EXISTS (
          SELECT FROM bank_ledger_postings link JOIN fee_payments part ON part.id=link.fee_payment_id
          WHERE link.bank_payment_id=b.id AND part.plan_id=$2))
        AND ($3::uuid IS NULL OR (j.created_at,j.id)<(SELECT created_at,id FROM approvals WHERE id=$3))
      ORDER BY j.created_at DESC,j.id DESC LIMIT $4`,[scopes,plan_id ?? null,cursor ?? null,limit+1]);
    return paginate(rows.map(row => ({
      ...view({ ...row,status:row.status==='approved' ? 'executed' : row.status },ctx),bank_payment_id:row.bank_payment_id
    })),limit);
  }));

  router.post('/payment-adjustments/:id/settlement',secure(async (db,ctx,req) => {
    const id = parse(uuid,req.params.id);
    const current = await lockedAdjustment(db,ctx,id);
    if (!current) throw missing(type,id);
    const { row,plan } = current;
    const body = parse(z.strictObject({
      reference:z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9 _./-]{2,79}$/),confirm:z.literal(true),
      route:z.enum(['original','alternate']).optional(),reason:reason.optional()
    }),req.body);
    const version = wantedVersion(req);
    return idempotent(db,ctx,req,settings,'finance.settlement:'+id,{ body,version },async () => {
      checkVersion(version,row);
      if (row.kind!=='refund' || row.status!=='approved') throw conflict('Only an approved refund can be recorded as paid.');
      if (row.job_id && row.refund_job_status!=='failed') throw conflict('The original-route refund is still being processed.');
      if (row.job_id && await one(db,'SELECT adjustment_id FROM sandbox_provider_refunds WHERE adjustment_id=$1',[id])) {
        throw conflict('The provider already returned this money. Reconcile the original refund.');
      }
      if ((row.job_id || body.route==='alternate') && !body.reason) {
        throw new Problem(422,'REFUND_REVIEW_REASON_REQUIRED','Record the decision for this alternate or failed refund.');
      }
      await settleRefund(db,ctx,plan,row,body.reference,body.route ?? 'original',body.reason);
      return view(await one(db,select+' WHERE j.id=$1',[id]),ctx);
    },{ permanent:true });
  }));
}


async function settleRefund(db,ctx,plan,row,reference,route,note) {
  const parts = await eligible(db,plan,row,row.id);
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1||':refund:'||lower($2),0))",[ctx.organizationId,reference]);
  if (await one(db,'SELECT id FROM payment_adjustments WHERE lower(settlement_reference)=lower($1)',[reference])) {
    throw conflict('This settlement reference has already been recorded.');
  }
  let remaining = Number(row.amount_paise);
  const entries = [];
  for (const part of parts) {
    const amount = Math.min(remaining,Number(part.available));
    if (amount>0) entries.push({ instalment_number:part.instalment_number,amount_paise:amount });
    remaining -= amount;
  }
  if (remaining!==0) throw conflict('The approved amount is no longer refundable.');
  await db.query(`INSERT INTO fee_refund_entries (organization_id,adjustment_id,plan_id,instalment_number,amount_paise)
    SELECT $1,$2,$3,x.instalment_number,x.amount_paise FROM jsonb_to_recordset($4) x(instalment_number smallint,amount_paise bigint)`,
  [ctx.organizationId,row.id,row.plan_id,JSON.stringify(entries)]);
  await db.query(`UPDATE payment_adjustments SET status='executed',executed_at=clock_timestamp(),
    settlement_reference=$2,version=version+1 WHERE id=$1`,[row.id,reference]);
  await db.query('UPDATE fee_plans SET ledger_version=ledger_version+1 WHERE id=$1',[row.plan_id]);
  await audit(db,ctx,'payment_adjustment.executed',type,row.id,{ changes:{ kind:row.kind,amount_paise:Number(row.amount_paise),route,...(note && { reason:note }) } });
}

export function gatewayRefundAdapter(settings) {
  return ({ job,run }) => run(async db => {
    if (!await isSandboxTenant(db,settings)) throw new AdapterFailure('ADAPTER_UNCONFIGURED');
    const initial = await one(db,select+' WHERE j.id=$1',[job.object_id]);
    if (!initial || initial.job_id!==job.id || initial.kind!=='refund') throw new AdapterFailure('MANUAL_REVIEW');
    if (initial.status==='executed') return;
    await lockFinanceCampus(db,initial.campus_id);
    const plan = await findPlan(db,initial.plan_id);
    await lockAdmissionForPayment(db,plan.application_id);
    await lockLedger(db,initial.payment_id,[plan.id]);
    const row = await one(db,select+' WHERE j.id=$1 FOR UPDATE OF j',[initial.id]);
    if (row.status==='executed') return;
    if (row.status!=='approved') throw new AdapterFailure('MANUAL_REVIEW');

    const provider = await one(db,`SELECT p.status,p.amount_paise,g.amount_paise AS order_amount
      FROM gateway_refunds r JOIN gateway_orders g ON g.id=r.order_id
      LEFT JOIN sandbox_provider_orders p ON p.order_id=g.id WHERE r.adjustment_id=$1`,[row.id]);
    if (!provider?.status || provider.status==='pending') throw new AdapterFailure('TEMPORARY_UNAVAILABLE');
    if (provider.status!=='captured' || provider.order_amount!==provider.amount_paise) throw new AdapterFailure('MANUAL_REVIEW');

    const reference = 'SBR-'+row.id.toUpperCase();
    const ctx = { organizationId:job.organization_id,actorId:job.updated_by,requestId:job.request_id };
    await db.query(`INSERT INTO sandbox_provider_refunds (organization_id,adjustment_id,amount_paise,reference)
      VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[ctx.organizationId,row.id,row.amount_paise,reference]);
    await settleRefund(db,ctx,plan,row,reference,'sandbox_original');
  });
}
