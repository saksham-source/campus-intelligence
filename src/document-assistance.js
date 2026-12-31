import { z } from 'zod';
import { audit } from './audit.js';
import { mark } from './admissions-fields.js';
import { one } from './db.js';
import { label, missing, parse, Problem, uuid } from './errors.js';
import { requirePermission, requireResourcePermission } from './permissions.js';
import { readCheckedFile } from './storage.js';
import {
  checkOfficial, officialProvider, opaqueReference, pageWithinBudget, promptVersion, readPage,
  readerProvider, supportedModelPage, validatedFacts
} from './document-provider.js';

const type = 'application_document';
const active = ['submitted','in_review','eligible','not_eligible'];

async function authorizedDocument(db,ctx,id,action,needsReview=false) {
  const doc = await one(db,`SELECT d.*,a.organization_id,a.campus_id,a.department_id,a.status AS application_status,
    a.anonymized_at,f.status AS file_status,f.content_type,f.sha256,f.object_key,
    (statement_timestamp() AT TIME ZONE o.timezone)::date::text AS today
    FROM application_documents d JOIN applications a ON a.id=d.application_id JOIN private_files f ON f.id=d.file_id
    JOIN organizations o ON o.id=a.organization_id WHERE d.id=$1`,[id]);
  if (!doc || doc.anonymized_at || doc.file_status==='deleted') throw missing(type,id);
  requireResourcePermission(ctx,action,{ type,id,scope:doc });
  if (needsReview && (doc.replaced_at || doc.unavailable_at || doc.decision ||
    doc.file_status!=='ready' || !active.includes(doc.application_status))) {
    throw new Problem(409,'INVALID_STATE','Open the current upload when it is ready for review.');
  }
  return doc;
}

async function reserve(db,ctx,provider) {
  if (!provider.cost) return true;
  return Boolean(await one(db,`INSERT INTO ai_daily_usage (organization_id,used_on,reserved_paise)
    VALUES ($1,(statement_timestamp() AT TIME ZONE $2)::date,$3)
    ON CONFLICT (organization_id,used_on) DO UPDATE SET reserved_paise=ai_daily_usage.reserved_paise+excluded.reserved_paise
    WHERE ai_daily_usage.reserved_paise+excluded.reserved_paise<=$4 RETURNING reserved_paise`,
  [ctx.organizationId,ctx.user.timezone,provider.cost,provider.budget]));
}

