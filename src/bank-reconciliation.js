import { flagFinance } from './admission-status.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { audit } from './audit.js';
import { reveal } from './admissions-fields.js';
import { enrollmentState, lockAdmissionForPayment, lockFinanceCampus } from './admission-enrollment.js';
import { automaticCandidate, formulaVersion, possibleAutomaticReference, referenceTokens, scoreCandidates } from './bank-matching.js';
import { maxCredit, parseStatement, statementMoney } from './bank-statement.js';
import { one } from './db.js';
import { checkVersion, missing, page, paginate, parse, Problem, reason, uuid, wantedVersion } from './errors.js';
import { canPost, feeDemands, findPlan, lockLedger, postBankAllocation } from './fee-ledger.js';
import { receiptDetails } from './fee-receipts.js';
import { idempotent } from './idempotency.js';
import { AdapterFailure, publish } from './jobs.js';
import { allows, requirePermission, requirePermissionScopes, requireResourcePermission, scopeSQL } from './permissions.js';
import { digest, fieldAAD, keyedDigest, seal, unseal } from './security.js';
import { scanBytes } from './storage.js';

const importType = 'bank_import';
const paymentType = 'bank_payment';
const readCapability = 'payments.candidates';
const importCapability = 'bank_statements.import';
const bankQuery = z.strictObject({
  account_id:uuid, opening:z.string().max(18), closing:z.string().max(18),
  background:z.enum(['true','false']).optional()
});
const lists = page.extend({ account_id:uuid.optional() });
const queueDate = z.iso.date().refine(value => value>='0001-01-01');
const queueInteger = max => z.string().regex(/^\d{1,12}$/).transform(Number).pipe(z.number().int().min(0).max(max));
const queue = lists.extend({
  state:z.enum(['in_queue','waiting_for_guardian','receipted','not_a_fee','reversed']).optional(),
  from:queueDate.optional(),to:queueDate.optional(),
  min_amount_paise:queueInteger(maxCredit).optional(),
  max_amount_paise:queueInteger(maxCredit).optional(),
  min_age_days:queueInteger(3650000).optional(),
  min_score:queueInteger(100).optional()
});
const allocation = z.strictObject({
  plan_id:uuid, amount_paise:z.number().int().min(1).max(maxCredit),
  instalment_number:z.number().int().min(1).max(12).optional(),
  plan_version:z.number().int().positive().optional()
});
const allocationDecision = z.strictObject({
  allocations:z.array(allocation).min(1).max(12),
  verification_note:reason.max(300), confirm:z.literal(true)
});
const accountColumns = 'a.id AS account_id,a.organization_id,a.name AS account_name,a.campus_id,a.department_id';
const importColumns = `i.id,i.submitted_by,i.submitted_at,i.completed_at,i.validated_on,i.opening_paise,i.closing_paise,i.credit_paise,i.debit_paise,
  i.row_count,i.credit_count,i.new_count,i.duplicate_count,i.matched_count,i.queued_count,i.job_id,
  j.status AS job_status,j.last_error,${accountColumns}`;
const imports = `FROM bank_imports i JOIN bank_accounts a ON a.id=i.account_id LEFT JOIN jobs j ON j.id=i.job_id`;

const sourceContext = (organization, id) => fieldAAD(organization,id,'bank_source');
const csvContext = (organization, id) => fieldAAD(organization,id,'bank_csv');
const contactContext = (organization, id) => fieldAAD(organization,id,'fee_guardian_contact');
const gatewayKey = (settings, organization, reference) =>
  keyedDigest(settings,'sandbox-fee-gateway',JSON.stringify([organization,reference])).toString('hex');
const bankKey = (settings, account, reference) =>
  keyedDigest(settings,'bank-payment-reference',JSON.stringify([account.organization_id,account.account_id,reference])).toString('hex');

function bankAccess(ctx, capability, scope, type, id) {
  if ((capability === readCapability || capability === 'accounts.history') && allows(ctx,'audit.read')) return;
  requireResourcePermission(ctx,capability,{ type,id,scope });
}

function bankScopes(ctx, capability, type) {
  return allows(ctx,'audit.read') && capability === readCapability
    ? '[{"campus_id":null,"department_id":null}]'
    : requirePermissionScopes(ctx,capability,type);
}

async function getAccount(db, id) {
  const account = await one(db,`SELECT ${accountColumns},a.active,
    (statement_timestamp() AT TIME ZONE o.timezone)::date AS today
    FROM bank_accounts a JOIN organizations o ON o.id=a.organization_id WHERE a.id=$1`,[id]);
  if (!account) throw missing('bank_account',id);
  return account;
}

async function getImport(db, id) {
  const item = await one(db,`SELECT ${importColumns} ${imports} WHERE i.id=$1`,[id]);
  if (!item) throw missing(importType,id);
  return item;
}

function importView(item) {
  const { organization_id, submitted_by, validated_on, ...view } = item;
  return { ...view, opening_paise:Number(item.opening_paise),closing_paise:Number(item.closing_paise),
    credit_paise:Number(item.credit_paise),debit_paise:Number(item.debit_paise),
    status:item.completed_at ? 'completed' : item.job_status ?? 'queued' };
}

export async function getBankPayment(db, id, { lock = false } = {}) {
  const item = await one(db,`SELECT p.*,${accountColumns} FROM bank_payments p
    JOIN bank_accounts a ON a.id=p.account_id WHERE p.id=$1`+(lock ? ' FOR UPDATE OF p NOWAIT' : ''),[id]);
  if (!item) throw missing(paymentType,id);
  return item;
}

function paymentView(payment) {
  return {
    id:payment.id,account_id:payment.account_id,account_name:payment.account_name,
    original_import_id:payment.original_import_id,state:payment.state,version:payment.version,
    value_date:payment.value_date,amount_paise:Number(payment.amount_paise),created_at:payment.created_at,
    score:payment.score ?? null,age_days:payment.age_days ?? null,
    reference:'Masked',narration:'Masked'
  };
}

function openSource(settings, bank) {
  return JSON.parse(unseal(settings,bank.source_secret,sourceContext(bank.organization_id,bank.id)));
}

function evidenceFor(candidate) {
  const { plan_id, number, score, reasons, formula_version } = candidate;
  return { plan_id,instalment_number:number,score,reasons,formula_version };
}

function decisionsFor(ranked) {
  return { formula_version:formulaVersion,candidates:ranked.slice(0,10).map(evidenceFor) };
}

