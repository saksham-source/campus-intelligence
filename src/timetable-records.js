import { isDeepStrictEqual } from 'node:util';
import { reconcileBookingRisks } from './campus-calendar.js';
import { audit } from './audit.js';
import { one } from './db.js';
import { missing, Problem } from './errors.js';
import { publish } from './jobs.js';
import { academicTerm, campusToday, hours, loadAcademicInput, lockAcademics, workloadTotals } from './academic-load.js';
import { checkTimetable, occupiedTimes, splitAssignments } from './timetable-checker.js';
import { compareMeetings, solveTimetable } from './timetable-solver.js';

export async function timetableRow(db,id) {
  const row = await one(db,'SELECT * FROM timetable_versions WHERE id=$1',[id]);
  if (!row) throw missing('timetable',id);
  return row;
}

export const currentPublication = (db,termId,departmentId) => one(db,`SELECT * FROM timetable_versions
  WHERE term_id=$1 AND department_id=$2 AND status='published'`,[termId,departmentId]);

export async function insertDraft(db,scope,term,meetings,{ unplaced=[],baseId=null,jobId=null }={}) {
  return one(db,`INSERT INTO timetable_versions
    (organization_id,campus_id,department_id,term_id,number,status,meetings,unplaced,base_id,source_job)
    SELECT $1,$2,$3,$4,coalesce(max(number),0)+1,'draft',$5,$6,$7,$8 FROM timetable_versions
    WHERE term_id=$4 AND department_id=$3 RETURNING *`,[term.organization_id,term.campus_id,scope.department_id,
    term.id,JSON.stringify(meetings),JSON.stringify(unplaced),baseId,jobId]);
}

export function publicVersion(row) {
  const { id,term_id,department_id,number,version,status,base_id,published_at } = row;
  return { id,term_id,department_id,number,version,status,base_id,published_at };
}

export function displayMeetings(input,meetings) {
  const offerings = new Map(input.offerings.map(o=>[o.id,o]));
  const teachers = new Map(input.teachers.map(t=>[t.teacher_id,t.name]));
  const rooms = new Map(input.rooms.map(r=>[r.id,r.name]));
  return meetings.map(m=>{
    const o = offerings.get(m.offering_id);
    return { ...m,course:o?.course ?? 'Unknown course',section:o?.section ?? 'Unknown section',section_id:o?.section_id,
      group:o?.group_name,group_id:o?.group_id,students:o?.size,teacher:teachers.get(m.teacher_id) ?? 'Unknown teacher',
      room:rooms.get(m.room_id) ?? 'Unavailable room' };
  });
}

export function versionDetail(input,row,base) {
  const meetings = row.published_view?.meetings ?? displayMeetings(input,row.meetings);
  const before = base?.published_view?.meetings ?? displayMeetings(input,base?.meetings ?? []);
  const diff = compareMeetings(before,meetings);
  const beforeLoads = workloadTotals(input,{ departmentId:row.department_id,meetings:base?.meetings ?? [],
    assignments:splitAssignments(input,base?.meetings ?? []) });
  const afterLoads = workloadTotals(input,{ departmentId:row.department_id,meetings:row.meetings,
    assignments:splitAssignments(input,row.meetings) });
  const affected = new Set(diff.flatMap(d=>[d.before?.teacher_id,d.after?.teacher_id]).filter(Boolean));
  const teacher_loads = [...afterLoads.values()].filter(t=>affected.has(t.teacher_id)).map(t=>({
    name:t.name,teacher_id:t.teacher_id,before_hours:hours(beforeLoads.get(t.teacher_id)?.total ?? 0),
    after_hours:hours(t.total),limit_hours:hours(t.limit),overload:t.overload
  }));
  return { ...publicVersion(row),meetings,unplaced:displayMeetings(input,row.unplaced),slots:row.published_view?.slots ?? input.slots,
    comparison:{ base_number:base?.number ?? null,changed:diff.filter(d=>d.after).length,removed:diff.filter(d=>!d.after).length,
      total:meetings.length,diff,teacher_loads } };
}

