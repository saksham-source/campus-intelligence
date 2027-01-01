import { canStartGateway } from './gateway-permissions.js';
import { z } from 'zod';
import { enrollmentState, lockAdmissionForPayment, lockFinanceCampus } from './admission-enrollment.js';
import { flagFinance } from './admission-status.js';
import { audit } from './audit.js';
import { one } from './db.js';
import { checkVersion, forbidden, missing, page, paginate, parse, Problem, reason, uuid, wantedVersion } from './errors.js';
import { guardianCanRead, receiptDetails } from './fee-receipts.js';
import { idempotent, requestKey } from './idempotency.js';
import { publish } from './jobs.js';
import { allows, capabilities, requirePermissionScopes, requireResourcePermission, scopeSQL } from './permissions.js';
import { keyedDigest } from './security.js';

const planType = 'fee_plan';
const paymentType = 'fee_payment';
const posting = z.strictObject({
  amount_paise:z.number().int().min(1).max(30000000000),
  method:z.enum(['bank_transfer','cash','card']),
  received_on:z.iso.date().refine(value => value>='0001-01-01'),
  reference:z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{2,79}$/).transform(value => value.toUpperCase()),
  verification_note:reason.max(300),
  instalment_number:z.number().int().min(1).max(12).optional(),
  confirm:z.literal(true)
});
const search = page.extend({ q:z.string().trim().max(120).optional() });
const planSelect = `SELECT p.id,p.application_id,p.terms,p.fee_structure_id,p.collectible_at,p.closed_at,p.ledger_version AS version,
  a.organization_id,a.campus_id,a.department_id,a.owner_id,a.status,a.application_no,a.full_name,
  c.name AS campus,s.name AS section,e.student_id,student.student_no,student.user_id AS student_user_id,
  (e.student_id IS NOT NULL AND a.status='enrolled') AS enrollment_active,
  EXISTS (SELECT FROM fee_records legacy WHERE legacy.organization_id=a.organization_id AND legacy.application_id=a.id
    AND legacy.payment_id IS NULL AND legacy.amount_paise>0 AND NOT EXISTS (
      SELECT FROM legacy_fee_reconciliations reconciled WHERE reconciled.receipt_id=legacy.id)) AS legacy_receipts,
  (statement_timestamp() AT TIME ZONE o.timezone)::date AS today
  FROM fee_plans p JOIN applications a ON a.id=p.application_id
  JOIN organizations o ON o.id=p.organization_id JOIN campuses c ON c.id=a.campus_id
  JOIN admission_offers offer ON offer.application_id=a.id JOIN sections s ON s.id=offer.section_id
  LEFT JOIN section_enrollments e ON e.application_id=a.id LEFT JOIN students student ON student.id=e.student_id`;

function planIdentity(plan) {
  return {
    id:plan.id,application_id:plan.application_id,application_no:plan.application_no,full_name:plan.full_name,
    status:plan.status,campus:plan.campus,section:plan.section,student_id:plan.student_id,student_no:plan.student_no,
    collectible_at:plan.collectible_at,closed_at:plan.closed_at,legacy_receipts:plan.legacy_receipts
  };
}

export function canPost(plan) {
  return Boolean(plan.collectible_at && !plan.closed_at && !plan.legacy_receipts && ['accepted','enrolled'].includes(plan.status));
}

async function requireRead(db,ctx,plan) {
  if (allows(ctx,'applications.own.read',plan) || allows(ctx,'fees.own.read',plan) ||
      await guardianCanRead(db,ctx,plan)) return;
  const permissions = capabilities(ctx);
  if (!permissions.includes('accounts.read') &&
      ['applications.own.read','fees.own.read','fees.linked.read'].some(permission => permissions.includes(permission))) {
    throw missing(planType,plan.id);
  }
  requireResourcePermission(ctx,'accounts.read',{ type:planType,id:plan.id,scope:plan });
}

export async function findPlan(db, id) {
  const plan = await one(db,planSelect+' WHERE p.id=$1',[id]);
  if (!plan) throw missing(planType,id);
  return plan;
}

