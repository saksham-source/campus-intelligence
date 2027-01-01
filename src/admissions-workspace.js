import { z } from 'zod';
import { audit } from './audit.js';
import { one } from './db.js';
import { checkVersion, page, paginate, parse, Problem, uuid, wantedVersion } from './errors.js';
import { allows, capabilities, requirePermissionScopes, scopeSQL } from './permissions.js';
import { csvText } from './records.js';
import { applicationStatuses } from './admission-status.js';
import { getApplication } from './applications.js';

export const stages = ['new','documents','review','offered','enrolled','closed'];
export const applicationFilters = {
  campus_id:uuid.optional(),programme_id:uuid.optional(),intake:uuid.optional(),stage:z.enum(stages).optional(),
  status:z.enum(applicationStatuses).optional(),owner:z.union([uuid,z.literal('me'),z.literal('unassigned')]).optional(),
  waiting_days_gt:z.string().regex(/^\d{1,4}$/).transform(Number).optional(),
  q:z.string().trim().min(2).max(120).optional()
};
export const admissionsPurpose = z.enum(['Admissions operations','Management review','Compliance review']);
const active = ['new','documents','review','offered'];
const type = 'application';

export function parseFilters(schema,input) {
  const unknown = Object.keys(input).filter(key => !Object.hasOwn(schema.shape,key));
  if (unknown.length) throw new Problem(400,'UNKNOWN_FILTER','Remove unsupported filters.', {
    fields:Object.fromEntries(unknown.map(key => [key,'unknown_filter']))
  });
  return parse(schema,input);
}

export const applicationNextAction = `CASE
  WHEN a.status='draft' THEN 'Complete and submit the application'
  WHEN a.status='offered' THEN 'Await the applicant’s reply'
  WHEN a.status='accepted' THEN 'Await the first instalment'
  WHEN a.status='enrolled' THEN 'Enrollment complete'
  WHEN a.stage='closed' THEN 'Review the final status'
  WHEN a.information_request IS NOT NULL THEN 'Await information from the applicant'
  WHEN EXISTS (SELECT FROM admissions_waitlist w WHERE w.application_id=a.id AND w.closed_at IS NULL)
    THEN 'Review when a seat becomes available'
  WHEN a.stage='review' THEN 'Registrar decision'
  WHEN EXISTS (SELECT FROM admission_checklist c WHERE c.application_id=a.id
    AND c.status IN ('missing','returned','failed','unavailable','deleted')) THEN 'Follow up on missing or returned documents'
  WHEN EXISTS (SELECT FROM admission_checklist c WHERE c.application_id=a.id
    AND c.status<>'verified') THEN 'Verify uploaded documents'
  ELSE 'Review eligibility and recommend'
END`;
export const applicationWaitingDays = `greatest(0,floor(extract(epoch FROM (statement_timestamp()-a.stage_entered_at))/86400))::int`;
const from = `FROM applications a JOIN campuses c ON c.id=a.campus_id
  JOIN departments d ON d.id=a.department_id JOIN programmes p ON p.id=a.programme_id
  JOIN intakes i ON i.id=a.intake_id LEFT JOIN users u ON u.id=a.assigned_to`;
const columns = `a.id,a.organization_id,a.campus_id,a.department_id,a.programme_id,a.intake_id,a.assigned_to,
  a.application_no,a.full_name,a.owner_id,a.status,a.stage,a.updated_at,a.version,a.stage_entered_at,
  (a.anonymized_at IS NOT NULL) AS anonymized,c.name AS campus,d.name AS department,p.name AS programme,
  i.name AS intake,u.name AS owner,${applicationWaitingDays} AS waiting_days,${applicationNextAction} AS next_action,
  coalesce(a.closure_reason,a.rejection_reason,a.merge_reason) AS final_reason`;
const restricted = `AND ($2::uuid IS NULL OR a.campus_id=$2)
  AND ($3::uuid IS NULL OR a.programme_id=$3) AND ($4::uuid IS NULL OR a.intake_id=$4)
  AND ($5::text IS NULL OR a.status=$5) AND ($6::text IS NULL OR a.stage=$6)
  AND ($7::text IS NULL OR ($7='unassigned' AND a.assigned_to IS NULL) OR a.assigned_to::text=$7)
  AND ($8::int IS NULL OR ${applicationWaitingDays}>$8)
  AND ($9::text IS NULL OR position(lower($9) IN lower(a.application_no))>0 OR position(lower($9) IN lower(a.full_name))>0)`;

function queryParams(ctx,scope,filters) {
  return [scope,filters.campus_id ?? null,filters.programme_id ?? null,filters.intake ?? null,filters.status ?? null,
    filters.stage ?? null,filters.owner==='me' ? ctx.actorId : filters.owner ?? null,filters.waiting_days_gt ?? null,
    filters.q ?? null];
}