export async function storeFindings(db,row,findings,{ sectionId,offeringIds }={}) {
  const old = (await db.query('SELECT finding_id,finding FROM timetable_findings WHERE timetable_id=$1 AND resolved_at IS NULL',[row.id])).rows;
  const incoming = new Set(findings.map(f=>f.id));
  const selectedMeetings = offeringIds && new Set(row.meetings.filter(m=>offeringIds.has(m.offering_id)).map(m=>m.id));
  const stale = old.filter(f=>!incoming.has(f.finding_id) && (!sectionId || f.finding.section_id===sectionId ||
    offeringIds?.has(f.finding.resource_id) || f.finding.meeting_ids.some(id=>selectedMeetings?.has(id))));
  if (stale.length) await db.query(`UPDATE timetable_findings SET resolved_at=clock_timestamp()
    WHERE timetable_id=$1 AND finding_id=ANY($2::text[])`,[row.id,stale.map(f=>f.finding_id)]);
  if (findings.length) {
    await db.query(`INSERT INTO timetable_findings (organization_id,timetable_id,finding_id,finding)
      SELECT $1,$2,f->>'id',f FROM jsonb_array_elements($3::jsonb) AS f
      ON CONFLICT (organization_id,timetable_id,finding_id) DO UPDATE SET finding=excluded.finding,resolved_at=NULL`,
    [row.organization_id,row.id,JSON.stringify(findings.map(f=>sectionId ? { ...f,section_id:sectionId } : f))]);
  }
}

export function failure(fields) {
  return new Problem(422,'TIMETABLE_CONFLICT','Resolve the timetable findings before continuing.',{ fields });
}

export async function publishVersion(db,ctx,row,input,previous) {
  const findings = checkTimetable(input,row.meetings,{ departmentId:row.department_id,complete:true });
  if (findings.length || row.unplaced.length || !row.meetings.length) {
    throw failure({ conflicts:findings,unplaced:row.unplaced.length });
  }
  if (previous && row.base_id!==previous.id) throw new Problem(409,'PUBLICATION_CHANGED','Compare with the latest publication first.');
  const locked = previous?.meetings.filter(m=>m.locked) ?? [];
  const lockedAfter = row.meetings.filter(m=>m.locked && locked.some(p=>p.id===m.id));
  if (compareMeetings(locked,lockedAfter).length) {
    throw new Problem(422,'LOCKED_MEETING','Published locks must keep their original placements.');
  }
  const offerings = new Map(input.offerings.map(o=>[o.id,o]));
  const groupBySection = Map.groupBy(input.groups,g=>g.section_id);
  const occupancy = [];
  for (const m of row.meetings) {
    const o = offerings.get(m.offering_id);
    const resources = [['teacher',m.teacher_id],['room',m.room_id]];
    if (o.group_id) resources.push(['group',o.group_id]);
    else resources.push(['section',o.section_id],...(groupBySection.get(o.section_id) ?? []).map(g=>['group',g.id]));
    for (const s of occupiedTimes(input.slots,m)) {
      for (const [resource_kind,resource_id] of resources) occupancy.push({
        weekday:s.weekday,start_minute:s.start_minute,resource_kind,resource_id
      });
    }
  }
  await db.query(`INSERT INTO timetable_occupied_slots
    (organization_id,timetable_id,weekday,start_minute,resource_kind,resource_id)
    SELECT $1,$2,x.weekday,x.start_minute,x.resource_kind,x.resource_id
    FROM jsonb_to_recordset($3::jsonb) AS x(weekday int,start_minute int,resource_kind text,resource_id uuid)`,
  [ctx.organizationId,row.id,JSON.stringify(occupancy)]);
  if (previous) await db.query("UPDATE timetable_versions SET status='superseded',version=version+1 WHERE id=$1",[previous.id]);
  await reconcileBookingRisks(db,ctx,row,input.term);
  const snapshot = { meetings:displayMeetings(input,row.meetings),slots:input.slots };
  const saved = await one(db,`UPDATE timetable_versions SET status='published',version=version+1,
    published_at=clock_timestamp(),published_view=$2 WHERE id=$1 RETURNING *`,[row.id,snapshot]);
  const diff = compareMeetings(previous?.meetings ?? [],row.meetings);
  const meetings = diff.flatMap(d=>[d.before,d.after].filter(Boolean));
  const affectedTeachers = [...new Set(meetings.map(m=>m.teacher_id))];
  const affectedSections = new Set();
  const affectedGroups = new Set();
  for (const m of meetings) {
    const o = offerings.get(m.offering_id);
    if (o?.group_id) affectedGroups.add(o.group_id);
    else if (o) affectedSections.add(o.section_id);
  }
  const affectedStudents = [...new Set(input.roster.filter(r=>affectedSections.has(r.section_id) || affectedGroups.has(r.group_id)).map(r=>r.student_id))];
  await db.query(`INSERT INTO timetable_notices (organization_id,timetable_id,student_id,source)
    SELECT $1,$2,id,'publication' FROM unnest($3::uuid[]) AS id ON CONFLICT DO NOTHING`,
  [ctx.organizationId,row.id,affectedStudents]);
  await publish(db,ctx,{ ...row,office:'timetable' },'timetable_published',row.id,'timetable_published:'+row.id,{
    payload:{ version_id:row.id,affected_student_ids:affectedStudents,affected_teacher_ids:affectedTeachers } });
  await audit(db,ctx,'timetable.published','timetable',row.id,{ changes:{ number:row.number,
    affected_students:affectedStudents.length,affected_teachers:affectedTeachers.length } });
  return { ...publicVersion(saved),affected_students:affectedStudents.length,affected_teachers:affectedTeachers.length };
}