function decodeContact(settings, row) {
  return row.contact_secret
    ? JSON.parse(unseal(settings,row.contact_secret,contactContext(row.organization_id,row.application_id))) : null;
}

export function inAccount(account, plan) {
  return account.campus_id === plan.campus_id && (!account.department_id || account.department_id === plan.department_id);
}

async function candidatePool(db, settings, account, scopeGrants) {
  const { rows } = await db.query(`WITH open_demands AS (
      SELECT plan_id,number,due_on,balance_paise,sum(balance_paise) OVER (PARTITION BY plan_id) AS total_due
      FROM fee_demand_balances WHERE organization_id=$1 AND balance_paise>0
    )
    SELECT a.id AS application_id,a.application_no,a.full_name,a.organization_id,a.campus_id,a.department_id,
      s.student_no,p.id AS plan_id,p.ledger_version AS plan_version,d.number,d.due_on,d.balance_paise,d.total_due,g.contact_secret
    FROM applications a JOIN fee_plans p ON p.application_id=a.id JOIN open_demands d ON d.plan_id=p.id
    LEFT JOIN section_enrollments e ON e.application_id=a.id LEFT JOIN students s ON s.id=e.student_id
    LEFT JOIN fee_guardian_contacts g ON g.application_id=a.id AND g.authorized_by=a.owner_id
    WHERE a.organization_id=$1 AND a.campus_id=$2 AND ($3::uuid IS NULL OR a.department_id=$3)
      AND p.collectible_at IS NOT NULL AND p.closed_at IS NULL AND a.status IN ('accepted','enrolled')
      AND a.anonymized_at IS NULL AND ${scopeSQL('a',4)}
      AND NOT EXISTS (SELECT FROM fee_records f WHERE f.application_id=a.id AND f.payment_id IS NULL AND f.amount_paise>0
        AND NOT EXISTS (SELECT FROM legacy_fee_reconciliations r WHERE r.receipt_id=f.id))`,
  [account.organization_id,account.campus_id,account.department_id,scopeGrants]);
  const names = new Map();
  return rows.map(({ contact_secret,...row }) => {
    if (contact_secret && !names.has(row.plan_id)) {
      names.set(row.plan_id,decodeContact(settings,{ ...row,contact_secret }).name);
    }
    return { ...row,guardian_name:names.get(row.plan_id),balance_paise:Number(row.balance_paise),total_due:Number(row.total_due) };
  });
}

async function gatewayReferences(db, organization) {
  const result = await db.query('SELECT reference_key,plan_id FROM sandbox_fee_gateway_references WHERE organization_id=$1',[organization]);
  return new Map(result.rows.map(row => [row.reference_key.toString('hex'),row.plan_id]));
}

function candidateRank(settings, source, candidates, gateways) {
  const planIds = new Set([source.reference,...referenceTokens(source.narration)]
    .map(value => gateways.get(gatewayKey(settings,source.organization_id,value))).filter(Boolean));
  return scoreCandidates(source,candidates.map(row => ({ ...row,gateway_exact:planIds.has(row.plan_id) })));
}

