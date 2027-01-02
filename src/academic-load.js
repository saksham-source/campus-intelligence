import { one } from './db.js';
import { missing, Problem } from './errors.js';

export const hours = minutes => Math.round(minutes / 60 * 100) / 100;
export const intersects = (a,b) => a.weekday === b.weekday && a.start_minute < b.end_minute && b.start_minute < a.end_minute;
export const campusToday = () => new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Kolkata' }).format(new Date());
export const addDays = (date,days) => {
  const value = new Date(date + 'T00:00:00Z');
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0,10);
};
export const weekday = date => new Date(date + 'T00:00:00Z').getUTCDay() || 7;

export async function lockAcademics(db, organizationId) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('academics:' || $1::text,0))",[organizationId]);
}

export async function academicTerm(db,id) {
  const term = await one(db,'SELECT * FROM academic_terms WHERE id=$1',[id]);
  if (!term) throw missing('academic_term',id);
  return term;
}

export async function loadAcademicInput(db,term,{ date = campusToday() } = {}) {
  const effective = date < term.starts_on ? term.starts_on : date > term.ends_on ? term.ends_on : date;
  // One statement gives every input row the same database snapshot under Read Committed.
  const queries = {
    offerings:`SELECT o.*,c.name AS course,c.code,c.meeting_minutes,c.weekly_minutes,c.room_kind,c.equipment,
        s.name AS section,g.name AS group_name
      FROM academic_offerings o JOIN courses c ON c.id=o.course_id JOIN sections s ON s.id=o.section_id
      LEFT JOIN academic_groups g ON g.id=o.group_id
      JOIN academic_terms t ON t.id=o.term_id WHERE t.starts_on<=$6 AND t.ends_on>=$5
      ORDER BY s.name,c.name,g.name,o.id`,
    teachers:`SELECT w.*,u.name,u.department_id,(w.active AND u.status='active') AS available
      FROM teacher_workloads w JOIN users u ON u.id=w.teacher_id ORDER BY u.name,u.id`,
    rooms:`SELECT r.id,r.name,r.campus_id,r.capacity,r.kind,r.equipment FROM rooms r
      WHERE r.campus_id=$3 AND r.active AND (NOT EXISTS (SELECT FROM academic_term_rooms p WHERE p.term_id=$1)
        OR EXISTS (SELECT FROM academic_term_rooms p WHERE p.term_id=$1 AND p.room_id=r.id))
      ORDER BY r.capacity,r.name,r.id`,
    slots:`SELECT weekday,start_minute,end_minute FROM academic_slots WHERE term_id=$1 ORDER BY weekday,start_minute`,
    qualifications:`SELECT teacher_id,course_id,department_id,campus_id FROM teacher_qualifications ORDER BY teacher_id,course_id`,
    "timeRules":`SELECT id,teacher_id,weekday,start_minute,end_minute,absence_category,preference_weight
      FROM teacher_time_rules WHERE term_id=$1 ORDER BY id`,
    assignments:`SELECT a.* FROM academic_assignments a JOIN academic_offerings o ON o.id=a.offering_id
      JOIN academic_terms t ON t.id=o.term_id WHERE t.id=$1 OR $2::date BETWEEN t.starts_on AND t.ends_on ORDER BY a.id`,
    policies:`SELECT DISTINCT ON (campus_id,teacher_id) campus_id,teacher_id,limit_minutes,lab_hour_percent
      FROM workload_policy_changes WHERE effective_on <= $2 AND approved_at IS NOT NULL
      ORDER BY campus_id,teacher_id,effective_on DESC`,
    exceptions:`SELECT id,offering_id,teacher_id,approved_minutes FROM workload_exceptions WHERE status='approved'
      AND $4::date BETWEEN starts_on AND ends_on ORDER BY id`,
    published:`SELECT v.id,v.term_id,v.department_id,v.meetings,t.starts_on,t.ends_on
      FROM timetable_versions v JOIN academic_terms t ON t.id=v.term_id WHERE v.status='published'
        AND t.starts_on<=$6 AND t.ends_on>=$5
      ORDER BY v.id`,
    roster:`SELECT DISTINCT r.section_id,r.student_id,m.group_id FROM academic_roster r
      JOIN sections s ON s.id=r.section_id AND s.campus_id=$3
      LEFT JOIN academic_group_members m ON m.term_id=$1 AND m.section_id=r.section_id AND m.student_id=r.student_id
      LEFT JOIN student_campus_records cr ON cr.student_id=r.student_id AND cr.campus_id=s.campus_id AND cr.department_id=s.department_id
      WHERE cr.id IS NULL OR (cr.left_on IS NULL AND cr.anonymized_at IS NULL) ORDER BY r.section_id,r.student_id`,
    groups:`SELECT id,section_id,name FROM academic_groups WHERE term_id=$1 ORDER BY section_id,name,id`,
    "repairCells":`SELECT c.* FROM timetable_repair_cells c JOIN academic_offerings o ON o.id=c.offering_id
      WHERE o.term_id=$1 ORDER BY c.offering_id`
  };
  const columns = Object.entries(queries).map(([key,query])=>
    `(SELECT coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb) FROM (${query}) q) AS "${key}"`);
  const snapshot = await one(db,`SELECT ${columns.join(',')},input_revision FROM academic_terms WHERE id=$1`,
    [term.id,effective,term.campus_id,date < term.starts_on ? term.starts_on : date,term.starts_on,term.ends_on]);
  const counts = new Map();
  for (const member of snapshot.roster) {
    counts.set(member.section_id,(counts.get(member.section_id) ?? 0) + 1);
    if (member.group_id) counts.set(member.group_id,(counts.get(member.group_id) ?? 0) + 1);
  }
  const { input_revision, ...data } = snapshot;
  return { ...data,term:{ ...term,input_revision },date:effective,
    offerings:data.offerings.map(o=>({ ...o,size:counts.get(o.group_id ?? o.section_id) ?? 0 })) };
}