export async function solveTimetableAdapter({ job,run }) {
  const task = await run(async db=>{
    const task = await one(db,`UPDATE timetable_runs SET status=CASE WHEN status='stopping' THEN 'stopped' ELSE 'running' END
      WHERE id=$1 AND status IN ('queued','running','stopping') RETURNING *`,[job.object_id]);
    return task?.status==='running' ? task : null;
  });
  if (!task) return;
  const checkpoint = (placed,total) => run(async db=>{
    const row = await one(db,`UPDATE timetable_runs SET progress=least($3,greatest(progress,$2)),total=$3
      WHERE id=$1 RETURNING status`,[task.id,placed,total]);
    return row?.status!=='running';
  });
  const comparison = [];
  const variants = task.options.variants ?? [];
  const deadline = performance.now()+55000;
  const maximum = task.options.compare ? 27500 : 55000/(variants.length+1);
  let result = await solveTimetable(task.input,task.options,{ checkpoint,timeoutMs:maximum });
  const metric = (name,run)=>({ engine:name,hard_conflicts:run.hard.length,unplaced:run.unplaced.length,
    penalty:run.penalty,changed_meetings:run.changed_meetings,runtime_ms:run.runtime_ms,bounded:run.bounded });
  if (task.options.compare) {
    comparison.push(metric(task.options.engine,result));
    if (!result.stopped && performance.now()<deadline) {
      const second = task.options.engine==='starter' ? 'preference' : 'starter';
      const other = await solveTimetable(task.input,{ ...task.options,engine:second },
        { checkpoint,timeoutMs:Math.min(maximum,deadline-performance.now()) });
      comparison.push(metric(second,other));
      result.stopped ||= other.stopped;
    }
  }
  const rank = run=>[run.hard.length>0 ? 1 : 0,run.unplaced.length,run.changes,run.penalty];
  for (const [index,variant] of variants.entries()) {
    if (result.stopped || performance.now()>=deadline) break;
    if (!result.hard.length && !result.unplaced.length && variant.splitCount>result.changes) continue;
    const candidate = await solveTimetable(task.input,{ ...task.options,...variant },
      { checkpoint,timeoutMs:(deadline-performance.now())/(variants.length-index) });
    const previous = rank(result);
    const next = rank(candidate);
    const difference = next.findIndex((value,i)=>value!==previous[i]);
    if (difference>=0 && next[difference]<previous[difference]) result = candidate;
    result.stopped ||= candidate.stopped;
    result.bounded ||= candidate.bounded;
  }
  await run(async db=>{
    await lockAcademics(db,task.organization_id);
    const current = await one(db,'SELECT status FROM timetable_runs WHERE id=$1 FOR UPDATE',[task.id]);
    if (!['running','stopping'].includes(current?.status)) return;
    const original = await timetableRow(db,task.timetable_id);
    const term = await academicTerm(db,original.term_id);
    const live = await loadAcademicInput(db,term);
    const stale = original.version!==task.options.sourceVersion || !isDeepStrictEqual(live,task.input);
    const findings = stale ? checkTimetable(live,result.meetings,{
      departmentId:original.department_id,complete:!result.unplaced.length
    }) : result.hard;
    const incomplete = result.unplaced.length>0 || findings.length>0;
    const stopped = result.stopped || current.status==='stopping';
    const saved = !task.options.compare && (result.meetings.length || result.unplaced.length)
      ? await insertDraft(db,original,term,result.meetings,{ unplaced:result.unplaced,
        baseId:Object.hasOwn(task.options,'publicationBase') ? task.options.publicationBase :
          (original.status==='published' ? original.id : original.base_id),jobId:task.id }) : null;
    if (saved) await storeFindings(db,saved,findings);
    await db.query(`UPDATE timetable_runs SET status=$2,progress=$3,result=$4,total=$5 WHERE id=$1`,
    [task.id,stopped?'stopped':incomplete?'partial':'complete',result.meetings.length,
      { timetable_id:saved?.id ?? null,hard_conflicts:findings.length,unplaced:result.unplaced.length,
        penalty:result.penalty,changed_meetings:result.changed_meetings,runtime_ms:result.runtime_ms,bounded:result.bounded,
        stale_inputs:stale,comparison,
        unplaced_items:displayMeetings(task.input,result.unplaced).map(({ id,course,section,group })=>({ id,course,section,group })) },
    result.meetings.length+result.unplaced.length]);
  });
}

