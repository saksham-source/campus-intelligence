import { z } from 'zod';
import { audit } from './audit.js';
import { documentReviewStates, expiryFor, invalidateRecommendation } from './admission-status.js';
import { documentKind, mark, protect, reveal } from './admissions-fields.js';
import { getApplication } from './applications.js';
import { one } from './db.js';
import { checkVersion, label, missing, parse, Problem, reason, uuid, wantedVersion } from './errors.js';
import { idempotent } from './idempotency.js';
import { allows, requireResourcePermission } from './permissions.js';
import { checkedUpload, queueFile, readCheckedFile } from './storage.js';

const type = 'application_document';
const example = 'Lay the entire document flat in bright, indirect light. Keep all four corners, the name and the marks sharp and readable.';
const fields = z.strictObject({
  certificate_name: label.optional(), result: mark.optional(), passed: z.boolean().optional(), issue_date: z.iso.date().optional(),
  identity_last_four: z.string().regex(/^\d{4}$/).optional(), name_comparison_confirmed: z.boolean().optional()
});
const decision = z.discriminatedUnion('decision',[
  z.strictObject({ decision: z.literal('verified'), fields,suggestion_call_id:uuid.optional() }),
  z.strictObject({ decision: z.literal('returned'), reason })
]);

const docColumns = `d.*,f.status AS file_status,f.content_type,f.object_key,f.sha256,
  j.status AS job_status,j.last_error,u.name AS verifier`;
const docFrom = `application_documents d JOIN private_files f ON f.id=d.file_id
  LEFT JOIN users u ON u.id=d.reviewed_by
  LEFT JOIN outbox o ON o.producer_key='file.store:'||f.id
  LEFT JOIN jobs j ON j.event_id=o.id`;

function status(row) {
  if (row.file_status === 'deleted') return 'deleted';
  if (row.replaced_at) return 'replaced';
  if (row.unavailable_at) return 'unavailable';
  if (row.file_status !== 'ready') return row.file_status;
  return row.decision ?? 'uploaded';
}

function docView(settings, row, own) {
  const state = status(row);
  return {
    id: row.id, kind: row.kind, status: state, decision: row.decision, content_type: row.content_type,
    version: row.version, created_at: row.created_at, reviewed_at: row.reviewed_at, verifier: own ? undefined : row.verifier,
    is_current: !row.replaced_at, unavailable_at: row.unavailable_at, return_reason: row.return_reason,
    verified_fields: row.verified_fields,
    identity_last_four: own || row.kind!=='identity' ? undefined : reveal(settings,row,'identity_digits'),
    can_open: row.file_status === 'ready' && !row.unavailable_at && (!own || !row.replaced_at),
    can_upload: ['returned','unavailable','failed'].includes(state),
    processing_error: ['failed','retry'].includes(row.job_status) ? row.last_error : null,
    photo_guidance: state === 'returned' ? example : undefined
  };
}

export async function documentView(db, settings, app, own) {
  const rows = await db.query(`SELECT ${docColumns} FROM ${docFrom} WHERE d.application_id=$1
    ORDER BY d.created_at DESC,d.id`,[app.id]);
  const docs = rows.rows.map(row => docView(settings,row,own));
  return { current: docs.filter(doc => doc.is_current), history: docs.filter(doc => !doc.is_current) };
}

function missingFile(doc,ctx) {
  return { http: 409, body: { error: { code: 'REUPLOAD_REQUIRED',
    message: 'This file could not be opened after retry. Upload a replacement for staff verification.',
    fields: { kind: doc.kind }, request_id:ctx.requestId } } };
}

async function readyBytes(db,ctx,storage,doc) {
  if (doc.file_status !== 'ready') {
    throw new Problem(409,'FILE_NOT_READY','Wait for file checks to finish, or upload a replacement if processing failed.');
  }
  if (doc.unavailable_at) return null;
  const bytes = await readCheckedFile(storage,doc);
  if (bytes) return bytes;
  await db.query(`UPDATE application_documents SET unavailable_at=clock_timestamp(),version=version+1,
    updated_at=clock_timestamp(),updated_by=$2 WHERE id=$1`,[doc.id,ctx.actorId]);
  await audit(db,ctx,'document.reupload_required',type,doc.id,{ changes: { prior_decision: doc.decision } });
  return null;
}