export async function feeDemands(db, id) {
  const { rows } = await db.query(`SELECT number,due_on,amount_paise,deposit_paise,paid_paise,balance_paise,waived_paise
    FROM fee_demand_balances WHERE plan_id=$1 ORDER BY number`,[id]);
  return rows.map(row => ({
    ...row,amount_paise:Number(row.amount_paise),deposit_paise:Number(row.deposit_paise),
    paid_paise:Number(row.paid_paise),balance_paise:Number(row.balance_paise),waived_paise:Number(row.waived_paise)
  }));
}

const receiptListFields = `f.id,f.receipt_no,f.issued_on,p.amount_paise,p.id AS payment_id,p.received_on,p.method,r.reversed_at`;

function receiptAmounts(row) {
  return { ...row,amount_paise:Number(row.amount_paise) };
}

export async function issueReceipt(db, ctx, plan, payment, amount) {
  const year = Number(plan.today.slice(0,4));
  const next = await one(db,`UPDATE fee_receipt_counters SET last_number=last_number+1
    WHERE organization_id=$1 AND year=$2 RETURNING last_number`,[ctx.organizationId,year]);
  const counter = next ?? await one(db,`INSERT INTO fee_receipt_counters (organization_id,year,last_number)
    SELECT $1,$2,coalesce(max(substring(receipt_no from '[0-9]+$')::int),0)+1
    FROM fee_records WHERE organization_id=$1 AND receipt_no ~ ('^RCT-'||$2::integer::text||'-[0-9]{1,9}$')
    ON CONFLICT (organization_id,year) DO UPDATE SET last_number=fee_receipt_counters.last_number+1
    RETURNING last_number`,[ctx.organizationId,year]);
  const number = 'RCT-'+year+'-'+String(counter.last_number).padStart(4,'0');
  return one(db,`INSERT INTO fee_records
    (organization_id,campus_id,department_id,application_id,payment_id,receipt_no,issued_on,amount_paise,created_by,updated_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9) RETURNING id,receipt_no`,
  [ctx.organizationId,plan.campus_id,plan.department_id,plan.application_id,payment,number,plan.today,amount,ctx.actorId]);
}

export function lockLedger(db,paymentId,planIds) {
  return db.query('SELECT lock_fee_ledger($1,$2)',[paymentId,planIds]);
}

export function distribute(demands, data) {
  const target = data.instalment_number && demands.find(row => row.number===data.instalment_number);
  if (data.instalment_number && (!target || !target.balance_paise)) {
    throw new Problem(422,'INSTALMENT_NOT_OPEN','Choose an instalment with an outstanding balance.');
  }
  let remaining = data.amount_paise;
  const allocations = [];
  for (const row of target ? [target] : [...demands].sort((a,b) => a.due_on.localeCompare(b.due_on) || a.number-b.number)) {
    const amount = Math.min(remaining,row.balance_paise);
    if (!amount) continue;
    allocations.push({ number:row.number,amount_paise:amount });
    remaining -= amount;
  }
  return { allocations,credit:remaining };
}

