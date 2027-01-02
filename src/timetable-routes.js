import { z } from 'zod';
import PDFDocument from 'pdfkit';
import { audit } from './audit.js';
import { one } from './db.js';
import { missing, parse, Problem, reason, uuid, wantedVersion } from './errors.js';
import { allows, requireIndependentApprover, requirePermission, requirePermissionScopes, requireResourcePermission, scopeSQL } from './permissions.js';
import { publish } from './jobs.js';
import { academicTerm, addDays, campusToday, hours, loadAcademicInput, lockAcademics, weekday, workloadTotals } from './academic-load.js';
import { academicScope, academicWorkspaces } from './workload-routes.js';
import { checkTimetable, externalMeetings, splitAssignments, timeLabel } from './timetable-checker.js';
import { compareMeetings, generationMeetings, meetingOptions, preflight } from './timetable-solver.js';
import { currentPublication, displayMeetings, failure, insertDraft, publicVersion, publishVersion, storeFindings, timetableRow, versionDetail } from './timetable-records.js';

const workspace = z.strictObject({ term_id:uuid,department_id:uuid });
const meetingId = z.string().min(1).max(90).regex(/^[A-Za-z0-9_-]+$/);
const meetingPlace = {
  weekday:z.number().int().min(1).max(7),start_minute:z.number().int().min(0).max(1439),
  end_minute:z.number().int().min(1).max(1440),room_id:uuid,teacher_id:uuid
};
const orderedTimes = m=>m.end_minute>m.start_minute;
const meeting = z.strictObject({ id:meetingId,offering_id:uuid,locked:z.boolean().default(false),...meetingPlace }).refine(orderedTimes);
const repair = z.strictObject({ conflict_ids:z.array(z.string().min(1).max(450)).min(1).max(150)
  .refine(ids=>new Set(ids).size===ids.length),
  allow_split_groups:z.boolean().default(false),max_changes:z.number().int().min(1).max(300),
  teacher_constraints:z.record(uuid,uuid).optional(),use_suggested_cells:z.boolean().default(false),
  placement_constraints:z.record(uuid,z.strictObject({
    weekday:meetingPlace.weekday,start_minute:meetingPlace.start_minute,teacher_id:uuid,room_id:uuid
  })).optional() });
const engine = z.enum(['starter','preference']);
const generation = z.strictObject({ engine:engine.default('preference'),compare:z.boolean().default(false) });
const days = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];

async function selectedWorkspace(db,ctx,data,capability) {
  const term = await academicTerm(db,data.term_id);
  const scope = await academicScope(db,term,data.department_id);
  requireResourcePermission(ctx,capability,{ type:'timetable',id:term.id,scope });
  return { term,scope };
}

function sameVersion(req,row) {
  if (wantedVersion(req)!==row.version) throw new Problem(409,'VERSION_CHANGED','The timetable changed. Compare the current cells before saving.',{
    fields:{ version:row.version,cells:row.meetings }
  });
}

function draftOnly(row) {
  if (row.status!=='draft') throw new Problem(409,'DRAFT_REQUIRED','Create a new draft to make changes.');
}

async function editorRow(db,ctx,req,capability,scoped=true) {
  const id = parse(uuid,req.params.id);
  const row = await timetableRow(db,id);
  if (scoped) requireResourcePermission(ctx,capability,{ type:'timetable',id,scope:row });
  return row;
}

async function readVersion(db,ctx,row,compareTo) {
  requireResourcePermission(ctx,'timetable.check',{ type:'timetable',id:row.id,scope:row });
  const term = await academicTerm(db,row.term_id);
  const baseId = compareTo ?? row.base_id;
  const base = baseId===row.id ? row : baseId && await one(db, 'SELECT * FROM timetable_versions WHERE id=$1 AND term_id=$2 AND department_id=$3',
    [baseId,row.term_id,row.department_id]);
  if (compareTo && !base) throw missing('timetable',compareTo);
  const input = await loadAcademicInput(db,term);
  const findings = checkTimetable(input,row.meetings,{ departmentId:row.department_id });
  const run = await one(db,`SELECT id FROM timetable_runs WHERE timetable_id=$1
    AND status IN ('queued','running','stopping') ORDER BY id DESC LIMIT 1`,[row.id]);
  const source = row.source_job && await one(db,`SELECT options->'original' AS meetings FROM timetable_runs
    WHERE id=$1 AND options ? 'reviewBase'`,[row.source_job]);
  const repairDiff = source && compareMeetings(displayMeetings(input,source.meetings),displayMeetings(input,row.meetings));
  return { ...versionDetail(input,row,base),findings,
    starts_on:term.starts_on,ends_on:term.ends_on,
    active_run_id:run?.id ?? null,repair_diff:repairDiff ?? null,
    repair_suggestions:input.repairCells.filter(c=>input.offerings.some(o=>o.id===c.offering_id &&
      o.department_id===row.department_id && row.meetings.some(m=>m.offering_id===o.parent_id)))
      .map(c=>displayMeetings(input,[{ ...c,end_minute:c.start_minute+input.offerings.find(o=>o.id===c.offering_id).meeting_minutes }])[0]),
    can_edit:allows(ctx,'timetable.draft',row) && row.status==='draft',
    can_approve:row.status==='submitted' && allows(ctx,'timetable.approve',{ ...row,approver_id:ctx.actorId }),
    can_publish:allows(ctx,'timetable.publish',row) };
}

