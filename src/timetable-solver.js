import { setImmediate } from 'node:timers/promises';
import { hours, intersects, workloadTotals } from './academic-load.js';
import { checkTimetable, matchingTeacherIds, occupiedTimes, resourcesClash, roomFits, scheduleIndex, splitAssignments } from './timetable-checker.js';

const placement = m => [m.offering_id,m.weekday,m.start_minute,m.end_minute,m.teacher_id,m.room_id].join(':');

export function compareMeetings(before,after) {
  const previous = new Map(before.map(m=>[m.id,m]));
  const current = new Map(after.map(m=>[m.id,m]));
  const updates = after.flatMap(m=> {
    const old = previous.get(m.id);
    return !old || placement(old)!==placement(m) ? [{ id:m.id,before:old ?? null,after:m }] : [];
  });
  const removals = before.filter(m=>!current.has(m.id));
  return [...updates,...removals.map(m=>({ id:m.id,before:m,after:null }))];
}

function slotsFor(input,offering) {
  return input.slots.map(slot=>({ ...slot,end_minute:slot.start_minute+offering.meeting_minutes }))
    .filter(slot=>occupiedTimes(input.slots,slot).length);
}

export function preflight(input,departmentId,meetings,external=[]) {
  const index = scheduleIndex(input);
  const schedules = new Map();
  const groups = Map.groupBy(meetings,m=>index.offerings.get(m.offering_id)?.room_kind);
  for (const [kind,items] of groups) {
    if (!kind) continue;
    const required = items.reduce((sum,m)=>sum+index.offerings.get(m.offering_id).meeting_minutes,0);
    const available = input.rooms.filter(r=>r.kind===kind).reduce((sum,r) => sum+
      input.slots.filter(s=>!external.some(m=>m.room_id===r.id && intersects(s,m)))
        .reduce((total,s)=>total+s.end_minute-s.start_minute,0),0);
    if (required>available) {
      const largest = [...items].sort((a,b)=>index.offerings.get(b.offering_id).meeting_minutes-index.offerings.get(a.offering_id).meeting_minutes);
      const blockers = [];
      let blocked = 0;
      for (const m of largest) {
        if (blocked>available) break;
        blockers.push(m.id);
        blocked += index.offerings.get(m.offering_id).meeting_minutes;
      }
      schedules.set(kind,{ code:'ROOM_HOURS',room_kind:kind,required_hours:hours(required),available_hours:hours(available),
        blocking_meetings:blockers,options:['Add a suitable room','Split across additional days','Reduce group size'] });
    }
  }
  const problems = [...schedules.values()];
  if (!input.slots.length) problems.push({ code:'NO_SLOTS',options:['Configure teaching slots'] });
  const days = Map.groupBy(input.slots,s=>s.weekday);
  if ([...days.values()].some(slots=>slots.some((s,i)=>i>0 && slots[i-1].end_minute>s.start_minute))) {
    problems.push({ code:'SLOT_OVERLAP',options:['Correct overlapping teaching slots'] });
  }
  for (const [id,items] of Map.groupBy(meetings,m=>m.offering_id)) {
    const o = index.offerings.get(id);
    if (!o || o.term_id!==input.term.id || o.department_id!==departmentId) {
      problems.push({ code:'OFFERING_SCOPE',blocking_meetings:[items[0].id] });
      continue;
    }
    const fitting = input.rooms.filter(r=>roomFits(r,o));
    if (!fitting.length) problems.push({ code:'ROOM_FIT',course:o.course,students:o.size,
      largest_room:Math.max(0,...input.rooms.filter(r=>r.kind===o.room_kind).map(r=>r.capacity)),blocking_meetings:[items[0].id],
      options:['Add a suitable room','Reduce group size'] });
    const approved = input.assignments.find(a=>a.offering_id===id)?.teacher_id;
    const teachers = matchingTeacherIds(input,o).filter(t=>!approved || t===approved);
    const validSlots = slotsFor(input,o);
    const coverage = teachers.map(teacherId=>{
      const available = validSlots.filter(s=>!(index.unavailable.get(teacherId) ?? []).some(r=>intersects(s,r)) &&
        !external.some(m=>m.teacher_id===teacherId && intersects(s,m)));
      const endByDay = new Map();
      let units=0;
      for (const s of available) {
        if ((endByDay.get(s.weekday) ?? 0)>s.start_minute) continue;
        units++;
        endByDay.set(s.weekday,s.end_minute);
      }
      return units;
    }).reduce((sum,count)=>sum+count,0);
    if (coverage<items.length) problems.push({ code:'TEACHER_COVERAGE',course:o.course,
      required_hours:hours(items.length*o.meeting_minutes),available_hours:hours(coverage*o.meeting_minutes),blocking_meetings:items.map(m=>m.id),
      options:['Assign an available qualified teacher','Train a teacher','Move the course'] });
  }
  return problems;
}

