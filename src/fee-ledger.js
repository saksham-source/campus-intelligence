import { z } from 'zod';
import { completeAdmissionPayment, lockAdmissionForPayment, lockFinanceCampus } from './admission-enrollment.js';
import { flagFinance } from './admission-status.js';
import { audit } from './audit.js';
import { one } from './db.js';
import { checkVersion, forbidden, missing, page, paginate, parse, Problem, reason, uuid, wantedVersion } from './errors.js';
import { requestKey } from './idempotency.js';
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
  c.name AS campus,s.name AS section,e.student_id,student.student_no,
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

function requireRead(ctx, plan) {
  if (allows(ctx,'applications.own.read',plan)) return;
  const permissions = capabilities(ctx);
  if (!permissions.includes('accounts.read') && permissions.includes('applications.own.read')) throw missing(planType,plan.id);
  requireResourcePermission(ctx,'accounts.read',{ type:planType,id:plan.id,scope:plan });
}

export async function findPlan(db, id) {
  const plan = await one(db,planSelect+' WHERE p.id=$1',[id]);
  if (!plan) throw missing(planType,id);
  return plan;
}

export async function feeDemands(db, id) {
  const { rows } = await db.query(`SELECT number,due_on,amount_paise,deposit_paise,paid_paise,balance_paise
    FROM fee_demand_balances WHERE plan_id=$1 ORDER BY number`,[id]);
  return rows.map(row => ({
    ...row,amount_paise:Number(row.amount_paise),deposit_paise:Number(row.deposit_paise),
    paid_paise:Number(row.paid_paise),balance_paise:Number(row.balance_paise)
  }));
}

const receiptListFields = `f.id,f.receipt_no,f.issued_on,f.amount_paise::text,p.id AS payment_id,p.received_on,
  p.method,r.reversed_at`;

function receiptAmounts(row) {
  return { ...row,amount_paise:Number(row.amount_paise) };
}

async function receiptDetails(db, paymentId, staff) {
  const row = await one(db,`SELECT ${receiptListFields},p.plan_id,a.application_no,o.name AS institution,
    coalesce(c.amount_paise,0) AS credit_paise,
    (SELECT jsonb_agg(jsonb_build_object('instalment_number',x.instalment_number,'amount_paise',x.amount_paise)
      ORDER BY x.instalment_number) FROM fee_allocations x WHERE x.payment_id=p.id) AS allocations,
    CASE WHEN $2 THEN p.verification_note END AS verification_note,
    CASE WHEN $2 THEN r.reason END AS reversal_reason
    FROM fee_records f JOIN fee_payments p ON p.id=f.payment_id JOIN applications a ON a.id=f.application_id
    JOIN organizations o ON o.id=f.organization_id
    LEFT JOIN fee_credits c ON c.payment_id=p.id LEFT JOIN fee_reversals r ON r.payment_id=p.id
    WHERE p.id=$1`,[paymentId,staff]);
  return { ...receiptAmounts(row),credit_paise:Number(row.credit_paise),allocations:row.allocations ?? [] };
}

async function issueReceipt(db, ctx, plan, payment, amount) {
  const year = Number(plan.today.slice(0,4));
  const next = await one(db,`UPDATE fee_receipt_counters SET last_number=last_number+1
    WHERE organization_id=$1 AND year=$2 RETURNING last_number`,[ctx.organizationId,year]);
  const counter = next ?? await one(db,`INSERT INTO fee_receipt_counters (organization_id,year,last_number)
    SELECT $1,$2,coalesce(max(substring(receipt_no from '[0-9]+$')::int),0)+1
    FROM fee_records WHERE receipt_no ~ ('^RCT-'||$2::integer::text||'-[0-9]{1,9}$')
    ON CONFLICT (organization_id,year) DO UPDATE SET last_number=fee_receipt_counters.last_number+1
    RETURNING last_number`,[ctx.organizationId,year]);
  const number = 'RCT-'+year+'-'+String(counter.last_number).padStart(4,'0');
  await db.query(`INSERT INTO fee_records
    (organization_id,campus_id,department_id,application_id,payment_id,receipt_no,issued_on,amount_paise,created_by,updated_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)`,
  [ctx.organizationId,plan.campus_id,plan.department_id,plan.application_id,payment,number,plan.today,amount,ctx.actorId]);
  return number;
}