async function enqueueSolve(db,ctx,row,input,config) {
  if (await one(db,`SELECT id FROM timetable_runs WHERE timetable_id=$1 AND status IN ('queued','running','stopping')`,[row.id])) {
    throw new Problem(409,'SOLVER_RUNNING','A solver is already running for this version.');
  }
  const saved = await one(db,`INSERT INTO timetable_runs (organization_id,timetable_id,total,input,options)
    VALUES ($1,$2,$3,$4,$5) RETURNING id,status,total,progress`,[ctx.organizationId,row.id,config.fixed.length+config.desired.length,
    input,{ ...config,departmentId:row.department_id,sourceVersion:row.version,
      publicationBase:row.status==='published' ? row.id : row.base_id }]);
  const event = await publish(db,ctx,{ ...row,office:'timetable' },'timetable_solve',saved.id,'timetable_solve:'+saved.id,{ dispatch:true });
  await audit(db,ctx,'timetable.solve_queued','timetable',row.id,{ changes:{ engine:config.engine,total:saved.total } });
  return { http:202,body:{ ...saved,job_id:event.job_id } };
}

function blockersFor(input,row,desired,options) {
  const external = externalMeetings(input,row.department_id);
  return preflight(input,row.department_id,desired,external,options);
}

function rejectBlockers(blockers) {
  if (blockers.length) {
    const first = blockers[0];
    const message = first.code==='ROOM_HOURS'
      ? `${first.required_hours} ${first.room_kind==='lab' ? 'laboratory' : first.room_kind} hours needed and ${first.available_hours} available.`
      : 'The current rooms, teachers or slots cannot cover the timetable.';
    throw new Problem(422,'NOT_SOLVABLE',message,{ fields:{ ...first,blockers } });
  }
}