export async function recheckResource(db,key,id) {
  const versions = (await db.query(`SELECT v.* FROM timetable_versions v JOIN academic_terms t ON t.id=v.term_id
    WHERE v.status IN ('published','draft','submitted','approved') AND t.ends_on >= $1
      AND v.meetings @> $2::jsonb ORDER BY v.term_id,v.department_id,v.number`,
  [campusToday(),JSON.stringify([{ [key]:id }])])).rows;
  for (const [termId,rows] of Map.groupBy(versions,row=>row.term_id)) {
    const input = await loadAcademicInput(db,await academicTerm(db,termId));
    for (const row of rows) {
      const findings = checkTimetable(input,row.meetings,{ departmentId:row.department_id });
      await storeFindings(db,row,findings);
    }
  }
}

export async function consumeAllocation({ job,run }) {
  await run(async db=>{
    await lockAcademics(db,job.organization_id);
    const event = await one(db,'SELECT payload FROM outbox WHERE id=$1',[job.event_id]);
    if (!event?.payload?.term_id) return;
    const term = await academicTerm(db,event.payload.term_id);
    const input = await loadAcademicInput(db,term);
    const scope = await one(db,'SELECT department_id FROM academic_offerings WHERE id=$1',[event.payload.offering_id]);
    if (!scope) return;
    const latest = await one(db,`SELECT * FROM timetable_versions WHERE term_id=$1 AND department_id=$2 AND status='draft'
      ORDER BY number DESC LIMIT 1`,[term.id,scope.department_id]);
    if (latest) await storeFindings(db,latest,checkTimetable(input,latest.meetings,{ departmentId:scope.department_id }));
  });
}

export async function publicationsForSection(db,section) {
  return (await db.query(`SELECT v.* FROM timetable_versions v JOIN academic_terms t ON t.id=v.term_id
    WHERE v.status='published' AND v.department_id=$1 AND v.campus_id=$2 AND t.ends_on >= $4
      AND EXISTS (SELECT FROM academic_offerings o WHERE o.term_id=t.id AND o.section_id=$3)
    ORDER BY t.starts_on,v.id`,[section.department_id,section.campus_id,section.id,campusToday()])).rows;
}

