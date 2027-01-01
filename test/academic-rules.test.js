import assert from 'node:assert/strict';
import test from 'node:test';
import { creditedMinutes,validateAssignment,workloadTotals } from '../src/academic-load.js';
import { deadlines,defaultCampusSettings,requestPriority } from '../src/campus-calendar.js';
import { checkTimetable,resourcesClash } from '../src/timetable-checker.js';
import { preflight,solveTimetable } from '../src/timetable-solver.js';

function fixture() {
  const term = { id:'term',campus_id:'campus' };
  const base = { term_id:term.id,department_id:'department',campus_id:'campus',meeting_minutes:60,
    weekly_minutes:60,section_id:'a',group_id:null,enabled:true,size:20,room_kind:'lab',equipment:['computers'] };
  const offerings = [{ ...base,id:'a',course_id:'db',course:'Database Lab' },
    { ...base,id:'b',course_id:'prog',course:'Programming',section_id:'b' }];
  const teacher = id=>({ teacher_id:id,name:id,campus_id:'campus',available:true,weekly_limit_minutes:1080,duties_minutes:0 });
  const slots = Array.from({ length:5 },(_,index)=>index+1).flatMap(weekday=>Array.from({ length:6 },(_,i)=>({
    weekday,start_minute:600+i*60,end_minute:660+i*60
  })));
  return { term,offerings,teachers:[teacher('Rao'),teacher('Kulkarni')],
    qualifications:[{ teacher_id:'Rao',course_id:'db',department_id:'department' },
      { teacher_id:'Kulkarni',course_id:'prog',department_id:'department' }],
    rooms:[{ id:'lab',kind:'lab',capacity:30,equipment:['computers'] }],
    slots,timeRules:[],assignments:[],policies:[],exceptions:[],published:[],roster:[] };
}
const baselineMeeting = { id:'a-1',offering_id:'a',weekday:2,start_minute:600,end_minute:660,teacher_id:'Rao',room_id:'lab',locked:true };

test('both timetable engines preserve locks and return independently checked results',async()=>{
  const input = fixture();
  const desired=[{ id:'b-1',offering_id:'b',locked:false }];
  input.timeRules.push({ teacher_id:'Kulkarni',weekday:1,start_minute:600,end_minute:660,preference_weight:5 });
  const options = { fixed:[baselineMeeting],desired,departmentId:'department',baseline:[baselineMeeting],original:[baselineMeeting] };
  const starter = await solveTimetable(input,{ ...options,engine:'starter' });
  const preference = await solveTimetable(input,{ ...options,engine:'preference' });
  for (const result of [starter,preference]) {
    assert.equal(result.unplaced.length,0);
    assert.equal(result.hard.length,0);
    assert.deepEqual(result.meetings.find(m=>m.id===baselineMeeting.id),baselineMeeting);
    assert.ok(Number.isFinite(result.runtime_ms));
    assert.equal(result.changed_meetings,1);
  }
  assert.ok(preference.penalty<=starter.penalty);
  assert.equal(preference.penalty,5);
});

test('preflight explains 34 laboratory hours against a 30-hour room pool',()=>{
  const input=fixture();
  input.offerings[0].meeting_minutes=120;
  const desired=Array.from({ length:17 },(_,i)=>({ id:'a-'+i,offering_id:'a' }));
  const first=preflight(input,'department',desired)[0];
  assert.equal(first.code,'ROOM_HOURS');
  assert.equal(first.required_hours,34);
  assert.equal(first.available_hours,30);
  assert.equal(first.blocking_meetings.length,16);
});

test('whole sections clash with their lab groups while distinct groups can run in parallel',()=>{
  const next={ ...baselineMeeting,teacher_id:'Kulkarni',room_id:'other' };
  assert.deepEqual(resourcesClash(baselineMeeting,next,{ section_id:'a' },{ section_id:'a',group_id:'A1' }),['SECTION_CLASH']);
  assert.deepEqual(resourcesClash(baselineMeeting,next,{ section_id:'a',group_id:'A2' },{ section_id:'a',group_id:'A1' }),[]);
  const input=fixture();
  input.rooms[0].capacity=10;
  assert.deepEqual(checkTimetable(input,[baselineMeeting],{ departmentId:'department' }).map(f=>f.code),['ROOM_CAPACITY']);
});

test('shared teacher totals combine assigned and scheduled minutes once and honor effective rules',()=>{
  const input=fixture();
  input.teachers[0].duties_minutes=600;
  input.offerings[0].weekly_minutes=360;
  const cross={ ...input.offerings[0],id:'shared',department_id:'other',weekly_minutes:120 };
  input.offerings.push(cross);
  input.assignments.push({ offering_id:'a',teacher_id:'Rao' },{ offering_id:'shared',teacher_id:'Rao' });
  const totals=()=>workloadTotals(input,{ meetings:[baselineMeeting],departmentId:'department' }).get('Rao');
  assert.equal(totals().total,1080);
  assert.equal(totals().localTeaching,360);
  input.policies.push({ teacher_id:null,campus_id:'campus',lab_hour_percent:125 });
  assert.equal(creditedMinutes(input,cross),150);
  assert.equal(totals().total,1200);
  assert.equal(totals().overload,true);
  assert.throws(()=>validateAssignment(input,[input.offerings[0]],'Rao'),{ code:'LOAD_LIMIT' });
  input.exceptions.push({ teacher_id:'Rao',offering_id:'a',approved_minutes:1200 });
  assert.equal(totals().overload,false);
  input.exceptions=[];
  assert.equal(totals().overload,true);
  assert.throws(()=>validateAssignment(input,[input.offerings[0]],'Kulkarni'),{ code:'NOT_QUALIFIED' });
});

test('response targets count operating hours and critical reports count elapsed minutes',()=>{
  const friday=Date.parse('2027-01-08T16:30:00+05:30');
  assert.equal(deadlines(friday,'high',defaultCampusSettings).response_due_at,'2027-01-11T04:00:00.000Z');
  assert.equal(deadlines(friday,'critical',defaultCampusSettings).response_due_at,'2027-01-08T11:15:00.000Z');
  assert.equal(requestPriority('electrical','spark from switch',defaultCampusSettings),'critical');
  assert.equal(requestPriority('electrical','classroom power outage',defaultCampusSettings),'high');
  assert.equal(requestPriority('equipment','classroom projector fails',defaultCampusSettings),'normal');
  assert.equal(requestPriority('furniture','desk surface damaged',defaultCampusSettings),'low');
});
