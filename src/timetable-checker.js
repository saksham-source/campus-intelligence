import { hours, intersects, qualifies, teacherActive, workloadTotals } from './academic-load.js';

export function timeLabel(minute) {
  return String(Math.floor(minute/60)).padStart(2,'0') + ':' + String(minute%60).padStart(2,'0');
}

export function occupiedTimes(slots,meeting) {
  const range = slots.filter(s => s.weekday===meeting.weekday &&
    s.start_minute>=meeting.start_minute && s.end_minute<=meeting.end_minute);
  return range.length && range[0].start_minute===meeting.start_minute && range.at(-1).end_minute===meeting.end_minute &&
    range.every((s,i)=>!i || range[i-1].end_minute===s.start_minute) ? range : [];
}

export function scheduleIndex(input) {
  return {
    offerings:new Map(input.offerings.map(o=>[o.id,o])),
    rooms:new Map(input.rooms.map(r=>[r.id,r])),
    teachers:new Map(input.teachers.map(t=>[t.teacher_id,t])),
    qualifications:new Set(input.qualifications.map(q=>q.teacher_id+':'+q.course_id)),
    unavailable:Map.groupBy(input.timeRules.filter(r=>r.absence_category),r=>r.teacher_id)
  };
}

export function roomFits(room,offering) {
  return room && room.kind===offering.room_kind && room.capacity>=offering.size &&
    offering.equipment.every(item=>room.equipment.includes(item));
}

export function resourcesClash(a,b,aOffering,bOffering) {
  if (!intersects(a,b)) return [];
  const conflicts = [];
  if (a.teacher_id===b.teacher_id) conflicts.push('TEACHER_CLASH');
  if (a.room_id===b.room_id) conflicts.push('ROOM_CLASH');
  if (aOffering && bOffering && aOffering.section_id===bOffering.section_id) {
    if (!aOffering.group_id || !bOffering.group_id) conflicts.push('SECTION_CLASH');
    else if (aOffering.group_id===bOffering.group_id) conflicts.push('GROUP_CLASH');
  }
  return conflicts;
}

const clashMessage = {
  TEACHER_CLASH:'Teacher is already teaching at this time.',
  ROOM_CLASH:'Room is already occupied at this time.',
  SECTION_CLASH:'A whole-section meeting overlaps another meeting for the section.',
  GROUP_CLASH:'The lab group is already attending a meeting at this time.'
};