function lengthPenalty(items,gap) {
  let penalty = 0;
  for (const day of Map.groupBy(items,m=>m.weekday).values()) {
    day.sort((a,b)=>a.start_minute-b.start_minute);
    let end = day[0].end_minute;
    let length = end-day[0].start_minute;
    for (const m of day.slice(1)) {
      if (m.start_minute>end) {
        penalty += gap ? 2*Math.ceil((m.start_minute-end)/60) : 3*Math.ceil(Math.max(0,length-180)/60);
        length = 0;
      }
      length += Math.max(0,m.end_minute-Math.max(m.start_minute,end));
      end = Math.max(end,m.end_minute);
    }
    if (!gap) penalty += 3*Math.ceil(Math.max(0,length-180)/60);
  }
  return penalty;
}

export function timetablePenalty(input,meetings,baseline=[]) {
  const index = scheduleIndex(input);
  const previous = new Map(baseline.map(m=>[m.id,m]));
  let sum = baseline.length ? meetings.filter(m=>!previous.has(m.id) || placement(previous.get(m.id))!==placement(m)).length*5 : 0;
  for (const items of Map.groupBy(meetings,m=>m.teacher_id).values()) sum+=lengthPenalty(items,false);
  const sections = Map.groupBy(meetings,m=>index.offerings.get(m.offering_id)?.section_id);
  for (const items of sections.values()) {
    const groups = Map.groupBy(items,m=>index.offerings.get(m.offering_id)?.group_id);
    const whole = groups.get(null) ?? [];
    groups.delete(null);
    sum += groups.size ? [...groups.values()].reduce((p,list)=>p+lengthPenalty([...whole,...list],true),0) : lengthPenalty(items,true);
  }
  for (const m of meetings) {
    sum += input.timeRules.filter(r=>r.teacher_id===m.teacher_id && r.preference_weight && intersects(r,m))
      .reduce((cost,r)=>cost+r.preference_weight,0);
  }
  return sum;
}

function dateOrder(m,other) {
  return m.weekday-other.weekday || m.start_minute-other.start_minute || m.room_id.localeCompare(other.room_id) ||
    m.teacher_id.localeCompare(other.teacher_id);
}

export function meetingOptions(input,m,{ fixed = [], external = [], baseline = [], teacherConstraint, forceAssigned = true, index = scheduleIndex(input),deadline=Infinity } = {}) {
  const o = index.offerings.get(m.offering_id);
  if (!o) return [];
  const assigned = input.assignments.find(a=>a.offering_id===o.id)?.teacher_id;
  const teachers = matchingTeacherIds(input,o).filter(id=>teacherConstraint ? id===teacherConstraint :
    !forceAssigned || !assigned || id===assigned);
  const rooms = input.rooms.filter(r=>roomFits(r,o));
  const options = [];
  for (const slot of slotsFor(input,o)) {
    if (performance.now()>=deadline) break;
    for (const teacher_id of teachers) {
      if ((index.unavailable.get(teacher_id) ?? []).some(r=>intersects(slot,r))) continue;
      for (const room of rooms) {
        const candidate = { ...m,...slot,teacher_id,room_id:room.id };
        if ([...fixed,...external].some(b=>resourcesClash(candidate,b,o,index.offerings.get(b.offering_id)).length)) continue;
        const reference = baseline.find(b=>b.id===m.id);
        const preferred = m.start_minute===candidate.start_minute && m.weekday===candidate.weekday &&
          m.teacher_id===candidate.teacher_id && m.room_id===candidate.room_id;
        const change = baseline.length && (!reference || placement(reference)!==placement(candidate)) ? 5 : 0;
        const preference = input.timeRules.filter(r=>r.preference_weight && r.teacher_id===teacher_id && intersects(r,candidate))
          .reduce((sum,r)=>sum+r.preference_weight,0);
        options.push({ candidate,priority:change+preference,preferred });
      }
    }
  }
  return options.sort((a,b)=>a.priority-b.priority || Number(b.preferred)-Number(a.preferred) || dateOrder(a.candidate,b.candidate));
}

