import { z } from 'zod';
import { academicTerm, campusToday, loadAcademicInput, lockAcademics } from './academic-load.js';
import { audit } from './audit.js';
import { one } from './db.js';
import { email, forbidden, missing, page, paginate, parse, Problem, reason, uuid } from './errors.js';
import { publish } from './jobs.js';
import { requirePermission, requirePermissionScopes, requireResourcePermission, scopeSQL } from './permissions.js';
import { displayMeetings } from './timetable-records.js';

const templateVersion = 'schedule-portal-1';
const privacyVersion = 'timetable-portal-1';
const templates = {
  'schedule-portal-1': {
    publication:'A timetable update is available. Open the schedule to see the published times and groups.',
    enrollment:'Your enrollment timetable is ready. Open the schedule to see your published times and group.'
  }
};
const draftCapability = 'schedule_notices.send';
const linkCapability = 'schedule_guardians.verify';
const textFor = (row, version=templateVersion) => templates[version][row.kind];
const batchColumns = `b.*, v.number, v.status, v.campus_id, v.department_id, v.term_id,
  t.name AS term, o.created_at`;
const batchTables = `schedule_notice_batches b
  JOIN timetable_versions v ON v.id=b.timetable_id
  JOIN academic_terms t ON t.id=v.term_id JOIN outbox o ON o.id=b.source_event_id`;

async function batchFor(db,ctx,id) {
  const batch = await one(db,`SELECT ${batchColumns} FROM ${batchTables} WHERE b.source_event_id=$1`,[id]);
  if (!batch) throw missing('schedule_notice',id);
  requireResourcePermission(ctx,draftCapability,{ type:'schedule_notice',id,scope:batch });
  return batch;
}

function current(batch) {
  if (batch.status!=='published') {
    throw new Problem(409,'PUBLICATION_CHANGED','Choose a notice for the current publication.');
  }
}

const guardianRole = column => `EXISTS (SELECT FROM role_grants g WHERE g.user_id=${column} AND g.role='guardian'
  AND (g.ends_at IS NULL OR g.ends_at>clock_timestamp()))`;
const activeEnrollment = `EXISTS (SELECT FROM section_enrollments e JOIN sections s ON s.id=e.section_id
  JOIN student_campus_records cr ON cr.student_id=e.student_id AND cr.campus_id=s.campus_id
    AND cr.department_id=s.department_id AND cr.left_on IS NULL AND cr.anonymized_at IS NULL
  WHERE e.student_id=n.student_id AND s.campus_id=v.campus_id AND s.department_id=v.department_id
    AND EXISTS (SELECT FROM academic_offerings o WHERE o.term_id=v.term_id AND o.section_id=e.section_id))`;
const ageLookup = `LEFT JOIN LATERAL (
  SELECT min(a.birth_date) AS birth_date FROM section_enrollments e JOIN applications a ON a.id=e.application_id
  WHERE e.student_id=l.student_id HAVING min(a.birth_date)=max(a.birth_date)
) age ON true`;
const latestDecision = `LEFT JOIN LATERAL (
  SELECT id,granted,recorded_at FROM schedule_guardian_consents c WHERE c.link_id=l.id ORDER BY id DESC LIMIT 1
) consent ON true`;
const adult = `age.birth_date+interval '18 years' <= $2::date`;
const eligible = `(consent.granted AND consent.recorded_at>=l.verified_at AND ${adult}
  AND (consent.recorded_at AT TIME ZONE 'Asia/Kolkata')::date>=age.birth_date+interval '18 years')`;