async function postPayment(db, ctx, req, settings, id) {
  const data = parse(posting,req.body);
  const key = requestKey(req);
  const fingerprint = keyedDigest(settings,'fee-payment-request',JSON.stringify([id,data]));
  const reference = keyedDigest(settings,'fee-payment-reference',JSON.stringify([ctx.organizationId,data.reference]));
  let plan = await findPlan(db,id);
  requireResourcePermission(ctx,'payments.allocate',{ type:planType,id,scope:plan });
  await lockFinanceCampus(db,plan.campus_id);
  // Every ledger mutation uses the application lock, including payments after enrollment.
  // Admissions already uses the same lock for acceptance, expiry and withdrawal.
  const app = await lockAdmissionForPayment(db,plan.application_id);
  plan = await findPlan(db,id);
  const identity = [ctx.organizationId,ctx.actorId,key];
  async function replay() {
    const previous = await one(db,`SELECT f.id,p.request_digest FROM fee_payments p JOIN fee_records f ON f.payment_id=p.id
      WHERE p.organization_id=$1 AND p.posted_by=$2 AND p.request_key=$3`,identity);
    if (!previous) return null;
    if (!previous.request_digest.equals(fingerprint)) {
      throw new Problem(422,'IDEMPOTENCY_MISMATCH','This submission key already belongs to another payment.');
    }
    return { receipt:await receiptDetails(db,ctx,previous.id),status:await enrollmentState(db,app) };
  }
  const previous = await replay();
  if (previous) return previous;
  checkVersion(wantedVersion(req),plan);
  if (plan.legacy_receipts) throw new Problem(409,'LEGACY_RECEIPTS_PENDING','Accounts must reconcile the existing receipts before posting to this plan.');
  if (!canPost(plan)) throw new Problem(409,'PLAN_NOT_COLLECTIBLE','The accepted offer must have an open fee plan.');
  if (data.received_on>plan.today) throw new Problem(422,'FUTURE_PAYMENT','Use a payment date on or before today.',{ fields:{ received_on:'future_date' } });

  await lockLedger(db,null,[id]);
  const demands = await feeDemands(db,id);
  const { allocations,credit } = distribute(demands,data);
  if (!demands.some(demand => demand.balance_paise>0)) {
    throw new Problem(409,'PLAN_SETTLED','This fee plan is already fully paid.');
  }
  const payment = await one(db,`INSERT INTO fee_payments
    (organization_id,posted_by,request_key,plan_id,application_id,amount_paise,received_on,method,reference_digest,request_digest,verification_note)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING id`,
  [...identity,id,plan.application_id,data.amount_paise,data.received_on,data.method,reference,fingerprint,data.verification_note]);
  if (!payment) {
    const repeated = await replay();
    if (repeated) return repeated;
    throw new Problem(409,'PAYMENT_REFERENCE_EXISTS','This payment reference has already been recorded for the selected method.',
      { fields:{ reference:'duplicate' } });
  }
  const receipt = await issueReceipt(db,ctx,plan,payment.id,data.amount_paise);
  const status = await finalizePosting(db,ctx,plan,app,payment.id,receipt,demands,allocations,credit);
  return { http:201,body:{ receipt:await receiptDetails(db,ctx,receipt.id),status } };
}

export async function postBankAllocation(db,ctx,settings,bank,target,note,sharedReceipt) {
  const { plan,app,entries } = target;
  if (!canPost(plan)) throw new Problem(409,'PLAN_NOT_COLLECTIBLE','Choose an accepted plan with reconciled, open fees.');
  const demands = await feeDemands(db,plan.id);
  const available = demands.map(row => ({ ...row }));
  const portions = new Map();
  const ordered = [...entries].sort((a,b) => Number(Boolean(b.instalment_number))-Number(Boolean(a.instalment_number)));
  for (const entry of ordered) {
    if (entry.plan_version !== undefined) checkVersion(entry.plan_version,plan);
    const balance = available.filter(row => !entry.instalment_number || row.number===entry.instalment_number)
      .reduce((sum,row) => sum+row.balance_paise,0);
    if (entry.amount_paise>balance) {
      throw new Problem(422,'OVER_ALLOCATED','An allocation exceeds the outstanding instalment balance.');
    }
    for (const row of distribute(available,entry).allocations) {
      available.find(demand => demand.number===row.number).balance_paise -= row.amount_paise;
      portions.set(row.number,(portions.get(row.number) ?? 0)+row.amount_paise);
    }
  }
  const allocations = [...portions].map(([number,amount_paise]) => ({ number,amount_paise }));
  const credit = target.credit ?? 0;
  const amount = entries.reduce((sum,row) => sum+row.amount_paise,credit);
  const key = 'bank:' + bank.id + ':' + bank.version + ':' + plan.id;
  const fingerprint = keyedDigest(settings,'bank-ledger-posting',key);
  const payment = await one(db,`INSERT INTO fee_payments
    (organization_id,posted_by,request_key,plan_id,application_id,amount_paise,received_on,method,reference_digest,request_digest,verification_note)
    VALUES ($1,$2,$3,$4,$5,$6,$7,'bank_transfer',$8,$8,$9) RETURNING id`,
  [ctx.organizationId,ctx.actorId,key,plan.id,plan.application_id,amount,bank.value_date,fingerprint,note]);
  await db.query(`INSERT INTO bank_ledger_postings (organization_id,bank_payment_id,fee_payment_id,decision_version)
    VALUES ($1,$2,$3,$4)`,[ctx.organizationId,bank.id,payment.id,bank.version]);
  const receipt = sharedReceipt ?? await issueReceipt(db,ctx,plan,payment.id,Number(bank.amount_paise));
  if (sharedReceipt) await db.query(`INSERT INTO fee_receipt_parts (organization_id,receipt_id,payment_id)
    VALUES ($1,$2,$3)`,[ctx.organizationId,receipt.id,payment.id]);
  await finalizePosting(db,ctx,plan,app,payment.id,receipt,demands,allocations,credit);
  return receipt;
}