export const qualifies = (input,teacherId,offering) => input.qualifications.some(q =>
  q.teacher_id === teacherId && q.course_id === offering.course_id && q.department_id === offering.department_id);
export const teacherActive = (input,id) => input.teachers.some(t => t.teacher_id === id && t.available);
export function creditedMinutes(input,offering,minutes = offering.weekly_minutes) {
  const lab = input.policies.find(p => p.campus_id === offering.campus_id && !p.teacher_id);
  return offering.room_kind === 'lab' ? minutes * (lab?.lab_hour_percent ?? 100) / 100 : minutes;
}

export function workloadTotals(input,{ meetings = [], departmentId, assignments = input.assignments } = {}) {
  const offerings = new Map(input.offerings.map(o => [o.id,o]));
  const known = new Map(input.teachers.map(t => {
    const policy = input.policies.find(p => p.teacher_id === t.teacher_id && p.campus_id === t.campus_id);
    return [t.teacher_id,{ ...t, limit:policy?.limit_minutes ?? t.weekly_limit_minutes,teaching:0,localTeaching:0,work:[] }];
  }));
  const work = new Map();
  const scheduledByOffering = new Map();
  const otherPublished = input.published.filter(v=>(!input.date || !v.starts_on || v.starts_on<=input.date && input.date<=v.ends_on) &&
    (!departmentId || v.term_id!==input.term.id || v.department_id!==departmentId));
  for (const m of [...otherPublished.flatMap(v => v.meetings), ...meetings]) {
    const offering = offerings.get(m.offering_id);
    if (!offering) continue;
    const duration = m.end_minute - m.start_minute;
    scheduledByOffering.set(offering.id,(scheduledByOffering.get(offering.id) ?? 0) + duration);
    const key = offering.id + ':' + m.teacher_id;
    const prior = work.get(key);
    work.set(key,{ offering,teacher_id:m.teacher_id,minutes:(prior?.minutes ?? 0) + m.end_minute - m.start_minute });
  }
  for (const a of assignments) {
    const offering = offerings.get(a.offering_id);
    if (!offering?.enabled) continue;
    const key = offering.id + ':' + a.teacher_id;
    const remaining = Math.max(0,offering.weekly_minutes - (scheduledByOffering.get(offering.id) ?? 0));
    if (remaining) work.set(key,{ offering,teacher_id:a.teacher_id,minutes:(work.get(key)?.minutes ?? 0) + remaining });
  }
  for (const item of work.values()) {
    const row = known.get(item.teacher_id);
    if (!row) continue;
    const minutes = creditedMinutes(input,item.offering,item.minutes);
    row.teaching += minutes;
    if (item.offering.department_id === departmentId) row.localTeaching += minutes;
    row.work.push(item.offering.id);
  }
  return new Map([...known].map(([id,row]) => {
    const total = row.teaching + row.duties_minutes;
    const excepted = input.exceptions.some(e => e.teacher_id === id &&
      e.approved_minutes >= total && row.work.includes(e.offering_id));
    return [id,{ ...row,total,remaining:row.limit-total,overload:total>row.limit && !excepted,excepted }];
  }));
}

