import { z } from 'zod';
import { lockAcademics } from './academic-load.js';
import { audit } from './audit.js';
import { one } from './db.js';
import { checkVersion, missing, page, paginate, parse, Problem, reason, uuid, wantedVersion } from './errors.js';
import { publish } from './jobs.js';
import { requirePermissionScopes, requireResourcePermission, scopeSQL } from './permissions.js';

const type = 'deletion_request';
const kinds = ['rejected_application','student','fee_record'];
const retentionKind = z.enum(kinds);
const targets = {
  rejected_application: { table:'applications', label:'r.application_no', date:'(r.rejected_at AT TIME ZONE o.timezone)::date',
    condition:"r.status='rejected'", retained:['application number and decision date','financial records and references','audit evidence'] },
  student: { table:'student_campus_records', label:'s.student_no', date:'r.left_on', condition:'r.left_on IS NOT NULL',
    joins:'JOIN students s ON s.id=r.student_id', retained:['student number and campus history','identity needed for other campus records','financial records','audit evidence'] },
  fee_record: { table:'fee_records', label:'r.receipt_no', date:'r.closed_on',condition:'r.closed_on IS NOT NULL',
    retained:['receipt number, amount and closure date','ledger and enrolment references','audit evidence'] }
};

function deadlines(kind, production) {
  const { table,label,date,condition,joins } = targets[kind];
  return `SELECT r.id,r.organization_id,r.campus_id,r.department_id,r.version,r.anonymized_at,
    ${label} AS reference,c.name AS campus,$1::text AS kind,v.id AS rule_id,v.source,v.approval_reference,v.demo_only,
    (${date} + make_interval(months => (v.terms->>'months')::int))::date AS deadline,
    (now() AT TIME ZONE o.timezone)::date AS today
    FROM ${table} r ${joins ?? ''} JOIN organizations o ON o.id=r.organization_id JOIN campuses c ON c.id=r.campus_id
    JOIN LATERAL (SELECT id,terms,source,approval_reference,demo_only FROM rule_versions
      WHERE kind=$1 AND programme_id IS NULL AND approved_at IS NOT NULL
        AND effective_on <= (now() AT TIME ZONE o.timezone)::date ${production ? 'AND NOT demo_only' : ''}
      ORDER BY effective_on DESC LIMIT 1) v ON true WHERE ${condition}`;
}

async function target(db,ctx,id,kind,settings,lock=false) {
  const table = targets[kind].table;
  const row = await one(db,`SELECT * FROM ${table} WHERE id=$1${lock ? ' FOR UPDATE' : ''}`,[id]);
  if (!row) throw missing(type,id);
  requireResourcePermission(ctx,'retention.manage',{ type,id,scope:row });
  const rule = await one(db,`${deadlines(kind,settings.production)} AND r.id=$2`,[kind,id]);
  if (!rule || rule.deadline > rule.today || row.anonymized_at) {
    throw new Problem(422,'RETENTION_NOT_DUE','The record has no approved deadline that has been reached.');
  }
  return { ...row, rule };
}

const view = `q.id,q.kind,q.object_id,q.deadline,q.rule_id,q.purpose,q.retention_reason,q.retained,q.version,
  q.created_by,q.created_at,q.execution_started_at,q.completed_at,q.campus_id,q.department_id,
  CASE WHEN q.completed_at IS NOT NULL THEN 'completed'
       WHEN EXISTS (SELECT FROM deletion_request_files f JOIN jobs j ON j.id=f.job_id
         WHERE f.request_id=q.id AND j.status='failed') THEN 'storage_failed'
       WHEN q.execution_started_at IS NOT NULL THEN 'deleting_files'
       ELSE 'requested' END AS status`;