function repairPlans(input,row,findings,data) {
  const selectedIds = new Set(findings.flatMap(f=>f.meeting_ids));
  const targets = row.meetings.filter(m=>selectedIds.has(m.id) && !m.locked);
  if (!targets.length) throw new Problem(422,'NO_MOVABLE_MEETINGS','Selected findings have no unlocked meeting to repair.');
  const capacityIds = new Set(findings.filter(f=>f.code==='ROOM_CAPACITY').flatMap(f=>f.meeting_ids));
  const children = Map.groupBy(input.offerings.filter(o=>o.parent_id),o=>o.parent_id);
  const parents = data.allow_split_groups ? [...new Set(targets.filter(m=>capacityIds.has(m.id)).map(m=>m.offering_id))]
    .filter(id=>children.has(id) && !row.meetings.some(m=>m.offering_id===id && m.locked)) : [];
  // Preflight the unsplit plan and a bounded set of split combinations. Smallest plans go first.
  const options = [[]];
  for (const parent of parents) {
    options.push(...options.slice(0,Math.max(0,15-options.length)).map(ids=>[...ids,parent]));
    if (options.length>=15) break;
  }
  if (parents.length && !options.some(ids=>ids.length===parents.length)) options.push(parents);
  const occupiedIds = new Set([...row.meetings,...row.unplaced].map(m=>m.id));
  const variants = [];
  let firstBlockers;
  let budgetRequired = Infinity;
  for (const ids of options) {
    const split = new Set(ids);
    const keep = m=>m.locked || !selectedIds.has(m.id) && !split.has(m.offering_id);
    const fixed = row.meetings.filter(keep);
    const desired = [];
    const planIds = new Set(occupiedIds);
    let splitChanges = 0;
    for (const m of [...row.meetings.filter(m=>!keep(m)),...row.unplaced]) {
      if (!split.has(m.offering_id)) { desired.push(m); continue; }
      const groups = children.get(m.offering_id);
      const groupIds = new Set(groups.map(o=>o.group_id));
      const parent = input.offerings.find(o=>o.id===m.offering_id);
      if (input.roster.some(member=>member.section_id===parent.section_id && !groupIds.has(member.group_id))) {
        firstBlockers ??= [{ code:'UNGROUPED_STUDENTS',course:parent.course,options:['Assign every student to a lab group'] }];
        continue;
      }
      splitChanges += groups.length;
      groups.forEach((o,i)=>{
        let id = m.id;
        if (i) {
          let suffix = i+1;
          do { id = m.id.slice(0,76)+'-g'+suffix++; } while (planIds.has(id));
          planIds.add(id);
        }
        desired.push({ ...m,id,offering_id:o.id });
      });
    }
    if (ids.some(id=>!desired.some(m=>children.get(id).some(o=>o.id===m.offering_id)))) continue;
    if (splitChanges>data.max_changes) { budgetRequired=Math.min(budgetRequired,splitChanges); continue; }
    const placements = { ...data.placement_constraints };
    let suggested = 0;
    for (const hint of input.repairCells) {
      if (data.use_suggested_cells && desired.some(m=>m.offering_id===hint.offering_id)) {
        placements[hint.offering_id] ??= hint;
        suggested++;
      }
    }
    const constraints = data.teacher_constraints ?? {};
    const blockers = blockersFor(input,row,desired,{ fixed,placements,constraints,repair:true });
    if (blockers.length) { firstBlockers ??= blockers; continue; }
    variants.push({ fixed,desired,placements,constraints,splitCount:splitChanges,suggested });
  }
  const suggestedCount = Math.max(0,...variants.map(v=>v.suggested));
  if (data.use_suggested_cells && parents.length && !suggestedCount && Number.isFinite(budgetRequired)) {
    throw new Problem(422,'CHANGE_BUDGET','Increase the maximum changes to accommodate the suggested placements.',
      { fields:{ required:budgetRequired } });
  }
  if (!variants.length && Number.isFinite(budgetRequired)) {
    throw new Problem(422,'CHANGE_BUDGET','Increase the maximum changes to accommodate the split plan.',{ fields:{ required:budgetRequired } });
  }
  if (!variants.length) rejectBlockers(firstBlockers ?? [{ code:'NO_REPAIR_PLAN' }]);
  return variants.filter(v=>v.suggested===suggestedCount).sort((a,b)=>a.splitCount-b.splitCount);
}