async function recordCall(db,ctx,id,provider,outcome,latency,usage) {
  const row = await one(db,`INSERT INTO ai_calls (organization_id,document_id,actor_id,request_id,
    task,model,prompt_version,approval_ref,latency_ms,input_tokens,output_tokens,cost_paise,validation)
    VALUES ($1,$2,$3,$4,'read_document',$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
  [ctx.organizationId,id,ctx.actorId,ctx.requestId,provider.model,promptVersion,provider.approval,
    Math.round(latency),usage?.input_tokens ?? null,usage?.output_tokens ?? null,usage?.cost_paise ?? null,outcome]);
  await audit(db,ctx,'ai.document_read',type,id,{ changes:{ call_id:row.id,outcome } });
  return row.id;
}

const fallback = reason => ({ mode:'manual',reason });

async function readWithControls(run,doc,provider,bytes) {
  const deadline = AbortSignal.timeout(60000);
  let repaired = false;
  let retried = false;
  for (let attempt=1;attempt<=3;attempt++) {
    const allowed = await run(async (db,ctx) => {
      await authorizedDocument(db,ctx,doc.id,'admissions.ai',true);
      return reserve(db,ctx,provider);
    });
    if (!allowed) {
      await run((db,ctx) => recordCall(db,ctx,doc.id,provider,'budget',0));
      return fallback('daily_budget');
    }
    const start = performance.now();
    let usage;
    let unavailable = false;
    try {
      usage = await readPage(provider,{ doc,bytes,attempt,repair:repaired,
        signal:AbortSignal.any([deadline,AbortSignal.timeout(19000)]) });
    } catch { unavailable = true; }
    const suggestions = usage && validatedFacts(usage.output,doc.kind,doc.today);
    const validation = suggestions ? 'valid' : unavailable ? 'unavailable' : 'invalid';
    const id = await run(async (db,ctx) => {
      await authorizedDocument(db,ctx,doc.id,'admissions.ai',true);
      return recordCall(db,ctx,doc.id,provider,validation,performance.now()-start,usage);
    });
    if (suggestions) return { mode:'suggestions',suggestions,call_id:id };
    if (unavailable && !retried && !deadline.aborted) retried = true;
    else if (!unavailable && !repaired && !deadline.aborted) repaired = true;
    else return fallback(validation);
  }
  return fallback('unavailable');
}

const readBody = z.strictObject({ document_id:uuid,page:z.literal(1).optional(),fixture:z.enum(['valid','invalid','unavailable']).optional() });
const officialBody = z.union([
  z.strictObject({ fixture:z.enum(['success','mismatch','outage','inconclusive']) }),
  z.strictObject({ certificate_reference:opaqueReference,expected:z.strictObject({
    certificate_name:label,issue_date:z.iso.date(),result:mark.optional(),passed:z.boolean().optional()
  }) })
]);
const history = `SELECT c.id,c.provider,c.approval_ref,c.demo,c.outcome,c.evidence_ref,c.checked_at,
  r.reviewer_id,r.outcome AS review_outcome,r.reviewed_at FROM official_document_checks c
  LEFT JOIN official_check_reviews r ON r.check_id=c.id WHERE c.document_id=$1`;

export function documentAssistanceRoutes(router,secure,settings,storage) {
  router.post('/ai/read-document',secure(async (db,ctx,req) => {
    const body = parse(readBody,req.body);
    const doc = await authorizedDocument(db,ctx,body.document_id,'admissions.ai',true);
    const provider = readerProvider(settings,ctx,body.fixture);
    if (!provider || (!provider.fixture && !supportedModelPage(doc)) || doc.kind==='photo') {
      await audit(db,ctx,'ai.manual_entry_required',type,doc.id);
      return fallback(provider ? 'unsupported_page' : 'provider_unavailable');
    }
    let bytes;
    try { bytes = await readCheckedFile(storage,doc); }
    catch (error) {
      if (error.code!=='STORAGE_UNAVAILABLE') throw error;
    }
    if (!bytes || !pageWithinBudget(bytes)) {
      await audit(db,ctx,'ai.manual_entry_required',type,doc.id);
      return fallback(bytes ? 'page_limit' : 'file_unavailable');
    }
    return { afterCommit:run => readWithControls(run,doc,provider,bytes) };
  },{ ai:true }));

  router.get('/ai/budget',secure(async (db,ctx) => {
    requirePermission(ctx,'users.manage',{ type:'ai_call' });
    const provider = readerProvider(settings,ctx);
    if (!provider) return { configured:false };
    const row = await one(db,`SELECT reserved_paise FROM ai_daily_usage WHERE used_on=(statement_timestamp() AT TIME ZONE $1)::date`,
    [ctx.user.timezone]);
    const used = Number(row?.reserved_paise ?? 0);
    return { configured:true,used_paise:used,budget_paise:provider.budget,
      state:used+provider.cost>provider.budget ? 'paused' : used>=provider.budget*0.8 ? 'warning' : 'available' };
  }));

  router.get('/application-documents/:id/official-checks',secure(async (db,ctx,req) => {
    const { id } = await authorizedDocument(db,ctx,parse(uuid,req.params.id),'documents.decide');
    const items = (await db.query(history+' ORDER BY checked_at DESC,c.id DESC LIMIT 20',[id])).rows;
    return { items,configured:Boolean(officialProvider(settings,ctx)),fixtures:Boolean(settings.DOCUMENT_PROVIDER_FIXTURES && !settings.production) };
  }));

  router.post('/application-documents/:id/official-checks',secure(async (db,ctx,req) => {
    const body = parse(officialBody,req.body);
    const doc = await authorizedDocument(db,ctx,parse(uuid,req.params.id),'documents.decide',true);
    if (!['mark_sheet','transfer_certificate'].includes(doc.kind)) {
      throw new Problem(422,'UNSUPPORTED_DOCUMENT','Official checks are available for education certificates.');
    }
    if (body.expected && (body.expected.issue_date>doc.today
      || (doc.kind!=='mark_sheet' && (body.expected.result!==undefined || body.expected.passed!==undefined)))) {
      throw new Problem(422,'INVALID_DOCUMENT_FACTS','Check the official certificate fields.');
    }
    const provider = officialProvider(settings,ctx,body.fixture);
    if (!provider) return { outcome:'unavailable',manual:true };
    return { afterCommit:async run => {
      const result = await checkOfficial(provider,doc.kind,body.certificate_reference,body.expected);
      return run(async (db,ctx) => {
        await authorizedDocument(db,ctx,doc.id,'documents.decide',true);
        const row = await one(db,`INSERT INTO official_document_checks (organization_id,document_id,actor_id,
          provider,approval_ref,demo,outcome,evidence_ref) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
          RETURNING id,provider,approval_ref,demo,outcome,evidence_ref,checked_at`,
        [ctx.organizationId,doc.id,ctx.actorId,provider.source,provider.approval,Boolean(provider.fixture),
          result.outcome,result.evidence_ref ?? null]);
        await audit(db,ctx,'official_verification.recorded',type,doc.id,{ changes:{ check_id:row.id,outcome:row.outcome } });
        return { ...row,manual:row.outcome!=='match' };
      });
    } };
  },{ ai:true }));

  router.post('/application-documents/:id/official-checks/:check/review',secure(async (db,ctx,req) => {
    const doc = await authorizedDocument(db,ctx,parse(uuid,req.params.id),'documents.decide');
    const id = parse(uuid,req.params.check);
    const check = await one(db,history+' AND c.id=$2',[doc.id,id]);
    if (!check) throw missing(type,doc.id);
    const { outcome } = parse(z.strictObject({ outcome:z.enum(['acknowledged','manual_review']) }),req.body);
    if (outcome==='acknowledged' && check.outcome!=='match') {
      throw new Problem(422,'MANUAL_REVIEW_REQUIRED','Record a manual review for mismatches or unavailable results.');
    }
    const row = await one(db,`INSERT INTO official_check_reviews (organization_id,check_id,reviewer_id,outcome)
      VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING reviewed_at`,[ctx.organizationId,id,ctx.actorId,outcome]);
    if (!row) throw new Problem(409,'ALREADY_REVIEWED','This result already has a recorded staff review.');
    await audit(db,ctx,'official_verification.reviewed',type,doc.id,{ changes:{ check_id:id,outcome } });
    return { id,review_outcome:outcome,reviewed_at:row.reviewed_at };
  }));
}