export async function finalizePosting(db,ctx,plan,app,paymentId,receipt,demands,allocations,credit) {
  await lockLedger(db,paymentId,[plan.id]);
  await db.query(`INSERT INTO fee_allocations (organization_id,payment_id,plan_id,instalment_number,amount_paise)
    SELECT $1,$2,$3,x.number,x.amount_paise FROM jsonb_to_recordset($4) AS x(number smallint,amount_paise bigint)`,
  [ctx.organizationId,paymentId,plan.id,JSON.stringify(allocations)]);
  if (credit) {
    await db.query('INSERT INTO fee_credits (organization_id,payment_id,plan_id,amount_paise) VALUES ($1,$2,$3,$4)',
      [ctx.organizationId,paymentId,plan.id,credit]);
  }
  await db.query('UPDATE fee_plans SET ledger_version=ledger_version+1 WHERE id=$1',[plan.id]);
  await audit(db,ctx,'fee_payment.posted',planType,plan.id,{ changes:{
    payment_id:paymentId,receipt_no:receipt.receipt_no,
    amount_paise:allocations.reduce((sum,row) => sum+row.amount_paise,credit),allocations,credit_paise:credit
  } });
  await publishFirstPayment(db,ctx,app,plan.id,demands,receipt,paymentId);
  if (app.status==='accepted' && !await one(db,`SELECT application_id FROM seat_holds
    WHERE application_id=$1 AND status='active' AND expires_at>clock_timestamp()`,[app.id])) {
    await flagFinance(db,ctx,app.id,'late_payment');
    return 'finance_review';
  }
  return enrollmentState(db,app);
}

async function publishFirstPayment(db,ctx,app,planId,demands,receipt,key) {
  if (demands.find(row => row.number===1)?.balance_paise<=0) return;
  const first = await one(db,'SELECT balance_paise FROM fee_demand_balances WHERE plan_id=$1 AND number=1',[planId]);
  if (first && Number(first.balance_paise)===0) {
    await publish(db,ctx,{ ...app,office:'admissions' },'first_instalment_paid',app.id,'first_instalment_paid:'+key,
      { payload:{ receipt_id:receipt.id,plan_id:planId } });
  }
}

export async function recordFeeReversal(db,ctx,payment,plan,reason,approvalId) {
  await lockLedger(db,payment.id,[plan.id]);
  if (await one(db,`SELECT id FROM payment_adjustments
    WHERE payment_id=$1 AND kind='refund' AND status IN ('approved','executed')`,[payment.id])) {
    throw new Problem(409,'REFUND_EXISTS','This payment already has an approved or recorded refund.');
  }
  await db.query(`INSERT INTO fee_reversals (organization_id,payment_id,posted_by,reversed_by,reason,approval_id)
    VALUES ($1,$2,$3,$4,$5,$6)`,[ctx.organizationId,payment.id,payment.posted_by,ctx.actorId,reason,approvalId]);
  await flagFinance(db,ctx,plan.application_id,'payment_reversed');
  await audit(db,ctx,'fee_payment.reversed',planType,plan.id,{ changes:{
    payment_id:payment.id,approval_id:approvalId,communication:'staff_review'
  } });
}

