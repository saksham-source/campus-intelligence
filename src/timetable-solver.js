import { setImmediate } from 'node:timers/promises';
import { creditedMinutes, hours, intersects, workloadTotals } from './academic-load.js';
import { checkTimetable, externalMeetings, matchingTeacherIds, occupiedTimes, resourcesClash, roomFits, scheduleIndex, splitAssignments } from './timetable-checker.js';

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
  return [...input.slots].sort((a,b)=>a.weekday-b.weekday || a.start_minute-b.start_minute).map(slot=>({ ...slot,end_minute:slot.start_minute+offering.meeting_minutes }))
    .filter(slot=>occupiedTimes(input.slots,slot).length);
}

function availableSlotMinutes(slots,occupied,kind,id) {
  return slots.reduce((sum,s)=>sum+(occupied.some(m=>m[kind]===id && intersects(s,m)) ? 0 : s.end_minute-s.start_minute),0);
}

function shortfall(code,items,available,index,details) {
  const duration = m=>index.offerings.get(m.offering_id).meeting_minutes;
  const required = items.reduce((sum,m)=>sum+duration(m),0);
  if (required<=available) return undefined;
  // The longest meetings exhaust this upper bound with the fewest items.
  const blocking_meetings = [];
  let used = 0;
  for (const m of [...items].sort((a,b)=>duration(b)-duration(a) || a.id.localeCompare(b.id))) {
    used += duration(m);
    blocking_meetings.push(m.id);
    if (used>available) break;
  }
  return { code,...details,required_hours:hours(required),available_hours:hours(available),blocking_meetings };
}

const roomOptions = ['Add a suitable room','Split across additional days','Reduce group size'];
const teacherOptions = ['Assign an available qualified teacher','Review teaching and duty hours','Move the course'];

function eligibleTeachers(input,o,{ teacherConstraint,forceAssigned=true,existingTeachers=[] }={}) {
  const assigned = input.assignments.find(a=>a.offering_id===o.id)?.teacher_id;
  return matchingTeacherIds(input,o).filter(id=>teacherConstraint ? id===teacherConstraint :
    !forceAssigned || !assigned || id===assigned || existingTeachers.includes(id));
}

function validSlotCount(slots) {
  const endByDay = new Map();
  let count = 0;
  for (const s of slots) {
    if ((endByDay.get(s.weekday) ?? 0)>s.start_minute) continue;
    count++;
    endByDay.set(s.weekday,s.end_minute);
  }
  return count;
}