export function checkTimetable(input,meetings,{ departmentId,sectionId,complete=false,structure=true } = {}) {
  const index = scheduleIndex(input);
  const findings = new Map();
  const add = (code,ids,message,fields={}) => {
    const meeting_ids = [...new Set(ids)].sort();
    const id = [code,...meeting_ids,fields.resource_id ?? ''].filter(Boolean).join(':');
    findings.set(id,{ id,code,meeting_ids,message,...fields });
  };
  const external = input.published.filter(v=>v.term_id===input.term.id && v.department_id!==departmentId).flatMap(v=>v.meetings);
  const current = [...meetings,...external];
  const selected = m => !sectionId || index.offerings.get(m.offering_id)?.section_id===sectionId;
  const localIds = new Set(meetings.filter(selected).map(m=>m.id));
  const used = new Set();
  const minutes = new Map();
  const sectionMinutes = new Map();
  const bucket = new Map();
  for (const m of current) {
    const o = index.offerings.get(m.offering_id);
    const room = index.rooms.get(m.room_id);
    if (localIds.has(m.id)) {
      if (used.has(m.id)) add('DUPLICATE_MEETING',[m.id],'Meeting ID is already used.');
      used.add(m.id);
      if (!o || o.term_id!==input.term.id || departmentId && o.department_id!==departmentId) {
        add('OFFERING_SCOPE',[m.id],'Meeting references an offering outside this timetable.');
      } else {
        if (m.end_minute-m.start_minute!==o.meeting_minutes || !occupiedTimes(input.slots,m).length) {
          add('INVALID_SLOT',[m.id],'Meeting must fit contiguous configured slots.');
        }
        if (!room || room.kind!==o.room_kind) add('ROOM_TYPE',[m.id],'The room does not match the required type.');
        if (room && room.capacity<o.size) add('ROOM_CAPACITY',[m.id],
          `${o.section}${o.group_name ? ' · '+o.group_name : ''} has ${o.size} students and ${room.name} has ${room.capacity} seats.`,
          { students:o.size,capacity:room.capacity });
        if (room && o.equipment.some(item=>!room.equipment.includes(item))) {
          add('ROOM_EQUIPMENT',[m.id],'The room is missing required equipment.',{ equipment:o.equipment.filter(item=>!room.equipment.includes(item)) });
        }
        if (!teacherActive(input,m.teacher_id) || !qualifies(input,m.teacher_id,o)) {
          add('NOT_QUALIFIED',[m.id],'The teacher must be active and qualified for the course.');
        }
        if ((index.unavailable.get(m.teacher_id) ?? []).some(r=>intersects(r,m))) {
          add('TEACHER_UNAVAILABLE',[m.id],'The teacher is unavailable for part of the meeting.');
        }
        minutes.set(o.id,(minutes.get(o.id) ?? 0)+m.end_minute-m.start_minute);
        const key = o.section_id+':'+o.course_id;
        if (!sectionMinutes.has(key)) sectionMinutes.set(key,new Map());
        const variants = sectionMinutes.get(key);
        const group = o.group_id ?? '';
        variants.set(group,[...(variants.get(group) ?? []),m.id]);
      }
    }
    const day = bucket.get(m.weekday) ?? [];
    day.push(m);
    bucket.set(m.weekday,day);
  }
  for (const day of bucket.values()) {
    day.sort((a,b)=>a.start_minute-b.start_minute);
    for (let i=0;i<day.length;i++) {
      const a = day[i];
      for (let j=i+1;j<day.length && day[j].start_minute<a.end_minute;j++) {
        const b = day[j];
        if (!localIds.has(a.id) && !localIds.has(b.id)) continue;
        for (const code of resourcesClash(a,b,index.offerings.get(a.offering_id),index.offerings.get(b.offering_id))) {
          // The peer from another department can be identified internally without exposing its placement.
          add(code,[a.id,b.id],clashMessage[code]);
        }
      }
    }
  }
  if (structure) {
    const scopedOfferings = input.offerings.filter(o=>o.term_id===input.term.id && o.department_id===departmentId &&
      (!sectionId || o.section_id===sectionId));
    const children = Map.groupBy(scopedOfferings.filter(o=>o.parent_id),o=>o.parent_id);
    for (const o of scopedOfferings) {
      const variants = sectionMinutes.get(o.section_id+':'+o.course_id);
      const split = variants && [...variants.keys()].some(Boolean);
      const relevant = !o.parent_id && children.has(o.id) ? !split : o.parent_id ? split : o.enabled;
      const actual = minutes.get(o.id) ?? 0;
      const ids = meetings.filter(m=>m.offering_id===o.id).map(m=>m.id);
      if (actual && (!relevant || actual>o.weekly_minutes)) {
        add('COURSE_HOURS',ids,'The course has overlapping whole-section and split plans or too many hours.',{ resource_id:o.id });
      } else if (complete && relevant && actual!==o.weekly_minutes) {
        add('UNPLACED_HOURS',ids,'Place all required course hours before approval.',{
          resource_id:o.id,required_hours:hours(o.weekly_minutes),placed_hours:hours(actual) });
      }
      if (!o.parent_id && children.has(o.id) && split && complete) {
        const groupIds = new Set(children.get(o.id).map(child=>child.group_id));
        const missing = input.roster.filter(r=>r.section_id===o.section_id && !groupIds.has(r.group_id)).length;
        if (missing) add('UNGROUPED_STUDENTS',[],`${missing} students need a group in the split plan.`,{ resource_id:o.id,students:missing });
      }
    }
  }
  const scheduledTeachers = new Set(meetings.filter(selected).map(m=>m.teacher_id));
  const adjusted = splitAssignments(input,meetings);
  const totals = workloadTotals(input,{ meetings,departmentId,assignments:adjusted });
  for (const row of totals.values()) {
    if (row.overload && scheduledTeachers.has(row.teacher_id)) {
      add('LOAD_LIMIT',meetings.filter(m=>m.teacher_id===row.teacher_id && selected(m)).map(m=>m.id),
        `${row.name} would teach ${hours(row.total)} of ${hours(row.limit)} approved weekly hours.`,
        { resource_id:row.teacher_id,total_hours:hours(row.total),limit_hours:hours(row.limit) });
    }
  }
  return [...findings.values()].sort((a,b)=>a.code.localeCompare(b.code)||a.id.localeCompare(b.id));
}

export function splitAssignments(input,meetings) {
  const offeringById = new Map(input.offerings.map(o=>[o.id,o]));
  const placed = new Set(meetings.map(m=>m.offering_id));
  const splitParents = new Set([...placed].map(id=>offeringById.get(id)?.parent_id).filter(Boolean));
  return input.assignments.filter(a=>!splitParents.has(a.offering_id) &&
    (!offeringById.get(a.offering_id)?.parent_id || !placed.has(offeringById.get(a.offering_id).parent_id)));
}

export function matchingTeacherIds(input,offering) {
  const qualified = new Set(input.qualifications.filter(q=>q.course_id===offering.course_id &&
    q.department_id===offering.department_id).map(q=>q.teacher_id));
  return input.teachers.filter(t=>t.available && qualified.has(t.teacher_id)).map(t=>t.teacher_id);
}