async function audience(db,batch) {
  return (await db.query(`SELECT n.student_id,l.id AS link_id,consent.id AS consent_id,
    CASE WHEN NOT ${activeEnrollment} THEN 'inactive_enrollment'
         WHEN l.id IS NULL THEN 'unlinked'
         WHEN l.suspended_at IS NOT NULL THEN 'suspended'
         WHEN l.verified_at IS NULL OR u.status IS DISTINCT FROM 'active' OR NOT ${guardianRole('l.guardian_id')} THEN 'unverified'
         WHEN NOT coalesce(${eligible},false) THEN 'consent_required'
         WHEN EXISTS (SELECT FROM schedule_guardian_deliveries d WHERE d.timetable_id=v.id
           AND d.link_id=l.id AND d.outcome='delivered') THEN 'already_delivered'
         ELSE 'eligible' END AS reason
    FROM schedule_notice_batches b JOIN outbox event ON event.id=b.source_event_id
    JOIN timetable_versions v ON v.id=b.timetable_id
    JOIN timetable_notices n ON n.timetable_id=v.id AND n.source=b.kind
      AND (event.payload->'affected_student_ids') ? n.student_id::text
    LEFT JOIN schedule_guardian_links l ON l.student_id=n.student_id
    LEFT JOIN users u ON u.id=l.guardian_id
    ${ageLookup} ${latestDecision}
    WHERE b.source_event_id=$1 ORDER BY n.student_id,l.id`,[batch.source_event_id,campusToday()])).rows;
}

export function prepareScheduleNotice({ job,run }) {
  return run(db=>db.query(`INSERT INTO schedule_notice_batches
    (organization_id,source_event_id,timetable_id,kind,teacher_ids)
    SELECT o.organization_id,o.id,v.id,CASE o.event_type WHEN 'timetable_published' THEN 'publication' ELSE 'enrollment' END,
      ARRAY(SELECT jsonb_array_elements_text(coalesce(o.payload->'affected_teacher_ids','[]'::jsonb))::uuid)
    FROM outbox o JOIN timetable_versions v ON v.id=o.object_id AND v.id::text=o.payload->>'version_id'
    WHERE o.id=$1 AND o.event_type IN ('timetable_published','timetable_notice_ready') AND v.status='published'
    ON CONFLICT DO NOTHING`,[job.event_id]));
}

export function deliverScheduleNotice({ job,run }) {
  return run(async db=>{
    await lockAcademics(db,job.organization_id);
    const batch = await one(db,`SELECT ${batchColumns},p.recipients,p.template_version
      FROM ${batchTables} JOIN schedule_notice_sends s ON s.source_event_id=b.source_event_id
      JOIN schedule_notice_previews p ON p.id=s.preview_id WHERE s.delivery_event_id=$1`,[job.event_id]);
    if (!batch) return;
    const currentAudience = new Map((batch.status==='published' ? await audience(db,batch) : [])
      .map(row=>[row.link_id,row]));
    const records = batch.recipients.map(recipient=>{
      const now = currentAudience.get(recipient.link_id);
      const outcome = batch.status!=='published' || now?.reason==='inactive_enrollment' ? 'skipped_schedule' :
        now?.reason==='eligible' && now.consent_id===recipient.consent_id ? 'delivered' : 'skipped_consent';
      return { link_id:recipient.link_id,consent_id:recipient.consent_id,outcome };
    });
    const result = await db.query(`INSERT INTO schedule_guardian_deliveries
      (organization_id,source_event_id,timetable_id,link_id,consent_id,outcome,template_version)
      SELECT $1,$2,$3,x.link_id,x.consent_id,x.outcome,$4
      FROM jsonb_to_recordset($5) x(link_id uuid,consent_id bigint,outcome text)
      ON CONFLICT DO NOTHING RETURNING outcome`,
    [job.organization_id,batch.source_event_id,batch.timetable_id,batch.template_version,JSON.stringify(records)]);
    if (result.rowCount) await audit(db,{ organizationId:job.organization_id,actorId:job.updated_by,requestId:job.request_id },
      'schedule_notice.processed','schedule_notice',batch.source_event_id,{
        changes:{ delivered:result.rows.filter(r=>r.outcome==='delivered').length,total:result.rowCount }
      });
  });
}

async function studentLinks(db,actorId) {
  return (await db.query(`SELECT l.id,u.name AS guardian,coalesce(${adult},false) AS adult,
    coalesce(${eligible},false) AS granted,(l.verified_at IS NOT NULL AND l.suspended_at IS NULL
      AND u.status='active' AND ${guardianRole('l.guardian_id')}) AS verified
    FROM schedule_guardian_links l JOIN students st ON st.id=l.student_id JOIN users u ON u.id=l.guardian_id
    ${ageLookup} ${latestDecision}
    WHERE st.user_id=$1 AND EXISTS (SELECT FROM student_campus_records cr WHERE cr.student_id=st.id
      AND cr.left_on IS NULL AND cr.anonymized_at IS NULL) ORDER BY u.name,l.id`,[actorId,campusToday()])).rows;
}