export function distribute(demands, data) {
  const target = data.instalment_number && demands.find(row => row.number===data.instalment_number);
  if (data.instalment_number && (!target || !target.balance_paise)) {
    throw new Problem(422,'INSTALMENT_NOT_OPEN','Choose an instalment with an outstanding balance.');
  }
  let remaining = data.amount_paise;
  const allocations = [];
  for (const row of target ? [target] : demands) {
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
    const previous = await one(db,`SELECT id,request_digest FROM fee_payments
      WHERE organization_id=$1 AND posted_by=$2 AND request_key=$3`,identity);
    if (!previous) return null;
    if (!previous.request_digest.equals(fingerprint)) {
      throw new Problem(422,'IDEMPOTENCY_MISMATCH','This submission key already belongs to another payment.');
    }
    return { receipt:await receiptDetails(db,previous.id,true),status:plan.status };
  }
  const previous = await replay();
  if (previous) return previous;
  checkVersion(wantedVersion(req),plan);
  if (plan.legacy_receipts) throw new Problem(409,'LEGACY_RECEIPTS_PENDING','Accounts must reconcile the existing receipts before posting to this plan.');
  if (!canPost(plan)) throw new Problem(409,'PLAN_NOT_COLLECTIBLE','The accepted offer must have an open fee plan.');
  if (data.received_on>plan.today) throw new Problem(422,'FUTURE_PAYMENT','Use a payment date on or before today.',{ fields:{ received_on:'future_date' } });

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
  const result = await finalizePosting(db,ctx,plan,app,payment.id,data.amount_paise,demands,allocations,credit);
  return { http:201,body:result };
}

export async function postBankAllocation(db,ctx,settings,bank,plan,app,data,note) {
  if (!canPost(plan)) throw new Problem(409,'PLAN_NOT_COLLECTIBLE','Choose an accepted plan with reconciled, open fees.');
  const demands = await feeDemands(db,plan.id);
  if (!demands.some(demand => demand.balance_paise>0)) {
    throw new Problem(409,'PLAN_SETTLED','This fee plan is already fully paid.');
  }
  const { allocations,credit } = distribute(demands,data);
  const key = 'bank:' + bank.id + ':' + bank.version + ':' + plan.id;
  const fingerprint = keyedDigest(settings,'bank-ledger-posting',key);
  const payment = await one(db,`INSERT INTO fee_payments
    (organization_id,posted_by,request_key,plan_id,application_id,amount_paise,received_on,method,reference_digest,request_digest,verification_note)
    VALUES ($1,$2,$3,$4,$5,$6,$7,'bank_transfer',$8,$8,$9) RETURNING id`,
  [ctx.organizationId,ctx.actorId,key,plan.id,plan.application_id,data.amount_paise,bank.value_date,fingerprint,note]);
  await db.query(`INSERT INTO bank_ledger_postings (organization_id,bank_payment_id,fee_payment_id,decision_version)
    VALUES ($1,$2,$3,$4)`,[ctx.organizationId,bank.id,payment.id,bank.version]);
  return finalizePosting(db,ctx,plan,app,payment.id,data.amount_paise,demands,allocations,credit);
}

async function finalizePosting(db,ctx,plan,app,paymentId,amount,demands,allocations,credit) {
  await db.query(`INSERT INTO fee_allocations (organization_id,payment_id,plan_id,instalment_number,amount_paise)
    SELECT $1,$2,$3,x.number,x.amount_paise FROM jsonb_to_recordset($4) AS x(number smallint,amount_paise bigint)`,
  [ctx.organizationId,paymentId,plan.id,JSON.stringify(allocations)]);
  if (credit) {
    await db.query('INSERT INTO fee_credits (organization_id,payment_id,plan_id,amount_paise) VALUES ($1,$2,$3,$4)',
      [ctx.organizationId,paymentId,plan.id,credit]);
  }
  const receiptNo = await issueReceipt(db,ctx,plan,paymentId,amount);
  await db.query('UPDATE fee_plans SET ledger_version=ledger_version+1 WHERE id=$1',[plan.id]);
  await audit(db,ctx,'fee_payment.posted',planType,plan.id,{ changes:{
    payment_id:paymentId,receipt_no:receiptNo,amount_paise:amount,allocations,credit_paise:credit
  } });

  const before = demands[0].balance_paise;
  const first = (await feeDemands(db,plan.id))[0].balance_paise;
  if (before>0 && first===0) {
    await publish(db,ctx,{ ...app,office:'admissions' },'first_instalment_paid',app.id,'first_instalment_paid:'+paymentId);
  }
  const result = before>0
    ? await completeAdmissionPayment(db,ctx,app,{ receiptNo,firstInstalmentBalancePaise:first })
    : { status:app.status };
  return { receipt:await receiptDetails(db,paymentId,true),status:result.status };
}

