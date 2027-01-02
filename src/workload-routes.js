import { z } from 'zod';
import { audit } from './audit.js';
import { one } from './db.js';
import { missing, parse, Problem, reason, uuid } from './errors.js';
import { allows, requirePermission, requireResourcePermission } from './permissions.js';
import { publish } from './jobs.js';
import { academicTerm, actualLoad, campusToday, hours, loadAcademicInput, lockAcademics,
  qualifies, teacherCandidates, validateAssignment, workloadTotals } from './academic-load.js';

const selection = z.strictObject({ term_id:uuid,department_id:uuid,date:z.iso.date().optional() });
const chosen = z.strictObject({ offering_ids:z.array(uuid).min(1).max(12).refine(ids => new Set(ids).size === ids.length),teacher_id:uuid });
const exceptionInput = z.strictObject({ offering_id:uuid,teacher_id:uuid,starts_on:z.iso.date(),ends_on:z.iso.date(),
  approved_hours:z.number().min(1).max(80).multipleOf(0.25),reason });
const timeRule = z.strictObject({ term_id:uuid,weekday:z.number().int().min(1).max(7),start_minute:z.number().int().min(0).max(1439),
  end_minute:z.number().int().min(1).max(1440),absence_category:z.enum(['leave','teaching','administrative','other']).optional(),
  preference_weight:z.number().int().min(1).max(5).optional() }).refine(row =>
  row.end_minute > row.start_minute && Boolean(row.absence_category) !== Boolean(row.preference_weight));
const dateAndReason = { effective_on:z.iso.date(),reason };
const policyInput = z.union([
  z.strictObject({ ...dateAndReason,teacher_id:uuid,weekly_limit_hours:z.number().min(1).max(40).multipleOf(0.25) }),
  z.strictObject({ ...dateAndReason,lab_hour_percent:z.number().int().min(1).max(500) })
]);

function workloadView(row) {
  return { teacher_id:row.teacher_id,name:row.name,active:row.available,limit_hours:hours(row.limit),
    teaching_hours:hours(row.teaching),other_duties_hours:hours(row.duties_minutes),total_hours:hours(row.total),
    remaining_hours:hours(row.remaining),overload:row.overload,excepted:row.excepted };
}

export async function academicScope(db,term,departmentId) {
  const scope = await one(db,'SELECT organization_id,campus_id,id AS department_id FROM departments WHERE id=$1 AND campus_id=$2',
    [departmentId,term.campus_id]);
  if (!scope) throw missing('department',departmentId);
  return scope;
}

function relevant(input,departmentId) {
  return input.offerings.filter(o => o.term_id === input.term.id && o.department_id === departmentId && o.enabled);
}

function scopedTeachers(input,scope,totals) {
  const offerings = relevant(input,scope.department_id);
  const courseIds = new Set(offerings.map(o => o.course_id));
  const localTeachers = new Set(input.qualifications.filter(q => q.department_id === scope.department_id && courseIds.has(q.course_id)).map(q => q.teacher_id));
  for (const o of offerings) {
    const assignment = input.assignments.find(a => a.offering_id === o.id);
    if (assignment) localTeachers.add(assignment.teacher_id);
  }
  return [...totals.values()].filter(t => t.campus_id === scope.campus_id && t.department_id === scope.department_id || localTeachers.has(t.teacher_id));
}

function boardData(input,scope,{ includeCandidates = false } = {}) {
  const { department_id:departmentId } = scope;
  const offers = relevant(input,departmentId);
  const totals = workloadTotals(input,{ departmentId,meetings:input.published.find(v =>
    v.term_id === input.term.id && v.department_id === departmentId)?.meetings ?? [] });
  const teachers = scopedTeachers(input,scope,totals);
  const qualified = new Map(teachers.map(t => [t.teacher_id,input.qualifications.filter(q =>
    q.teacher_id === t.teacher_id && q.department_id === departmentId).map(q => q.course_id)]));
  return {
    date:input.date,
    teachers:teachers.map(t => ({ ...workloadView(t),department_teaching_hours:hours(t.localTeaching),
      qualified_courses:qualified.get(t.teacher_id), unavailable:input.timeRules.filter(r => r.teacher_id === t.teacher_id && r.absence_category)
        .map(({ id,weekday,start_minute,end_minute,absence_category }) => ({ id,weekday,start_minute,end_minute,absence_category })) })),
    offerings:offers.map(o => {
      const assigned = input.assignments.find(a => a.offering_id === o.id);
      return { id:o.id,course_id:o.course_id,course:o.course,section:o.section,group:o.group_name,students:o.size,
        weekly_hours:hours(o.weekly_minutes),assigned_teacher_id:assigned?.teacher_id ?? null,
        assigned_teacher:assigned ? totals.get(assigned.teacher_id)?.name : null,
        ...(includeCandidates ? { candidates:teacherCandidates(input,o,totals) } : {}),
        fallback:['Guest teacher','Training','Move the course'] };
    })
  };
}

