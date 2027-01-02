import { one,transaction } from '../src/db.js';
import { occupiedTimes, checkTimetable } from '../src/timetable-checker.js';
import { campusToday,loadAcademicInput } from '../src/academic-load.js';
import { displayMeetings } from '../src/timetable-records.js';

async function seedSectionCGroup(db,term,sectionId,departmentId) {
  if (!term || !sectionId) return;
  const group = await one(db,`INSERT INTO academic_groups
    (organization_id,campus_id,department_id,term_id,section_id,name)
    VALUES ($1,$2,$3,$4,$5,'C1') ON CONFLICT DO NOTHING RETURNING id`,
  [term.organization_id,term.campus_id,departmentId,term.id,sectionId]);
  if (group) await db.query(`INSERT INTO academic_group_members (organization_id,term_id,section_id,group_id,student_id)
    SELECT $1,$2,$3,$4,student_id FROM academic_roster WHERE section_id=$3 ON CONFLICT DO NOTHING`,
  [term.organization_id,term.id,sectionId,group.id]);
}

export async function seedAcademics(pool,slug,hash) {
  if (slug!=='malwa') return;
  const tenant = await one(pool,'SELECT id,system_actor_id AS actor FROM campus.tenant_directory WHERE slug=$1',[slug]);
  if (!tenant) return;
  const { id:organization,actor } = tenant;
  await transaction(pool,organization,async db=>{
    const scope = await one(db,`SELECT i.id AS intake_id,i.campus_id,i.department_id,i.programme_id
      FROM intakes i JOIN campuses c ON c.id=i.campus_id WHERE c.name='Main Campus' AND i.name='January 2027 DCA'`);
    if (!scope) return;
    const { campus_id:campus,department_id:department,programme_id:programme,intake_id:intake } = scope;
    const today = campusToday();
    const start = today>'2027-05-31' ? today : '2027-01-01';
    const end = today>'2027-05-31' ? today.slice(0,4)+'-12-31' : '2027-05-31';
    const term = await one(db,`INSERT INTO academic_terms (organization_id,campus_id,name,starts_on,ends_on)
      VALUES ($1,$2,'DCA teaching term',$3,$4) ON CONFLICT (organization_id,campus_id,name) DO NOTHING RETURNING *`,
    [organization,campus,start,end]);
    if (!term) {
      const existing = await one(db,"SELECT * FROM academic_terms WHERE campus_id=$1 AND name='DCA teaching term'",[campus]);
      const valid = await one(db,"SELECT id FROM sections WHERE intake_id=$1 AND name='Section C'",[intake]);
      return seedSectionCGroup(db,existing,valid?.id,department);
    }
    await db.query(`INSERT INTO campus_operations_settings (organization_id,campus_id,emergency_contact)
      VALUES ($1,$2,'Campus security · extension 221 (demo)') ON CONFLICT DO NOTHING`,[organization,campus]);
    const registrar = await one(db,"SELECT id FROM users WHERE email='registrar@malwa.example'");
    const head = await one(db,"SELECT id FROM users WHERE email='department@malwa.example'");
    const sections = (await db.query('SELECT id,name FROM sections WHERE intake_id=$1 ORDER BY name',[intake])).rows;
    const a = sections.find(s=>s.name==='Section A');
    const b = sections.find(s=>s.name==='Section B');
    const c = await one(db,`INSERT INTO sections
      (organization_id,campus_id,department_id,programme_id,intake_id,name,capacity,created_by,updated_by)
      VALUES ($1,$2,$3,$4,$5,'Section C',30,$6,$6) RETURNING id,name`,[organization,campus,department,programme,intake,actor]);
    for (const [section,count] of [[a,18],[c,12]]) {
      for (let n=1;n<=count;n++) {
        const student = await one(db,`INSERT INTO students (organization_id,student_no,created_by,updated_by)
          VALUES ($1,$2,$3,$3) RETURNING id`,[organization,'ACADEMIC-DEMO-'+section.name.at(-1)+'-'+n,actor]);
        await db.query(`INSERT INTO academic_roster_members
          (organization_id,campus_id,department_id,section_id,student_id) VALUES ($1,$2,$3,$4,$5)`,
        [organization,campus,department,section.id,student.id]);
      }
    }
    const bGroups = [];
    for (const name of ['B1','B2']) {
      bGroups.push(await one(db,`INSERT INTO academic_groups
        (organization_id,campus_id,department_id,term_id,section_id,name) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [organization,campus,department,term.id,b.id,name]));
    }
    await seedSectionCGroup(db,term,c.id,department);
    const members = (await db.query(`SELECT s.id FROM academic_roster r JOIN students s ON s.id=r.student_id
      WHERE r.section_id=$1 AND s.student_no LIKE 'STU-SECTION-B-%' ORDER BY s.student_no`,[b.id])).rows;
    for (const [index,student] of members.entries()) {
      await db.query(`INSERT INTO academic_group_members (organization_id,term_id,section_id,group_id,student_id)
        VALUES ($1,$2,$3,$4,$5)`,[organization,term.id,b.id,bGroups[index<17?0:1].id,student.id]);
    }
    const teachers = [];
    for (const [index,info] of [
      ['neha','Dr. Neha Kulkarni',18,0],['arjun','Arjun Rao',18,0],['leena',"Leena D'Souza",18,0],
      ['amit','Amit Patil',18,3],['mira','Mira Das',18,2],['farah','Farah Khan',18,2]
    ].entries()) {
      const [prefix,name,limit,duties] = info;
      const user = await one(db,`INSERT INTO users
        (organization_id,email,name,password_hash,status,department_id,created_by,updated_by)
        VALUES ($1,$2,$3,$4,'active',$5,$6,$6) ON CONFLICT (organization_id,email)
        DO UPDATE SET name=excluded.name,password_hash=excluded.password_hash,status='active',department_id=excluded.department_id
        RETURNING id`,[organization,prefix+'@malwa.example',name,hash,department,actor]);
      await db.query(`INSERT INTO role_grants (organization_id,user_id,role,campus_id,department_id,created_by,updated_by)
        VALUES ($1,$2,'teacher',$3,$4,$5,$5) ON CONFLICT DO NOTHING`,[organization,user.id,campus,department,actor]);
      await db.query(`INSERT INTO teacher_workloads (organization_id,teacher_id,campus_id,weekly_limit_minutes,duties_minutes)
        VALUES ($1,$2,$3,$4,$5)`,[organization,user.id,campus,limit*60,duties*60]);
      teachers[index] = user.id;
    }
    const administrator = await one(db,`INSERT INTO users
      (organization_id,email,name,password_hash,status,created_by,updated_by)
      VALUES ($1,'campus-desk@malwa.example','Campus Desk',$2,'active',$3,$3)
      ON CONFLICT (organization_id,email) DO UPDATE SET password_hash=excluded.password_hash RETURNING id`,[organization,hash,actor]);
    await db.query(`INSERT INTO role_grants (organization_id,user_id,role,campus_id,created_by,updated_by)
      VALUES ($1,$2,'campus_admin',$3,$4,$4) ON CONFLICT DO NOTHING`,[organization,administrator.id,campus,actor]);
    const [kulkarni,rao,leena,amit,mira,farah] = teachers;
    const slots = [];
    for (let day=1;day<=5;day++) {
      for (let startMinute=600;startMinute<960;startMinute+=60) {
        slots.push({ weekday:day,start_minute:startMinute,end_minute:startMinute+60 });
        await db.query(`INSERT INTO academic_slots (organization_id,term_id,weekday,start_minute,end_minute)
          VALUES ($1,$2,$3,$4,$5)`,[organization,term.id,day,startMinute,startMinute+60]);
      }
    }
    for (const [name,kind,capacity,equipment,location] of [
      ['Room 102','classroom',48,['projector'],'Academic block · ground floor'],
      ['Room 103','classroom',36,['projector'],'Academic block · first floor'],
      ['Seminar Room','classroom',10,['display'],'Library · ground floor'],
      ['Lab Studio','lab',33,['computers'],'Technology block · first floor'],
      ['Assembly Hall','hall',180,['projector','sound'],'Main quad · east entrance']
    ]) {
      await db.query(`INSERT INTO rooms (organization_id,campus_id,name,kind,capacity,equipment,location,created_by,updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) ON CONFLICT (organization_id,campus_id,name) DO NOTHING`,
      [organization,campus,name,kind,capacity,equipment,location,actor]);
    }
    await db.query(`UPDATE rooms SET equipment=ARRAY['computers'],location='Technology block · ground floor' WHERE campus_id=$1 AND name='Lab 2'`,[campus]);
    await db.query(`UPDATE rooms SET equipment=ARRAY['projector'],location='Academic block · ground floor' WHERE campus_id=$1 AND name='Room 101'`,[campus]);
    const rooms = new Map((await db.query('SELECT id,name FROM rooms WHERE campus_id=$1',[campus])).rows.map(r=>[r.name,r.id]));
    const database = await one(db,`UPDATE courses SET meeting_minutes=120,weekly_minutes=120,room_kind='lab',
      equipment=ARRAY['computers'],name='Database Lab' WHERE programme_id=$1 AND code='DB' RETURNING id`,[programme]);
    const qualify = (course,teacher)=>db.query(`INSERT INTO teacher_qualifications
      (organization_id,teacher_id,campus_id,department_id,course_id,approved_by)
      VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,[organization,teacher,campus,department,course,head.id]);
    for (const teacher of [kulkarni,rao,amit]) await qualify(database.id,teacher);
    const offer = (section,course,group=null,parent=null,enabled=true)=>one(db,`INSERT INTO academic_offerings
      (organization_id,campus_id,department_id,term_id,section_id,course_id,group_id,parent_id,enabled)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,[organization,campus,department,term.id,section.id,course,group,parent,enabled]);
    const assign = (offering,teacher)=>db.query(`INSERT INTO academic_assignments
      (organization_id,offering_id,teacher_id,approved_by) VALUES ($1,$2,$3,$4)`,[organization,offering,teacher,head.id]);
    const labA = await offer(a,database.id);
    const labB = await offer(b,database.id,null,null,false);
    await assign(labA.id,kulkarni);
    for (const [index,group] of bGroups.entries()) {
      const offering = await offer(b,database.id,group.id,labB.id);
      const [teacher,day,start] = index ? [rao,3,600] : [kulkarni,2,840];
      await db.query(`INSERT INTO timetable_repair_cells (organization_id,offering_id,campus_id,room_id,teacher_id,weekday,start_minute)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`,[organization,offering.id,campus,rooms.get('Lab 2'),teacher,day,start]);
    }
    const slot = (weekday,start,duration=60)=>({ weekday,start_minute:start,end_minute:start+duration });
    const make = (id,offering,teacher,room,time,locked=false)=>({
      id,offering_id:offering,teacher_id:teacher,room_id:rooms.get(room),...time,locked
    });
    const meetA = make('database-a',labA.id,kulkarni,'Lab Studio',slot(2,600,120),true);
    const bookings = [meetA,make('database-b',labB.id,amit,'Lab Studio',slot(4,600,120))];
    const fixedForRepair = [{ teacher_id:kulkarni,...slot(2,840,120) },{ teacher_id:rao,...slot(3,600,120) }];
    const reserved = (section,s)=>section===a ? s.weekday===2 && s.start_minute<720 :
      section===b && ((s.weekday===2 && (s.start_minute<720 || s.start_minute>=840)) ||
        [3,4].includes(s.weekday) && s.start_minute<720);
    const cells = [];
    for (const [section,room,limit] of [[a,'Room 101',23],[b,'Room 102',22],[c,'Room 103',16]]) {
      const open = slots.filter(s=>!reserved(section,s)).slice(0,limit);
      for (const s of open) cells.push({ section,room,s });
    }
    // Allocate regular teaching with a deterministic matching search so the workload example stays reproducible.
    const targets = new Map([[kulkarni,14],[rao,14],[leena,10],[amit,7],[mira,8],[farah,8]]);
    const teachersAt = new Map();
    const solved = [];
    const key = s=>s.weekday+':'+s.start_minute;
    const permitted = (cell,teacher)=>targets.get(teacher)>0 &&
      !(teachersAt.get(key(cell.s)) ?? new Set()).has(teacher) &&
      ![...bookings,...fixedForRepair].some(m=>m.teacher_id===teacher && m.weekday===cell.s.weekday &&
        cell.s.start_minute<m.end_minute && m.start_minute<cell.s.end_minute);
    const allocate = remaining=>{
      if (!remaining.length) return true;
      const eligible = remaining.map(cell=>({ cell,options:teachers.filter(t=>permitted(cell,t)) }))
        .sort((x,y)=>x.options.length-y.options.length)[0];
      const rest = remaining.filter(cell=>cell!==eligible.cell);
      for (const teacher of eligible.options.sort((x,y)=>targets.get(y)-targets.get(x))) {
        if (!teachersAt.has(key(eligible.cell.s))) teachersAt.set(key(eligible.cell.s),new Set());
        teachersAt.get(key(eligible.cell.s)).add(teacher);
        targets.set(teacher,targets.get(teacher)-1);
        solved.push({ ...eligible.cell,teacher });
        if (allocate(rest)) return true;
        solved.pop();
        targets.set(teacher,targets.get(teacher)+1);
        teachersAt.get(key(eligible.cell.s)).delete(teacher);
      }
      return false;
    };
    if (!allocate(cells)) throw new Error('Unable to seed staff timetable');
    const courseNames = ['Programming','Systems','Digital skills','Applied mathematics','Communication','Project studio'];
    for (const list of Map.groupBy(solved,cell=>cell.section.id+':'+cell.teacher).values()) {
      const cell = list[0];
      const index = teachers.indexOf(cell.teacher);
      const guest = cell.section===c && cell.teacher===farah;
      const code = 'ACA-'+cell.section.name.at(-1)+'-'+(index+1);
      const course = await one(db,`INSERT INTO courses
        (organization_id,campus_id,department_id,programme_id,code,name,weekly_minutes,created_by,updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) RETURNING id`,[organization,campus,department,programme,code,
        guest?'Guest lecture and workshops':courseNames[index],list.length*60,actor]);
      await qualify(course.id,cell.teacher);
      const offering = await offer(cell.section,course.id);
      await assign(offering.id,cell.teacher);
      for (const [i,part] of list.entries()) bookings.push(make(code+'-'+(i+1),offering.id,cell.teacher,part.room,part.s,guest && i===0));
    }
    // Two short open offerings in a separate planning term exercise the exact 16 + 4 overload case.
    const planning = await one(db,`INSERT INTO academic_terms (organization_id,campus_id,name,starts_on,ends_on)
      VALUES ($1,$2,'DCA allocation practice',$3,$4) RETURNING id`,[organization,campus,start,end]);
    for (const [name,size] of [['Tech Lab A',120],['Tech Lab B',120]]) {
      const code = name.replaceAll(' ','-').toUpperCase();
      const course = await one(db,`INSERT INTO courses
        (organization_id,campus_id,department_id,programme_id,code,name,meeting_minutes,weekly_minutes,room_kind,equipment,created_by,updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$7,'lab',ARRAY['computers'],$8,$8) RETURNING id`,
      [organization,campus,department,programme,code,name,size,actor]);
      await qualify(course.id,kulkarni);
      await qualify(course.id,rao);
      await db.query(`INSERT INTO academic_offerings
        (organization_id,campus_id,department_id,term_id,section_id,course_id) VALUES ($1,$2,$3,$4,$5,$6)`,
      [organization,campus,department,planning.id,a.id,course.id]);
    }
    const capacityTerm = await one(db,`INSERT INTO academic_terms (organization_id,campus_id,name,starts_on,ends_on)
      VALUES ($1,$2,'DCA lab capacity practice',$3,$4) RETURNING id`,[organization,campus,start,end]);
    await db.query(`INSERT INTO academic_term_rooms (organization_id,campus_id,term_id,room_id)
      VALUES ($1,$2,$3,$4)`,[organization,campus,capacityTerm.id,rooms.get('Lab 2')]);
    for (const cell of slots) await db.query(`INSERT INTO academic_slots (organization_id,term_id,weekday,start_minute,end_minute)
      VALUES ($1,$2,$3,$4,$5)`,[organization,capacityTerm.id,cell.weekday,cell.start_minute,cell.end_minute]);
    const capacityCourse = await one(db,`INSERT INTO courses
      (organization_id,campus_id,department_id,programme_id,code,name,meeting_minutes,weekly_minutes,room_kind,equipment,created_by,updated_by)
      VALUES ($1,$2,$3,$4,'CAP-LAB','Laboratory capacity exercise',120,2040,'lab',ARRAY['computers'],$5,$5) RETURNING id`,
    [organization,campus,department,programme,actor]);
    await qualify(capacityCourse.id,kulkarni);
    await qualify(capacityCourse.id,rao);
    await db.query(`INSERT INTO academic_offerings (organization_id,campus_id,department_id,term_id,section_id,course_id)
      VALUES ($1,$2,$3,$4,$5,$6)`,[organization,campus,department,capacityTerm.id,a.id,capacityCourse.id]);
    await db.query(`INSERT INTO timetable_versions (organization_id,campus_id,department_id,term_id,number,status)
      VALUES ($1,$2,$3,$4,1,'draft')`,[organization,campus,department,capacityTerm.id]);
    await db.query(`INSERT INTO teacher_time_rules (organization_id,teacher_id,term_id,weekday,start_minute,end_minute,absence_category)
      VALUES ($1,$2,$3,5,1020,1080,'administrative')`,[organization,leena,term.id]);
    const input = await loadAcademicInput(db,term);
    const base = await one(db,`INSERT INTO timetable_versions
      (organization_id,campus_id,department_id,term_id,number,status,meetings,requester_id,approver_id,published_at,published_view)
      VALUES ($1,$2,$3,$4,2,'published',$5,$6,$7,clock_timestamp(),$8) RETURNING id`,
    [organization,campus,department,term.id,JSON.stringify(bookings),head.id,registrar.id,
      { slots,meetings:displayMeetings(input,bookings) }]);
    for (const m of bookings) {
      const offering = input.offerings.find(o=>o.id===m.offering_id);
      const groups = b.id===offering.section_id ? bGroups.map(g=>['group',g.id]) : [];
      for (const cell of occupiedTimes(slots,m)) {
        for (const [kind,id] of [['teacher',m.teacher_id],['room',m.room_id],['section',offering.section_id],...groups]) {
          await db.query(`INSERT INTO timetable_occupied_slots (organization_id,timetable_id,weekday,start_minute,resource_kind,resource_id)
            VALUES ($1,$2,$3,$4,$5,$6)`,[organization,base.id,cell.weekday,cell.start_minute,kind,id]);
        }
      }
    }
    const candidate = bookings.map(m=>m.id==='database-b'
      ? make('database-b',labB.id,kulkarni,'Lab 2',slot(2,600,120)) : m);
    const baseFindings = checkTimetable(input,bookings,{ departmentId:department,complete:true });
    if (baseFindings.length) throw new Error('Invalid published fixture: '+JSON.stringify(baseFindings));
    const candidateFindings = checkTimetable(input,candidate,{ departmentId:department });
    if (candidateFindings.map(f=>f.code).join(',')!=='ROOM_CAPACITY,TEACHER_CLASH') {
      throw new Error('Invalid conflict fixture: '+JSON.stringify(candidateFindings));
    }
    await db.query(`INSERT INTO timetable_versions
      (organization_id,campus_id,department_id,term_id,number,status,meetings,base_id)
      VALUES ($1,$2,$3,$4,3,'draft',$5,$6)`,[organization,campus,department,term.id,JSON.stringify(candidate),base.id]);
  });
}