function safeRow(ctx,row) {
  const { organization_id,owner_id,...fields } = row;
  const permitted = allows(ctx,'applications.manage',row) && active.includes(row.stage) && !row.anonymized;
  return { ...fields,can_assign:permitted,can_remind:Boolean(owner_id) && permitted && ['new','documents','offered'].includes(row.stage) };
}

export async function listApplications(db,ctx,req) {
  const filters = parseFilters(page.extend({ ...applicationFilters,own:z.literal('true').optional() }),req.query);
  const { own,limit=25,cursor } = filters;
  if (own && (!ctx.verifiedMobileUserId || !capabilities(ctx).includes('applications.own.read'))) {
    throw new Problem(404,'NOT_FOUND','This item could not be found.');
  }
  const scope = own ? ctx.actorId : requirePermissionScopes(ctx,'admissions.read',type);
  const visibility = own ? 'a.owner_id=$1::uuid AND a.merged_into IS NULL AND a.anonymized_at IS NULL' : scopeSQL('a',1);
  const rows = (await db.query(`SELECT ${columns} ${from} WHERE ${visibility} ${restricted}
    AND ($10::uuid IS NULL OR a.id>$10) ORDER BY a.id LIMIT $11`,
  [...queryParams(ctx,scope,filters),cursor ?? null,limit+1])).rows;
  await audit(db,ctx,'application.list_read',type,null,{ changes:{ count:Math.min(rows.length,limit) } });
  return paginate(rows.map(row => own ? { id:row.id,application_no:row.application_no,full_name:row.full_name,status:row.status,
    stage:row.stage,campus:row.campus,programme:row.programme,intake:row.intake,waiting_days:row.waiting_days,
    next_action:row.next_action,final_reason:row.final_reason,version:row.version } : safeRow(ctx,row)),limit);
}

export async function eligibleOwners(db,scope) {
  return (await db.query(`SELECT DISTINCT u.id,u.name FROM users u JOIN role_grants g ON g.user_id=u.id
    WHERE u.status='active' AND g.role IN ('admissions','admissions_head')
      AND (g.ends_at IS NULL OR g.ends_at>statement_timestamp())
      AND EXISTS (SELECT FROM (SELECT campus_id,id AS department_id FROM departments) d
        WHERE ${scopeSQL('d',1)}
          AND (g.campus_id IS NULL OR g.campus_id=d.campus_id) AND (g.department_id IS NULL OR g.department_id=d.department_id))
    ORDER BY u.name,u.id LIMIT 100`,[scope])).rows;
}

export async function applicantWait(db,row,own) {
  if (!own || !['documents','review'].includes(row.stage)) return null;
  if (row.information_request || await one(db,`SELECT 1 FROM admissions_waitlist
    WHERE application_id=$1 AND closed_at IS NULL`,[row.id])) return null;
  if (row.stage==='documents' && await one(db,`SELECT 1 FROM admission_checklist WHERE application_id=$1
    AND status IN ('missing','returned','failed','unavailable','deleted') LIMIT 1`,[row.id])) return null;
  const weights = await one(db,`SELECT count(*)::int AS samples,
    ceil(percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (progress.entered_at-started.entered_at))/86400))::int AS days
    FROM applications a JOIN admissions_stage_events started ON started.application_id=a.id AND started.stage=$2
    CROSS JOIN LATERAL (SELECT min(entered_at) AS entered_at FROM admissions_stage_events e
      WHERE e.application_id=a.id AND e.entered_at>started.entered_at AND (
        ($2='documents' AND e.stage='review') OR
        ($2='review' AND (e.stage='offered' OR (e.stage='closed' AND a.status='rejected')))
      )) AS progress
    WHERE a.intake_id=$1 AND a.merged_into IS NULL AND progress.entered_at BETWEEN
      statement_timestamp()-interval '90 days' AND statement_timestamp()`,[row.intake_id,row.stage]);
  return weights.samples >= 5 ? { ...weights,period_days:90 } : { days:null };
}