async function transition(db, ctx, bank, to, actorKind, evidence) {
  const updated = await one(db,`UPDATE bank_payments SET state=$2,version=version+1
    WHERE id=$1 AND version=$3 RETURNING state,version`,[bank.id,to,bank.version]);
  if (!updated) throw new Problem(409,'VERSION_CHANGED','This bank payment changed. Refresh and try again.');
  await db.query(`INSERT INTO bank_payment_events
    (organization_id,payment_id,version,actor_id,actor_kind,from_state,to_state,evidence)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,[ctx.organizationId,bank.id,updated.version,ctx.actorId,actorKind,bank.state,to,evidence]);
  return { ...bank,...updated };
}

async function applyAllocations(db, ctx, settings, bank, targets, actorKind, evidence, note) {
  await getBankPayment(db,bank.id,{ lock:true });
  await lockLedger(db,null,targets.map(target => target.plan.id));
  const matched = await transition(db,ctx,bank,'matched',actorKind,evidence);
  let receipt;
  for (const target of targets) {
    receipt = await postBankAllocation(db,ctx,settings,matched,target,note,receipt);
  }
  const unapplied = Number(bank.amount_paise)-targets.flatMap(row => row.entries)
    .reduce((sum,row) => sum+row.amount_paise,targets.reduce((sum,row) => sum+(row.credit ?? 0),0));
  const updated = await transition(db,ctx,matched,'receipted',actorKind,{
    receipt_ids:[receipt.id],unapplied_paise:unapplied
  });
  await audit(db,ctx,'bank_payment.receipted',paymentType,bank.id,{
    changes:{ receipt_id:receipt.id,actor_kind:actorKind,unapplied_paise:unapplied }
  });
  if (actorKind==='system_rule') return { payment:paymentView(updated),receipts:[receipt] };
  const enrollments = [];
  for (const { plan,app } of targets) enrollments.push({
    plan_id:plan.id,application_id:app.id,student_id:plan.student_id,status:await enrollmentState(db,app)
  });
  return { payment:paymentView(updated),receipts:[await receiptDetails(db,ctx,receipt.id)],enrollments };

}

function* batches(rows, size = 500) {
  for (let index=0; index<rows.length; index+=size) yield rows.slice(index,index+size);
}

async function insertBankLines(db, ctx, settings, item, data) {
  const pending = [];
  let newCount = 0;
  for (const batch of batches(data.credits)) {
    const entries = batch.map(({ row_number, value_date, amount_paise, reference, payer, narration }) => {
      const id = randomUUID();
      return { id,row_number,value_date,amount_paise,key:bankKey(settings,item,reference),
        source_secret:seal(settings,JSON.stringify({ reference,payer,narration }),sourceContext(ctx.organizationId,id)) };
    });
    const { rows } = await db.query(`INSERT INTO bank_payments
      (id,organization_id,account_id,original_import_id,reference_key,source_secret,value_date,amount_paise)
      SELECT x.id,$1,$2,$3,decode(x.key,'hex'),x.source_secret,x.value_date,x.amount_paise
      FROM jsonb_to_recordset($4) AS x(id uuid,row_number integer,key text,source_secret jsonb,value_date date,amount_paise bigint)
      ORDER BY x.row_number ON CONFLICT (organization_id,account_id,reference_key) DO NOTHING RETURNING id`,
    [ctx.organizationId,item.account_id,item.id,JSON.stringify(entries)]);
    const newIds = new Set(rows.map(row => row.id));
    newCount += rows.length;
    await db.query(`INSERT INTO bank_import_lines (organization_id,account_id,import_id,row_number,payment_id,duplicate)
      SELECT $1,$2,$3,x.row_number,p.id,p.id<>x.id FROM jsonb_to_recordset($4) AS x(id uuid,row_number integer,key text)
      JOIN bank_payments p ON p.organization_id=$1 AND p.account_id=$2 AND p.reference_key=decode(x.key,'hex')`,
    [ctx.organizationId,item.account_id,item.id,JSON.stringify(entries.map(({ id,row_number,key }) => ({ id,row_number,key })))]);
    if (rows.length) {
      await db.query(`INSERT INTO bank_payment_events (organization_id,payment_id,version,actor_id,actor_kind,to_state)
        SELECT $1,id,1,$2,'accounts','imported' FROM unnest($3::uuid[]) AS source(id)`,
      [ctx.organizationId,item.submitted_by,rows.map(row => row.id)]);
    }
    for (const [index,entry] of entries.entries()) if (newIds.has(entry.id)) pending.push({ ...batch[index],id:entry.id });
  }
  return { pending,newCount };
}

async function queueUnmatched(db, ctx, decisions) {
  for (const batch of batches(decisions,500)) {
    await db.query(`WITH decisions AS (
        SELECT * FROM jsonb_to_recordset($1) AS decision(id uuid,evidence jsonb)
      ), moved AS (
        UPDATE bank_payments p SET state='in_queue',version=2 FROM decisions d
        WHERE p.id=d.id AND p.state='imported' RETURNING p.id,d.evidence
      )
      INSERT INTO bank_payment_events (organization_id,payment_id,version,actor_id,actor_kind,from_state,to_state,evidence)
      SELECT $2,id,2,$3,'system_rule','imported','in_queue',evidence FROM moved`,[JSON.stringify(batch),ctx.organizationId,ctx.actorId]);
  }
}

function candidatesByAmount(pool) {
  const result = new Map();
  for (const row of pool) {
    for (const amount of new Set([row.balance_paise,row.total_due])) {
      if (!result.has(amount)) result.set(amount,[]);
      result.get(amount).push(row);
    }
  }
  return result;
}

async function processImport(db, ctx, settings, item, data, scopeGrants) {
  await lockFinanceCampus(db,item.campus_id);
  const { pending,newCount } = await insertBankLines(db,ctx,settings,item,data);
  const queued = [];
  let matched = 0;
  if (pending.length) {
    let pool = await candidatePool(db,settings,item,scopeGrants);
    let amounts = candidatesByAmount(pool);
    const gateways = await gatewayReferences(db,ctx.organizationId);
    const identities = new Set(pool.flatMap(row => [row.application_no?.toUpperCase(),row.student_no?.toUpperCase()].filter(Boolean)));
    const key = value => gatewayKey(settings,ctx.organizationId,value);
    for (const source of pending) {
      const bank = { ...item,...source,original_import_id:item.id,state:'imported',version:1 };
      const hasReference = possibleAutomaticReference(source,identities,gateways,key);
      const ranked = candidateRank(settings,bank,hasReference ? pool : (amounts.get(source.amount_paise) ?? []),gateways);
      const selected = hasReference && automaticCandidate(ranked);
      if (selected) {
        const app = await lockAdmissionForPayment(db,selected.application_id);
        const plan = await findPlan(db,selected.plan_id);
        const demands = await feeDemands(db,plan.id);
        const target = demands.find(row => row.number===selected.number);
        if (canPost(plan) && target?.balance_paise===source.amount_paise) {
          const allocation = { plan,app,entries:[{ amount_paise:source.amount_paise,instalment_number:selected.number }] };
          await applyAllocations(db,ctx,settings,bank,[allocation],'system_rule',decisionsFor(ranked),'Verified by the bank statement matching rule.');
          matched++;
          const totalDue = selected.total_due-source.amount_paise;
          pool = pool.filter(row => row.plan_id!==plan.id || row.number!==selected.number)
            .map(row => row.plan_id===plan.id ? { ...row,total_due:totalDue } : row);
          amounts = candidatesByAmount(pool);
          continue;
        }
        pool = await candidatePool(db,settings,item,scopeGrants);
        amounts = candidatesByAmount(pool);
      }
      queued.push({ id:source.id,evidence:decisionsFor(ranked) });
    }
  }
  await queueUnmatched(db,ctx,queued);
  await db.query(`UPDATE bank_imports SET completed_at=clock_timestamp(),new_count=$2,duplicate_count=$3,
    matched_count=$4,queued_count=$2::integer-$4::integer WHERE id=$1`,[item.id,newCount,data.credits.length-newCount,matched]);
  await audit(db,ctx,'bank_import.completed',importType,item.id,{
    changes:{ new_count:newCount,duplicate_count:data.credits.length-newCount,matched_count:matched,queued_count:newCount-matched }
  });
  return importView(await getImport(db,item.id));
}

async function actorScopes(db, actor) {
  const { rows } = await db.query(`SELECT g.campus_id,g.department_id FROM role_grants g JOIN users u ON u.id=g.user_id
    WHERE g.user_id=$1 AND u.status='active' AND g.role='accounts' AND (g.ends_at IS NULL OR g.ends_at>clock_timestamp())`,[actor]);
  return JSON.stringify(rows);
}

export function bankImportAdapter(settings) {
  return async ({ job,run }) => run(async db => {
    const lease = await one(db,"SELECT id FROM jobs WHERE id=$1 AND lease_token=$2 AND status='running' FOR UPDATE",[job.id,job.lease_token]);
    if (!lease) return;
    const item = await getImport(db,job.object_id);
    if (item.completed_at) return;
    const account = await getAccount(db,item.account_id);
    const grants = await actorScopes(db,item.submitted_by);
    if (!account.active || !JSON.parse(grants).some(grant => inAccount(grant,account))) throw new AdapterFailure('BANK_SCOPE_CHANGED');
    const staged = await one(db,'SELECT encrypted_csv FROM bank_import_staging WHERE import_id=$1',[item.id]);
    if (!staged) throw new AdapterFailure('FILE_UNAVAILABLE');
    const bytes = unseal(settings,staged.encrypted_csv,csvContext(item.organization_id,item.id));
    const data = parseStatement(bytes,{ today:item.validated_on,
      opening:Number(item.opening_paise),closing:Number(item.closing_paise) });
    const actor = await one(db,'SELECT system_actor_id FROM tenant_directory WHERE id=$1',[item.organization_id]);
    const ctx = { organizationId:item.organization_id,actorId:actor.system_actor_id,requestId:job.request_id };
    await processImport(db,ctx,settings,item,data,grants);
    await db.query('DELETE FROM bank_import_staging WHERE import_id=$1',[item.id]);
  });
}

async function uploadStatement(db, ctx, req, settings, scan) {
  const query = parse(bankQuery,req.query);
  const account = await getAccount(db,query.account_id);
  bankAccess(ctx,importCapability,account,'bank_account',account.account_id);
  if (!account.active) throw new Problem(409,'BANK_ACCOUNT_CLOSED','Choose an active bank account.');
  const opening = statementMoney(query.opening,{ signed:true });
  const closing = statementMoney(query.closing,{ signed:true });
  if (opening === null || closing === null) {
    throw new Problem(422,'INVALID_BALANCE','Enter opening and closing balances in rupees with up to two decimal places.');
  }
  if (!/^(text\/csv|application\/octet-stream)(?:;\s*charset=utf-8)?$/i.test(req.get('Content-Type') ?? '') || !Buffer.isBuffer(req.body)) {
    throw new Problem(415,'INVALID_FILE_TYPE','Upload a UTF-8 CSV file.');
  }
  const prepared = parseStatement(req.body,{ today:account.today,opening,closing });
  const input = { account_id:account.account_id,opening,closing,sha256:digest(req.body).toString('hex'),background:query.background === 'true' };
  return idempotent(db,ctx,req,settings,'bank.statement.import',input,async () => {
    try { await scan(req.body); }
    catch (error) {
      if (error.code === 'FILE_REJECTED') throw new Problem(422,'FILE_REJECTED','The file failed the safety scan.');
      throw new Problem(503,'SCAN_UNAVAILABLE','Statement scanning is unavailable. Try again shortly.',{ retryAfter:15 });
    }
    const created = await one(db,`INSERT INTO bank_imports
      (organization_id,account_id,submitted_by,validated_on,opening_paise,closing_paise,credit_paise,debit_paise,row_count,credit_count)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [ctx.organizationId,account.account_id,ctx.actorId,account.today,opening,closing,
      prepared.creditTotal,prepared.debitTotal,prepared.count,prepared.credits.length]);
    if (input.background || prepared.count >= 250) {
      const secret = seal(settings,req.body,csvContext(ctx.organizationId,created.id));
      await db.query('INSERT INTO bank_import_staging (organization_id,import_id,encrypted_csv) VALUES ($1,$2,$3)',
        [ctx.organizationId,created.id,secret]);
      const job = await publish(db,ctx,{ ...account,office:'accounts' },'bank_statement',created.id,'bank_statement:'+created.id,{ dispatch:true });
      await db.query('UPDATE bank_imports SET job_id=$2 WHERE id=$1',[created.id,job.job_id]);
      await audit(db,ctx,'bank_import.queued',importType,created.id,{ changes:{ job_id:job.job_id,row_count:prepared.count } });
      return { http:202,body:importView(await getImport(db,created.id)) };
    }
    const actor = await one(db,'SELECT system_actor_id FROM tenant_directory WHERE id=$1',[ctx.organizationId]);
    return { http:201,body:await processImport(db,{ ...ctx,actorId:actor.system_actor_id },settings,
      await getImport(db,created.id),prepared,requirePermissionScopes(ctx,importCapability,importType)) };
  });
}