export function timetableRoutes(api,secure) {
  api.get('/timetables/workspaces',secure(async (db,ctx)=>({ items:await academicWorkspaces(db,ctx,['timetable.check']) })));
  api.get('/timetables/review-queue',secure(async (db,ctx)=>{
    const scopes = requirePermissionScopes(ctx,'timetable.check','timetable');
    const { rows } = await db.query(`SELECT v.id,v.number,v.status,t.name AS term,d.name AS department,c.name AS campus
      FROM timetable_versions v JOIN academic_terms t ON t.id=v.term_id JOIN departments d ON d.id=v.department_id
      JOIN campuses c ON c.id=v.campus_id WHERE v.status IN ('submitted','approved') AND ${scopeSQL('v',1)}
      ORDER BY (v.status='submitted') DESC,t.starts_on DESC,v.number DESC,v.id LIMIT 50`,[scopes]);
    return { items:rows };
  }));
  api.get('/timetables',secure(async (db,ctx,req)=>{
    const { term,scope } = await selectedWorkspace(db,ctx,parse(workspace,req.query),'timetable.check');
    const rows = (await db.query(`SELECT id,term_id,department_id,number,version,status,base_id,published_at
      FROM timetable_versions WHERE term_id=$1 AND department_id=$2 ORDER BY number DESC LIMIT 100`,[term.id,scope.department_id])).rows;
    return { items:rows,term:{ id:term.id,name:term.name } };
  }));
  api.post('/timetables',secure(async (db,ctx,req)=>{
    const data = parse(workspace.extend({ candidate:z.array(meeting).min(1).max(1000).optional() }),req.body);
    await lockAcademics(db,ctx.organizationId);
    const { term,scope } = await selectedWorkspace(db,ctx,data,'timetable.draft');
    const current = await currentPublication(db,term.id,scope.department_id);
    const meetings = data.candidate ?? current?.meetings ?? [];
    const input = await loadAcademicInput(db,term);
    if (data.candidate && new Set(meetings.map(m=>m.id)).size!==meetings.length) {
      throw new Problem(422,'DUPLICATE_MEETING','Candidate meeting IDs must be unique.');
    }
    const findings = checkTimetable(input,meetings,{ departmentId:scope.department_id });
    if (data.candidate && findings.some(f=>f.code==='OFFERING_SCOPE')) {
      throw new Problem(422,'OFFERING_SCOPE','Use course offerings from this term and department.');
    }
    if (data.candidate && current) {
      const locked = current.meetings.filter(m=>m.locked);
      if (compareMeetings(locked,meetings.filter(m=>locked.some(l=>l.id===m.id))).length ||
        locked.some(l=>!meetings.find(m=>m.id===l.id)?.locked)) {
        throw new Problem(422,'LOCKED_MEETING','Keep locked meetings in their published cells.');
      }
    }
    const row = await insertDraft(db,scope,term,meetings,{ baseId:current?.id });
    await storeFindings(db,row,findings);
    await audit(db,ctx,'timetable.draft_created','timetable',row.id);
    return { http:201,body:publicVersion(row) };
  }));
  api.get('/timetables/mine',secure(async (db,ctx)=>personalTimetable(db,ctx)));
  api.get('/timetables/mine/export',secure(async (db,ctx,req)=>{
    const data = parse(z.strictObject({ format:z.enum(['pdf','ics']),version_id:uuid,section_id:uuid.optional() }),req.query);
    return exportSchedule(await personalTimetable(db,ctx,data),data);
  }));
  api.get('/timetables/runs/:id',secure(async (db,ctx,req)=>{
    const { task } = await runAccess(db,ctx,req,'timetable.check');
    return { id:task.id,status:task.status,progress:task.progress,total:task.total,result:task.result };
  }));
  api.post('/timetables/runs/:id/stop',secure(async (db,ctx,req)=>{
    const { task,row } = await runAccess(db,ctx,req,'timetable.draft');
    const stopped = await one(db,`UPDATE timetable_runs SET status=CASE status WHEN 'queued' THEN 'stopped'
      ELSE 'stopping' END WHERE id=$1 AND status IN ('queued','running') RETURNING id,status,progress,total`,[task.id]);
    if (stopped) await audit(db,ctx,'timetable.solve_stop_requested','timetable',row.id,{ changes:{ run_id:task.id } });
    return stopped ?? await one(db,'SELECT id,status,progress,total FROM timetable_runs WHERE id=$1',[task.id]);
  }));
  api.get('/timetables/:id',secure(async (db,ctx,req)=>{
    const { compare_to } = parse(z.strictObject({ compare_to:uuid.optional() }),req.query);
    return readVersion(db,ctx,await editorRow(db,ctx,req,'timetable.check'),compare_to);
  }));
  api.get('/timetables/:id/export',secure(async (db,ctx,req)=>{
    const row = await editorRow(db,ctx,req,'timetable.check');
    const data = parse(z.strictObject({ format:z.enum(['pdf','ics']),section_id:uuid.optional() }),req.query);
    return exportSchedule({ items:[await readVersion(db,ctx,row)],term:await academicTerm(db,row.term_id) },{ ...data,version_id:row.id });
  }));
  api.post('/timetables/:id/check',secure(async (db,ctx,req)=>{
    await lockAcademics(db,ctx.organizationId);
    const row = await editorRow(db,ctx,req,'timetable.check');
    const input = await loadAcademicInput(db,await academicTerm(db,row.term_id));
    const findings = checkTimetable(input,row.meetings,{ departmentId:row.department_id });
    await storeFindings(db,row,findings);
    await audit(db,ctx,'timetable.checked','timetable',row.id,{ changes:{ hard_conflicts:findings.length,revision:row.version } });
    return { hard_conflicts:findings.length,findings };
  }));
  api.post('/timetables/:id/generate',secure(async (db,ctx,req)=>{
    const data = parse(generation,req.body);
    await lockAcademics(db,ctx.organizationId);
    const row = await editorRow(db,ctx,req,'timetable.draft');
    sameVersion(req,row);
    draftOnly(row);
    const input = await loadAcademicInput(db,await academicTerm(db,row.term_id));
    const baseline = input.published.find(v=>v.term_id===row.term_id && v.department_id===row.department_id)?.meetings ?? [];
    const locked = new Map(row.meetings.filter(m=>m.locked).map(m=>[m.id,m]));
    const proposed = generationMeetings(input,row.department_id,row.meetings);
    if (!proposed.length) throw new Problem(422,'NO_OFFERINGS','Set up course offerings and teaching slots first.');
    const fixed = [...locked.values()];
    const desired = proposed.filter(m=>!locked.has(m.id));
    rejectBlockers(blockersFor(input,row,desired,{ fixed }));
    const hard = checkTimetable(input,fixed,{ departmentId:row.department_id,structure:false });
    if (hard.length) throw failure({ conflicts:hard });
    return enqueueSolve(db,ctx,row,input,{ fixed,desired,baseline,original:row.meetings,engine:data.engine,compare:data.compare });
  }));
  api.post('/timetables/:id/repairs',secure(async (db,ctx,req)=>{
    const data = parse(repair,req.body);
    await lockAcademics(db,ctx.organizationId);
    const row = await editorRow(db,ctx,req,'timetable.repair');
    sameVersion(req,row);
    if (!['draft','published'].includes(row.status)) throw new Problem(409,'DRAFT_REQUIRED','Open a draft for repair.');
    const input = await loadAcademicInput(db,await academicTerm(db,row.term_id));
    const findings = checkTimetable(input,row.meetings,{ departmentId:row.department_id });
    const selected = findings.filter(f=>data.conflict_ids.includes(f.id));
    if (selected.length!==data.conflict_ids.length) throw new Problem(409,'FINDINGS_CHANGED','Refresh the timetable findings before repairing.');
    const [primary,...variants] = repairPlans(input,row,selected,data);
    const baseline = input.published.find(v=>v.term_id===row.term_id && v.department_id===row.department_id)?.meetings ?? [];
    return enqueueSolve(db,ctx,row,input,{ ...primary,variants,baseline,original:row.meetings,engine:'preference',
      maxChanges:data.max_changes,reviewBase:row.id });
  }));
  api.get('/timetables/:id/meetings/:meeting/options',secure(async (db,ctx,req)=>{
    const row = await editorRow(db,ctx,req,'timetable.check');
    const id = parse(meetingId,req.params.meeting);
    const m = row.meetings.find(m=>m.id===id);
    if (!m) throw missing('meeting',id);
    const { kind } = parse(z.strictObject({ kind:z.literal('substitute').optional() }),req.query);
    if (m.locked && !kind) return { items:[] };
    const input = await loadAcademicInput(db,await academicTerm(db,row.term_id));
    const fixed = row.meetings.filter(m=>m.id!==id);
    const external = externalMeetings(input,row.department_id);
    const options = meetingOptions(input,m,{ fixed,external,forceAssigned:false })
      .filter(({ candidate })=>compareMeetings([m],[candidate]).length)
      .filter(({ candidate })=>!kind || candidate.weekday===m.weekday && candidate.start_minute===m.start_minute &&
        candidate.room_id===m.room_id && candidate.teacher_id!==m.teacher_id)
      .filter(({ candidate })=>!checkTimetable(input,[...fixed,candidate],{ departmentId:row.department_id,structure:false })
        .some(f=>f.meeting_ids.includes(m.id))).slice(0,24);
    const items = displayMeetings(input,options.map(o=>o.candidate));
    if (!kind) return { items };
    return { items:items.map(candidate=>{
      const meetings = [...fixed,candidate];
      const load = workloadTotals(input,{ meetings,departmentId:row.department_id,assignments:splitAssignments(input,meetings) })
        .get(candidate.teacher_id);
      return { ...candidate,total_hours:hours(load.total),limit_hours:hours(load.limit) };
    }) };
  }));
  api.patch('/timetables/:id/meetings/:meeting',secure(async (db,ctx,req)=>{
    const id = parse(meetingId,req.params.meeting);
    const data = parse(z.union([z.strictObject({ locked:z.boolean() }),z.strictObject(meetingPlace).refine(orderedTimes)]),req.body);
    await lockAcademics(db,ctx.organizationId);
    const row = await editorRow(db,ctx,req,'timetable.draft');
    sameVersion(req,row);
    draftOnly(row);
    const m = row.meetings.find(m=>m.id===id);
    if (!m) throw missing('meeting',id);
    if (m.locked && data.locked===undefined) throw new Problem(422,'LOCKED_MEETING','Unlock this meeting before moving it.');
    const previous = await currentPublication(db,row.term_id,row.department_id);
    if (data.locked===false && previous?.meetings.some(p=>p.id===id && p.locked)) {
      throw new Problem(422,'LOCKED_MEETING','This lock was published and must remain fixed.');
    }
    const meetings = row.meetings.map(p=>p.id===id ? { ...p,...data } : p);
    const input = await loadAcademicInput(db,await academicTerm(db,row.term_id));
    const findings = checkTimetable(input,meetings,{ departmentId:row.department_id });
    const refused = findings.filter(f=>f.meeting_ids.includes(id));
    if (data.locked===undefined && refused.length) throw failure({ conflicts:refused });
    const saved = await one(db,`UPDATE timetable_versions SET meetings=$2,version=version+1 WHERE id=$1 RETURNING *`,
      [row.id,JSON.stringify(meetings)]);
    await storeFindings(db,saved,findings);
    await audit(db,ctx,data.locked===undefined?'timetable.meeting_moved':'timetable.lock_changed','timetable',row.id,{ changes:{ meeting_id:id } });
    return publicVersion(saved);
  }));
  for (const action of ['submit','approve','publish']) {
    api.post('/timetables/:id/'+action,secure(async (db,ctx,req)=>{
      await lockAcademics(db,ctx.organizationId);
      const row = await editorRow(db,ctx,req,'timetable.'+action,action==='submit');
      if (action==='approve') {
        const scope = { ...row,approver_id:ctx.actorId };
        requirePermission(ctx,'timetable.approve',{ type:'timetable',id:row.id,scope });
        requireIndependentApprover(ctx,scope,'timetable');
      }
      if (action==='publish') requirePermission(ctx,'timetable.publish',{ type:'timetable',id:row.id,scope:row });
      sameVersion(req,row);
      const required = { submit:'draft',approve:'submitted',publish:'approved' }[action];
      if (row.status!==required) throw new Problem(409,'INVALID_TIMETABLE_STATE','This version is no longer at that stage.');
      const input = await loadAcademicInput(db,await academicTerm(db,row.term_id));
      const previous = await currentPublication(db,row.term_id,row.department_id);
      if (previous && row.base_id!==previous.id) throw new Problem(409,'PUBLICATION_CHANGED','Start a draft from the current publication.');
      const hard = checkTimetable(input,row.meetings,{ departmentId:row.department_id,complete:true });
      if (hard.length || row.unplaced.length || !row.meetings.length) throw failure({ conflicts:hard,unplaced:row.unplaced.length });
      if (action==='publish') return publishVersion(db,ctx,row,input,previous);
      const saved = await one(db,`UPDATE timetable_versions SET status=$2,version=version+1,checked_input_revision=$4,
        requester_id=CASE WHEN $2='submitted' THEN $3 ELSE requester_id END,
        approver_id=CASE WHEN $2='approved' THEN $3 ELSE approver_id END WHERE id=$1 RETURNING *`,
      [row.id,action==='submit'?'submitted':'approved',ctx.actorId,input.term.input_revision]);
      const { comparison } = versionDetail(input,saved,previous);
      await audit(db,ctx,'timetable.'+saved.status,'timetable',row.id,{ changes:{
        hard_conflicts:0,changed_meetings:comparison.changed,removed_meetings:comparison.removed,total_meetings:comparison.total
      } });
      return { ...publicVersion(saved),hard_conflicts:0,comparison };
    }));
  }
  api.post('/timetables/:id/meetings/:meeting/corrections',secure(async (db,ctx,req)=>{
    const data = parse(z.strictObject({ occurs_on:z.iso.date(),replacement_teacher_id:uuid.nullable(),reason }),req.body);
    const id = parse(meetingId,req.params.meeting);
    await lockAcademics(db,ctx.organizationId);
    const row = await editorRow(db,ctx,req,'timetable.draft');
    const term = await academicTerm(db,row.term_id);
    const m = row.meetings.find(m=>m.id===id);
    if (!m) throw missing('meeting',id);
    if (row.status!=='published' || data.occurs_on<term.starts_on || data.occurs_on>term.ends_on || weekday(data.occurs_on)!==m.weekday) {
      throw new Problem(422,'INVALID_CORRECTION_DATE','Use an occurrence in the current published timetable.');
    }
    const input = await loadAcademicInput(db,term,{ date:data.occurs_on });
    if (data.replacement_teacher_id) {
      const meetings = row.meetings.map(p=>p.id===id ? { ...p,teacher_id:data.replacement_teacher_id } : p);
      const findings = checkTimetable(input,meetings,{ departmentId:row.department_id,structure:false }).filter(f=>f.meeting_ids.includes(id));
      if (findings.length) throw failure({ conflicts:findings });
    }
    const correction = await one(db,`INSERT INTO timetable_changes
      (organization_id,timetable_id,meeting_id,occurs_on,replacement_teacher_id,reason,recorded_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id,occurs_on,replacement_teacher_id`,
    [ctx.organizationId,row.id,id,data.occurs_on,data.replacement_teacher_id,data.reason,ctx.actorId]);
    await audit(db,ctx,'timetable.occurrence_corrected','timetable',row.id,{ changes:{ meeting_id:id,correction_id:correction.id } });
    return { http:201,body:correction };
  }));
}