export function admissionsWorkspaceRoutes(router,secure) {
  router.get('/applications',secure(listApplications));

  router.get('/applications/:id/workspace',secure(async (db,ctx,req) => {
    const { row,own } = await getApplication(db,ctx,parse(uuid,req.params.id),'read');
    const result = { reminder:await lastReminder(db,row.id),wait_estimate:await applicantWait(db,row,own) };
    if (!own && allows(ctx,'applications.manage',row) && active.includes(row.stage) && !row.anonymized_at) {
      result.owners = await eligibleOwners(db,JSON.stringify([{ campus_id:row.campus_id,department_id:row.department_id }]));
      result.can_remind = Boolean(row.owner_id) && ['new','documents','offered'].includes(row.stage);
    }
    return result;
  }));

  router.get('/applications/board-owners',secure(async (db,ctx) =>
    ({ items:await eligibleOwners(db,requirePermissionScopes(ctx,'admissions.read',type)) })));

  router.post('/exports/applications',secure(async (db,ctx,req) => {
    const scope = requirePermissionScopes(ctx,'admissions.export',type);
    const { purpose,...filters } = parse(z.strictObject({ ...applicationFilters,purpose:admissionsPurpose }),req.body);
    const rows = (await db.query(`SELECT ${columns} ${from} WHERE ${scopeSQL('a',1)} ${restricted}
      ORDER BY a.id LIMIT 50001`,queryParams(ctx,scope,filters))).rows;
    if (rows.length>50000) throw new Problem(422,'EXPORT_LIMIT','Filter the export to at most 50,000 applications.');
    const headers = ['application_no','full_name','campus','department','programme','intake','stage','status',
      'owner','waiting_days','next_action','final_reason'];
    await audit(db,ctx,'application.list_exported',type,null,{ purpose,changes:{ count:rows.length } });
    return csvDownload('admissions-applications.csv',headers,rows);
  }));

  router.patch('/applications/:id/assignment',secure(async (db,ctx,req) => {
    const { row } = await getApplication(db,ctx,parse(uuid,req.params.id),'manage',true);
    const { owner_id } = parse(z.strictObject({ owner_id:uuid.nullable() }),req.body);
    checkVersion(wantedVersion(req),row);
    if (!active.includes(row.stage) || row.anonymized_at) throw closed();
    if (owner_id && !await one(db,`SELECT u.id FROM users u JOIN role_grants g ON g.user_id=u.id
      WHERE u.id=$1 AND u.status='active' AND g.role IN ('admissions','admissions_head')
      AND (g.campus_id IS NULL OR g.campus_id=$2) AND (g.department_id IS NULL OR g.department_id=$3)
      AND (g.ends_at IS NULL OR g.ends_at>clock_timestamp()) LIMIT 1`,[owner_id,row.campus_id,row.department_id])) {
      throw new Problem(422,'OWNER_NOT_AVAILABLE','Choose active admissions staff for this campus and department.');
    }
    if (owner_id===row.assigned_to) return { id:row.id,assigned_to:owner_id,version:row.version };
    const updated = await one(db,`UPDATE applications SET assigned_to=$2,version=version+1,
      updated_at=clock_timestamp(),updated_by=$3 WHERE id=$1 RETURNING id,assigned_to,version`,[row.id,owner_id,ctx.actorId]);
    await audit(db,ctx,'application.assigned',type,row.id,{ changes:{ before:row.assigned_to,after:owner_id } });
    return updated;
  }));

  router.post('/applications/:id/reminders',secure(async (db,ctx,req) => {
    const { row } = await getApplication(db,ctx,parse(uuid,req.params.id),'manage',true);
    parse(z.strictObject({}),req.body);
    checkVersion(wantedVersion(req),row);
    if (!['new','documents','offered'].includes(row.stage) || row.anonymized_at) throw closed();
    if (!row.owner_id) throw new Problem(422,'APPLICANT_SIGN_IN_REQUIRED','The applicant must recover this draft with a verified mobile first.');
    const latest = await lastReminder(db,row.id);
    if (latest && Date.now()-new Date(latest.occurred_at)<86400000) {
      throw new Problem(409,'REMINDER_ALREADY_POSTED','A reminder was already posted within the last 24 hours.');
    }
    let note = 'Please finish and submit your application when ready.';
    if (row.stage==='offered') note = 'Please check your offer and reply by the deadline shown.';
    else if (row.stage==='documents') note = 'Please check your application for any missing documents or requested changes.';
    await audit(db,ctx,'application.applicant_reminded',type,row.id,{ changes:{ note } });
    const updated = await one(db,`UPDATE applications SET version=version+1,updated_by=$2,updated_at=clock_timestamp()
      WHERE id=$1 RETURNING id,version`,[row.id,ctx.actorId]);
    return { ...updated,reminder:await lastReminder(db,row.id) };
  }));
}

const closed = () => new Problem(409,'INVALID_STATE','This action is unavailable at the current stage.');

export function lastReminder(db,id) {
  return one(db,`SELECT occurred_at,changes->>'note' AS note FROM audit_events WHERE object_type='application'
    AND object_id=$1 AND action='application.applicant_reminded' ORDER BY occurred_at DESC,id DESC LIMIT 1`,[id]);
}

export function csvDownload(filename,headers,rows) {
  const data = [headers.join(','),...rows.map(row => headers.map(key => csvText(row[key])).join(','))];
  return { http:200,body:data.join('\r\n')+'\r\n',headers:{ 'Content-Type':'text/csv; charset=utf-8',
    'Content-Disposition':'attachment; filename="'+filename+'"' } };
}