function trial(input,offering,teacherId,requested = [offering]) {
  const replaced = new Set(requested.map(o => o.id));
  const assignments = input.assignments.filter(a => !replaced.has(a.offering_id));
  assignments.push(...requested.map(o => ({ offering_id:o.id,teacher_id:teacherId })));
  return workloadTotals(input,{ departmentId:offering.department_id,assignments,
    meetings:input.published.find(v => v.department_id === offering.department_id && v.term_id === input.term.id)?.meetings.filter(m => !replaced.has(m.offering_id)) ?? []
  }).get(teacherId);
}

function withinAssignmentLimit(input,offerings,teacherId,total) {
  return total.total<=total.limit || offerings.every(o=>input.exceptions.some(e=>
    e.teacher_id===teacherId && e.offering_id===o.id && e.approved_minutes>=total.total));
}

export function teacherCandidates(input,offering,totals) {
  totals ??= workloadTotals(input,{ departmentId:offering.department_id,
    meetings:input.published.find(v => v.department_id === offering.department_id && v.term_id === input.term.id)?.meetings ?? [] });
  return input.teachers.filter(t => t.available && qualifies(input,t.teacher_id,offering)).map(teacher => {
    const before = totals.get(teacher.teacher_id);
    const after = trial(input,offering,teacher.teacher_id);
    return { teacher_id:teacher.teacher_id,name:teacher.name,before_hours:hours(before.total),after_hours:hours(after.total),
      remaining_hours:hours(before.remaining),limit_hours:hours(after.limit),
      valid:withinAssignmentLimit(input,[offering],teacher.teacher_id,after),
      familiar:before.work.some(id => input.offerings.some(o => o.id === id && o.section_id === offering.section_id)) };
  }).sort((a,b) => b.remaining_hours-a.remaining_hours || Number(b.familiar)-Number(a.familiar) || a.name.localeCompare(b.name));
}

export function validateAssignment(input,offerings,teacherId) {
  if (!teacherActive(input,teacherId) || offerings.some(o => !qualifies(input,teacherId,o))) {
    throw new Problem(422,'NOT_QUALIFIED','An active teacher with an approved course qualification is required.');
  }
  const after = trial(input,offerings[0],teacherId,offerings);
  if (!withinAssignmentLimit(input,offerings,teacherId,after)) {
    throw new Problem(422,'LOAD_LIMIT','This assignment exceeds the approved weekly limit.',{
      fields:{ total_hours:hours(after.total),limit_hours:hours(after.limit) }
    });
  }
  return after;
}

export async function actualLoad(db,input,teacherId) {
  const monday = addDays(input.date,1-weekday(input.date));
  const corrections = (await db.query(`SELECT DISTINCT ON (c.timetable_id,c.meeting_id,c.occurs_on) c.*
    FROM timetable_changes c WHERE c.timetable_id=ANY($1::uuid[]) AND c.occurs_on BETWEEN $2 AND $3
    AND c.occurs_on <= $4 ORDER BY c.timetable_id,c.meeting_id,c.occurs_on,c.recorded_at DESC,c.id DESC`,
  [input.published.map(v => v.id),monday,addDays(monday,6),campusToday()])).rows;
  const byOffering = new Map(input.offerings.map(o => [o.id,o]));
  let minutes = 0;
  for (const schedule of input.published) {
    for (const meeting of schedule.meetings) {
      const offering = byOffering.get(meeting.offering_id);
      if (!offering) continue;
      const correction = corrections.find(c => c.timetable_id === schedule.id && c.meeting_id === meeting.id &&
        weekday(c.occurs_on) === meeting.weekday);
      const date = addDays(monday,meeting.weekday-1);
      if (date > campusToday() || date < input.term.starts_on || date > input.term.ends_on ||
        schedule.starts_on && (date<schedule.starts_on || date>schedule.ends_on)) continue;
      if ((correction ? correction.replacement_teacher_id : meeting.teacher_id) === teacherId) {
        minutes += creditedMinutes(input,offering,meeting.end_minute-meeting.start_minute);
      }
    }
  }
  return { week_of:monday,actual_teaching_hours:hours(minutes) };
}