async function getDocument(db, ctx, id, mode) {
  const ref = await one(db,'SELECT application_id FROM application_documents WHERE id=$1',[id]);
  if (!ref) throw missing(type,id);
  const app = await one(db,'SELECT * FROM applications WHERE id=$1 FOR UPDATE',[ref.application_id]);
  const own = mode === 'access' && allows(ctx,'applications.own.read',app);
  if (!own) {
    if (ctx.verifiedMobileUserId && !ctx.grants.some(grant => ['admissions','admissions_head','registrar'].includes(grant.role))) {
      throw missing(type,id);
    }
    requireResourcePermission(ctx,mode === 'access' ? 'documents.review' : 'documents.decide',{ type,id,scope: app });
  }
  const doc = await one(db,`SELECT ${docColumns} FROM ${docFrom} WHERE d.id=$1`,[id]);
  if (app.anonymized_at || doc.file_status === 'deleted'
    || (own && (doc.replaced_at || app.status === 'merged'))) throw missing(type,id);
  return { app,doc,own };
}

export function documentRoutes(router,secure,settings,storage,rawParser) {
  router.post('/applications/:id/documents/:kind',secure(async (db,ctx,req) => {
    const id = parse(uuid,req.params.id);
    const kind = parse(documentKind,req.params.kind);
    const { row } = await getApplication(db,ctx,id,'upload',true);
    const upload = checkedUpload(req);
    return idempotent(db,ctx,req,settings,'document.upload:' + id + ':' + kind,
      { media: upload.media,sha256: upload.fingerprint.toString('hex') },async () => {
        if (!['draft','submitted','in_review'].includes(row.status) || row.anonymized_at) {
          throw new Problem(409,'INVALID_STATE','This application is closed for uploads.');
        }
        if (await expiryFor(db,id)) throw new Problem(409,'DEADLINE_PASSED','The document or submission deadline has passed.');
        if (!row.checklist.includes(kind)) throw missing(type);
        const previous = await one(db,`SELECT ${docColumns} FROM ${docFrom}
          WHERE d.application_id=$1 AND d.kind=$2 AND d.replaced_at IS NULL`,[id,kind]);
        if (previous && !['returned','unavailable','failed'].includes(status(previous))) {
          throw new Problem(409,'REPLACEMENT_NOT_AVAILABLE','This document is already uploaded or awaiting checks.');
        }
        if (previous) {
          await db.query(`UPDATE application_documents SET replaced_at=clock_timestamp(),version=version+1,
            updated_at=clock_timestamp(),updated_by=$2 WHERE id=$1`,[previous.id,ctx.actorId]);
        }
        const queued = await queueFile(db,ctx,{ ...row,office:'admissions' },settings,req.body,upload,{ applicationId:id });
        const document = await one(db,`INSERT INTO application_documents
          (organization_id,application_id,file_id,kind,created_by,updated_by)
          VALUES ($1,$2,$3,$4,$5,$5) RETURNING id,kind,version`,[ctx.organizationId,id,queued.file.id,kind,ctx.actorId]);
        await audit(db,ctx,previous ? 'document.replacement_queued' : 'document.upload_queued',type,document.id,
          { changes: { kind, replaced_id: previous?.id ?? null, job_id: queued.job_id } });
        return { http: 202, body: { document,job_id:queued.job_id } };
      });
  },{ prepare:rawParser }));

  router.get('/application-documents/:id/content',secure(async (db,ctx,req) => {
    const { app,doc } = await getDocument(db,ctx,parse(uuid,req.params.id),'access');
    const bytes = await readyBytes(db,ctx,storage,doc);
    if (!bytes) {
      if (!doc.replaced_at && documentReviewStates.includes(app.status)) await invalidateRecommendation(db,ctx,app);
      return missingFile(doc,ctx);
    }
    await audit(db,ctx,'document.file_read',type,doc.id);
    const pdf = doc.content_type === 'application/pdf';
    return { http: 200, body:bytes, headers: { 'Content-Type':doc.content_type,
      'Content-Disposition': pdf ? 'attachment; filename="document.pdf"' : 'inline',
      'Content-Security-Policy': "default-src 'none'; sandbox" } };
  }));

  router.post('/application-documents/:id/decision',secure(async (db,ctx,req) => {
    const { app,doc } = await getDocument(db,ctx,parse(uuid,req.params.id),'decision');
    const body = parse(decision,req.body);
    checkVersion(wantedVersion(req),doc);
    const revoking = doc.decision === 'verified' && body.decision === 'returned';
    if (!documentReviewStates.includes(app.status) || (doc.decision && !revoking) || doc.replaced_at || doc.unavailable_at) {
      throw new Problem(409,'INVALID_STATE','Review the current upload after the application has been submitted.');
    }
    if (await expiryFor(db,app.id)) throw new Problem(409,'DEADLINE_PASSED','The document deadline has passed.');
    let facts = revoking ? doc.verified_fields : null;
    let digits = revoking ? doc.identity_digits : null;
    if (body.decision === 'verified') {
      if (body.suggestion_call_id && !await one(db,`SELECT id FROM ai_calls WHERE id=$1 AND document_id=$2
        AND validation='valid' AND actor_id=$3`,[body.suggestion_call_id,doc.id,ctx.actorId])) {
        throw new Problem(422,'SUGGESTION_NOT_AVAILABLE','Open the suggestion for this upload or verify using manual entry.');
      }
      const { identity_last_four, ...supplied } = body.fields;
      if (supplied.issue_date && await one(db,`SELECT 1 FROM organizations
        WHERE $1::date>(statement_timestamp() AT TIME ZONE timezone)::date`,[supplied.issue_date])) {
        throw new Problem(422,'INVALID_ISSUE_DATE','Enter the issue date shown on the document.',
          { fields:{ issue_date:'future_date' } });
      }
      if (doc.kind!=='mark_sheet' && (supplied.result!==undefined || supplied.passed!==undefined)) {
        throw new Problem(422,'INVALID_DOCUMENT_FACTS','Class 12 marks belong on the mark sheet.');
      }
      if (doc.kind === 'mark_sheet' && (supplied.result === undefined || supplied.passed === undefined || !supplied.certificate_name)) {
        throw new Problem(422,'VERIFICATION_FIELDS_REQUIRED','Enter the certificate name, result and pass status from the mark sheet.');
      }
      if (doc.kind === 'identity' ? !identity_last_four : Boolean(identity_last_four)) {
        throw new Problem(422,'INVALID_IDENTITY_FIELDS','Record exactly the last four digits for an identity document.');
      }
      if (supplied.certificate_name && supplied.certificate_name.normalize('NFKC').toLowerCase() !== app.full_name.normalize('NFKC').toLowerCase()
        && supplied.name_comparison_confirmed !== true) {
        throw new Problem(422,'MANUAL_NAME_COMPARISON','Compare the certificate name and application name, then confirm your review.',
          { fields: { name_comparison_confirmed: 'required' } });
      }
      facts = supplied;
      digits = protect(settings,ctx.organizationId,doc.id,'identity_digits',identity_last_four);
    }
    if (!revoking && !await readyBytes(db,ctx,storage,doc)) {
      await invalidateRecommendation(db,ctx,app);
      return missingFile(doc,ctx);
    }
    const changed = await one(db,`UPDATE application_documents SET decision=$2,reviewed_by=$3,reviewed_at=clock_timestamp(),
      return_reason=$4,verified_fields=$5,identity_digits=$6,suggestion_call_id=coalesce($7,suggestion_call_id),updated_at=clock_timestamp(),updated_by=$3,version=version+1
      WHERE id=$1 RETURNING version`,[doc.id,body.decision,ctx.actorId,body.reason ?? null,facts,digits,body.suggestion_call_id ?? null]);
    if (app.status === 'submitted') await db.query(`UPDATE applications SET status='in_review',updated_at=clock_timestamp(),
      updated_by=$2,version=version+1 WHERE id=$1`,[app.id,ctx.actorId]);
    if (revoking) await invalidateRecommendation(db,ctx,app);
    await audit(db,ctx,'document.'+body.decision,type,doc.id,{
      changes:{ kind:doc.kind,application_id:app.id,previous_decision:doc.decision,...(body.suggestion_call_id && { suggestion_call_id:body.suggestion_call_id }),
        ...(body.reason && { reason:body.reason }) }
    });
    return { id:doc.id,version:changed.version,status:body.decision };
  }));
}
