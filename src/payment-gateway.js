import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { lockAdmissionForPayment, lockFinanceCampus } from './admission-enrollment.js';
import { audit } from './audit.js';
import { one, transaction } from './db.js';
import { missing, parse, Problem, uuid } from './errors.js';
import { canPost, feeDemands, finalizePosting, findPlan, issueReceipt, lockLedger } from './fee-ledger.js';
import { canStartGateway, isSandboxTenant } from './gateway-permissions.js';
import { idempotent } from './idempotency.js';
import { AdapterFailure, publish } from './jobs.js';
import { requirePermissionScopes, scopeSQL } from './permissions.js';
import { keyedDigest } from './security.js';

const type = 'gateway_order';
const eventSchema = z.strictObject({
  event_id:z.string().regex(/^[A-Za-z0-9_-]{8,100}$/),
  order_id:uuid,
  amount_paise:z.number().int().min(1).max(30000000000),
  currency:z.literal('INR')
});
const number = z.number().int().min(1).max(12);

export function signSandboxEvent(key, timestamp, raw) {
  return createHmac('sha256',key).update(String(timestamp)).update('.').update(raw).digest('hex');
}

function verifyEvent(key,timestamp,signature,body) {
  const unsigned = new Problem(401,'INVALID_PAYMENT_SIGNATURE','The payment event signature is invalid.');
  if (!/^\d{10}$/.test(timestamp ?? '') || !/^[a-f0-9]{64}$/.test(signature ?? '') || !Buffer.isBuffer(body)) throw unsigned;
  const expected = Buffer.from(signSandboxEvent(key,timestamp,body),'hex');
  if (!timingSafeEqual(expected,Buffer.from(signature,'hex'))) throw unsigned;
  if (Math.abs(Math.floor(Date.now()/1000)-Number(timestamp))>300) {
    throw new Problem(401,'STALE_PAYMENT_EVENT','The payment event is outside the five-minute window.');
  }
  let input;
  try { input = JSON.parse(body.toString('utf8')); }
  catch { throw new Problem(400,'INVALID_JSON','Send valid JSON.'); }
  return parse(eventSchema,input);
}

async function orderById(db,id) {
  return one(db,`SELECT g.*,j.status AS job_status,f.id AS receipt_id,f.receipt_no,
    g.expires_at<=clock_timestamp() AS expired
    FROM gateway_orders g LEFT JOIN jobs j ON j.id=g.job_id LEFT JOIN fee_records f ON f.payment_id=g.payment_id
    WHERE g.id=$1`,[id]);
}

function orderView(order) {
  const status = order.payment_id ? 'paid' : order.job_status==='failed' ? 'review'
    : order.job_id ? 'verifying' : order.expired ? 'expired' : 'awaiting_payment';
  return {
    id:order.id,plan_id:order.plan_id,instalment_number:order.instalment_number,reference:order.reference,
    amount_paise:Number(order.amount_paise),currency:'INR',status,expires_at:order.expires_at,
    receipt_id:order.receipt_id,receipt_no:order.receipt_no,
    payment_link:'/?sandbox-order='+encodeURIComponent(order.id)+'&reference='+encodeURIComponent(order.reference)
  };
}

async function recordEvent(db,ctx,event) {
  const order = await one(db,'SELECT * FROM gateway_orders WHERE id=$1 FOR UPDATE',[event.order_id]);
  if (!order) throw missing(type,event.order_id);
  const previous = await one(db,'SELECT order_id,amount_paise FROM gateway_events WHERE event_id=$1',[event.event_id]);
  if (previous) {
    if (previous.order_id!==order.id || Number(previous.amount_paise)!==event.amount_paise) {
      throw new Problem(409,'PAYMENT_EVENT_ID_CONFLICT','This event identifier already refers to another payment.');
    }
    return { accepted:true,duplicate:true };
  }
  if (Number(order.amount_paise)!==event.amount_paise) {
    throw new Problem(422,'PAYMENT_AMOUNT_MISMATCH','The event amount does not match the original order.');
  }
  const provider = await one(db,'SELECT amount_paise,currency FROM sandbox_provider_orders WHERE order_id=$1',[order.id]);
  if (provider && (Number(provider.amount_paise)!==event.amount_paise || provider.currency!==event.currency)) {
    throw new Problem(422,'PAYMENT_AMOUNT_MISMATCH','The event amount does not match the provider order.');
  }
  const inserted = await one(db,`INSERT INTO gateway_events (organization_id,event_id,order_id,amount_paise)
    VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING event_id`,[ctx.organizationId,event.event_id,order.id,event.amount_paise]);
  if (!inserted) throw new Problem(409,'PAYMENT_EVENT_ID_CONFLICT','This event identifier already refers to another payment.');
  if (!order.job_id) {
    const plan = await findPlan(db,order.plan_id);
    const { job_id } = await publish(db,ctx,{ ...plan,office:'accounts' },'payment_gateway',order.id,
      'gateway.capture:'+order.id,{ dispatch:true });
    await db.query('UPDATE gateway_orders SET job_id=$2,event_received_at=clock_timestamp() WHERE id=$1',[order.id,job_id]);
  }
  await audit(db,ctx,'gateway.event_received',type,order.id,{ changes:{ event_id:event.event_id } });
  return { accepted:true,duplicate:false };
}