async function reversePayment(db,ctx,req) {
  const id = parse(uuid,req.params.id);
  const data = parse(z.strictObject({ reason,confirm:z.literal(true) }),req.body);
  const payment = await one(db,'SELECT id,plan_id,posted_by FROM fee_payments WHERE id=$1',[id]);
  if (!payment) throw missing(paymentType,id);
  let plan = await findPlan(db,payment.plan_id);
  requireResourcePermission(ctx,'accounts.approve',{ type:paymentType,id,scope:plan });
  if (await one(db,'SELECT bank_payment_id FROM bank_ledger_postings WHERE fee_payment_id=$1',[id])) {
    throw new Problem(409,'BANK_REVERSAL_REQUIRED','Open the bank payment to reverse all receipts from this decision together.');
  }
  if (payment.posted_by===ctx.actorId) throw forbidden(paymentType,id,'SELF_APPROVAL');
  await lockFinanceCampus(db,plan.campus_id);
  await lockAdmissionForPayment(db,plan.application_id);
  plan = await findPlan(db,payment.plan_id);
  const previous = await one(db,'SELECT reversed_by,reason FROM fee_reversals WHERE payment_id=$1',[id]);
  if (previous) {
    if (previous.reversed_by===ctx.actorId && previous.reason===data.reason) return receiptDetails(db,id,true);
    throw new Problem(409,'ALREADY_REVERSED','This payment has already been reversed.');
  }
  checkVersion(wantedVersion(req),plan);
  await recordFeeReversal(db,ctx,payment,plan,data.reason);
  return receiptDetails(db,id,true);
}

export async function recordFeeReversal(db,ctx,payment,plan,reason) {
  await db.query(`INSERT INTO fee_reversals (organization_id,payment_id,posted_by,reversed_by,reason)
    VALUES ($1,$2,$3,$4,$5)`,[ctx.organizationId,payment.id,payment.posted_by,ctx.actorId,reason]);
  await db.query('UPDATE fee_plans SET ledger_version=ledger_version+1 WHERE id=$1',[plan.id]);
  await flagFinance(db,ctx,plan.application_id,'payment_reversed');
  await audit(db,ctx,'fee_payment.reversed',planType,plan.id,{ changes:{ payment_id:payment.id } });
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
  const first = (await feeDemands(db,id))[0].balance_paise;
  const updated = await findPlan(db,id);
  if (updated.collectible_at && !updated.closed_at && !updated.legacy_receipts && first===0 && app.status==='accepted') {
    await publish(db,ctx,{ ...app,office:'admissions' },'first_instalment_paid',app.id,'first_instalment_paid:legacy:'+id);
    await completeAdmissionPayment(db,ctx,app,{ receiptNo:record.receipt_no,firstInstalmentBalancePaise:first });
  }
  await audit(db,ctx,'fee_receipt.reconciled',planType,id,{
    changes:{ receipt_id:receiptId,allocations,credit_paise:credit }
  });
  return saved;
}