async function removeApplicationData(db,ctx,record,request) {
  const lineage = await db.query(`WITH RECURSIVE tree AS (
    SELECT id FROM applications WHERE id=$1 UNION ALL SELECT a.id FROM applications a JOIN tree t ON a.merged_into=t.id
  ) SELECT a.id FROM applications a JOIN tree t ON a.id=t.id ORDER BY a.id FOR UPDATE OF a`,[record.id]);
  const ids = lineage.rows.map(row => row.id);
  const files = await db.query(`SELECT id,status FROM private_files
    WHERE application_id=ANY($1::uuid[]) AND status<>'deleted' ORDER BY id FOR UPDATE`,[ids]);
  if (files.rows.some(file => file.status === 'pending')) {
    throw new Problem(409,'UPLOAD_PENDING','Wait for pending file checks before applying retention.');
  }
  await db.query(`UPDATE applications SET owner_id=NULL,full_name=NULL,name_key=NULL,birth_date=NULL,mobile_key=NULL,mobile_secret=NULL,
    address=NULL,result=NULL,category=NULL,contact_secret=NULL,rejection_reason=NULL,merge_reason=NULL,anonymized_at=clock_timestamp(),
    version=version+1,updated_at=clock_timestamp(),updated_by=$2 WHERE id=ANY($1::uuid[])`,[ids,ctx.actorId]);
  await db.query(`WITH RECURSIVE tree AS (
    SELECT enquiry_id AS id FROM enquiry_applications WHERE application_id=ANY($1::uuid[])
    UNION SELECT e.id FROM enquiries e JOIN tree t ON e.merged_into=t.id
  ) UPDATE enquiries SET full_name=NULL,name_key=NULL,mobile_key=NULL,mobile_secret=NULL,birth_date=NULL,merge_reason=NULL,
    anonymized_at=clock_timestamp(),version=version+1,updated_at=clock_timestamp(),updated_by=$2
    WHERE id IN (SELECT id FROM tree)`,[ids,ctx.actorId]);
  await db.query(`UPDATE application_documents SET return_reason=CASE WHEN decision='returned' THEN 'Reason removed under retention policy.' END,
    verified_fields=NULL,identity_digits=NULL,version=version+1,updated_at=clock_timestamp(),updated_by=$2
    WHERE application_id=ANY($1::uuid[])`,[ids,ctx.actorId]);
  const fileIds = files.rows.map(file => file.id);
  await db.query('DELETE FROM file_staging WHERE file_id=ANY($1::uuid[])',[fileIds]);
  await db.query(`UPDATE private_files SET status='deleted',sha256=NULL,version=version+1,updated_by=$2,updated_at=clock_timestamp()
    WHERE id=ANY($1::uuid[])`,[fileIds,ctx.actorId]);
  for (const fileId of fileIds) {
    const job = await publish(db,ctx,{ ...record,office:'admissions' },'file.delete',fileId,'retention.file.delete:' + fileId,{ dispatch:true });
    await db.query(`INSERT INTO deletion_request_files (organization_id,request_id,file_id,job_id)
      VALUES ($1,$2,$3,$4)`,[ctx.organizationId,request.id,fileId,job.job_id]);
  }
  return fileIds.length;
}

async function anonymizeCampusStudent(db,ctx,row) {
  await lockAcademics(db,ctx.organizationId);
  await db.query(`UPDATE student_campus_records SET private_notes=NULL,anonymized_at=clock_timestamp(),
    version=version+1,updated_by=$2,updated_at=clock_timestamp() WHERE id=$1`,[row.id,ctx.actorId]);
  await db.query(`UPDATE students s SET identity_profile=NULL,user_id=NULL,
    version=version+1,updated_by=$2,updated_at=clock_timestamp()
    WHERE s.id=$1 AND NOT EXISTS (SELECT FROM student_campus_records r WHERE r.student_id=s.id AND r.anonymized_at IS NULL)`,
  [row.student_id,ctx.actorId]);
}

