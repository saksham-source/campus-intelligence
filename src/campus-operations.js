import { z } from 'zod';
import { audit } from './audit.js';
import { one } from './db.js';
import { checkVersion, label, missing, parse, Problem, reason, uuid, wantedVersion } from './errors.js';
import { allows, requirePermission } from './permissions.js';
import { checkedUpload, queueFile, readCheckedFile } from './storage.js';
import { addDays, lockAcademics } from './academic-load.js';
import { asTime, bookingEvent, bookingWindow, deadlines, iso, localTime,
  operationsSettings, overlaps, requestEvent, requestPriority } from './campus-calendar.js';
import { csvDownload } from './workload-routes.js';

const category = z.enum(['electrical','water','equipment','furniture','cleaning','other']);
const priority = z.enum(['critical','high','normal','low']);
const criteria = {
  starts_at:z.iso.datetime({ offset:true }),
  ends_at:z.iso.datetime({ offset:true }),
  attendees:z.number().int().min(1).max(10000),
  equipment:z.array(label).max(20).default([])
};
const bookingInput = z.strictObject({ ...criteria,room_id:uuid,purpose:z.string().trim().min(5).max(200).regex(/^[^\p{Cc}]+$/u) });
const requestInput = z.strictObject({
  room_id:uuid,category,description:z.string().trim().min(10).max(2000).refine(s=>!/[^\S\r\n\t ]|[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/u.test(s))
});
const targets = z.strictObject(Object.fromEntries(['critical','high','normal','low'].map(p=>[
  p,z.tuple([z.number().int().min(1).max(14400),z.number().int().min(1).max(28800)]).refine(([first,last])=>first<=last)
])));
const settingsInput = z.strictObject({ cleaning_minutes:z.number().int().min(0).max(120),
  direct_capacity:z.number().int().min(1).max(1000),emergency_contact:z.string().trim().min(5).max(120).regex(/^[^\p{Cc}]+$/u),
  working_start:z.number().int().min(0).max(1439),working_end:z.number().int().min(1).max(1440),
  critical_terms:z.array(z.string().trim().toLowerCase().min(2).max(40).regex(/^[\p{L}\d ]+$/u)).min(1).max(30),
  targets }).refine(v=>v.working_end>v.working_start);

const hour = 3600000;
const minute = 60000;
const participates = (ctx,cap,row) => ctx.grants.some(g=>allows(ctx,cap,{ ...row,department_id:g.department_id }));
function permit(ctx,cap,row,type) {
  if (!participates(ctx,cap,row)) requirePermission(ctx,cap,{ type,id:row.id,scope:row });
}
async function visibleCampus(db,ctx,id,capability) {
  const row = await one(db,'SELECT organization_id,id,id AS campus_id,name FROM campuses WHERE id=$1',[id]);
  if (!row) throw missing('campus',id);
  const list = Array.isArray(capability) ? capability : [capability];
  if (!list.some(cap=>participates(ctx,cap,row))) throw missing('campus',id);
  return row;
}
const readRooms = async (db,campus,bookable=false)=>(await db.query(`SELECT id,organization_id,campus_id,name,capacity,kind,equipment,location,
  active,bookable FROM rooms WHERE campus_id=$1 AND active AND (NOT $2 OR bookable) ORDER BY capacity,name,id`,[campus,bookable])).rows;
async function roomAccess(db,ctx,id,cap,bookable=false) {
  const room = await one(db,'SELECT * FROM rooms WHERE id=$1 AND active AND (NOT $2 OR bookable)',[id,bookable]);
  if (!room) throw missing('room',id);
  permit(ctx,cap,room,'room');
  return room;
}
const fits = (room,data)=>Boolean(room && room.active && room.bookable && room.capacity>=data.attendees &&
  data.equipment.every(e=>room.equipment.includes(e)));
function validatedRange(data,buffer) {
  const start = asTime(data.starts_at);
  const end = asTime(data.ends_at);
  if (start<Date.now() || start>Date.now()+366*24*hour || end<=start || end-start>12*hour) {
    throw new Problem(422,'BOOKING_DURATION','Choose a future interval of up to 12 hours, including setup, within the next year.');
  }
  return { start,end,blocked:end+buffer*minute };
}

function publicBooking(row) {
  const { id,room_id,room,kind,starts_at,ends_at,blocked_until,attendees,equipment,purpose,status,version,risk_cause,replacement,requester_id } = row;
  return { id,room_id,room,kind,starts_at,ends_at,blocked_until,attendees,equipment,purpose,status,version,risk_cause,replacement,requester_id };
}

async function choices(db,campus,data,range,buffer,roomId,excludeId) {
  const duration = range.end-range.start;
  const rooms = (await readRooms(db,campus,true)).filter(r=>fits(r,data));
  const blocks = await bookingWindow(db,campus,range.start,range.start+28*hour,{ excludeId });
  const options = [];
  for (const room of rooms) {
    const busy = blocks.filter(b=>b.room_id===room.id);
    let start = range.start;
    for (const block of busy) {
      if (overlaps(block,{ start,end:start+duration+buffer*minute })) start=block.end;
    }
    if (start>range.start+16*hour) continue;
    options.push({ room_id:room.id,room:room.name,capacity:room.capacity,starts_at:iso(start),ends_at:iso(start+duration) });
  }
  const same = options.find(o=>o.room_id===roomId);
  const parallel = options.filter(o=>o.room_id!==roomId).sort((a,b)=>a.starts_at.localeCompare(b.starts_at)||a.capacity-b.capacity);
  return [same,...parallel].filter(Boolean).slice(0,2);
}
async function ensureRoom(db,room,data,range,buffer,excludeId=null) {
  if (!fits(room,data)) throw new Problem(422,'ROOM_FIT','Choose an active room with enough seats and the required equipment.',{
    fields:{ attendees:data.attendees,capacity:room?.capacity ?? null }
  });
  const blocks = await bookingWindow(db,room.campus_id,range.start,range.blocked,{ excludeId });
  const conflict = blocks.find(b=>b.room_id===room.id && overlaps(b,{ start:range.start,end:range.blocked }));
  if (conflict) throw new Problem(409,'ROOM_UNAVAILABLE','This room is occupied during the booking or cleaning buffer.',
    { fields:{ source:conflict.source,blocked_until:iso(conflict.end),
      alternatives:await choices(db,room.campus_id,data,range,buffer,room.id,excludeId) } });
}

async function bookingAccess(db,ctx,id) {
  const row = await one(db,`SELECT b.*,r.name AS room,r.kind FROM room_bookings b JOIN rooms r ON r.id=b.room_id WHERE b.id=$1`,[id]);
  if (!row || row.requester_id!==ctx.actorId && !participates(ctx,'bookings.approve',row)) throw missing('room_booking',id);
  return row;
}

const requestSelect = `SELECT q.*,r.name AS room,u.name AS technician, f.id AS photo_id,f.status AS photo_status
  FROM service_requests q JOIN rooms r ON r.id=q.room_id LEFT JOIN users u ON u.id=q.technician_id
  LEFT JOIN private_files f ON f.service_request_id=q.id AND f.status<>'deleted'`;
async function serviceAccess(db,ctx,id) {
  const row = await one(db,requestSelect+` WHERE q.id=$1 AND (q.requester_id=$2 OR q.technician_id=$2 OR
    EXISTS (SELECT FROM service_request_followers WHERE request_id=q.id AND user_id=$2) OR $3)`,[id,ctx.actorId,
    ctx.grants.some(g=>g.role==='campus_admin')]);
  if (!row) throw missing('service_request',id);
  const manager = participates(ctx,'service_requests.assign',row);
  const assigned = row.technician_id===ctx.actorId;
  if (!manager && !assigned && row.requester_id!==ctx.actorId && !await one(db,`SELECT request_id FROM service_request_followers
    WHERE request_id=$1 AND user_id=$2`,[id,ctx.actorId])) throw missing('service_request',id);
  return { row,manager,assigned,owner:row.requester_id===ctx.actorId };
}
function requestView(row,ctx,manager,assigned) {
  const { id,room_id,room,category,description,priority,status,response_due_at,resolution_due_at,first_response_at,
    resolved_at,escalated_at,technician,technician_id,created_at,version,photo_id,photo_status } = row;
  const owns = row.requester_id===ctx.actorId;
  return { id,room_id,room,category,description:owns||manager||assigned ? description : undefined,priority,status,response_due_at,
    resolution_due_at,first_response_at,resolved_at,escalated_at,technician,technician_id:manager ? technician_id : undefined,
    created_at,version,photo_id:owns||manager||assigned ? photo_id : undefined,
    photo_status:owns||manager||assigned ? photo_status : undefined,owner:owns };
}

export function campusOperationsRoutes(api,secure,{ settings,storage,rawFiles }) {
  api.get('/campus-operations/campuses',secure(async (db,ctx)=>{
    const rows = (await db.query('SELECT organization_id,id,id AS campus_id,name FROM campuses ORDER BY name')).rows;
    return { items:rows.filter(r=>['bookings.request','bookings.approve','service_requests.create','service_requests.assign'].some(c=>participates(ctx,c,r))) };
  }));
  api.get('/campus-operations/:campus/settings',secure(async (db,ctx,req)=>{
    const c = await visibleCampus(db,ctx,parse(uuid,req.params.campus),['bookings.approve','service_requests.assign']);
    return operationsSettings(db,c.id);
  }));
  api.put('/campus-operations/:campus/settings',secure(async (db,ctx,req)=>{
    const c = await visibleCampus(db,ctx,parse(uuid,req.params.campus),'bookings.approve');
    const data = parse(settingsInput,req.body);
    await lockAcademics(db,ctx.organizationId);
    const current = await operationsSettings(db,c.id);
    if (current.version) checkVersion(wantedVersion(req),current);
    const row = await one(db,`INSERT INTO campus_operations_settings
      (organization_id,campus_id,cleaning_minutes,direct_capacity,emergency_contact,working_start,working_end,targets,critical_terms)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (organization_id,campus_id) DO UPDATE SET
      cleaning_minutes=excluded.cleaning_minutes,direct_capacity=excluded.direct_capacity,emergency_contact=excluded.emergency_contact,
      working_start=excluded.working_start,working_end=excluded.working_end,targets=excluded.targets,critical_terms=excluded.critical_terms,
      version=campus_operations_settings.version+1 RETURNING *`,[ctx.organizationId,c.id,data.cleaning_minutes,data.direct_capacity,
      data.emergency_contact,data.working_start,data.working_end,data.targets,data.critical_terms]);
    await audit(db,ctx,'campus_desk.settings_changed','campus',c.id);
    return row;
  }));
  api.get('/campus-operations/:campus/rooms',secure(async (db,ctx,req)=>{
    const c = await visibleCampus(db,ctx,parse(uuid,req.params.campus),['bookings.request','bookings.approve','service_requests.create','service_requests.assign']);
    const settings = await operationsSettings(db,c.id);
    return { items:await readRooms(db,c.id),emergency_contact:settings.emergency_contact };
  }));
  api.get('/room-bookings/availability',secure(async (db,ctx,req)=>{
    const data = parse(z.strictObject({ campus_id:uuid,date:z.iso.date(),attendees:z.string().regex(/^[1-9]\d{0,3}$/).transform(Number).optional(),
      equipment:z.string().max(400).optional() }),req.query);
    await visibleCampus(db,ctx,data.campus_id,['bookings.request','bookings.approve']);
    if (data.date<'2000-01-01' || data.date>'2100-12-31') throw new Problem(422,'INVALID_DATE','Choose a calendar date from 2000 to 2100.');
    const { cleaning_minutes,direct_capacity } = await operationsSettings(db,data.campus_id);
    const start = localTime(data.date,0);
    const end = localTime(addDays(data.date,1),0);
    const equipment = data.equipment?.split(',').map(s=>s.trim()).filter(Boolean) ?? [];
    const rooms = (await readRooms(db,data.campus_id,true)).filter(r=>fits(r,{ attendees:data.attendees ?? 1,equipment }));
    const blocks = await bookingWindow(db,data.campus_id,start,end);
    return { items:rooms.map(r=>({ ...r,approval_required:r.kind==='hall'||r.capacity>direct_capacity,
      blocks:blocks.filter(b=>b.room_id===r.id).map(({ start,end,source })=>({ starts_at:iso(start),ends_at:iso(end),source })) })),
      cleaning_minutes,day_starts_at:iso(start) };
  }));
  api.get('/room-bookings',secure(async (db,ctx,req)=>{
    const id = parse(uuid,req.query.campus_id);
    const campus = await visibleCampus(db,ctx,id,['bookings.request','bookings.approve']);
    const rows = (await db.query(`SELECT b.*,r.name AS room,r.kind FROM room_bookings b JOIN rooms r ON r.id=b.room_id
      WHERE b.campus_id=$1 AND ($2 OR b.requester_id=$3)
      ORDER BY (b.status='at_risk') DESC,(b.starts_at>=clock_timestamp()) DESC,b.starts_at DESC,b.id LIMIT 150`,
    [id,participates(ctx,'bookings.approve',campus),ctx.actorId])).rows;
    return { items:rows.map(publicBooking) };
  }));
  api.post('/room-bookings',secure(async (db,ctx,req)=>{
    const data = parse(bookingInput,req.body);
    await lockAcademics(db,ctx.organizationId);
    const room = await roomAccess(db,ctx,data.room_id,'bookings.request',true);
    const config = await operationsSettings(db,room.campus_id);
    const range = validatedRange(data,config.cleaning_minutes);
    await ensureRoom(db,room,data,range,config.cleaning_minutes);
    const status = room.kind==='hall' || room.capacity>config.direct_capacity ? 'pending' : 'confirmed';
    const row = await one(db,`INSERT INTO room_bookings
      (organization_id,campus_id,room_id,requester_id,starts_at,ends_at,blocked_until,buffer_minutes,attendees,equipment,purpose,status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,[ctx.organizationId,room.campus_id,room.id,
      ctx.actorId,iso(range.start),iso(range.end),iso(range.blocked),config.cleaning_minutes,data.attendees,data.equipment,data.purpose,status]);
    await bookingEvent(db,ctx,row.id,'requested',{ room_id:room.id,starts_at:row.starts_at,ends_at:row.ends_at,status });
    await audit(db,ctx,'campus_desk.booking_requested','room_booking',row.id);
    return { http:201,body:publicBooking({ ...row,room:room.name }) };
  }));
  api.get('/room-bookings/:id',secure(async (db,ctx,req)=>{
    const row = await bookingAccess(db,ctx,parse(uuid,req.params.id));
    const config = await operationsSettings(db,row.campus_id);
    const range = { start:Math.max(asTime(row.starts_at),Date.now()),end:Math.max(asTime(row.starts_at),Date.now())+asTime(row.ends_at)-asTime(row.starts_at) };
    return { ...publicBooking(row),
      history:(await db.query('SELECT action,details,occurred_at FROM room_booking_events WHERE booking_id=$1 ORDER BY id',[row.id])).rows,
      alternatives:row.status==='at_risk' ? await choices(db,row.campus_id,row,range,config.cleaning_minutes,row.room_id,row.id) : [] };
  }));
  api.post('/room-bookings/:id/actions',secure(async (db,ctx,req)=>{
    const id = parse(uuid,req.params.id);
    const choice = parse(z.discriminatedUnion('action',[
      z.strictObject({ action:z.enum(['approve','decline','cancel','agree','confirm_replacement']) }),
      z.strictObject({ action:z.literal('propose_replacement'),room_id:uuid,starts_at:criteria.starts_at,ends_at:criteria.ends_at })
    ]),req.body);
    await lockAcademics(db,ctx.organizationId);
    const row = await bookingAccess(db,ctx,id);
    checkVersion(wantedVersion(req),row);
    const role = participates(ctx,'bookings.approve',row);
    if (!['cancel','agree'].includes(choice.action) && !role) permit(ctx,'bookings.approve',row,'room_booking');
    const config = await operationsSettings(db,row.campus_id);
    let next = row.status;
    let risk = row.risk_cause;
    let replacement = row.replacement;
    let layout = { room_id:row.room_id,starts_at:row.starts_at,ends_at:row.ends_at,blocked_until:row.blocked_until,buffer_minutes:row.buffer_minutes };
    if (choice.action==='agree' && row.requester_id===ctx.actorId && row.status==='at_risk' && replacement && !replacement.agreed_at) {
      replacement={ ...replacement,agreed_at:iso(Date.now()),agreed_by:ctx.actorId };
    } else if (choice.action==='cancel' && (row.requester_id===ctx.actorId || role) && ['pending','confirmed','at_risk'].includes(row.status)) {
      next='cancelled'; risk=null; replacement=null;
    } else if (choice.action==='decline' && row.status==='pending') {
      next='declined'; risk=null;
    } else if (choice.action==='approve' && row.status==='pending') {
      const room = await roomAccess(db,ctx,row.room_id,'bookings.approve',true);
      const range = validatedRange(row,row.buffer_minutes);
      await ensureRoom(db,room,row,range,row.buffer_minutes,row.id);
      next='confirmed';
    } else if (choice.action==='propose_replacement' && row.status==='at_risk') {
      const room = await roomAccess(db,ctx,choice.room_id,'bookings.approve',true);
      if (room.campus_id!==row.campus_id) throw missing('room',room.id);
      const range = validatedRange(choice,config.cleaning_minutes);
      await ensureRoom(db,room,row,range,config.cleaning_minutes,row.id);
      replacement={ room_id:room.id,room:room.name,starts_at:iso(range.start),ends_at:iso(range.end),proposed_by:ctx.actorId };
    } else if (choice.action==='confirm_replacement' && row.status==='at_risk' && replacement?.agreed_by===row.requester_id) {
      const room = await roomAccess(db,ctx,replacement.room_id,'bookings.approve',true);
      const range = validatedRange(replacement,config.cleaning_minutes);
      await ensureRoom(db,room,row,range,config.cleaning_minutes,row.id);
      layout={ room_id:room.id,starts_at:iso(range.start),ends_at:iso(range.end),blocked_until:iso(range.blocked),buffer_minutes:config.cleaning_minutes };
      next='confirmed'; replacement=null; risk=null;
    } else {
      throw new Problem(409,'INVALID_BOOKING_STATE','This action is unavailable for the current booking.');
    }
    const saved = await one(db,`UPDATE room_bookings SET status=$2,risk_cause=$3,replacement=$4,room_id=$5,starts_at=$6,
      ends_at=$7,blocked_until=$8,buffer_minutes=$9,version=version+1 WHERE id=$1 RETURNING *`,
    [id,next,risk,replacement,layout.room_id,layout.starts_at,layout.ends_at,layout.blocked_until,layout.buffer_minutes]);
    await bookingEvent(db,ctx,id,choice.action,{ status:next,from:{ room_id:row.room_id,starts_at:row.starts_at,ends_at:row.ends_at },
      replacement:replacement ?? row.replacement ?? null,to:layout });
    await audit(db,ctx,'campus_desk.booking_updated','room_booking',id,{ changes:{ action:choice.action,status:next } });
    return publicBooking(saved);
  }));
  api.get('/service-requests/duplicates',secure(async (db,ctx,req)=>{
    const data = parse(z.strictObject({ room_id:uuid,category }),req.query);
    await roomAccess(db,ctx,data.room_id,'service_requests.create');
    const rows = (await db.query(`SELECT id,category,status,created_at FROM service_requests WHERE room_id=$1 AND category=$2
      AND status NOT IN ('resolved','closed') ORDER BY created_at DESC LIMIT 5`,[data.room_id,data.category])).rows;
    return { items:rows };
  }));
  api.get('/service-requests',secure(async (db,ctx,req)=>{
    const id = parse(uuid,req.query.campus_id);
    const campus = await visibleCampus(db,ctx,id,['service_requests.create','service_requests.assign']);
    const manager = participates(ctx,'service_requests.assign',campus);
    const rows = (await db.query(requestSelect+` WHERE q.campus_id=$1 AND ($3 OR q.requester_id=$2 OR q.technician_id=$2
      OR EXISTS (SELECT FROM service_request_followers WHERE request_id=q.id AND user_id=$2))
      ORDER BY (q.escalated_at IS NOT NULL AND q.status NOT IN ('resolved','closed')) DESC,q.created_at DESC,q.id LIMIT 150`,
    [id,ctx.actorId,manager])).rows;
    const people = manager ? (await db.query(`SELECT DISTINCT u.id,u.name FROM users u JOIN role_grants g ON g.user_id=u.id
      WHERE u.status='active' AND g.role='campus_admin' AND (g.ends_at IS NULL OR g.ends_at>clock_timestamp())
      AND g.campus_id=$1 ORDER BY u.name,u.id`,[id])).rows : [];
    return { items:rows.map(row=>requestView(row,ctx,manager,row.technician_id===ctx.actorId)),technicians:people };
  }));
  api.post('/service-requests',secure(async (db,ctx,req)=>{
    const data = parse(requestInput,req.body);
    const room = await roomAccess(db,ctx,data.room_id,'service_requests.create');
    const config = await operationsSettings(db,room.campus_id);
    const priority = requestPriority(data.category,data.description,config);
    const due = deadlines(Date.now(),priority,config);
    const row = await one(db,`INSERT INTO service_requests
      (organization_id,campus_id,room_id,requester_id,category,description,priority,status,response_due_at,resolution_due_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'received',$8,$9) RETURNING *`,[ctx.organizationId,room.campus_id,room.id,ctx.actorId,
      data.category,data.description,priority,due.response_due_at,due.resolution_due_at]);
    await requestEvent(db,ctx,row.id,'received');
    await audit(db,ctx,'campus_desk.request_received','service_request',row.id);
    return { http:201,body:{ ...requestView({ ...row,room:room.name },ctx,false,false),
      emergency_contact:priority==='critical' ? config.emergency_contact : undefined } };
  }));
  api.get('/service-requests/:id',secure(async (db,ctx,req)=>{
    const { row,manager,assigned,owner } = await serviceAccess(db,ctx,parse(uuid,req.params.id));
    const history = (await db.query('SELECT action,note,occurred_at FROM service_request_events WHERE request_id=$1 ORDER BY id',[row.id])).rows;
    const config = await operationsSettings(db,row.campus_id);
    return { ...requestView(row,ctx,manager,assigned),history:history.map(event=>({
      ...event,note:manager||assigned||owner ? event.note : undefined
    })),emergency_contact:row.priority==='critical' ? config.emergency_contact : undefined };
  }));
  api.post('/service-requests/:id/follow',secure(async (db,ctx,req)=>{
    const id = parse(uuid,req.params.id);
    const request = await one(db,"SELECT * FROM service_requests WHERE id=$1 AND status NOT IN ('resolved','closed')",[id]);
    if (!request) throw missing('service_request',id);
    permit(ctx,'service_requests.create',request,'service_request');
    if (request.requester_id!==ctx.actorId) await db.query(`INSERT INTO service_request_followers
      (organization_id,request_id,user_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,[ctx.organizationId,id,ctx.actorId]);
    return { id,following:true };
  }));
  api.post('/service-requests/:id/actions',secure(async (db,ctx,req)=>{
    const id = parse(uuid,req.params.id);
    const choice = parse(z.discriminatedUnion('action',[
      z.strictObject({ action:z.literal('assign'),technician_id:uuid }),
      z.strictObject({ action:z.literal('prioritize'),priority,reason }),
      z.strictObject({ action:z.enum(['waiting','in_progress','resolved','reopened']),reason }),
      z.strictObject({ action:z.literal('confirm') })
    ]),req.body);
    await db.query('SELECT id FROM service_requests WHERE id=$1 FOR UPDATE',[id]);
    const { row,manager,assigned,owner } = await serviceAccess(db,ctx,id);
    checkVersion(wantedVersion(req),row);
    const open = !['resolved','closed'].includes(row.status);
    const within = row.status==='resolved' && Date.now()<=asTime(row.resolved_at)+72*hour;
    const config = await operationsSettings(db,row.campus_id);
    let status = row.status;
    let technician = row.technician_id;
    let level = row.priority;
    let resolved = row.resolved_at;
    let response = row.first_response_at;
    let due = row;
    let escalation = row.escalated_at;
    if (choice.action==='assign' && manager && open) {
      const active = await one(db,`SELECT u.id FROM users u JOIN role_grants g ON g.user_id=u.id WHERE u.id=$1
        AND u.status='active' AND g.role='campus_admin' AND g.campus_id=$2
        AND (g.ends_at IS NULL OR g.ends_at>clock_timestamp())`,[choice.technician_id,row.campus_id]);
      if (!active) throw new Problem(422,'TECHNICIAN_UNAVAILABLE','Choose an active technician in this campus.');
      technician=active.id; status='assigned'; response??=iso(Date.now());
    } else if (choice.action==='prioritize' && manager && open) {
      level=choice.priority; due=deadlines(asTime(row.created_at),level,config);
    } else if (['waiting','in_progress','resolved'].includes(choice.action) && (manager||assigned) && open) {
      if (choice.action==='in_progress' && !technician) throw new Problem(422,'TECHNICIAN_REQUIRED','Assign a technician before starting work.');
      status=choice.action; response??=iso(Date.now());
      if (status==='resolved') resolved=iso(Date.now());
    } else if (choice.action==='reopened' && owner && within) {
      status='reopened'; resolved=null; escalation=null; due={ ...deadlines(Date.now(),level,config),response_due_at:row.response_due_at };
    } else if (choice.action==='confirm' && owner && within) {
      status='closed';
    } else throw new Problem(409,'INVALID_REQUEST_STATE','This action is unavailable for the current request.');
    const saved = await one(db,`UPDATE service_requests SET status=$2,priority=$3,technician_id=$4,first_response_at=$5,
      resolved_at=$6,response_due_at=$7,resolution_due_at=$8,escalated_at=$9,version=version+1 WHERE id=$1 RETURNING *`,
    [id,status,level,technician,response,resolved,due.response_due_at,due.resolution_due_at,escalation]);
    await requestEvent(db,ctx,id,choice.action,choice.reason ?? (choice.action==='assign' ? 'Assigned to a campus technician.' : null));
    await audit(db,ctx,'campus_desk.request_updated','service_request',id,{ changes:{ action:choice.action,status } });
    return requestView(saved,ctx,manager,assigned);
  }));
  api.post('/service-requests/:id/photo',secure(async (db,ctx,req)=>{
    const id = parse(uuid,req.params.id);
    const { row,owner } = await serviceAccess(db,ctx,id);
    if (!owner) throw missing('service_request',id);
    await db.query('SELECT id FROM service_requests WHERE id=$1 FOR UPDATE',[id]);
    const checked = checkedUpload(req);
    if (!checked.media.startsWith('image/') || req.body.length<24) {
      throw new Problem(422,'INVALID_FILE','Choose a complete JPEG or PNG photo up to 10 MB.');
    }
    const old = await one(db,`SELECT id,status FROM private_files WHERE service_request_id=$1 AND status<>'deleted'`,[id]);
    if (old && old.status!=='failed') throw new Problem(409,'PHOTO_EXISTS','This request already has a photo.');
    if (old) await db.query("UPDATE private_files SET status='deleted',sha256=NULL,updated_by=$2 WHERE id=$1",[old.id,ctx.actorId]);
    const payload = await queueFile(db,ctx,{ office:'system',campus_id:null,department_id:null },settings,req.body,checked,{ serviceRequestId:row.id });
    await requestEvent(db,ctx,row.id,'photo_received');
    return { http:202,body:payload };
  },{ prepare:rawFiles }));
  api.get('/service-requests/:id/photo',secure(async (db,ctx,req)=>{
    const id = parse(uuid,req.params.id);
    const { row,manager,assigned,owner } = await serviceAccess(db,ctx,id);
    if (!manager && !assigned && !owner) throw missing('service_request',id);
    const file = await one(db,"SELECT * FROM private_files WHERE service_request_id=$1 AND status='ready'",[id]);
    if (!file) throw missing('service_request_photo',id);
    return { afterCommit:async()=>{
      const bytes = await readCheckedFile(storage,file);
      if (!bytes) throw missing('service_request_photo',id);
      return { http:200,headers:{ 'Content-Type':file.content_type,
        'Content-Disposition':'attachment; filename="'+(file.content_type==='image/png'?'photo.png':'photo.jpg')+'"' },body:bytes };
    } };
  }));
  api.get('/campus-operations/:campus/export/:kind',secure(async (db,ctx,req)=>{
    const id = parse(uuid,req.params.campus);
    const kind = parse(z.enum(['bookings','requests','equipment']),req.params.kind);
    const cap = kind==='bookings' ? 'bookings.approve' : 'service_requests.assign';
    await visibleCampus(db,ctx,id,cap);
    await audit(db,ctx,'campus_desk.exported','campus',id,{ changes:{ kind } });
    if (kind==='bookings') {
      const rows = (await db.query(`SELECT r.name,b.starts_at,b.ends_at,b.status,b.attendees FROM room_bookings b
        JOIN rooms r ON r.id=b.room_id WHERE b.campus_id=$1 ORDER BY b.starts_at DESC LIMIT 5000`,[id])).rows;
      return csvDownload('room-utilization',[['Room','Start (UTC)','End (UTC)','Status','Attendees'],
        ...rows.map(r=>[r.name,iso(r.starts_at),iso(r.ends_at),r.status,r.attendees])]);
    }
    if (kind==='equipment') {
      const rows = (await db.query(`SELECT r.name,count(*)::int AS reports FROM service_requests q JOIN rooms r ON r.id=q.room_id
        WHERE q.campus_id=$1 AND q.category='equipment' GROUP BY r.name HAVING count(*)>1 ORDER BY reports DESC,r.name`,[id])).rows;
      return csvDownload('recurring-equipment',[['Room','Equipment reports'],...rows.map(r=>[r.name,r.reports])]);
    }
    const rows = (await db.query(`SELECT r.name,q.category,q.priority,q.status,q.response_due_at,q.resolution_due_at
      FROM service_requests q JOIN rooms r ON r.id=q.room_id WHERE q.campus_id=$1 AND q.status NOT IN ('resolved','closed')
      ORDER BY q.resolution_due_at LIMIT 5000`,[id])).rows;
    return csvDownload('open-service-requests',[['Room','Category','Priority','Status','Response target (UTC)','Resolution target (UTC)'],
      ...rows.map(r=>[r.name,r.category,r.priority,r.status,iso(r.response_due_at),iso(r.resolution_due_at)])]);
  }));
}