async function runAccess(db,ctx,req,capability) {
  const id = parse(uuid,req.params.id);
  const task = await one(db,'SELECT id,timetable_id,status,progress,total,result FROM timetable_runs WHERE id=$1',[id]);
  if (!task) throw missing('timetable_run',id);
  const row = await timetableRow(db,task.timetable_id);
  requireResourcePermission(ctx,capability,{ type:'timetable_run',id,scope:row });
  return { task,row };
}

async function personalTimetable(db,ctx,data) {
  const isTeacher = ctx.grants.some(g=>g.role==='teacher');
  const isStudent = ctx.grants.some(g=>g.role==='student');
  if (!isTeacher && !isStudent) requirePermission(ctx,'timetable.teacher.read');
  const rows = (await db.query(`SELECT v.*,t.name AS term_name,t.starts_on,t.ends_on
    FROM timetable_versions v JOIN academic_terms t ON t.id=v.term_id
    WHERE v.status='published' AND ($1::uuid IS NULL OR v.id=$1) ORDER BY
      CASE WHEN $2::date BETWEEN t.starts_on AND t.ends_on THEN 0 WHEN t.starts_on>$2::date THEN 1 ELSE 2 END,
      abs(t.starts_on-$2::date),v.number DESC`,[data?.version_id ?? null,campusToday()])).rows;
  const student = isStudent && await one(db,'SELECT id FROM students WHERE user_id=$1',[ctx.actorId]);
  const items = [];
  for (const row of rows) {
    const input = row.published_view ? null : await loadAcademicInput(db,await academicTerm(db,row.term_id));
    const details = row.published_view?.meetings ?? displayMeetings(input,row.meetings);
    const rights = student ? (await db.query(`SELECT e.section_id,m.group_id,g.name AS group FROM section_enrollments e
      JOIN sections s ON s.id=e.section_id JOIN student_campus_records r ON r.student_id=e.student_id
        AND r.campus_id=s.campus_id AND r.department_id=s.department_id AND r.left_on IS NULL AND r.anonymized_at IS NULL
      LEFT JOIN academic_group_members m ON m.term_id=$1 AND m.section_id=e.section_id AND m.student_id=e.student_id
      LEFT JOIN academic_groups g ON g.id=m.group_id
      WHERE e.student_id=$2 AND s.department_id=$3 AND s.campus_id=$4`,
    [row.term_id,student.id,row.department_id,row.campus_id])).rows : [];
    const teacherScope = { ...row,teacher_user_id:ctx.actorId };
    const teacherRole = isTeacher && (allows(ctx,'timetable.teacher.read',teacherScope) ||
      ctx.grants.some(g=>g.role==='teacher' && (!g.campus_id || g.campus_id===row.campus_id)));
    const studentRole = rights.length && allows(ctx,'timetable.student.read',{ ...row,student_user_id:ctx.actorId,enrollment_active:true });
    const visible = details.filter(m=>teacherRole && m.teacher_id===ctx.actorId ||
      studentRole && rights.some(r=>r.section_id===m.section_id && (!m.group_id || r.group_id===m.group_id)));
    if (visible.length) {
      const visibleIds = new Set(visible.map(m=>m.id));
      const findings = (await db.query(`SELECT finding FROM timetable_findings WHERE timetable_id=$1 AND resolved_at IS NULL`,
        [row.id])).rows.flatMap(({ finding })=>{
        const meetings = finding.meeting_ids.filter(id=>visibleIds.has(id));
        return meetings.length ? [{ ...finding,meeting_ids:meetings }] : [];
      });
      const sections = new Set(visible.map(m=>m.section_id));
      const groups = [...new Set(rights.filter(r=>r.group && sections.has(r.section_id)).map(r=>r.group))].sort();
      items.push({ ...publicVersion(row),term:row.term_name,starts_on:row.starts_on,ends_on:row.ends_on,groups,
        meetings:visible,findings,slots:row.published_view?.slots ?? input.slots });
    }
  }
  return { items };
}