export function retentionRoutes(router,secure,settings) {
  router.get('/retention/deadlines',secure(async (db,ctx,req) => {
    const { kind,limit=25,cursor,campus_id } = parse(page.extend({ kind:retentionKind,campus_id:uuid.optional() }),req.query);
    const scopes = requirePermissionScopes(ctx,'retention.read',type);
    const rows = await db.query(`SELECT r.id,r.kind,r.reference,r.campus,r.campus_id,r.deadline,r.rule_id,r.source,
      r.approval_reference,r.demo_only,q.id AS request_id FROM (${deadlines(kind,settings.production)}) r
      LEFT JOIN deletion_requests q ON q.object_id=r.id AND q.kind=r.kind
      WHERE r.deadline<=r.today AND r.anonymized_at IS NULL AND ${scopeSQL('r',2)}
        AND ($3::uuid IS NULL OR r.id>$3) AND ($4::uuid IS NULL OR r.campus_id=$4)
      ORDER BY r.id LIMIT $5`,[kind,scopes,cursor ?? null,campus_id ?? null,limit+1]);
    await audit(db,ctx,'retention.deadlines_read',type,null,{ changes:{ kind,count:Math.min(rows.rowCount,limit) } });
    return paginate(rows.rows,limit);
  }));

  router.get('/retention/requests',secure(async (db,ctx,req) => {
    const { limit=25,cursor } = parse(page,req.query);
    const scopes = requirePermissionScopes(ctx,'retention.read',type);
    const rows = await db.query(`SELECT ${view},c.name AS campus FROM deletion_requests q JOIN campuses c ON c.id=q.campus_id
      WHERE ${scopeSQL('q',1)} AND ($2::uuid IS NULL OR q.id>$2) ORDER BY q.id LIMIT $3`,[scopes,cursor ?? null,limit+1]);
    return paginate(rows.rows,limit);
  }));

  router.post('/retention/requests',secure(async (db,ctx,req) => {
    const body = parse(z.strictObject({ kind:retentionKind,object_id:uuid,purpose:reason,retention_reason:reason }),req.body);
    const existing = await one(db,`SELECT ${view},q.organization_id FROM deletion_requests q WHERE q.kind=$1 AND q.object_id=$2`,
      [body.kind,body.object_id]);
    if (existing) {
      requireResourcePermission(ctx,'retention.manage',{ type,id:existing.id,scope:existing });
      return { http:200,body:existing };
    }
    const row = await target(db,ctx,body.object_id,body.kind,settings,true);
    const request = await one(db,`INSERT INTO deletion_requests
      (organization_id,campus_id,department_id,kind,object_id,rule_id,deadline,purpose,retention_reason,retained,created_by,updated_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11) ON CONFLICT (organization_id,kind,object_id) DO NOTHING RETURNING id`,
    [ctx.organizationId,row.campus_id,row.department_id,body.kind,row.id,row.rule.rule_id,row.rule.deadline,
      body.purpose,body.retention_reason,targets[body.kind].retained,ctx.actorId]);
    if (request) await audit(db,ctx,'retention.request_recorded',type,request.id,
      { changes:{ object_id:row.id,kind:body.kind,rule_id:row.rule.rule_id } });
    return { http:request ? 201 : 200,body:await one(db,`SELECT ${view} FROM deletion_requests q WHERE q.kind=$1 AND q.object_id=$2`,
      [body.kind,row.id]) };
  }));

  router.post('/retention/requests/:id/execute',secure(async (db,ctx,req) => {
    const id = parse(uuid,req.params.id);
    const request = await one(db,'SELECT * FROM deletion_requests WHERE id=$1 FOR UPDATE',[id]);
    if (!request) throw missing(type,id);
    requireResourcePermission(ctx,'retention.manage',{ type,id,scope:request });
    if (!request.execution_started_at) {
      checkVersion(wantedVersion(req),request);
      // Serialize deletion requests from different campuses of the same student before locking the campus record.
      if (request.kind === 'student') {
        await one(db,`SELECT s.id FROM students s JOIN student_campus_records r ON r.student_id=s.id
          WHERE r.id=$1 FOR UPDATE OF s`,[request.object_id]);
      }
      const row = await target(db,ctx,request.object_id,request.kind,settings,true);
      let files = 0;
      if (request.kind === 'rejected_application') files = await removeApplicationData(db,ctx,row,request);
      if (request.kind === 'student') await anonymizeCampusStudent(db,ctx,row);
      if (request.kind === 'fee_record') {
        await db.query(`UPDATE fee_records SET private_notes=NULL,anonymized_at=clock_timestamp(),version=version+1,
          updated_by=$2,updated_at=clock_timestamp() WHERE id=$1`,[row.id,ctx.actorId]);
      }
      await db.query(`UPDATE deletion_requests SET execution_started_at=clock_timestamp(),rule_id=$2,deadline=$3,
        completed_at=CASE WHEN $4=0 THEN clock_timestamp() END,version=version+1,
        updated_by=$5,updated_at=clock_timestamp() WHERE id=$1`,[id,row.rule.rule_id,row.rule.deadline,files,ctx.actorId]);
      await audit(db,ctx,files ? 'retention.anonymized_files_queued' : 'retention.completed',type,id,
        { changes:{ object_id:row.id,kind:request.kind,rule_id:row.rule.rule_id,files,retained:request.retained } });
    }
    return one(db,`SELECT ${view} FROM deletion_requests q WHERE q.id=$1`,[id]);
  }));
}