async function changePayment(db, ctx, req, capability, states) {
  const id = parse(uuid,req.params.id);
  let bank = await getBankPayment(db,id);
  bankAccess(ctx,capability,bank,paymentType,id);
  await lockFinanceCampus(db,bank.campus_id);
  bank = await getBankPayment(db,id,{ lock:true });
  checkVersion(wantedVersion(req),bank);
  if (!states.includes(bank.state)) throw new Problem(409,'INVALID_STATE','This action is unavailable for the current payment state.');
  return bank;
}

async function chooseTargets(db, ctx, bank, allocations, capability) {
  const grouped = Map.groupBy(allocations,data => data.plan_id);
  const targets = [];
  for (const [id,entries] of grouped) {
    const plan = await findPlan(db,id);
    if (!inAccount(bank,plan)) throw missing('fee_plan',plan.id);
    requireResourcePermission(ctx,capability,{ type:'fee_plan',id:plan.id,scope:plan });
    targets.push({ plan,entries });
  }
  for (const target of [...targets].sort((a,b) => a.plan.application_id.localeCompare(b.plan.application_id))) {
    target.app = await lockAdmissionForPayment(db,target.plan.application_id);
    target.plan = await findPlan(db,target.plan.id);
  }
  return targets;

}

async function allocatePayment(db, ctx, req, settings, receiptDate) {
  const data = parse(allocationDecision,req.body);
  const id = parse(uuid,req.params.id);
  const bank = await getBankPayment(db,id);
  bankAccess(ctx,'payments.allocate',bank,paymentType,id);
  const versions = new Map();
  for (const planId of new Set(data.allocations.map(row => row.plan_id))) {
    const plan = await findPlan(db,planId);
    if (!inAccount(bank,plan)) throw missing('fee_plan',planId);
    requireResourcePermission(ctx,'payments.allocate',{ type:'fee_plan',id:planId,scope:plan });
    versions.set(planId,plan.version);
  }
  return idempotent(db,ctx,req,settings,'bank.allocate:'+id,{ ...data,version:wantedVersion(req) },async () => {
    const current = await changePayment(db,ctx,req,'payments.allocate',['in_queue']);
    const allocated = data.allocations.reduce((sum,row) => sum+row.amount_paise,0);
    if (allocated>Number(current.amount_paise)) {
      throw new Problem(422,'OVER_ALLOCATED','The selected allocations exceed the bank payment.');
    }
    const targets = await chooseTargets(db,ctx,current,data.allocations,'payments.allocate');
    for (const target of targets) checkVersion(versions.get(target.plan.id),target.plan);
    if (receiptDate) {
      for (const target of targets) target.plan.today = receiptDate(target.plan) ?? target.plan.today;
    }
    if (targets.length===1) targets[0].credit = Number(current.amount_paise)-allocated;
    const source = { ...openSource(settings,current),organization_id:current.organization_id,
      value_date:current.value_date,amount_paise:Number(current.amount_paise) };
    const pool = await candidatePool(db,settings,current,requirePermissionScopes(ctx,'payments.allocate',paymentType));
    const ranked = candidateRank(settings,source,pool,await gatewayReferences(db,ctx.organizationId));
    const selected = ranked.filter(row => data.allocations.some(allocation =>
      allocation.plan_id===row.plan_id && (!allocation.instalment_number || allocation.instalment_number===row.number)));
    return { http:201,body:await applyAllocations(db,ctx,settings,current,targets,'accounts',{
      verification_note:data.verification_note,allocations:data.allocations,...decisionsFor(selected),alternative_candidates:ranked
        .filter(row => !selected.includes(row)).slice(0,10).map(evidenceFor)
    },data.verification_note) };
  },{ permanent:true });
}