export async function solveTimetable(input,config,{ checkpoint=async()=>false,timeoutMs=58000 }={}) {
  const start = performance.now();
  const deadline = start+timeoutMs;
  const { departmentId,desired,fixed,baseline,maxChanges,original,engine='preference',constraints={},placements={} } = config;
  const index = scheduleIndex(input);
  const external = input.published.filter(v=>v.term_id===input.term.id && v.department_id!==departmentId).flatMap(v=>v.meetings);
  const jobs = desired.map(m=> {
    const preferred = placements[m.offering_id];
    const choices = meetingOptions(input,m,{ fixed,external,baseline,index,teacherConstraint:constraints[m.offering_id],deadline })
      .filter(({ candidate })=>!preferred || candidate.weekday===preferred.weekday && candidate.start_minute===preferred.start_minute &&
        candidate.room_id===preferred.room_id && candidate.teacher_id===preferred.teacher_id);
    const offering = index.offerings.get(m.offering_id);
    return { m,choices,size:offering?.size ?? 0,rooms:new Set(choices.map(c=>c.candidate.room_id)).size,
      teachers:new Set(choices.map(c=>c.candidate.teacher_id)).size };
  }).sort((a,b)=>a.rooms-b.rooms || a.teachers-b.teachers || b.size-a.size || a.choices.length-b.choices.length || a.m.id.localeCompare(b.m.id));
  const originalById = new Map(original.map(m=>[m.id,m]));
  const cost = m => !originalById.has(m.id) || placement(originalById.get(m.id))!==placement(m) ? 1 : 0;
  const fixedCost = fixed.reduce((sum,m)=>sum+cost(m),0);
  const remaining = [];
  const placed = [...fixed];
  let best = null;
  let prefix = { meetings:[...fixed],unplaced:[...desired],changes:fixedCost };
  let visited = 0;
  let stopped = false;
  let expired = false;
  let lastProgress = start;
  const nodeBudget = engine==='starter' ? 8000 : 22000;
  const baselineForCost = baseline ?? [];
  const validTeacherHours = candidate => {
    const totals = workloadTotals(input,{ meetings:placed,departmentId,assignments:splitAssignments(input,[...placed,...desired]) });
    return !totals.get(candidate.teacher_id)?.overload;
  };
  const run = async (position,changes) => {
    visited++;
    if (visited%32===0 || position===0) {
      const now = performance.now();
      if (now >= deadline || visited >= nodeBudget) { expired = true; return; }
      if (now-lastProgress>=300 || visited===1) {
        stopped = await checkpoint(best?.meetings.length ?? placed.length,fixed.length+desired.length);
        lastProgress = now;
      }
      if (stopped) return;
      await setImmediate();
    }
    if (maxChanges!==undefined && changes>maxChanges) return;
    if (best && placed.length+jobs.length-position<best.meetings.length) return;
    if (position===jobs.length) {
      const hard = checkTimetable(input,placed,{ departmentId,structure:true });
      if (hard.length) return;
      const penalty = timetablePenalty(input,placed,baselineForCost);
      const better = !best || placed.length>best.meetings.length ||
        placed.length===best.meetings.length && (maxChanges!==undefined
          ? changes<best.changes || changes===best.changes && penalty<best.penalty
          : penalty<best.penalty);
      if (better) best = { meetings:[...placed],unplaced:[...remaining],penalty,changes };
      return;
    }
    const item = jobs[position];
    const choices = engine==='preference' ? item.choices.map(choice=>({ ...choice,
      currentScore:timetablePenalty(input,[...placed,choice.candidate],baselineForCost) }))
      .sort((a,b)=>a.currentScore-b.currentScore || a.priority-b.priority) : item.choices;
    for (const { candidate } of choices) {
      if (stopped || expired || engine==='starter' && best?.unplaced.length===0 ||
        engine==='preference' && maxChanges!==undefined && best?.unplaced.length===0 && best.changes===fixedCost+desired.length &&
          jobs.every(j=>!originalById.has(j.m.id)) && best.penalty===0) break;
      if (placed.some(b=>resourcesClash(candidate,b,index.offerings.get(candidate.offering_id),index.offerings.get(b.offering_id)).length)) continue;
      const changed = changes+cost(candidate);
      if (maxChanges!==undefined && (changed>maxChanges || best?.unplaced.length===0 && changed>best.changes)) continue;
      placed.push(candidate);
      if (validTeacherHours(candidate)) {
        if (placed.length>prefix.meetings.length) {
          const ids = new Set(placed.map(m=>m.id));
          prefix = { meetings:[...placed],unplaced:desired.filter(m=>!ids.has(m.id)),changes:changed };
        }
        await run(position+1,changed);
      }
      placed.pop();
    }
    if (!stopped && !expired && (!best || best.unplaced.length>0)) {
      remaining.push(item.m);
      await run(position+1,changes);
      remaining.pop();
    }
  };
  await run(0,fixedCost);
  const prefixIsBetter = (stopped || expired) && prefix.meetings.length>(best?.meetings.length ?? 0) &&
    !checkTimetable(input,prefix.meetings,{ departmentId }).length;
  const result = prefixIsBetter || !best ? { ...prefix,penalty:timetablePenalty(input,prefix.meetings,baselineForCost) } : best;
  const hard = checkTimetable(input,result.meetings,{ departmentId,complete:!result.unplaced.length });
  return { ...result,hard,stopped,bounded:expired,runtime_ms:Math.round(performance.now()-start),visited,
    changed_meetings:compareMeetings(baselineForCost,result.meetings).filter(change=>change.after).length };
}

export function generationMeetings(input,departmentId,existing) {
  const old = Map.groupBy(existing,m=>m.offering_id);
  const list = [];
  for (const o of input.offerings.filter(o=>o.term_id===input.term.id && o.department_id===departmentId && o.enabled)) {
    for (let index=0;index<Math.ceil(o.weekly_minutes/o.meeting_minutes);index++) {
      list.push(old.get(o.id)?.[index] ?? { id:o.id+'-'+(index+1),offering_id:o.id,locked:false });
    }
  }
  return list;
}