export function paymentWebhook(router,{ pool,settings }) {
  router.post('/integrations/payment-events',express.raw({ type:'application/json',limit:'8kb',inflate:false }),async (req,res) => {
    if (!settings.paymentSandbox) throw missing('integration');
    const event = verifyEvent(settings.paymentSandbox.key,req.get('X-Payment-Timestamp'),req.get('X-Payment-Signature'),req.body);
    const tenant = await one(pool,'SELECT id,system_actor_id FROM campus.tenant_directory WHERE slug=$1',[settings.paymentSandbox.slug]);
    if (!tenant) throw missing('integration');
    const result = await transaction(pool,tenant.id,async db => {
      if (!await isSandboxTenant(db,settings)) throw missing('integration');
      return recordEvent(db,{ organizationId:tenant.id,actorId:tenant.system_actor_id,requestId:req.requestId },event);
    });
    res.status(result.duplicate ? 200 : 202).json(result);
  });
}

export function paymentGatewayRoutes(router,secure,settings) {
  router.post('/fee-plans/:id/gateway-orders',secure(async (db,ctx,req) => {
    let plan = await findPlan(db,parse(uuid,req.params.id));
    const data = parse(z.strictObject({ instalment_number:number }),req.body);
    if (!await canStartGateway(db,ctx,plan,settings)) throw missing('fee_plan',plan.id);
    await lockFinanceCampus(db,plan.campus_id);
    await lockAdmissionForPayment(db,plan.application_id);
    plan = await findPlan(db,plan.id);
    if (!await canStartGateway(db,ctx,plan,settings)) throw missing('fee_plan',plan.id);
    return idempotent(db,ctx,req,settings,'gateway.start:'+plan.id,data,async () => {
      await lockLedger(db,null,[plan.id]);
      const instalment = (await feeDemands(db,plan.id)).find(row => row.number===data.instalment_number);
      if (!canPost(plan) || !instalment?.balance_paise) {
        throw new Problem(409,'INSTALMENT_NOT_OPEN','Choose an outstanding instalment on a collectible fee plan.');
      }
      const pending = await one(db,`SELECT g.id,g.requested_by,g.amount_paise FROM gateway_orders g
        WHERE g.plan_id=$1 AND g.instalment_number=$2 AND g.payment_id IS NULL
          AND (g.job_id IS NOT NULL OR g.expires_at>clock_timestamp())
        ORDER BY g.created_at DESC LIMIT 1`,[plan.id,instalment.number]);
      if (pending) {
        if (pending.requested_by===ctx.actorId && Number(pending.amount_paise)===instalment.balance_paise) {
          return orderView(await orderById(db,pending.id));
        }
        throw new Problem(409,'PAYMENT_ORDER_IN_PROGRESS','A payment order already exists for this instalment. Ask Accounts to check its status.');
      }
      const id = randomUUID();
      const reference = 'SBX-'+id.toUpperCase();
      await db.query(`INSERT INTO gateway_orders (id,organization_id,plan_id,instalment_number,requested_by,reference,amount_paise)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`,[id,ctx.organizationId,plan.id,instalment.number,ctx.actorId,reference,instalment.balance_paise]);
      await db.query(`INSERT INTO sandbox_provider_orders (organization_id,order_id,amount_paise,currency)
        VALUES ($1,$2,$3,'INR')`,[ctx.organizationId,id,instalment.balance_paise]);
      await audit(db,ctx,'gateway.order_started',type,id,{ changes:{ plan_id:plan.id,instalment_number:instalment.number } });
      return { http:201,body:orderView(await orderById(db,id)) };
    });
  }));

  async function personalOrder(db,ctx,id) {
    const order = await orderById(db,id);
    if (!order || order.requested_by!==ctx.actorId ||
        !await canStartGateway(db,ctx,await findPlan(db,order.plan_id),settings)) throw missing(type,id);
    return order;
  }

  router.get('/gateway-orders/:id',secure(async (db,ctx,req) =>
    orderView(await personalOrder(db,ctx,parse(uuid,req.params.id)))));

  router.post('/gateway-orders/:id/simulated-capture',secure(async (db,ctx,req) => {
    const id = parse(uuid,req.params.id);
    const order = await personalOrder(db,ctx,id);
    const plan = await findPlan(db,order.plan_id);
    await lockFinanceCampus(db,plan.campus_id);
    await lockAdmissionForPayment(db,plan.application_id);
    const current = await personalOrder(db,ctx,id);
    if (current.job_id || current.payment_id) return orderView(current);
    const demand = (await feeDemands(db,plan.id)).find(row => row.number===current.instalment_number);
    if (current.expired || !canPost(await findPlan(db,plan.id)) || demand?.balance_paise!==Number(current.amount_paise)) {
      throw new Problem(409,'PAYMENT_ORDER_EXPIRED','The instalment changed or this payment link expired. Open the ledger to check the balance.');
    }
    await db.query('SELECT id FROM gateway_orders WHERE id=$1 FOR UPDATE',[id]);
    const captured = await one(db,`UPDATE sandbox_provider_orders SET status='captured',captured_at=clock_timestamp()
      WHERE order_id=$1 AND status='pending' RETURNING amount_paise,currency`,[id]);
    if (!captured) return orderView(await orderById(db,id));
    const timestamp = Math.floor(Date.now()/1000);
    const raw = Buffer.from(JSON.stringify({ event_id:'mock_'+id,order_id:id,amount_paise:Number(captured.amount_paise),currency:captured.currency }));
    const event = verifyEvent(settings.paymentSandbox.key,String(timestamp),signSandboxEvent(settings.paymentSandbox.key,timestamp,raw),raw);
    await recordEvent(db,ctx,event);
    return orderView(await orderById(db,id));
  }));

  router.get('/payment-gateway/review',secure(async (db,ctx) => {
    const scope = requirePermissionScopes(ctx,'accounts.read',type);
    const { rows } = await db.query(`SELECT g.id,g.plan_id,g.reference,g.amount_paise,g.event_received_at,j.id AS job_id,
      j.status,j.attempts,j.available_at,j.last_error,a.recovery FROM gateway_orders g JOIN fee_plans p ON p.id=g.plan_id
      JOIN applications s ON s.id=p.application_id JOIN jobs j ON j.id=g.job_id
      LEFT JOIN office_alerts a ON a.job_id=j.id
      WHERE ${scopeSQL('s',1)} AND j.status IN ('failed','retry') AND g.payment_id IS NULL
      ORDER BY g.event_received_at DESC LIMIT 100`,[scope]);
    return { items:rows.map(row => ({ ...row,amount_paise:Number(row.amount_paise) })) };
  }));
}