export function scheduleNoticeRoutes(api,secure) {
  api.get('/notices/schedule',secure(async (db,ctx,req)=>{
    const scopes = requirePermissionScopes(ctx,draftCapability,'schedule_notice');
    const { limit=25,cursor } = parse(page,req.query);
    const rows = (await db.query(`SELECT ${batchColumns},j.status AS delivery_status,
      (SELECT count(*)::int FROM schedule_guardian_deliveries d
        WHERE d.source_event_id=b.source_event_id AND d.outcome='delivered') AS delivered,
      (SELECT count(*)::int FROM schedule_guardian_deliveries d
        WHERE d.source_event_id=b.source_event_id AND d.outcome<>'delivered') AS skipped
      FROM ${batchTables} LEFT JOIN schedule_notice_sends s ON s.source_event_id=b.source_event_id
      LEFT JOIN jobs j ON j.event_id=s.delivery_event_id
      WHERE v.status='published' AND ${scopeSQL('v',1)} AND ($2::uuid IS NULL OR b.source_event_id<$2)
      ORDER BY b.source_event_id DESC LIMIT $3`,[scopes,cursor ?? null,limit+1])).rows;
    // Student and teacher event identities stay inside the timetable scope.
    return paginate(rows.map(({ source_event_id,kind,number,term,created_at,delivery_status,delivered,skipped })=>
      ({ id:source_event_id,kind,number,term,created_at,delivery_status,delivered,skipped })),limit);
  }));

  api.post('/notices/preview',secure(async (db,ctx,req)=>{
    const { source_event_id } = parse(z.strictObject({ source_event_id:uuid }),req.body);
    await lockAcademics(db,ctx.organizationId);
    const batch = await batchFor(db,ctx,source_event_id);
    current(batch);
    if (await one(db,'SELECT preview_id FROM schedule_notice_sends WHERE source_event_id=$1',[source_event_id])) {
      throw new Problem(409,'NOTICE_ALREADY_QUEUED','This notice has already been queued.');
    }
    const rows = await audience(db,batch);
    const recipients = rows.filter(row=>row.reason==='eligible').map(({ link_id,consent_id })=>({ link_id,consent_id }));
    const counts = Object.fromEntries(Object.entries(Object.groupBy(rows,r=>r.reason)).map(([key,value])=>[key,value.length]));
    const preview = await one(db,`INSERT INTO schedule_notice_previews
      (organization_id,source_event_id,created_by,template_version,recipients) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [ctx.organizationId,source_event_id,ctx.actorId,templateVersion,JSON.stringify(recipients)]);
    await audit(db,ctx,'schedule_notice.previewed','schedule_notice',source_event_id,{ changes:{ counts } });
    return { id:preview.id,counts,message:textFor(batch),channel:'portal',version:batch.number };
  }));

  api.post('/notices/send',secure(async (db,ctx,req)=>{
    const { source_event_id,preview_id } = parse(z.strictObject({ source_event_id:uuid,preview_id:uuid }),req.body);
    await lockAcademics(db,ctx.organizationId);
    const batch = await batchFor(db,ctx,source_event_id);
    current(batch);
    const prior = await one(db,'SELECT preview_id FROM schedule_notice_sends WHERE source_event_id=$1',[source_event_id]);
    if (prior?.preview_id===preview_id) return { http:202,body:{ status:'queued' } };
    if (prior) throw new Problem(409,'NOTICE_ALREADY_QUEUED','This notice has already been queued.');
    const preview = await one(db,`SELECT id,jsonb_array_length(recipients) AS count
      FROM schedule_notice_previews WHERE id=$1 AND source_event_id=$2 AND created_by=$3
      AND created_at>clock_timestamp()-interval '30 minutes' AND template_version=$4`,
    [preview_id,source_event_id,ctx.actorId,templateVersion]);
    if (!preview) throw new Problem(409,'PREVIEW_REQUIRED','Preview the current audience before sending.');
    if (!preview.count) throw new Problem(422,'NO_ELIGIBLE_GUARDIANS','There are no eligible guardians for this notice.');
    if (preview.count>100) requirePermission(ctx,'schedule_notices.approve_large',{ type:'schedule_notice',id:source_event_id,scope:batch });
    const event = await publish(db,ctx,{ ...batch,office:'timetable' },'schedule_notice_delivery',source_event_id,
      'schedule_notice_delivery:'+source_event_id,{ dispatch:true });
    await db.query(`INSERT INTO schedule_notice_sends (organization_id,source_event_id,preview_id,delivery_event_id)
      VALUES ($1,$2,$3,$4)`,[ctx.organizationId,source_event_id,preview_id,event.event_id]);
    await audit(db,ctx,'schedule_notice.queued','schedule_notice',source_event_id,{ changes:{ count:preview.count } });
    return { http:202,body:{ status:'queued' } };
  }));

  api.get('/notices/schedule/mine',secure(async (db,ctx)=>{
    const student = ctx.grants.some(g=>g.role==='student');
    const teacher = ctx.grants.some(g=>g.role==='teacher');
    if (!student && !teacher) throw forbidden('schedule_notice');
    const rows = (await db.query(`SELECT v.id AS timetable_id,v.number,t.name AS term,n.source AS kind,n.created_at
      FROM timetable_notices n JOIN students st ON st.id=n.student_id
      JOIN timetable_versions v ON v.id=n.timetable_id JOIN academic_terms t ON t.id=v.term_id
      WHERE $2 AND st.user_id=$1 AND v.status='published' AND ${activeEnrollment}
      UNION ALL
      SELECT v.id,v.number,t.name,b.kind,o.created_at FROM ${batchTables}
      WHERE $3 AND v.status='published' AND b.teacher_ids @> ARRAY[$1::uuid]
        AND EXISTS (SELECT FROM role_grants g WHERE g.user_id=$1 AND g.role='teacher'
          AND (g.ends_at IS NULL OR g.ends_at>clock_timestamp())
          AND (g.campus_id IS NULL OR g.campus_id=v.campus_id)
          AND (g.department_id IS NULL OR g.department_id=v.department_id))
      ORDER BY created_at DESC LIMIT 25`,[ctx.actorId,student,teacher])).rows;
    return { items:rows.map(row=>({ ...row,message:textFor(row) })) };
  }));

  api.get('/notices/guardian',secure(async (db,ctx)=>{
    if (!ctx.grants.some(g=>g.role==='guardian')) throw forbidden('guardian_notices');
    const rows = (await db.query(`SELECT v.id AS timetable_id,v.number,v.term_id,v.published_view,v.meetings,
      t.name AS term,b.kind,n.student_id,u.name AS student,d.recorded_at,d.template_version
      FROM schedule_guardian_deliveries d JOIN schedule_guardian_links l ON l.id=d.link_id
      JOIN schedule_notice_batches b ON b.source_event_id=d.source_event_id JOIN timetable_versions v ON v.id=d.timetable_id
      JOIN academic_terms t ON t.id=v.term_id JOIN timetable_notices n ON n.timetable_id=v.id AND n.student_id=l.student_id
      JOIN students st ON st.id=n.student_id JOIN users u ON u.id=st.user_id
      ${ageLookup} ${latestDecision}
      WHERE l.guardian_id=$1 AND l.verified_at IS NOT NULL AND l.suspended_at IS NULL AND ${eligible}
        AND d.outcome='delivered' AND d.consent_id=consent.id AND v.status='published' AND ${activeEnrollment}
      ORDER BY d.recorded_at DESC,d.link_id LIMIT 25`,[ctx.actorId,campusToday()])).rows;
    const items = [];
    for (const row of rows) {
      const rights = (await db.query(`SELECT e.section_id,m.group_id FROM section_enrollments e
        JOIN sections s ON s.id=e.section_id JOIN student_campus_records cr ON cr.student_id=e.student_id
          AND cr.campus_id=s.campus_id AND cr.department_id=s.department_id AND cr.left_on IS NULL AND cr.anonymized_at IS NULL
        LEFT JOIN academic_group_members m ON m.term_id=$1 AND m.section_id=e.section_id AND m.student_id=e.student_id
        WHERE e.student_id=$2`,[row.term_id,row.student_id])).rows;
      const meetings = row.published_view?.meetings ?? displayMeetings(
        await loadAcademicInput(db,await academicTerm(db,row.term_id)),row.meetings);
      items.push({ timetable_id:row.timetable_id,number:row.number,student:row.student,term:row.term,recorded_at:row.recorded_at,
        message:textFor(row,row.template_version),meetings:meetings.filter(m=>rights.some(r=>
          r.section_id===m.section_id && (!m.group_id || r.group_id===m.group_id)))
          .map(({ id,course,section,group,teacher,room,weekday,start_minute,end_minute })=>
            ({ id,course,section,group,teacher,room,weekday,start_minute,end_minute })) });
    }
    return { items };
  }));

  api.get('/notices/sharing',secure(async (db,ctx)=>{
    if (!ctx.grants.some(g=>g.role==='student')) throw forbidden('schedule_sharing');
    return { items:await studentLinks(db,ctx.actorId),privacy_version:privacyVersion };
  }));

  api.put('/notices/sharing/:id',secure(async (db,ctx,req)=>{
    if (!ctx.grants.some(g=>g.role==='student')) throw forbidden('schedule_sharing');
    const id = parse(uuid,req.params.id);
    const { granted,privacy_version } = parse(z.strictObject({ granted:z.boolean(),privacy_version:z.literal(privacyVersion) }),req.body);
    await lockAcademics(db,ctx.organizationId);
    const link = (await studentLinks(db,ctx.actorId)).find(row=>row.id===id);
    if (!link) throw missing('guardian_link',id);
    if (granted && (!link.verified || !link.adult)) {
      throw new Problem(422,'SHARING_UNAVAILABLE','Portal sharing requires a verified guardian link and confirmed adult consent.');
    }
    if (link.granted!==granted) {
      await db.query(`INSERT INTO schedule_guardian_consents (organization_id,link_id,granted,privacy_version,actor_id)
        VALUES ($1,$2,$3,$4,$5)`,[ctx.organizationId,id,granted,privacy_version,ctx.actorId]);
      await audit(db,ctx,'schedule_guardian.consent','guardian_link',id,{ changes:{ granted,privacy_version } });
    }
    return { granted };
  }));

  api.put('/notices/guardian-links',secure(async (db,ctx,req)=>{
    requirePermission(ctx,linkCapability,{ type:'guardian_link' });
    const { student_no,guardian_email,action,reason:verificationReason } = parse(z.strictObject({
      student_no:z.string().trim().min(1).max(100),guardian_email:z.string().trim().pipe(email),
      action:z.enum(['verify','suspend']),reason }),req.body);
    await lockAcademics(db,ctx.organizationId);
    const student = await one(db,`SELECT st.id,st.user_id FROM students st WHERE st.student_no=$1
      AND ($2='suspend' OR EXISTS (SELECT FROM student_campus_records r WHERE r.student_id=st.id
        AND r.left_on IS NULL AND r.anonymized_at IS NULL))`,[student_no,action]);
    const guardian = student && await one(db,`SELECT u.id FROM users u WHERE u.email=$1
      AND ($2='suspend' OR u.status='active' AND ${guardianRole('u.id')})`,[guardian_email,action]);
    if (!guardian || guardian.id===student.user_id) throw missing('guardian_link');
    const link = action==='verify' ? await one(db,`INSERT INTO schedule_guardian_links AS l
      (organization_id,student_id,guardian_id,verified_at,verified_by) VALUES ($1,$2,$3,clock_timestamp(),$4)
      ON CONFLICT (organization_id,student_id,guardian_id) DO UPDATE
      SET verified_at=excluded.verified_at,verified_by=excluded.verified_by,suspended_at=NULL
      WHERE l.verified_at IS NULL OR l.suspended_at IS NOT NULL RETURNING id`,[ctx.organizationId,student.id,guardian.id,ctx.actorId])
      : await one(db,`UPDATE schedule_guardian_links SET suspended_at=clock_timestamp()
        WHERE student_id=$1 AND guardian_id=$2 AND suspended_at IS NULL RETURNING id`,[student.id,guardian.id]);
    if (link) await audit(db,ctx,'schedule_guardian.'+action,'guardian_link',link.id,{ changes:{ reason:verificationReason } });
    return { action,id:link?.id ?? null };
  }));
}
