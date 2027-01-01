import { one } from './db.js';
import { addDays,weekday } from './academic-load.js';

const minute = 60000;
const formatter = new Intl.DateTimeFormat('en-CA',{ timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit' });
export const localDate = time => formatter.format(new Date(time));
export const localTime = (date,minutes) => Date.parse(date+'T00:00:00+05:30')+minutes*minute;
export const iso = time => new Date(time).toISOString();
export const asTime = value => new Date(value).getTime();
export const overlaps = (a,b) => a.start<b.end && b.start<a.end;

export const defaultCampusSettings = {
  cleaning_minutes:15,direct_capacity:60,emergency_contact:'',working_start:540,working_end:1020,
  targets:{ critical:[15,240],high:[60,480],normal:[240,1440],low:[480,4800] },
  critical_terms:['spark','smoke','gas','water near wiring'],version:0
};
export async function operationsSettings(db,campusId) {
  return await one(db,'SELECT * FROM campus_operations_settings WHERE campus_id=$1',[campusId]) ?? defaultCampusSettings;
}

export function deadlines(start,priority,settings) {
  const [response,resolution] = settings.targets[priority];
  const due = minutes=>{
    if (priority==='critical') return iso(start+minutes*minute);
    let date = localDate(start);
    let remaining = minutes*minute;
    let from = start;
    for (;;) {
      const end = localTime(date,settings.working_end);
      const begin = Math.max(from,localTime(date,settings.working_start));
      if (weekday(date)<=5 && begin<end) {
        if (remaining<=end-begin) return iso(begin+remaining);
        remaining-=end-begin;
      }
      date = addDays(date,1);
      from = localTime(date,0);
    }
  };
  return { response_due_at:due(response),resolution_due_at:due(resolution) };
}

export function requestPriority(category,description,settings) {
  const normalized = description.toLowerCase();
  const critical = settings.critical_terms.some(term=>{
    const word = term.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    return new RegExp('\\b'+word+'(?:s|ing)?\\b','iu').test(normalized);
  });
  if (critical) return 'critical';
  if (category==='electrical' || /\b(?:no power|power loss|power outage)\b/u.test(normalized)) return 'high';
  if (category==='furniture' || /\bpaint\b/u.test(normalized)) return 'low';
  return 'normal';
}

export async function bookingWindow(db,campusId,start,end,{ excludeId=null }={}) {
  const first = localDate(start);
  const last = localDate(end);
  const timetable = (await db.query(`SELECT v.id,v.number,v.meetings,t.starts_on,t.ends_on FROM timetable_versions v
    JOIN academic_terms t ON t.id=v.term_id WHERE v.status='published' AND v.campus_id=$1 AND t.ends_on >= $2 AND t.starts_on <= $3`,
  [campusId,first,last])).rows;
  const bookings = (await db.query(`SELECT id,room_id,starts_at,blocked_until FROM room_bookings
    WHERE campus_id=$1 AND status IN ('pending','confirmed') AND tstzrange(starts_at,blocked_until,'[)') && tstzrange($2,$3,'[)')
      AND ($4::uuid IS NULL OR id<>$4)`,[campusId,iso(start),iso(end),excludeId])).rows;
  const blocks = bookings.map(b=>({ id:b.id,room_id:b.room_id,start:asTime(b.starts_at),end:asTime(b.blocked_until),source:'booking' }));
  for (let date=first;date<=last;date=addDays(date,1)) {
    for (const schedule of timetable) {
      if (date<schedule.starts_on || date>schedule.ends_on) continue;
      const day = weekday(date);
      for (const m of schedule.meetings) {
        if (day!==m.weekday) continue;
        const block = { room_id:m.room_id,start:localTime(date,m.start_minute),end:localTime(date,m.end_minute),
          source:'timetable',version:schedule.number };
        if (overlaps(block,{ start,end })) blocks.push(block);
      }
    }
  }
  return blocks.sort((a,b)=>a.start-b.start);
}

export async function reconcileBookingRisks(db,ctx,row,term) {
  const bookings = (await db.query(`SELECT * FROM room_bookings WHERE campus_id=$1 AND status IN ('pending','confirmed')
    AND blocked_until>=clock_timestamp() AND starts_at < $2::date::timestamp AT TIME ZONE 'Asia/Kolkata'
    AND blocked_until > $3::date::timestamp AT TIME ZONE 'Asia/Kolkata' FOR UPDATE`,
  [row.campus_id,addDays(term.ends_on,1),term.starts_on])).rows;
  for (const booking of bookings) {
    const start = asTime(booking.starts_at);
    const end = asTime(booking.blocked_until);
    let cause;
    for (let date=localDate(start);date<=localDate(end);date=addDays(date,1)) {
      if (date<term.starts_on || date>term.ends_on) continue;
      if (row.meetings.some(m=>m.room_id===booking.room_id && m.weekday===weekday(date) &&
        overlaps({ start,end },{ start:localTime(date,m.start_minute),end:localTime(date,m.end_minute) }))) {
        cause='Published timetable v'+row.number+' occupies this room during the booking or its cleaning buffer.';
        break;
      }
    }
    if (!cause) continue;
    await db.query(`UPDATE room_bookings SET status='at_risk',risk_cause=$2,version=version+1 WHERE id=$1`,[booking.id,cause]);
    await bookingEvent(db,ctx,booking.id,'at_risk',{ cause,timetable_id:row.id,previous_status:booking.status });
  }
}

export async function bookingEvent(db,ctx,id,action,details={}) {
  await db.query(`INSERT INTO room_booking_events (organization_id,booking_id,actor_id,action,details)
    VALUES ($1,$2,$3,$4,$5)`,[ctx.organizationId,id,ctx.actorId,action,details]);
}

export async function requestEvent(db,ctx,id,action,note=null) {
  await db.query(`INSERT INTO service_request_events (organization_id,request_id,actor_id,action,note)
    VALUES ($1,$2,$3,$4,$5)`,[ctx.organizationId,id,ctx.actorId,action,note]);
}

export async function escalateCampusRequests(run,ctx) {
  await run(async db=>{
    const overdue = (await db.query(`UPDATE service_requests SET escalated_at=clock_timestamp(),
      status=CASE WHEN technician_id IS NULL THEN 'waiting' ELSE status END,version=version+1
      WHERE status NOT IN ('resolved','closed') AND escalated_at IS NULL AND
        (resolution_due_at<clock_timestamp() OR (first_response_at IS NULL AND response_due_at<clock_timestamp()))
      RETURNING id`)).rows;
    for (const r of overdue) await requestEvent(db,ctx,r.id,'escalated','Target missed. Campus administration review required.');
  });
}