// The caller holds the academic lock while changing the roster and recording the findings.
export async function recheckRoster(db,section,publication) {
  const term = await one(db,'UPDATE academic_terms SET input_revision=input_revision+1 WHERE id=$1 RETURNING *',[publication.term_id]);
  const input = await loadAcademicInput(db,term);
  const offeringIds = new Set(input.offerings.filter(o=>o.term_id===term.id && o.section_id===section.id).map(o=>o.id));
  const options = { departmentId:section.department_id,sectionId:section.id,complete:true };
  const findings = checkTimetable(input,publication.meetings,options);
  const scope = { sectionId:section.id,offeringIds };
  await storeFindings(db,publication,findings,scope);
  const draft = await one(db,`SELECT * FROM timetable_versions
    WHERE base_id=$1 AND status='draft' ORDER BY number DESC LIMIT 1`,[publication.id]);
  if (findings.length || draft) {
    const row = draft ?? await insertDraft(db,section,term,publication.meetings,{ baseId:publication.id });
    await storeFindings(db,row,checkTimetable(input,row.meetings,options),scope);
  }
  return { findings,offeringIds,input };
}

export async function consumeEnrollment({ job,run }) {
  await run(async db=>{
    const event = await one(db,`SELECT payload,actor_id,request_id,object_id,organization_id FROM outbox
      WHERE id=$1 AND event_type='student_enrolled'`,[job.event_id]);
    const { section_id,student_id } = event?.payload ?? {};
    if (!section_id || !student_id) return;
    await lockAcademics(db,event.organization_id);
    const section = await one(db,`SELECT s.* FROM sections s JOIN section_enrollments e ON e.section_id=s.id
      JOIN student_campus_records cr ON cr.student_id=e.student_id AND cr.campus_id=s.campus_id
        AND cr.department_id=s.department_id AND cr.left_on IS NULL AND cr.anonymized_at IS NULL
      WHERE s.id=$1 AND e.student_id=$2 AND e.application_id=$3`,[section_id,student_id,event.object_id]);
    if (!section) return;
    const scope = { ...section,office:'timetable' };
    const ctx = { organizationId:section.organization_id,actorId:event.actor_id,requestId:event.request_id };
    const inserted = await one(db,`INSERT INTO timetable_enrollment_receipts (organization_id,source_event_id) VALUES ($1,$2)
      ON CONFLICT DO NOTHING RETURNING source_event_id`,[section.organization_id,job.event_id]);
    if (!inserted) return;
    const conflicts = [];
    let clear = false;
    for (const publication of await publicationsForSection(db,section)) {
      await db.query(`INSERT INTO academic_group_members (organization_id,term_id,section_id,group_id,student_id)
        SELECT $1,$2,$3,g.id,$4 FROM academic_groups g
        LEFT JOIN academic_group_members m ON m.group_id=g.id AND EXISTS (
          SELECT FROM academic_roster r WHERE r.section_id=m.section_id AND r.student_id=m.student_id)
        WHERE g.term_id=$2 AND g.section_id=$3
        GROUP BY g.id,g.name ORDER BY count(m.student_id),g.name DESC,g.id LIMIT 1
        ON CONFLICT DO NOTHING`,[section.organization_id,publication.term_id,section_id,student_id]);
      const { findings,offeringIds,input } = await recheckRoster(db,section,publication);
      conflicts.push(...findings);
      const member = input.roster.find(r=>r.section_id===section_id && r.student_id===student_id);
      const visible = member && new Set(input.offerings.filter(o=>offeringIds.has(o.id) &&
        (!o.group_id || o.group_id===member.group_id)).map(o=>o.id));
      if (findings.length || !visible || !publication.meetings.some(m=>visible.has(m.offering_id))) continue;
      clear = true;
      const notice = await one(db,`INSERT INTO timetable_notices (organization_id,timetable_id,student_id,source)
        VALUES ($1,$2,$3,'enrollment') ON CONFLICT DO NOTHING RETURNING id`,[section.organization_id,publication.id,student_id]);
      if (notice) await publish(db,ctx,scope,'timetable_notice_ready',publication.id,'timetable_notice_ready:'+publication.id+':'+student_id,
        { payload:{ version_id:publication.id,affected_student_ids:[student_id],affected_teacher_ids:[] } });
    }
    if (conflicts.length || clear) await db.query(`INSERT INTO enrollment_timetable_findings
      (organization_id,application_id,outcome,finding,recorded_by) VALUES ($1,$2,$3,$4,$5)`,
    [section.organization_id,event.object_id,conflicts.length?'conflict':'clear',conflicts.length ?
      [...new Set(conflicts.map(f=>f.message))].join(' ').slice(0,500) :
      'The current publication fits the updated section roster.',event.actor_id]);
  });
}