export function preflight(input,departmentId,meetings,external=[],{
  fixed=[],constraints={},placements={},repair=false
}={}) {
  const index = scheduleIndex(input);
  const problems = [];
  const seen = new Set();
  const days = Map.groupBy(input.slots,s=>s.weekday);
  if (!input.slots.length) return [{ code:'NO_SLOTS',options:['Configure teaching slots'] }];
  for (const slots of days.values()) slots.sort((a,b)=>a.start_minute-b.start_minute);
  if (input.slots.some(s=>s.weekday<1 || s.weekday>7 || s.start_minute<0 || s.end_minute<=s.start_minute || s.end_minute>1440)) {
    return [{ code:'INVALID_SLOTS',options:['Correct the configured teaching slots'] }];
  }
  if ([...days.values()].some(slots=>slots.some((s,i)=>i>0 && slots[i-1].end_minute>s.start_minute))) {
    return [{ code:'SLOT_OVERLAP',options:['Correct overlapping teaching slots'] }];
  }
  if (input.timeRules.some(r=>r.preference_weight!=null &&
    (!Number.isInteger(r.preference_weight) || r.preference_weight<1 || r.preference_weight>5))) {
    problems.push({ code:'PREFERENCE_WEIGHT',options:['Use a whole-number preference weight from 1 to 5'] });
  }
  const all = [...fixed,...meetings].filter(m=>{
    const o = index.offerings.get(m.offering_id);
    if (seen.has(m.id)) {
      problems.push({ code:'DUPLICATE_MEETING',blocking_meetings:[m.id] });
      return false;
    }
    seen.add(m.id);
    if (!o || o.term_id!==input.term.id || o.department_id!==departmentId) {
      problems.push({ code:'OFFERING_SCOPE',blocking_meetings:[m.id] });
      return false;
    }
    if (!Number.isInteger(o.meeting_minutes) || o.meeting_minutes<=0 ||
      o.weekly_minutes<o.meeting_minutes || o.weekly_minutes%o.meeting_minutes!==0) {
      problems.push({ code:'COURSE_DURATION',course:o.course,blocking_meetings:[m.id],
        options:['Make weekly hours a whole number of meetings'] });
      return false;
    }
    return true;
  });
  const typeHours = Map.groupBy(all,m=>index.offerings.get(m.offering_id).room_kind);
  for (const [kind,items] of typeHours) {
    const available = input.rooms.filter(r=>r.kind===kind)
      .reduce((sum,r)=>sum+availableSlotMinutes(input.slots,external,'room_id',r.id),0);
    const blocker = shortfall('ROOM_HOURS',items,available,index,{ room_kind:kind,options:roomOptions });
    if (blocker) problems.push(blocker);
  }
  const movable = new Set(meetings.map(m=>m.offering_id));
  const assigned = splitAssignments(input,all).filter(a=>!movable.has(a.offering_id));
  const totals = workloadTotals(input,{ departmentId,meetings:fixed,assignments:assigned });
  const teacherMinutes = id=>{
    const load = totals.get(id);
    const ceiling = input.exceptions.reduce((limit,e)=>e.teacher_id===id ? Math.max(limit,e.approved_minutes) : limit,load.limit);
    return Math.max(0,ceiling-load.total);
  };
  const occupied = [...external,...fixed];
  const fixedIds = new Set(fixed.map(m=>m.id));
  const pools = [];
  for (const [id,items] of Map.groupBy(all.filter(m=>!fixedIds.has(m.id)),m=>m.offering_id)) {
    const o = index.offerings.get(id);
    const hint = placements[id];
    const rooms = input.rooms.filter(r=>roomFits(r,o) && (!hint || r.id===hint.room_id));
    const context = { course:o.course,room_kind:o.room_kind };
    if (hint && constraints[id] && hint.teacher_id!==constraints[id]) {
      problems.push({ code:'PLACEMENT_TEACHER',...context,blocking_meetings:[items[0].id],
        options:['Use the same teacher in the placement and teacher constraints'] });
      continue;
    }
    if (!rooms.length) {
      problems.push({ code:'ROOM_FIT',...context,students:o.size,
        largest_room:Math.max(0,...input.rooms.filter(r=>r.kind===o.room_kind).map(r=>r.capacity)),
        blocking_meetings:[items[0].id],options:roomOptions });
      continue;
    }
    const slots = slotsFor(input,o).filter(s=>!hint || s.weekday===hint.weekday && s.start_minute===hint.start_minute);
    if (!slots.length) {
      problems.push({ code:'NO_CONTIGUOUS_SLOT',...context,required_hours:hours(o.meeting_minutes),available_hours:0,
        blocking_meetings:[items[0].id],options:['Configure contiguous teaching slots'] });
      continue;
    }
    const teachers = eligibleTeachers(input,o,{ teacherConstraint:constraints[id] ?? hint?.teacher_id,
      forceAssigned:!repair });
    const factor = creditedMinutes(input,o,60)/60;
    const coverage = teachers.reduce((sum,teacherId)=>{
      const usable = slots.filter(s=>!(index.unavailable.get(teacherId) ?? []).some(r=>intersects(s,r)) &&
        !occupied.some(m=>m.teacher_id===teacherId && intersects(s,m)));
      const max = factor>0 ? Math.floor(teacherMinutes(teacherId)/(factor*o.meeting_minutes)) : Infinity;
      return sum+Math.min(max,validSlotCount(usable))*o.meeting_minutes;
    },0);
    const blocker = shortfall('TEACHER_COVERAGE',items,coverage,index,{ ...context,options:teacherOptions });
    if (blocker) problems.push(blocker);
    pools.push({ items,roomKind:o.room_kind,rooms:rooms.map(r=>r.id).sort(),teachers:[...teachers].sort(),factor });
  }

  const addPools = (kind,code,options,budget)=>{
    const buckets = Map.groupBy(pools,p=>JSON.stringify([p[kind],kind==='teachers' ? p.factor : 1]));
    for (const group of buckets.values()) {
      if (group.length<2 && kind==='teachers') continue;
      const [{ factor,roomKind,[kind]:resources }] = group;
      if (!resources.length || kind==='rooms' && resources.length===input.rooms.filter(r=>r.kind===roomKind).length &&
        problems.some(f=>f.code==='ROOM_HOURS' && f.room_kind===roomKind)) continue;
      const available = resources.reduce((sum,id)=>sum+budget(id,factor),0);
      const items = group.flatMap(entry=>entry.items);
      const blocker = shortfall(code,items,available,index,{ options });
      if (blocker) problems.push(blocker);
    }
  };
  addPools('rooms','FITTING_ROOM_HOURS',roomOptions,id=>availableSlotMinutes(input.slots,occupied,'room_id',id));
  addPools('teachers','TEACHER_COVERAGE',teacherOptions,(id,factor)=>factor>0 ? teacherMinutes(id)/factor : Infinity);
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
  let sum = baseline.length ? compareMeetings(baseline,meetings).length*5 : 0;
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
  const teachers = eligibleTeachers(input,o,{ teacherConstraint,forceAssigned });
  const rooms = input.rooms.filter(r=>roomFits(r,o));
  const options = [];
  const occupied = [...fixed,...external];
  const reference = baseline.find(b=>b.id===m.id);
  const preferences = Map.groupBy(input.timeRules.filter(r=>r.preference_weight),r=>r.teacher_id);
  let checked = 0;
  search: for (const slot of slotsFor(input,o)) {
    if (performance.now()>=deadline) break;
    for (const teacher_id of teachers) {
      if ((index.unavailable.get(teacher_id) ?? []).some(r=>intersects(slot,r))) continue;
      for (const room of rooms) {
        if (++checked%64===0 && performance.now()>=deadline) break search;
        const candidate = { ...m,...slot,teacher_id,room_id:room.id };
        if (occupied.some(b=>resourcesClash(candidate,b,o,index.offerings.get(b.offering_id)).length)) continue;
        const preferred = m.start_minute===candidate.start_minute && m.weekday===candidate.weekday &&
          m.teacher_id===candidate.teacher_id && m.room_id===candidate.room_id;
        const change = baseline.length && (!reference || placement(reference)!==placement(candidate)) ? 5 : 0;
        const preference = (preferences.get(teacher_id) ?? []).filter(r=>intersects(r,candidate))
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
  const external = externalMeetings(input,departmentId);
  const jobs = [];
  const total = fixed.length+desired.length;
  let lastProgress = start;
  let stopped = await checkpoint(fixed.length,total);
  let expired = false;
  for (const m of desired) {
    if (stopped || performance.now()>=deadline) {
      expired = !stopped;
      break;
    }
    const preferred = placements[m.offering_id];
    const choices = meetingOptions(input,m,{ fixed,external,baseline,index,teacherConstraint:constraints[m.offering_id],
      forceAssigned:maxChanges===undefined,deadline })
      .filter(({ candidate })=>!preferred || candidate.weekday===preferred.weekday && candidate.start_minute===preferred.start_minute &&
        candidate.room_id===preferred.room_id && candidate.teacher_id===preferred.teacher_id);
    const offering = index.offerings.get(m.offering_id);
    jobs.push({ m,choices,size:offering?.size ?? 0,rooms:new Set(choices.map(c=>c.candidate.room_id)).size,
      teachers:new Set(choices.map(c=>c.candidate.teacher_id)).size });
    if (performance.now()-lastProgress>=300) {
      stopped = await checkpoint(fixed.length,total);
      lastProgress = performance.now();
    }
  }
  jobs.sort((a,b)=>a.rooms-b.rooms || a.teachers-b.teachers || b.size-a.size ||
    a.choices.length-b.choices.length || a.m.id.localeCompare(b.m.id));
  const originalById = new Map(original.map(m=>[m.id,m]));
  const cost = m => !originalById.has(m.id) || placement(originalById.get(m.id))!==placement(m) ? 1 : 0;
  const plannedIds = new Set([...fixed,...desired].map(m=>m.id));
  const removed = original.filter(m=>!plannedIds.has(m.id)).length;
  const fixedCost = fixed.reduce((sum,m)=>sum+cost(m),removed);
  const remaining = [];
  const placed = [...fixed];
  let best = null;
  let prefix = { meetings:[...fixed],unplaced:[...desired],changes:fixedCost };
  let visited = 0;
  const nodeBudget = engine==='starter' ? 8000 : 22000;
  const baselineForCost = baseline ?? [];
  const movable = new Set(desired.map(m=>m.offering_id));
  const provisionalAssignments = splitAssignments(input,[...fixed,...desired]).filter(a=>!movable.has(a.offering_id));
  const validTeacherHours = candidate => {
    const totals = workloadTotals(input,{ meetings:placed,departmentId,assignments:provisionalAssignments });
    return !totals.get(candidate.teacher_id)?.overload;
  };
  const run = async (position,changes) => {
    visited++;
    if (stopped || expired) return;
    if (visited%32===0 || position===0) {
      const now = performance.now();
      if (now >= deadline || visited >= nodeBudget) { expired = true; return; }
      if (now-lastProgress>=300 || visited===1) {
        stopped = await checkpoint(Math.max(best?.meetings.length ?? 0,prefix.meetings.length),total);
        lastProgress = now;
      }
      if (stopped) return;
      await setImmediate();
    }
    if (maxChanges!==undefined && changes>maxChanges) return;
    if (best && placed.length+jobs.length-position<best.meetings.length) return;
    if (position===jobs.length) {
      const hard = checkTimetable(input,placed,{ departmentId,complete:remaining.length===0 });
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
    const choices = [];
    for (const choice of item.choices) {
      if (performance.now()>=deadline) { expired=true; return; }
      choices.push({ ...choice, score:engine==='preference'
        ? timetablePenalty(input,[...placed,choice.candidate],baselineForCost) : choice.priority });
    }
    choices.sort((a,b)=>(maxChanges===undefined ? 0 : cost(a.candidate)-cost(b.candidate)) || a.score-b.score);
    for (const { candidate } of choices) {
      if (stopped || expired || engine==='starter' && best?.unplaced.length===0) break;
      if (performance.now()>=deadline) { expired=true; break; }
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
  if (jobs.length===desired.length) await run(0,fixedCost);
  const prefixIsBetter = (stopped || expired) && prefix.meetings.length>(best?.meetings.length ?? 0) &&
    !checkTimetable(input,prefix.meetings,{ departmentId }).length;
  const result = prefixIsBetter || !best ? { ...prefix,penalty:timetablePenalty(input,prefix.meetings,baselineForCost) } : best;
  const hard = checkTimetable(input,result.meetings,{ departmentId,complete:!result.unplaced.length });
  return { ...result,hard,stopped,bounded:expired,runtime_ms:Math.round(performance.now()-start),visited,
    changed_meetings:maxChanges===undefined ? compareMeetings(baselineForCost,result.meetings).length : result.changes };
}

export function generationMeetings(input,departmentId,existing) {
  const old = Map.groupBy(existing,m=>m.offering_id);
  const list = [];
  for (const o of input.offerings.filter(o=>o.term_id===input.term.id && o.department_id===departmentId && o.enabled)) {
    for (let index=0;index<(o.meeting_minutes>0 ? Math.ceil(o.weekly_minutes/o.meeting_minutes) : 1);index++) {
      list.push(old.get(o.id)?.[index] ?? { id:o.id+'-'+(index+1),offering_id:o.id,locked:false });
    }
  }
  return list;
}