function csvValue(value) {
  let s = String(value ?? '');
  if (/^[\s]*[=+@-]/.test(s) && typeof value !== 'number') s = "'" + s;
  return '"' + s.replaceAll('"','""') + '"';
}
export function csvDownload(name,rows) {
  return { http:200,headers:{ 'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="' + name + '.csv"' },
    body:rows.map(row => row.map(csvValue).join(',')).join('\r\n') + '\r\n' };
}

export async function academicWorkspaces(db,ctx,capabilities) {
  const rows = (await db.query(`SELECT t.id AS term_id,t.name AS term,t.starts_on,t.ends_on,t.organization_id,t.campus_id,
    c.name AS campus,d.id AS department_id,d.name AS department
    FROM academic_terms t JOIN campuses c ON c.id=t.campus_id JOIN departments d ON d.campus_id=t.campus_id
    WHERE EXISTS (SELECT FROM academic_offerings o WHERE o.term_id=t.id AND o.department_id=d.id)
    ORDER BY t.starts_on DESC,c.name,d.name`)).rows;
  return rows.filter(row => capabilities.some(capability => allows(ctx,capability,row)));
}

async function exceptionList(db,scope,term) {
  return (await db.query(`SELECT e.*,u.name AS teacher,c.name AS course,s.name AS section,g.name AS group_name
    FROM workload_exceptions e JOIN academic_offerings o ON o.id=e.offering_id JOIN users u ON u.id=e.teacher_id
    JOIN courses c ON c.id=o.course_id JOIN sections s ON s.id=o.section_id LEFT JOIN academic_groups g ON g.id=o.group_id
    WHERE o.term_id=$1 AND o.department_id=$2 ORDER BY e.starts_on DESC,e.id LIMIT 100`,[term.id,scope.department_id])).rows;
}