async function bankRemainder(db,bank) {
  return one(db,`SELECT f.payment_id AS source_id, coalesce(f.amount_paise-(
    SELECT sum(p.amount_paise) FROM fee_receipt_payments part JOIN fee_payments p ON p.id=part.payment_id
    WHERE part.receipt_id=f.id
  ),0) AS amount_paise,c.plan_id AS beneficiary_plan_id
  FROM bank_ledger_postings link JOIN fee_records f ON f.payment_id=link.fee_payment_id
  LEFT JOIN fee_credits c ON c.payment_id=f.payment_id
  WHERE link.bank_payment_id=$1 AND link.decision_version=$2 ORDER BY f.id LIMIT 1`,[bank.id,bank.version-1]);
}

async function assignBankCredit(db,ctx,req,settings) {
  const data = parse(z.strictObject({ plan_id:uuid,verification_note:reason.max(300),confirm:z.literal(true) }),req.body);
  const id = parse(uuid,req.params.id);
  const bank = await getBankPayment(db,id);
  bankAccess(ctx,'payments.allocate',bank,paymentType,id);
  const plan = await findPlan(db,data.plan_id);
  if (!inAccount(bank,plan)) throw missing('fee_plan',plan.id);
  requireResourcePermission(ctx,'payments.allocate',{ type:'fee_plan',id:plan.id,scope:plan });
  return idempotent(db,ctx,req,settings,'bank.credit.assign:'+id,{ data,version:wantedVersion(req) },async () => {
    const current = await changePayment(db,ctx,req,'payments.allocate',['receipted']);
    const app = await lockAdmissionForPayment(db,plan.application_id);
    if (!canPost(await findPlan(db,plan.id))) throw new Problem(409,'PLAN_NOT_COLLECTIBLE','Choose an open fee plan for the verified beneficiary.');
    if (await one(db,"SELECT id FROM approvals WHERE bank_payment_id=$1 AND status='pending'",[id])) {
      throw new Problem(409,'APPROVAL_PENDING','Resolve the pending correction before assigning the remainder.');
    }
    const remainder = await bankRemainder(db,current);
    if (!remainder || remainder.beneficiary_plan_id || Number(remainder.amount_paise)<=0) {
      throw new Problem(409,'NO_UNAPPLIED_PAYMENT','This payment has no unassigned remainder.');
    }
    await lockLedger(db,remainder.source_id,[plan.id]);
    await db.query(`INSERT INTO fee_credits (organization_id,payment_id,plan_id,amount_paise,verified_by,verification_note)
      VALUES ($1,$2,$3,$4,$5,$6)`,[ctx.organizationId,remainder.source_id,plan.id,remainder.amount_paise,ctx.actorId,data.verification_note]);
    await db.query('UPDATE fee_plans SET ledger_version=ledger_version+1 WHERE id=$1',[plan.id]);
    if (app.status==='accepted' && !await one(db,`SELECT application_id FROM seat_holds WHERE application_id=$1
      AND status='active' AND expires_at>clock_timestamp()`,[app.id])) {
      await flagFinance(db,ctx,app.id,'late_payment');
    }
    await audit(db,ctx,'bank_payment.credit_assigned',paymentType,id,{
      changes:{ plan_id:plan.id,payment_id:remainder.source_id,amount_paise:Number(remainder.amount_paise) }
    });
    return { http:201,body:{ plan_id:plan.id,amount_paise:Number(remainder.amount_paise) } };
  },{ permanent:true });
}

export async function markBankReversed(db,ctx,bank,approval) {
  let updated = await transition(db,ctx,bank,'reversed','finance',{ approval_id:approval.id });
  if (approval.return_to_queue) updated = await transition(db,ctx,updated,'in_queue','finance',{ reason:'approved_reassessment' });
  await audit(db,ctx,'bank_payment.reversed',paymentType,bank.id,{
    changes:{ approval_id:approval.id,return_to_queue:approval.return_to_queue }
  });
  return paymentView(updated);
}

async function pickGuardianPlan(db, ctx, bank, id) {
  const plan = await findPlan(db,id);
  if (!inAccount(bank,plan)) throw missing('fee_plan',id);
  requireResourcePermission(ctx,'accounts.guardian_contact',{ type:'fee_plan',id,scope:plan });
  return plan;
}

async function guardianAssignment(db, ctx, bank) {
  const row = await one(db,`SELECT f.*,g.contact_secret,g.version AS current_contact_version,
    a.owner_id,g.authorized_by,a.anonymized_at,p.application_id
    FROM bank_guardian_followups f JOIN fee_plans p ON p.id=f.plan_id JOIN applications a ON a.id=p.application_id
    LEFT JOIN fee_guardian_contacts g ON g.application_id=p.application_id
    WHERE f.payment_id=$1 AND f.decision_version=$2 AND f.completed_at IS NULL`,[bank.id,bank.version]);
  if (!row || row.assigned_to!==ctx.actorId) throw forbidden(paymentType,bank.id,'FOLLOWUP_ASSIGNED');
  await pickGuardianPlan(db,ctx,bank,row.plan_id);
  return row;
}

function activeContact(row) {
  return row.contact_secret && row.contact_version===row.current_contact_version
    && row.authorized_by===row.owner_id && !row.anonymized_at;
}