async function applyCredit(db,ctx,req,settings) {
  const id = parse(uuid,req.params.id);
  const source = parse(uuid,req.params.credit);
  const data = parse(z.strictObject({
    amount_paise:posting.shape.amount_paise,instalment_number:posting.shape.instalment_number,
    verification_note:posting.shape.verification_note,confirm:z.literal(true)
  }),req.body);
  const version = wantedVersion(req);
  let plan = await findPlan(db,id);
  requireResourcePermission(ctx,'payments.allocate',{ type:planType,id,scope:plan });
  return idempotent(db,ctx,req,settings,'fee.credit.apply:'+source,{ id,version,data },async () => {
    await lockFinanceCampus(db,plan.campus_id);
    const app = await lockAdmissionForPayment(db,plan.application_id);
    plan = await findPlan(db,id);
    checkVersion(version,plan);
    if (!canPost(plan)) throw new Problem(409,'PLAN_NOT_COLLECTIBLE','Choose an open fee plan.');
    await lockLedger(db,source,[id]);
    const credit = await one(db,'SELECT balance_paise FROM fee_credit_balances WHERE payment_id=$1 AND plan_id=$2',[source,id]);
    if (!credit) throw missing('fee_credit',source);
    if (data.amount_paise>Number(credit.balance_paise)) {
      throw new Problem(422,'OVER_ALLOCATED','The amount exceeds the available credit.');
    }
    const demands = await feeDemands(db,id);
    const { allocations,credit:remaining } = distribute(demands,data);
    if (remaining) throw new Problem(422,'OVER_ALLOCATED','The amount exceeds the outstanding instalment balance.');
    const key = 'credit:'+source+':'+requestKey(req);
    const fingerprint = keyedDigest(settings,'fee-credit-application',JSON.stringify([ctx.actorId,key]));
    const payment = await one(db,`INSERT INTO fee_payments
      (organization_id,posted_by,request_key,plan_id,application_id,amount_paise,received_on,method,reference_digest,request_digest,verification_note)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'credit',$8,$8,$9) RETURNING id`,
    [ctx.organizationId,ctx.actorId,key,id,plan.application_id,data.amount_paise,plan.today,fingerprint,data.verification_note]);
    await db.query(`INSERT INTO fee_credit_applications (organization_id,source_payment_id,payment_id,plan_id)
      VALUES ($1,$2,$3,$4)`,[ctx.organizationId,source,payment.id,id]);
    const receipt = await issueReceipt(db,ctx,plan,payment.id,data.amount_paise);
    const status = await finalizePosting(db,ctx,plan,app,payment.id,receipt,demands,allocations,0);
    await audit(db,ctx,'fee_credit.applied',planType,id,{ changes:{ source_payment_id:source,payment_id:payment.id,amount_paise:data.amount_paise } });
    return { http:201,body:{ receipt:await receiptDetails(db,ctx,receipt.id),status } };
  },{ permanent:true });
}

async function reconcileLegacy(db,ctx,req) {
  const id = parse(uuid,req.params.id);
  const receiptId = parse(uuid,req.params.receipt);
  const data = parse(z.strictObject({
    reason,confirm:z.literal(true),instalment_number:z.number().int().min(1).max(12).optional()
  }),req.body);
  let plan = await findPlan(db,id);
  requireResourcePermission(ctx,'accounts.approve',{ type:planType,id,scope:plan });
  await lockFinanceCampus(db,plan.campus_id);
  const app = await lockAdmissionForPayment(db,plan.application_id);
  plan = await findPlan(db,id);
  const record = await one(db,`SELECT f.id,f.receipt_no,f.amount_paise,r.reconciled_at FROM fee_records f
    LEFT JOIN legacy_fee_reconciliations r ON r.receipt_id=f.id
    WHERE f.id=$1 AND f.application_id=$2 AND f.amount_paise>0 AND f.payment_id IS NULL FOR UPDATE OF f`,
  [receiptId,plan.application_id]);
  if (!record) throw missing('fee_receipt',receiptId);
  if (record.reconciled_at) return { id:receiptId,reconciled_at:record.reconciled_at };
  checkVersion(wantedVersion(req),plan);
  if (!plan.collectible_at && !plan.closed_at) {
    throw new Problem(409,'PLAN_NOT_COLLECTIBLE','Reconcile the receipt after acceptance or closure of the offer.');
  }
  const amount = Number(record.amount_paise);
  if (!Number.isSafeInteger(amount)) throw new Problem(422,'UNSUPPORTED_AMOUNT','Verify this receipt amount in accounting before reconciling it.');
  await lockLedger(db,null,[id]);
  const demands = await feeDemands(db,id);
  const { allocations,credit } = distribute(demands,{ ...data,amount_paise:amount });
  const saved = await one(db,`INSERT INTO legacy_fee_reconciliations
    (organization_id,receipt_id,plan_id,application_id,reconciled_by,reason,credit_paise)
    VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING receipt_id AS id,reconciled_at`,
  [ctx.organizationId,receiptId,id,plan.application_id,ctx.actorId,data.reason,credit]);
  await db.query(`INSERT INTO legacy_fee_allocations (organization_id,receipt_id,plan_id,instalment_number,amount_paise)
    SELECT $1,$2,$3,x.number,x.amount_paise FROM jsonb_to_recordset($4) AS x(number smallint,amount_paise bigint)`,
  [ctx.organizationId,receiptId,id,JSON.stringify(allocations)]);
  await db.query('UPDATE fee_plans SET ledger_version=ledger_version+1 WHERE id=$1',[id]);
  await publishFirstPayment(db,ctx,app,id,demands,record,'legacy:'+receiptId);
  await audit(db,ctx,'fee_receipt.reconciled',planType,id,{
    changes:{ receipt_id:receiptId,allocations,credit_paise:credit }
  });
  return saved;
}