export function workloadRoutes(api,secure) {
  api.get('/workload/workspaces',secure(async (db,ctx) => ({ items:await academicWorkspaces(db,ctx,
    ['assignments.manage','workload.summary','timetable.check','timetable.draft']) })));
  api.get('/workload',secure(async (db,ctx,req) => {
    const data = parse(selection.extend({ include_candidates:z.enum(['true','false']).default('true') }),req.query);
    const term = await academicTerm(db,data.term_id);
    const scope = await academicScope(db,term,data.department_id);
    requireResourcePermission(ctx,'assignments.manage',{ type:'workload',id:term.id,scope });
    const asOf = data.date ?? campusToday();
    const input = await loadAcademicInput(db,term,{ date:asOf });
    return { ...boardData(input,scope,{ includeCandidates:data.include_candidates==='true' }),as_of:asOf,exceptions:await exceptionList(db,scope,term),
      requests:(await db.query(`SELECT r.id,r.category,r.reason,r.status,u.name AS teacher FROM teacher_review_requests r
        JOIN users u ON u.id=r.teacher_id WHERE r.campus_id=$1 AND r.department_id=$2
        ORDER BY r.created_at DESC,r.id LIMIT 100`,[scope.campus_id,scope.department_id])).rows };
  }));
  api.get('/workload/offerings/:id/candidates',secure(async (db,ctx,req) => {
    const id = parse(uuid,req.params.id);
    const offering = await one(db,'SELECT * FROM academic_offerings WHERE id=$1 AND enabled',[id]);
    if (!offering) throw missing('academic_offering',id);
    requireResourcePermission(ctx,'assignments.manage',{ type:'academic_offering',id,scope:offering });
    const { date } = parse(z.strictObject({ date:z.iso.date().optional() }),req.query);
    const input = await loadAcademicInput(db,await academicTerm(db,offering.term_id),{ date });
    const current = input.offerings.find(o=>o.id===id && o.enabled);
    if (!current) throw missing('academic_offering',id);
    return { items:teacherCandidates(input,current) };
  }));
  api.get('/workload/summary',secure(async (db,ctx,req) => {
    const data = parse(selection,req.query);
    const term = await academicTerm(db,data.term_id);
    const scope = await academicScope(db,term,data.department_id);
    if (!allows(ctx,'assignments.manage',scope)) requireResourcePermission(ctx,'workload.summary',{ type:'workload',id:term.id,scope });
    const input = await loadAcademicInput(db,term,data);
    const work = boardData(input,scope);
    const assigned = work.offerings.filter(o => o.assigned_teacher_id).length;
    const loads = work.teachers.filter(t => t.active).map(t => t.total_hours);
    const latest = await one(db,`SELECT v.id FROM timetable_versions v WHERE v.term_id=$1 AND v.department_id=$2
      ORDER BY v.number DESC LIMIT 1`,[term.id,scope.department_id]);
    const published = input.published.find(v => v.term_id===term.id && v.department_id===scope.department_id);
    const utilization = input.rooms.map(r => {
      const minutes = (published?.meetings ?? []).filter(m => m.room_id===r.id).reduce((sum,m) => sum+m.end_minute-m.start_minute,0);
      return { name:r.name,occupied_hours:hours(minutes),available_hours:hours(input.slots.reduce((sum,s)=>sum+s.end_minute-s.start_minute,0)) };
    });
    const findings = latest ? await one(db,`SELECT count(*)::int AS open FROM timetable_findings
      WHERE timetable_id=$1 AND resolved_at IS NULL`,[latest.id]) : { open:0 };
    return { active_teachers:loads.length, min_hours:loads.length ? Math.min(...loads) : null,
      max_hours:loads.length ? Math.max(...loads) : null, assigned,open:work.offerings.length-assigned,
      overloaded:work.teachers.filter(t => t.overload).length, findings:findings.open,utilization,
      sections:[...new Map(relevant(input,scope.department_id).map(o => [o.section_id,
        { id:o.section_id,name:o.section,students:input.roster.filter(r=>r.section_id===o.section_id).length }])).values()] };
  }));
  api.get('/workload/export',secure(async (db,ctx,req) => {
    const data = parse(selection,req.query);
    const term = await academicTerm(db,data.term_id);
    const scope = await academicScope(db,term,data.department_id);
    requireResourcePermission(ctx,'assignments.manage',{ type:'workload',id:term.id,scope });
    const board = boardData(await loadAcademicInput(db,term,data),scope);
    await audit(db,ctx,'workload.exported','academic_term',term.id);
    return csvDownload('department-allocations',[
      ['Course','Section','Group','Teacher','Weekly course hours','Total teacher hours','Approved limit'],
      ...board.offerings.map(o => {
        const teacher = board.teachers.find(t => t.teacher_id===o.assigned_teacher_id);
        return [o.course,o.section,o.group,o.assigned_teacher,o.weekly_hours,teacher?.total_hours,teacher?.limit_hours];
      })
    ]);
  }));

  for (const operation of ['proposals','assignments']) {
    api.post('/workload/'+operation,secure(async (db,ctx,req) => {
      const data = parse(chosen,req.body);
      if (operation === 'assignments') await lockAcademics(db,ctx.organizationId);
      const selected = (await db.query('SELECT * FROM academic_offerings WHERE id=ANY($1::uuid[])',[data.offering_ids])).rows;
      if (selected.length !== data.offering_ids.length) throw missing('academic_offering',data.offering_ids[0]);
      for (const o of selected) requireResourcePermission(ctx,'assignments.manage',{ type:'academic_offering',id:o.id,scope:o });
      const first = selected[0];
      if (selected.some(o => o.term_id!==first.term_id || o.department_id!==first.department_id || !o.enabled)) {
        throw new Problem(422,'INVALID_OFFERINGS','Select available offerings from one term and department.');
      }
      const term = await academicTerm(db,first.term_id);
      const input = await loadAcademicInput(db,term);
      const ids = new Set(data.offering_ids);
      const offers = input.offerings.filter(o => ids.has(o.id));
      const after = validateAssignment(input,offers,data.teacher_id);
      const summary = workloadView(after);
      if (operation === 'proposals') return { ...summary,offering_ids:data.offering_ids };
      const items = [];
      for (const o of offers) {
        const previous = input.assignments.find(a => a.offering_id===o.id);
        if (previous?.teacher_id===data.teacher_id) { items.push(previous); continue; }
        const saved = await one(db,`INSERT INTO academic_assignments (organization_id,offering_id,teacher_id,approved_by)
          VALUES ($1,$2,$3,$4) ON CONFLICT (organization_id,offering_id) DO UPDATE SET teacher_id=excluded.teacher_id,
            approved_by=excluded.approved_by,approved_at=clock_timestamp(),version=academic_assignments.version+1 RETURNING *`,
        [ctx.organizationId,o.id,data.teacher_id,ctx.actorId]);
        items.push(saved);
        await publish(db,ctx,{ ...o,office:'timetable' },'allocation_approved',saved.id,
          'allocation_approved:'+saved.id+':'+saved.version,{ payload:{ assignment_id:saved.id,offering_id:o.id,
            teacher_id:saved.teacher_id,term_id:o.term_id,version:saved.version } });
        await audit(db,ctx,'workload.assigned','academic_assignment',saved.id,{ changes:{ teacher_id:saved.teacher_id,previous:previous?.teacher_id } });
      }
      if (items.some(a => input.assignments.find(old => old.id===a.id)?.version !== a.version)) {
        await db.query('UPDATE academic_terms SET input_revision=input_revision+1 WHERE id=$1',[term.id]);
      }
      return { http:201,body:{ items,teacher:summary } };
    }));
  }

  api.post('/workload/exceptions',secure(async (db,ctx,req) => {
    const data = parse(exceptionInput,req.body);
    await lockAcademics(db,ctx.organizationId);
    const offering = await one(db,'SELECT * FROM academic_offerings WHERE id=$1 AND enabled',[data.offering_id]);
    if (!offering) throw missing('academic_offering',data.offering_id);
    requireResourcePermission(ctx,'assignments.manage',{ type:'academic_offering',id:offering.id,scope:offering });
    const term = await academicTerm(db,offering.term_id);
    const input = await loadAcademicInput(db,term);
    if (!input.teachers.some(t=>t.teacher_id===data.teacher_id && t.available) || !qualifies(input,data.teacher_id,offering)) {
      throw new Problem(422,'NOT_QUALIFIED','The teacher needs an approved qualification for this offering.');
    }
    if (data.starts_on < term.starts_on || data.ends_on > term.ends_on || data.ends_on < data.starts_on || data.ends_on < campusToday()) {
      throw new Problem(422,'INVALID_EXCEPTION_DATES','Choose a current date range within the term.');
    }
    const row = await one(db,`INSERT INTO workload_exceptions
      (organization_id,offering_id,teacher_id,starts_on,ends_on,approved_minutes,reason,requested_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,[ctx.organizationId,offering.id,data.teacher_id,data.starts_on,
      data.ends_on,data.approved_hours*60,data.reason,ctx.actorId]);
    await audit(db,ctx,'workload.exception_requested','workload_exception',row.id);
    return { http:201,body:row };
  }));
  api.post('/workload/exceptions/:id/review',secure(async (db,ctx,req) => {
    const id = parse(uuid,req.params.id);
    const { decision } = parse(z.strictObject({ decision:z.enum(['approved','declined']) }),req.body);
    await lockAcademics(db,ctx.organizationId);
    const row = await one(db,`SELECT e.*,o.campus_id,o.department_id,o.term_id FROM workload_exceptions e
      JOIN academic_offerings o ON o.id=e.offering_id WHERE e.id=$1`,[id]);
    if (!row) throw missing('workload_exception',id);
    requireResourcePermission(ctx,'workload.approve',{ type:'workload_exception',id,scope:row });
    if (row.status!=='pending') throw new Problem(409,'ALREADY_REVIEWED','This exception has already been reviewed.');
    if (decision==='approved' && row.ends_on<campusToday()) throw new Problem(422,'EXCEPTION_EXPIRED','This exception has expired.');
    const saved = await one(db,'UPDATE workload_exceptions SET reviewed_by=$2,status=$3 WHERE id=$1 RETURNING *',[id,ctx.actorId,decision]);
    await db.query('UPDATE academic_terms SET input_revision=input_revision+1 WHERE id=$1',[row.term_id]);
    await audit(db,ctx,'workload.exception_reviewed','workload_exception',id,{ changes:{ decision } });
    return saved;
  }));

  api.get('/workload/policies',secure(async (db,ctx,req) => {
    const data = parse(selection,req.query);
    const term = await academicTerm(db,data.term_id);
    const scope = await academicScope(db,term,data.department_id);
    if (!allows(ctx,'workload.summary',scope)) requirePermission(ctx,'assignments.manage',{ scope });
    const items = (await db.query(`SELECT p.*,u.name AS teacher FROM workload_policy_changes p
      LEFT JOIN users u ON u.id=p.teacher_id WHERE p.campus_id=$1 AND (p.teacher_id IS NULL OR u.department_id=$2)
      ORDER BY p.effective_on DESC,p.id LIMIT 100`,[term.campus_id,scope.department_id])).rows;
    return { items };
  }));
  api.post('/workload/policies/:term/:department',secure(async (db,ctx,req) => {
    const term = await academicTerm(db,parse(uuid,req.params.term));
    const scope = await academicScope(db,term,parse(uuid,req.params.department));
    requirePermission(ctx,'assignments.manage',{ scope });
    const data = parse(policyInput,req.body);
    if (data.teacher_id && !await one(db,`SELECT w.teacher_id FROM teacher_workloads w JOIN users u ON u.id=w.teacher_id
      WHERE w.teacher_id=$1 AND w.campus_id=$2 AND u.department_id=$3`,[data.teacher_id,term.campus_id,scope.department_id])) {
      throw missing('teacher',data.teacher_id);
    }
    const row = await one(db,`INSERT INTO workload_policy_changes
      (organization_id,campus_id,teacher_id,limit_minutes,lab_hour_percent,effective_on,reason,requested_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,[ctx.organizationId,term.campus_id,data.teacher_id ?? null,
      data.weekly_limit_hours ? data.weekly_limit_hours*60 : null,data.lab_hour_percent ?? null,data.effective_on,data.reason,ctx.actorId]);
    await audit(db,ctx,'workload.policy_proposed','workload_policy',row.id);
    return { http:201,body:row };
  }));
  api.post('/workload/policies/:id/approve',secure(async (db,ctx,req) => {
    const id = parse(uuid,req.params.id);
    const scope = await one(db,'SELECT *,requested_by AS requester_id,$2::uuid AS approver_id FROM workload_policy_changes WHERE id=$1',[id,ctx.actorId]);
    if (!scope) throw missing('workload_policy',id);
    requirePermission(ctx,'policies.approve',{ scope });
    await lockAcademics(db,ctx.organizationId);
    const current = await one(db,'SELECT * FROM workload_policy_changes WHERE id=$1',[id]);
    if (current.approved_at) return current;
    if (await one(db,`SELECT id FROM workload_policy_changes WHERE campus_id=$1 AND teacher_id IS NOT DISTINCT FROM $2
      AND effective_on=$3 AND approved_at IS NOT NULL`,[scope.campus_id,scope.teacher_id,scope.effective_on])) {
      throw new Problem(409,'POLICY_DATE_TAKEN','An approved policy already starts on that date.');
    }
    const row = await one(db,`UPDATE workload_policy_changes SET approved_by=$2,approved_at=clock_timestamp() WHERE id=$1 RETURNING *`,[id,ctx.actorId]);
    await db.query('UPDATE academic_terms SET input_revision=input_revision+1 WHERE campus_id=$1',[scope.campus_id]);
    await audit(db,ctx,'workload.policy_approved','workload_policy',id);
    return row;
  }));

  api.get('/workload/mine',secure(async (db,ctx) => {
    const teacher = await ownTeacher(db,ctx);
    const terms = (await db.query(`SELECT t.* FROM academic_terms t WHERE t.campus_id=$1 ORDER BY
      CASE WHEN $2::date BETWEEN t.starts_on AND t.ends_on THEN 0 WHEN t.starts_on>$2::date THEN 1 ELSE 2 END,
      abs(t.starts_on-$2::date),t.id LIMIT 1`,[teacher.campus_id,campusToday()])).rows;
    if (!terms.length) return { term:null };
    const input = await loadAcademicInput(db,terms[0]);
    const workload = workloadView(workloadTotals(input).get(ctx.actorId));
    const assignmentIds = new Set(input.assignments.filter(a => a.teacher_id===ctx.actorId).map(a => a.offering_id));
    return { term:{ id:input.term.id,name:input.term.name },workload,...await actualLoad(db,input,ctx.actorId),
      assignments:input.offerings.filter(o => assignmentIds.has(o.id) && o.enabled).map(o => ({
        course:o.course,section:o.section,group:o.group_name,weekly_hours:hours(o.weekly_minutes) })),
      time_rules:input.timeRules.filter(r=>r.teacher_id===ctx.actorId),
      requests:(await db.query('SELECT id,category,reason,status,created_at FROM teacher_review_requests WHERE teacher_id=$1 ORDER BY created_at DESC LIMIT 100',[ctx.actorId])).rows };
  }));
  api.post('/workload/mine/time-rules',secure(async (db,ctx,req) => {
    const teacher = await ownTeacher(db,ctx);
    const data = parse(timeRule,req.body);
    await lockAcademics(db,ctx.organizationId);
    const term = await academicTerm(db,data.term_id);
    if (teacher.campus_id!==term.campus_id) throw missing('academic_term',term.id);
    const row = await one(db,`INSERT INTO teacher_time_rules
      (organization_id,teacher_id,term_id,weekday,start_minute,end_minute,absence_category,preference_weight)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING *`,[ctx.organizationId,ctx.actorId,term.id,
      data.weekday,data.start_minute,data.end_minute,data.absence_category ?? null,data.preference_weight ?? null]);
    if (!row) throw new Problem(409,'TIME_RULE_EXISTS','This time rule is already recorded.');
    await db.query('UPDATE academic_terms SET input_revision=input_revision+1 WHERE id=$1',[term.id]);
    await audit(db,ctx,'workload.time_rule_added','teacher_time_rule',row.id);
    return { http:201,body:row };
  }));
  api.delete('/workload/mine/time-rules/:id',secure(async (db,ctx,req) => {
    await ownTeacher(db,ctx);
    await lockAcademics(db,ctx.organizationId);
    const id = parse(uuid,req.params.id);
    const rule = await one(db,'DELETE FROM teacher_time_rules WHERE id=$1 AND teacher_id=$2 RETURNING term_id',[id,ctx.actorId]);
    if (!rule) throw missing('teacher_time_rule',id);
    await db.query('UPDATE academic_terms SET input_revision=input_revision+1 WHERE id=$1',[rule.term_id]);
    await audit(db,ctx,'workload.time_rule_removed','teacher_time_rule',id);
    return { http:204 };
  }));
  api.post('/workload/mine/requests',secure(async (db,ctx,req) => {
    const teacher = await ownTeacher(db,ctx);
    const data = parse(z.strictObject({ category:z.enum(['data_error','change']),reason }),req.body);
    requirePermission(ctx,'timetable_changes.own.request',{ scope:teacher });
    const request = await one(db,`INSERT INTO teacher_review_requests
      (organization_id,campus_id,department_id,teacher_id,category,reason) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id,status`,
    [ctx.organizationId,teacher.campus_id,teacher.department_id,ctx.actorId,data.category,data.reason]);
    await audit(db,ctx,'workload.review_requested','teacher_review_request',request.id);
    return { http:201,body:request };
  }));
  api.post('/workload/requests/:id/review',secure(async (db,ctx,req) => {
    const id = parse(uuid,req.params.id);
    const request = await one(db,'SELECT * FROM teacher_review_requests WHERE id=$1',[id]);
    if (!request) throw missing('teacher_review_request',id);
    requireResourcePermission(ctx,'assignments.manage',{ type:'teacher_review_request',id,scope:request });
    if (await one(db,`UPDATE teacher_review_requests SET status='reviewed' WHERE id=$1 AND status='open' RETURNING id`,[id])) {
      await audit(db,ctx,'workload.request_reviewed','teacher_review_request',id);
    }
    return { id,status:'reviewed' };
  }));
}

async function ownTeacher(db,ctx) {
  const scope = await one(db,`SELECT w.*,u.department_id,w.teacher_id AS teacher_user_id FROM teacher_workloads w
    JOIN users u ON u.id=w.teacher_id WHERE w.teacher_id=$1`,[ctx.actorId]);
  if (!scope) throw missing('teacher',ctx.actorId);
  requirePermission(ctx,'availability.own.manage',{ scope });
  return scope;
}