async function startGuardian(db, ctx, req) {
  const data = parse(z.strictObject({ plan_id:uuid,due_at:z.iso.datetime({ offset:true }),verification_note:reason.max(300) }),req.body);
  const bank = await changePayment(db,ctx,req,'accounts.guardian_contact',['in_queue']);
  const plan = await pickGuardianPlan(db,ctx,bank,data.plan_id);
  const dueAt = Date.parse(data.due_at);
  if (dueAt<=Date.now() || dueAt>Date.now()+30*86_400_000) {
    throw new Problem(422,'INVALID_FOLLOWUP_DATE','Set the follow-up within the next 30 days.',{ fields:{ due_at:'out_of_range' } });
  }
  const contact = await one(db,`SELECT g.version FROM fee_guardian_contacts g JOIN applications a ON a.id=g.application_id
    WHERE g.application_id=$1 AND g.authorized_by=a.owner_id AND g.contact_secret IS NOT NULL AND a.anonymized_at IS NULL`,[plan.application_id]);
  const updated = await transition(db,ctx,bank,'waiting_for_guardian','accounts',{
    plan_id:plan.id,due_at:data.due_at,verification_note:data.verification_note
  });
  await db.query(`INSERT INTO bank_guardian_followups
    (organization_id,payment_id,decision_version,plan_id,assigned_to,due_at,contact_version)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`,[ctx.organizationId,bank.id,updated.version,plan.id,ctx.actorId,data.due_at,contact?.version ?? null]);
  await audit(db,ctx,'bank_payment.followup_assigned',paymentType,bank.id);
  return paymentView(updated);
}

async function finishGuardian(db, ctx, req, settings) {
  const data = parse(z.strictObject({
    outcome:z.enum(['verified','unavailable','unauthorized','mismatch']),
    verification_note:reason.max(300),contact_verified:z.boolean(),
    last_four:z.string().regex(/^[0-9]{4}$/).optional()
  }),req.body);
  const bank = await changePayment(db,ctx,req,'accounts.guardian_contact',['waiting_for_guardian']);
  const row = await guardianAssignment(db,ctx,bank);
  if (data.outcome==='verified') {
    if (!activeContact(row) || !data.contact_verified) {
      throw new Problem(422,'CONTACT_NOT_VERIFIED','Record an authorized contact and verify their identity before confirming the reference.');
    }
    if (!data.last_four || openSource(settings,bank).reference.replace(/[^0-9]/g,'').slice(-4)!==data.last_four) {
      throw new Problem(422,'REFERENCE_MISMATCH','The four digits do not match the source payment.',{ fields:{ last_four:'mismatch' } });
    }
  }
  await db.query(`UPDATE bank_guardian_followups SET completed_at=clock_timestamp(),outcome=$3
    WHERE payment_id=$1 AND decision_version=$2`,[bank.id,bank.version,data.outcome]);
  const updated = await transition(db,ctx,bank,'in_queue','accounts',{
    guardian_outcome:data.outcome,identity_checked:data.outcome==='verified',reference_checked:data.outcome==='verified',
    verification_note:data.verification_note
  });
  await audit(db,ctx,'bank_payment.followup_completed',paymentType,bank.id,{ changes:{ outcome:data.outcome } });
  return paymentView(updated);
}

async function contactForOwner(db,ctx,id) {
  const plan = await findPlan(db,id);
  if (!allows(ctx,'applications.own.read',plan)) throw missing('fee_plan',id);
  return plan;
}

function displayCandidates(ranked) {
  return ranked.map(row => ({
    ...evidenceFor(row),application_no:row.application_no,student_no:row.student_no,full_name:row.full_name,
    due_on:row.due_on,open_paise:row.balance_paise,total_due_paise:row.total_due,plan_version:row.plan_version
  }));
}