export function gatewayCaptureAdapter(settings) {
  return ({ job,run }) => run(async db => {
    if (!await isSandboxTenant(db,settings)) throw new AdapterFailure('ADAPTER_UNCONFIGURED');
    const initial = await orderById(db,job.object_id);
    if (!initial || initial.job_id!==job.id) throw new AdapterFailure('MANUAL_REVIEW');
    if (initial.payment_id) return;
    const plan = await findPlan(db,initial.plan_id);
    await lockFinanceCampus(db,plan.campus_id);
    const app = await lockAdmissionForPayment(db,plan.application_id);
    await lockLedger(db,null,[plan.id]);
    const order = await one(db,'SELECT * FROM gateway_orders WHERE id=$1 FOR UPDATE',[initial.id]);
    if (order.payment_id) return;
    const provider = await one(db,`SELECT p.*,(p.captured_at AT TIME ZONE o.timezone)::date AS received_on
      FROM sandbox_provider_orders p JOIN organizations o ON o.id=p.organization_id WHERE p.order_id=$1`,[order.id]);
    const deadline = order.event_received_at.getTime()+3600000;
    if (!provider || provider.status==='pending') {
      throw new AdapterFailure(Date.now()>=deadline ? 'MANUAL_REVIEW' : 'TEMPORARY_UNAVAILABLE');
    }
    if (provider.status!=='captured' || provider.currency!=='INR' || provider.amount_paise!==order.amount_paise ||
        provider.captured_at>order.expires_at || provider.captured_at<order.created_at) {
      throw new AdapterFailure('MANUAL_REVIEW');
    }
    const demandRows = await feeDemands(db,plan.id);
    const target = demandRows.find(demand => demand.number===order.instalment_number);
    const currentPlan = await findPlan(db,plan.id);
    const amount = Number(order.amount_paise);
    if (!canPost(currentPlan) || !target || target.balance_paise<amount) throw new AdapterFailure('MANUAL_REVIEW');
    const ctx = { organizationId:job.organization_id,actorId:job.updated_by,requestId:job.request_id };
    const reference = keyedDigest(settings,'fee-payment-reference',JSON.stringify([ctx.organizationId,order.reference]));
    const request = keyedDigest(settings,'gateway-order',order.id);
    const payment = await one(db,`INSERT INTO fee_payments
      (organization_id,posted_by,request_key,plan_id,application_id,amount_paise,received_on,method,reference_digest,request_digest,verification_note)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'gateway',$8,$9,'Captured by the local sandbox payment provider') RETURNING id`,
    [ctx.organizationId,ctx.actorId,'gateway:'+order.id,plan.id,app.id,amount,provider.received_on,reference,request]);
    const receipt = await issueReceipt(db,ctx,currentPlan,payment.id,amount);
    await finalizePosting(db,ctx,currentPlan,app,payment.id,receipt,demandRows,[{ number:target.number,amount_paise:amount }],0);
    await db.query('UPDATE gateway_orders SET payment_id=$2 WHERE id=$1',[order.id,payment.id]);
    await audit(db,ctx,'gateway.payment_posted',type,order.id,{ changes:{ payment_id:payment.id,receipt_id:receipt.id } });
  });
}