export function feeLedgerRoutes(router,secure,settings) {
  router.get('/fee-plans',secure(async (db,ctx,req) => {
    const access = capabilities(ctx);
    const staff = access.includes('accounts.read');
    const personal = access.includes('fees.own.read');
    const guardian = access.includes('fees.linked.read');
    const scopes = staff ? requirePermissionScopes(ctx,'accounts.read',planType) : '[]';
    if (!staff && !personal && !guardian) throw forbidden(planType);
    const { limit=25,cursor,q='' } = parse(search,req.query);
    const { rows } = await db.query(planSelect+` WHERE (${scopeSQL('a',1)} OR ($5 AND student.user_id=$7) OR ($6 AND EXISTS (
        SELECT FROM fee_guardian_access g WHERE g.plan_id=p.id AND g.guardian_id=$7 AND g.authorized_by=student.user_id
      ))) AND ($2::uuid IS NULL OR p.id>$2)
      AND ($3='' OR strpos(lower(a.application_no),lower($3))>0 OR strpos(lower(a.full_name),lower($3))>0
        OR strpos(lower(student.student_no),lower($3))>0)
      ORDER BY p.id LIMIT $4`,[scopes,cursor ?? null,q,limit+1,personal,guardian,ctx.actorId]);
    await audit(db,ctx,'fee_plan.list_read',planType,null,{ changes:{ count:Math.min(limit,rows.length) } });
    return paginate(rows.map(planIdentity),limit);
  }));

  router.get('/fee-plans/:id',secure(async (db,ctx,req) => {
    const id = parse(uuid,req.params.id);
    let plan = await findPlan(db,id);
    await requireRead(db,ctx,plan);
    await db.query('SELECT id FROM applications WHERE id=$1 FOR SHARE',[plan.application_id]);
    plan = await findPlan(db,id);
    await requireRead(db,ctx,plan);
    const instalments = await feeDemands(db,id);
    const credits = await one(db,'SELECT coalesce(sum(balance_paise),0) AS total FROM fee_credit_balances WHERE plan_id=$1',[id]);
    const legacyCredit = await one(db,'SELECT coalesce(sum(credit_paise),0) AS total FROM legacy_fee_reconciliations WHERE plan_id=$1',[id]);
    const paid = instalments.reduce((sum,row) => sum+row.paid_paise,0);
    const depositPaid = instalments.reduce((sum,row) => sum+Math.max(0,row.deposit_paise-row.balance_paise-row.waived_paise),0);
    await audit(db,ctx,'fee_plan.read',planType,id);
    return { ...planIdentity(plan),enrollment_state:await enrollmentState(db,{ id:plan.application_id,status:plan.status }),
      today:plan.today,terms:plan.terms,version:plan.version,instalments,
      paid_paise:paid,fee_income_paid_paise:paid-depositPaid,deposit_paid_paise:depositPaid,unapplied_credit_paise:Number(credits.total)+Number(legacyCredit.total),
      balance_paise:instalments.reduce((sum,row) => sum+row.balance_paise,0),
      can_pay:canPost(plan) && await canStartGateway(db,ctx,plan,settings),
      can_post:canPost(plan) && allows(ctx,'payments.allocate',plan),
      can_request_adjustment:allows(ctx,'payment_adjustments.request',plan) };
  }));

  router.get('/fee-plans/:id/correction-history',secure(async (db,ctx,req) => {
    const plan = await findPlan(db,parse(uuid,req.params.id));
    await requireRead(db,ctx,plan);
    const { cursor,limit=15 } = parse(page,req.query);
    const { rows } = await db.query(`SELECT j.id,j.kind,j.amount_paise,j.instalment_number,j.executed_at,f.receipt_no
      FROM payment_adjustments j LEFT JOIN fee_receipt_payments l ON l.payment_id=j.payment_id
      LEFT JOIN fee_records f ON f.id=l.receipt_id
      WHERE j.plan_id=$1 AND j.status='executed' AND ($2::uuid IS NULL OR (j.executed_at,j.id)<(
        SELECT executed_at,id FROM payment_adjustments WHERE id=$2 AND plan_id=$1))
      ORDER BY j.executed_at DESC,j.id DESC LIMIT $3`,[plan.id,cursor ?? null,limit+1]);
    await audit(db,ctx,'fee_plan.corrections_read',planType,plan.id);
    return paginate(rows.map(receiptAmounts),limit);
  }));

  router.get('/fee-plans/:id/receipts',secure(async (db,ctx,req) => {
    const plan = await findPlan(db,parse(uuid,req.params.id));
    await requireRead(db,ctx,plan);
    const { limit=15,cursor } = parse(page,req.query);
    const { rows } = await db.query(`SELECT ${receiptListFields},source_bank.bank_payment_id,approval.id AS pending_approval_id,approval.version AS approval_version,approval.requester_id=$4 AS my_request
      FROM fee_receipt_payments part JOIN fee_records f ON f.id=part.receipt_id
      JOIN fee_payments p ON p.id=part.payment_id LEFT JOIN fee_reversals r ON r.payment_id=p.id
      LEFT JOIN bank_ledger_postings source_bank ON source_bank.fee_payment_id=p.id
      LEFT JOIN approvals approval ON approval.fee_payment_id=p.id AND approval.status='pending'
      WHERE p.plan_id=$1 AND ($2::uuid IS NULL OR (f.created_at,f.id)<(
        SELECT previous.created_at,previous.id FROM fee_records previous JOIN fee_receipt_payments pp ON pp.receipt_id=previous.id
        JOIN fee_payments source ON source.id=pp.payment_id WHERE previous.id=$2 AND source.plan_id=$1))
      ORDER BY f.created_at DESC,f.id DESC LIMIT $3`,[plan.id,cursor ?? null,limit+1,ctx.actorId]);
    const requester = allows(ctx,'payment_adjustments.request',plan);
    return paginate(rows.map(row => ({
      ...receiptAmounts(row),my_request:requester && row.my_request,
      approval_version:requester ? row.approval_version : undefined,bank_payment_id:requester ? row.bank_payment_id : undefined,
      pending_approval_id:requester ? row.pending_approval_id : undefined,
      can_request_refund:requester && !row.reversed_at && row.method!=='credit',
      can_request_reversal:requester && !row.reversed_at && !row.bank_payment_id && !row.pending_approval_id
    })),limit);
  }));

  router.get('/fee-plans/:id/credits',secure(async (db,ctx,req) => {
    const plan = await findPlan(db,parse(uuid,req.params.id));
    await requireRead(db,ctx,plan);
    const { limit=15,cursor } = parse(page,req.query);
    const { rows } = await db.query(`SELECT c.payment_id AS id,c.received_on,c.amount_paise,c.balance_paise,c.reversed_at,
      source.receipt_no AS source_receipt_no,
      CASE WHEN EXISTS (SELECT FROM fee_receipt_payments part JOIN fee_payments p ON p.id=part.payment_id
        WHERE part.receipt_id=source.id AND p.plan_id=c.plan_id) THEN source.id END AS receipt_id,
      coalesce((SELECT jsonb_agg(jsonb_build_object('receipt_id',f.id,'receipt_no',f.receipt_no,'amount_paise',p.amount_paise,
        'issued_on',f.issued_on,'reversed_at',r.reversed_at) ORDER BY f.created_at,f.id)
        FROM fee_credit_applications a JOIN fee_payments p ON p.id=a.payment_id JOIN fee_records f ON f.payment_id=p.id
        LEFT JOIN fee_reversals r ON r.payment_id=p.id WHERE a.source_payment_id=c.payment_id), '[]') AS applications
      FROM fee_credit_balances c JOIN fee_receipt_payments source_part ON source_part.payment_id=c.payment_id
      JOIN fee_records source ON source.id=source_part.receipt_id WHERE c.plan_id=$1 AND ($2::uuid IS NULL OR c.payment_id>$2)
      ORDER BY c.payment_id LIMIT $3`,[plan.id,cursor ?? null,limit+1]);
    await audit(db,ctx,'fee_credit.list_read',planType,plan.id);
    return paginate(rows.map(row => ({ ...receiptAmounts(row),balance_paise:Number(row.balance_paise) })),limit);
  }));
  router.post('/fee-plans/:id/credits/:credit/applications',secure((db,ctx,req) => applyCredit(db,ctx,req,settings)));

  router.put('/fee-plans/:id/guardian-access/:guardian',secure(async (db,ctx,req) => {
    let plan = await findPlan(db,parse(uuid,req.params.id));
    const guardian = parse(uuid,req.params.guardian);
    const { authorized } = parse(z.strictObject({ authorized:z.boolean() }),req.body);
    if (!plan.enrollment_active || !(allows(ctx,'fees.own.read',plan) || allows(ctx,'applications.own.read',plan))) {
      throw forbidden(planType,plan.id);
    }
    await lockAdmissionForPayment(db,plan.application_id);
    plan = await findPlan(db,plan.id);
    if (!plan.enrollment_active || !(allows(ctx,'fees.own.read',plan) || allows(ctx,'applications.own.read',plan))) {
      throw forbidden(planType,plan.id);
    }
    if (authorized) {
      const eligible = await one(db,`SELECT u.id FROM users u JOIN role_grants g ON g.user_id=u.id
        WHERE u.id=$1 AND u.status='active' AND g.role='guardian' AND (g.ends_at IS NULL OR g.ends_at>clock_timestamp())`,[guardian]);
      if (!eligible || guardian===ctx.actorId) throw missing('guardian',guardian);
      await db.query(`INSERT INTO fee_guardian_access (organization_id,plan_id,guardian_id,authorized_by)
        VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[ctx.organizationId,plan.id,guardian,ctx.actorId]);
    } else {
      await db.query('DELETE FROM fee_guardian_access WHERE plan_id=$1 AND guardian_id=$2',[plan.id,guardian]);
    }
    await audit(db,ctx,authorized ? 'fee_guardian.access_granted' : 'fee_guardian.access_revoked',planType,plan.id);
    return { http:204 };
  }));

  router.get('/fee-plans/:id/legacy-receipts',secure(async (db,ctx,req) => {
    const plan = await findPlan(db,parse(uuid,req.params.id));
    requireResourcePermission(ctx,'accounts.read',{ type:planType,id:plan.id,scope:plan });
    const { limit=15,cursor } = parse(page,req.query);
    const { rows } = await db.query(`SELECT f.id,f.receipt_no,f.amount_paise,r.reconciled_at
      FROM fee_records f LEFT JOIN legacy_fee_reconciliations r ON r.receipt_id=f.id
      WHERE f.application_id=$1 AND f.payment_id IS NULL AND f.amount_paise>0 AND ($2::uuid IS NULL OR f.id>$2)
      ORDER BY f.id LIMIT $3`,[plan.application_id,cursor ?? null,limit+1]);
    await audit(db,ctx,'fee_receipt.legacy_list_read',planType,plan.id);
    return { ...paginate(rows.map(receiptAmounts),limit),can_reconcile:allows(ctx,'accounts.approve',plan) };
  }));
  router.post('/fee-plans/:id/legacy-receipts/:receipt/reconciliation',secure(reconcileLegacy));

  router.post('/fee-plans/:id/payments',secure((db,ctx,req) => postPayment(db,ctx,req,settings,parse(uuid,req.params.id))));
}