export function bankRoutes(router, secure, settings, rawParser, scan = bytes => scanBytes(settings,bytes), receiptDate) {
  router.get('/bank-accounts',secure(async (db,ctx) => {
    const scope = bankScopes(ctx,readCapability,'bank_account');
    const { rows } = await db.query(`SELECT a.id,a.name,a.active,a.organization_id,a.campus_id,a.department_id,c.name AS campus,
      (SELECT max(i.completed_at) FROM bank_imports i WHERE i.account_id=a.id) AS last_import_at,
      (statement_timestamp() AT TIME ZONE o.timezone)::date AS today
      FROM bank_accounts a JOIN campuses c ON c.id=a.campus_id JOIN organizations o ON o.id=a.organization_id
      WHERE ${scopeSQL('a',1)} ORDER BY c.name,a.name,a.id`,[scope]);
    return { items:rows.map(row => ({ id:row.id,name:row.name,campus:row.campus,active:row.active,today:row.today,
      last_import_at:row.last_import_at,can_import:row.active && allows(ctx,importCapability,row) })) };
  }));

  router.post('/bank-statements',secure((db,ctx,req) => uploadStatement(db,ctx,req,settings,scan),{ prepare:rawParser }));
  router.get('/bank-statements',secure(async (db,ctx,req) => {
    const scope = bankScopes(ctx,readCapability,importType);
    const { account_id,limit=20,cursor } = parse(lists,req.query);
    const { rows } = await db.query(`SELECT ${importColumns} ${imports}
      WHERE ${scopeSQL('a',1)} AND ($2::uuid IS NULL OR a.id=$2)
        AND ($3::uuid IS NULL OR (i.submitted_at,i.id)<(SELECT submitted_at,id FROM bank_imports WHERE id=$3))
      ORDER BY i.submitted_at DESC,i.id DESC LIMIT $4`,[scope,account_id ?? null,cursor ?? null,limit+1]);
    return paginate(rows.map(importView),limit);
  }));
  router.get('/bank-statements/:id',secure(async (db,ctx,req) => {
    const item = await getImport(db,parse(uuid,req.params.id));
    bankAccess(ctx,readCapability,item,importType,item.id);
    await audit(db,ctx,'bank_import.read',importType,item.id);
    return importView(item);
  }));
  router.get('/bank-statements/:id/lines',secure(async (db,ctx,req) => {
    const item = await getImport(db,parse(uuid,req.params.id));
    bankAccess(ctx,'accounts.history',item,importType,item.id);
    const { limit=25,cursor } = parse(page,req.query);
    const { rows } = await db.query(`SELECT id,row_number,recorded_at,payment_id,import_id,duplicate FROM bank_import_lines
      WHERE import_id=$1 AND ($2::uuid IS NULL OR row_number>(
        SELECT row_number FROM bank_import_lines WHERE id=$2 AND import_id=$1))
      ORDER BY row_number LIMIT $3`,[item.id,cursor ?? null,limit+1]);
    await audit(db,ctx,'bank_import.lines_read',importType,item.id);
    return paginate(rows,limit);
  }));
  router.get('/bank-import-lines/:id',secure(async (db,ctx,req) => {
    const id = parse(uuid,req.params.id);
    const row = await one(db,`SELECT l.id,l.import_id,l.row_number,l.payment_id,l.recorded_at,l.duplicate,${accountColumns}
      FROM bank_import_lines l JOIN bank_accounts a ON a.id=l.account_id WHERE l.id=$1`,[id]);
    if (!row) throw missing('bank_import_line',id);
    bankAccess(ctx,'accounts.history',row,'bank_import_line',id);
    await audit(db,ctx,'bank_import.line_read','bank_import_line',id);
    const { id:lineId,import_id,row_number,payment_id,recorded_at,duplicate } = row;
    return { id:lineId,import_id,row_number,payment_id,recorded_at,duplicate,reference:'Masked',narration:'Masked' };
  }));

  router.get('/payments',secure(async (db,ctx,req) => {
    const scope = bankScopes(ctx,readCapability,paymentType);
    const { account_id,limit=25,cursor,state='in_queue',from,to,min_amount_paise,max_amount_paise,min_age_days,min_score } =
      parse(queue,req.query);
    if (from && to && from>to || min_amount_paise!==undefined && max_amount_paise!==undefined && min_amount_paise>max_amount_paise) {
      throw new Problem(422,'INVALID_QUEUE_FILTER','Check the order of the date and amount limits.');
    }
    const { rows } = await db.query(`WITH filtered AS MATERIALIZED (
      SELECT p.id,p.state,p.version,p.value_date,p.amount_paise,p.created_at,p.original_import_id,${accountColumns},
        coalesce((ev.evidence #>> '{candidates,0,score}')::integer,0) AS score,
        (statement_timestamp() AT TIME ZONE o.timezone)::date-p.value_date AS age_days
      FROM bank_payments p JOIN bank_accounts a ON a.id=p.account_id JOIN organizations o ON o.id=p.organization_id
      LEFT JOIN bank_payment_events ev ON ev.organization_id=p.organization_id AND ev.payment_id=p.id AND ev.version=2
      WHERE ${scopeSQL('a',1)} AND p.state=$2 AND ($3::uuid IS NULL OR a.id=$3)
        AND ($6::date IS NULL OR p.value_date>=$6) AND ($7::date IS NULL OR p.value_date<=$7)
        AND ($8::bigint IS NULL OR p.amount_paise>=$8) AND ($9::bigint IS NULL OR p.amount_paise<=$9)
        AND ($10::int IS NULL OR p.value_date<=(statement_timestamp() AT TIME ZONE o.timezone)::date-$10)
        AND ($11::int IS NULL OR coalesce((ev.evidence #>> '{candidates,0,score}')::integer,0)>=$11)
      ), totals AS (
        SELECT count(*)::int AS payment_count,coalesce(sum(amount_paise),0)::text AS total_amount_paise FROM filtered
      )
      SELECT f.*,t.payment_count,t.total_amount_paise FROM totals t LEFT JOIN LATERAL (
        SELECT * FROM filtered p WHERE $4::uuid IS NULL OR (p.created_at,p.id)<
          (SELECT previous.created_at,previous.id FROM bank_payments previous
            JOIN bank_accounts a ON a.id=previous.account_id WHERE previous.id=$4 AND ${scopeSQL('a',1)})
        ORDER BY p.created_at DESC,p.id DESC LIMIT $5
      ) f ON true ORDER BY f.created_at DESC,f.id DESC`,
    [scope,state,account_id ?? null,cursor ?? null,limit+1,from ?? null,to ?? null,min_amount_paise ?? null,max_amount_paise ?? null,
      min_age_days ?? null,min_score ?? null]);
    return { ...paginate(rows.filter(row => row.id).map(paymentView),limit),
      count:rows[0].payment_count,total_amount_paise:rows[0].total_amount_paise };
  }));
  router.get('/payments/:id',secure(async (db,ctx,req) => {
    const bank = await getBankPayment(db,parse(uuid,req.params.id));
    bankAccess(ctx,readCapability,bank,paymentType,bank.id);
    const staff = allows(ctx,readCapability,bank);
    const canAllocate = allows(ctx,'payments.allocate',bank);
    const source = staff ? openSource(settings,bank) : null;
    const events = await db.query(`SELECT e.version,e.actor_id,e.actor_kind,e.from_state,e.to_state,e.occurred_at,u.name AS actor_name,
      CASE WHEN $2 THEN e.evidence ELSE e.evidence - ARRAY['verification_note','reason'] END AS evidence
      FROM bank_payment_events e JOIN users u ON u.id=e.actor_id WHERE e.payment_id=$1 ORDER BY e.version`,[bank.id,staff]);
    const receipts = await db.query(`SELECT f.id,f.receipt_no,f.amount_paise,p.plan_id,(r.payment_id IS NOT NULL) AS reversed
      FROM bank_ledger_postings l JOIN fee_payments p ON p.id=l.fee_payment_id JOIN fee_records f ON f.payment_id=p.id
      LEFT JOIN fee_reversals r ON r.payment_id=p.id WHERE l.bank_payment_id=$1 ORDER BY l.decision_version,f.receipt_no`,[bank.id]);
    const links = staff ? (await db.query(`SELECT DISTINCT p.plan_id,app.id AS application_id,app.status,app.application_no,e.student_id,
      app.organization_id,app.campus_id,app.department_id FROM bank_ledger_postings l JOIN fee_payments p ON p.id=l.fee_payment_id
      JOIN applications app ON app.id=p.application_id LEFT JOIN section_enrollments e ON e.application_id=app.id
      LEFT JOIN fee_reversals r ON r.payment_id=p.id WHERE l.bank_payment_id=$1 AND r.payment_id IS NULL`,[bank.id])).rows : [];
    const enrollments = [];
    for (const link of links) if (allows(ctx,'accounts.read',link)) enrollments.push({
      plan_id:link.plan_id,application_id:link.application_id,student_id:link.student_id,application_no:link.application_no,
      status:await enrollmentState(db,{ id:link.application_id,status:link.status })
    });
    const remainder = staff && bank.state==='receipted' ? await bankRemainder(db,bank) : null;
    const approval = staff && await one(db,"SELECT id,version,requester_id=$2 AS my_request FROM approvals WHERE bank_payment_id=$1 AND status='pending'",[bank.id,ctx.actorId]);
    const followup = bank.state==='waiting_for_guardian' && await one(db,`SELECT plan_id,due_at,
      assigned_to=$3 AS assigned_to_me FROM bank_guardian_followups WHERE payment_id=$1 AND decision_version=$2`,
    [bank.id,bank.version,ctx.actorId]);
    await audit(db,ctx,'bank_payment.read',paymentType,bank.id);
    return { ...paymentView(bank),payer:source?.payer,
      ...(canAllocate && { reference:'•••• '+source.reference.slice(-4),narration:source.narration }),
      events:events.rows,receipts:receipts.rows,enrollments,followup:followup || null,
      unapplied_paise:Number(remainder?.amount_paise ?? 0),beneficiary_plan_id:remainder?.beneficiary_plan_id,
      pending_approval_id:approval?.id,approval_version:approval?.version,my_request:approval?.my_request,can_allocate:canAllocate,
      can_request_reversal:allows(ctx,'payment_adjustments.request',bank) && !approval,
      can_follow_up:allows(ctx,'accounts.guardian_contact',bank) };
  }));
  router.get('/payments/:id/import-lines',secure(async (db,ctx,req) => {
    const bank = await getBankPayment(db,parse(uuid,req.params.id));
    bankAccess(ctx,'accounts.history',bank,paymentType,bank.id);
    const { limit=25,cursor } = parse(page,req.query);
    const { rows } = await db.query(`SELECT id,row_number,recorded_at,payment_id,import_id,duplicate FROM bank_import_lines
      WHERE payment_id=$1 AND ($2::uuid IS NULL OR (recorded_at,id)>(
        SELECT recorded_at,id FROM bank_import_lines WHERE id=$2 AND payment_id=$1))
      ORDER BY recorded_at,id LIMIT $3`,[bank.id,cursor ?? null,limit+1]);
    await audit(db,ctx,'bank_payment.lines_read',paymentType,bank.id);
    return paginate(rows,limit);
  }));
  router.get('/payments/:id/candidates',secure(async (db,ctx,req) => {
    const bank = await getBankPayment(db,parse(uuid,req.params.id));
    requireResourcePermission(ctx,readCapability,{ type:paymentType,id:bank.id,scope:bank });
    const { q='' } = parse(z.strictObject({ q:z.string().trim().max(120).optional() }),req.query);
    const pool = await candidatePool(db,settings,bank,requirePermissionScopes(ctx,readCapability,paymentType));
    const source = { ...openSource(settings,bank),organization_id:ctx.organizationId,
      amount_paise:Number(bank.amount_paise),value_date:bank.value_date };
    const search = q.toLowerCase();
    const candidates = search ? pool.filter(row => [row.full_name,row.application_no,row.student_no]
      .some(value => value?.toLowerCase().includes(search))) : pool;
    const ranked = candidateRank(settings,source,candidates,await gatewayReferences(db,ctx.organizationId));
    await audit(db,ctx,'bank_payment.candidates_read',paymentType,bank.id);
    return { formula_version:formulaVersion,items:displayCandidates(ranked.slice(0,q ? 40 : 20)) };
  }));
  router.post('/payments/:id/allocations',secure((db,ctx,req) => allocatePayment(db,ctx,req,settings,receiptDate)));
  router.post('/payments/:id/not-a-fee',secure(async (db,ctx,req) => {
    const data = parse(z.strictObject({ reason,confirm:z.literal(true) }),req.body);
    const bank = await changePayment(db,ctx,req,'payments.allocate',['in_queue']);
    const updated = await transition(db,ctx,bank,'not_a_fee','accounts',{ verification_note:data.reason });
    await audit(db,ctx,'bank_payment.not_a_fee',paymentType,bank.id);
    return paymentView(updated);
  }));
  router.post('/payments/:id/credit-beneficiary',secure((db,ctx,req) => assignBankCredit(db,ctx,req,settings)));
  router.post('/payments/:id/guardian-followup',secure(startGuardian));
  router.get('/payments/:id/guardian-followup/contact',secure(async (db,ctx,req) => {
    const bank = await getBankPayment(db,parse(uuid,req.params.id));
    bankAccess(ctx,'accounts.guardian_contact',bank,paymentType,bank.id);
    const row = await guardianAssignment(db,ctx,bank);
    await audit(db,ctx,'bank_payment.guardian_contact_checked',paymentType,bank.id,{ changes:{ authorized:Boolean(activeContact(row)) } });
    return { contact:activeContact(row) ? decodeContact(settings,row) : null };
  }));
  router.post('/payments/:id/guardian-followup/outcome',secure((db,ctx,req) => finishGuardian(db,ctx,req,settings)));

  router.get('/fee-plans/:id/guardian-contact',secure(async (db,ctx,req) => {
    const plan = await contactForOwner(db,ctx,parse(uuid,req.params.id));
    const row = await one(db,`SELECT * FROM fee_guardian_contacts WHERE application_id=$1 AND authorized_by=$2`,[plan.application_id,ctx.actorId]);
    const app = await one(db,'SELECT id,organization_id,contact_secret FROM applications WHERE id=$1',[plan.application_id]);
    const recorded = reveal(settings,app,'contact_secret');
    return { contact:row ? decodeContact(settings,row) : null,
      suggested:recorded ? { name:recorded.name,phone:recorded.mobile } : null };
  }));
  router.put('/fee-plans/:id/guardian-contact',secure(async (db,ctx,req) => {
    const plan = await contactForOwner(db,ctx,parse(uuid,req.params.id));
    const data = parse(z.discriminatedUnion('authorized',[
      z.strictObject({ authorized:z.literal(true), name:z.string().trim().min(2).max(120).regex(/^[^\p{Cc}\p{Cf}]+$/u),
        phone:z.string().trim().regex(/^\+?[0-9]{10,15}$/) }),
      z.strictObject({ authorized:z.literal(false) })
    ]),req.body);
    await lockFinanceCampus(db,plan.campus_id);
    const app = await lockAdmissionForPayment(db,plan.application_id);
    if (app.anonymized_at || !allows(ctx,'applications.own.read',app)) throw missing('fee_plan',plan.id);
    const secret = data.authorized ? seal(settings,JSON.stringify({ name:data.name,phone:data.phone }),
      contactContext(ctx.organizationId,plan.application_id)) : null;
    await db.query(`INSERT INTO fee_guardian_contacts (organization_id,application_id,authorized_by,contact_secret)
      VALUES ($1,$2,$3,$4) ON CONFLICT (organization_id,application_id) DO UPDATE SET
      authorized_by=excluded.authorized_by,authorized_at=clock_timestamp(),contact_secret=excluded.contact_secret,
      version=fee_guardian_contacts.version+1`,[ctx.organizationId,plan.application_id,ctx.actorId,secret]);
    await audit(db,ctx,data.authorized ? 'fee_guardian.authorized' : 'fee_guardian.revoked','fee_plan',plan.id);
    return { authorized:data.authorized };
  }));
}