export function feeLedgerRoutes(router,secure,settings) {
  router.get('/fee-plans',secure(async (db,ctx,req) => {
    const scopes = requirePermissionScopes(ctx,'accounts.read',planType);
    const { limit=25,cursor,q='' } = parse(search,req.query);
    const { rows } = await db.query(planSelect+` WHERE ${scopeSQL('a',1)} AND ($2::uuid IS NULL OR p.id>$2)
      AND ($3='' OR strpos(lower(a.application_no),lower($3))>0 OR strpos(lower(a.full_name),lower($3))>0
        OR strpos(lower(student.student_no),lower($3))>0)
      ORDER BY p.id LIMIT $4`,[scopes,cursor ?? null,q,limit+1]);
    await audit(db,ctx,'fee_plan.list_read',planType,null,{ changes:{ count:Math.min(limit,rows.length) } });
    return paginate(rows.map(planIdentity),limit);
  }));

  router.get('/fee-plans/:id',secure(async (db,ctx,req) => {
    const id = parse(uuid,req.params.id);
    let plan = await findPlan(db,id);
    requireRead(ctx,plan);
    await db.query('SELECT id FROM applications WHERE id=$1 FOR SHARE',[plan.application_id]);
    plan = await findPlan(db,id);
    requireRead(ctx,plan);
    const instalments = await feeDemands(db,id);
    const credits = await one(db,`SELECT coalesce(sum(c.amount_paise),0) AS total FROM fee_credits c
      LEFT JOIN fee_reversals r ON r.payment_id=c.payment_id WHERE c.plan_id=$1 AND r.payment_id IS NULL`,[id]);
    const legacyCredit = await one(db,'SELECT coalesce(sum(credit_paise),0) AS total FROM legacy_fee_reconciliations WHERE plan_id=$1',[id]);
    const paid = instalments.reduce((sum,row) => sum+row.paid_paise,0);
    const depositPaid = instalments.reduce((sum,row) => sum+Math.max(0,row.deposit_paise-row.balance_paise),0);
    await audit(db,ctx,'fee_plan.read',planType,id);
    return { ...planIdentity(plan),today:plan.today,terms:plan.terms,version:plan.version,instalments,
      paid_paise:paid,fee_income_paid_paise:paid-depositPaid,deposit_paid_paise:depositPaid,unapplied_credit_paise:Number(credits.total)+Number(legacyCredit.total),
      balance_paise:instalments.reduce((sum,row) => sum+row.balance_paise,0),
      can_post:canPost(plan) && allows(ctx,'payments.allocate',plan) };
  }));

  router.get('/fee-plans/:id/receipts',secure(async (db,ctx,req) => {
    const plan = await findPlan(db,parse(uuid,req.params.id));
    requireRead(ctx,plan);
    const { limit=15,cursor } = parse(page,req.query);
    const { rows } = await db.query(`SELECT ${receiptListFields},(p.posted_by<>$4 AND r.payment_id IS NULL AND source_bank.bank_payment_id IS NULL) AS independently_reversible,source_bank.bank_payment_id
      FROM fee_records f JOIN fee_payments p ON p.id=f.payment_id LEFT JOIN fee_reversals r ON r.payment_id=p.id
      LEFT JOIN bank_ledger_postings source_bank ON source_bank.fee_payment_id=p.id
      WHERE p.plan_id=$1 AND ($2::uuid IS NULL OR (f.created_at,f.id)<(
        SELECT previous.created_at,previous.id FROM fee_records previous JOIN fee_payments source ON source.id=previous.payment_id
        WHERE previous.id=$2 AND source.plan_id=$1))
      ORDER BY f.created_at DESC,f.id DESC LIMIT $3`,[plan.id,cursor ?? null,limit+1,ctx.actorId]);
    const approver = allows(ctx,'accounts.approve',plan);
    return paginate(rows.map(({ independently_reversible,...row }) => ({
      ...receiptAmounts(row),bank_payment_id:approver ? row.bank_payment_id : undefined,can_reverse:approver && independently_reversible
    })),limit);
  }));

  router.get('/fee-receipts/:id',secure(async (db,ctx,req) => {
    const id = parse(uuid,req.params.id);
    const row = await one(db,`SELECT p.id AS payment_id,p.plan_id FROM fee_records f JOIN fee_payments p ON p.id=f.payment_id
      WHERE f.id=$1`,[id]);
    if (!row) throw missing('fee_receipt',id);
    const plan = await findPlan(db,row.plan_id);
    requireRead(ctx,plan);
    await audit(db,ctx,'fee_receipt.read',planType,plan.id,{ changes:{ receipt_id:id } });
    return receiptDetails(db,row.payment_id,allows(ctx,'accounts.read',plan));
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
  router.post('/fee-payments/:id/reversal',secure(reversePayment));
}