const filenamePart = s => String(s).replace(/[^A-Za-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,45).toLowerCase() || 'section';
const icsText = s => String(s).replace(/\\/g,'\\\\').replace(/\r\n?|\n/g,'\\n').replace(/([,;])/g,'\\$1');
function foldICS(line) {
  let folded = '';
  let length=0;
  for (const ch of line) {
    const bytes = Buffer.byteLength(ch);
    if (length+bytes>75) { folded+='\r\n '; length=1; }
    folded+=ch;
    length+=bytes;
  }
  return folded;
}
function utcSlot(date,minute) {
  return new Date(Date.parse(date+'T00:00:00+05:30')+minute*60000).toISOString().replace(/[-:]/g,'').replace(/\.\d{3}/,'');
}
async function exportSchedule(schedule,data) {
  const version = schedule.items.find(item=>item.id===data.version_id);
  if (!version) throw missing('timetable',data.version_id);
  const rows = version.meetings.filter(m=>!data.section_id || m.section_id===data.section_id)
    .sort((a,b)=>a.weekday-b.weekday || a.start_minute-b.start_minute || a.section.localeCompare(b.section));
  if (!rows.length) throw missing('timetable_section',data.section_id);
  const section = data.section_id ? rows[0].section : 'Timetable';
  const title = `${section} · Version ${version.number}`;
  const filename = filenamePart(section)+'-v'+version.number;
  const begin = schedule.term?.starts_on ?? version.starts_on;
  const end = schedule.term?.ends_on ?? version.ends_on;
  if (data.format==='ics') {
    const entries = rows.flatMap(m=>{
      const start = addDays(begin,(m.weekday-weekday(begin)+7)%7);
      if (start>end) return [];
      return ['BEGIN:VEVENT','UID:'+m.id+'-'+version.id+'@campus-intelligence',
        'DTSTAMP:'+new Date(version.published_at ?? Date.now()).toISOString().replace(/[-:]/g,'').replace(/\.\d{3}/,''),
        'DTSTART:'+utcSlot(start,m.start_minute),'DTEND:'+utcSlot(start,m.end_minute),
        'RRULE:FREQ=WEEKLY;UNTIL='+utcSlot(end,1439),'SUMMARY:'+icsText(m.course),
        'LOCATION:'+icsText(m.room),'DESCRIPTION:'+icsText([m.section,m.group,m.teacher,'Version '+version.number].filter(Boolean).join(' · ')),
        'END:VEVENT'];
    });
    return { http:200,headers:{ 'Content-Type':'text/calendar; charset=utf-8','Content-Disposition':`attachment; filename="${filename}.ics"` },
      body:['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//AI Mill//Campus Intelligence//EN','CALSCALE:GREGORIAN',...entries,
        'END:VCALENDAR',''].map(foldICS).join('\r\n') };
  }
  const body = await new Promise((resolve,reject)=>{
    const pdf = new PDFDocument({ size:'A4',margin:45,info:{ Title:title } });
    const chunks = [];
    pdf.on('data',chunk=>chunks.push(chunk));
    pdf.on('error',reject);
    pdf.on('end',()=>resolve(Buffer.concat(chunks)));
    pdf.fontSize(24).text(title);
    pdf.moveDown(0.35).fontSize(11).text(`${begin} to ${end} · India Standard Time`);
    for (const [day,meetings] of Map.groupBy(rows,m=>m.weekday)) {
      pdf.moveDown().fontSize(15).text(days[day-1]);
      for (const m of meetings) {
        pdf.fontSize(10).text(`${timeLabel(m.start_minute)}–${timeLabel(m.end_minute)}   ${m.course} · ${m.section}${m.group?' / '+m.group:''}`);
        pdf.fontSize(9).fillColor('#475569').text(`${m.teacher} · ${m.room}`).fillColor('#111827').moveDown(0.45);
      }
    }
    pdf.end();
  });
  return { http:200,headers:{ 'Content-Type':'application/pdf','Content-Disposition':`attachment; filename="${filename}.pdf"` },body };
}
