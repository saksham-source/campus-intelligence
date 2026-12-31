import { ensureFeePlan, quoteFeePlan } from '../src/admission-fees.js';
import { mobileKey } from '../src/admissions-fields.js';
import { one, transaction } from '../src/db.js';
import { hashPassword, token } from '../src/security.js';

const programmeTerms = {
  eligibility: { minimum_age:17,maximum_age:65,minimum_result:50,requires_pass:true,age_on:'2027-01-01' },
  category: { codes:['general','reserved'] },
  reservation: { shares:[] },
  fee: { currency:'INR',lines:[
    { label:'Tuition',head:'tuition',amount_paise:4800000 },
    { label:'Lab',head:'lab',amount_paise:900000 },
    { label:'Exam',head:'exam',amount_paise:300000 },
    { label:'Refundable library deposit',head:'deposit',amount_paise:200000 }
  ], scholarships:[{ code:'TUITION10',tuition_percent:10 }], instalments:[
    { percent:50,due_on:'2026-12-12' },{ percent:25,due_on:'2027-04-01' },{ percent:25,due_on:'2027-07-01' }
  ] }
};

async function ref(db, table, columns, data, where, values) {
  const row = await one(db,`INSERT INTO ${table} (${columns.join(',')})
    VALUES (${data.map((_,i) => '$'+(i+1)).join(',')}) ON CONFLICT DO NOTHING RETURNING id`,data);
  return row ?? one(db,`SELECT id FROM ${table} WHERE ${where} AND organization_id=$${values.length+1}`,[...values,data[0]]);
}

export async function seedAdmissions(pool,slug,securityKey) {
  const tenant = await one(pool,'SELECT id,system_actor_id FROM campus.tenant_directory WHERE slug=$1',[slug]);
  const id = tenant.id;
  const actor = tenant.system_actor_id;
  const unusablePassword = await hashPassword(token());
  await transaction(pool,id,async db => {
    const registrar = await one(db,'SELECT id FROM users WHERE email=$1',['registrar@'+slug+'.example']);
    const scopes = (await db.query(`SELECT c.id AS campus_id,c.name,d.id AS department_id FROM campuses c
      JOIN departments d ON d.campus_id=c.id WHERE d.name='Computer Applications' AND c.organization_id=$1 ORDER BY c.name DESC`,[id])).rows;
    const base = ['organization_id','created_by','updated_by'];
    const values = [id,actor,actor];
    const save = (table,columns,data,where,params) => ref(db,table,[...base,...columns],[...values,...data],where,params);
    for (const scope of scopes) {
      const campus = scope.campus_id;
      const department = scope.department_id;
      const programme = await save('programmes',['campus_id','department_id','code','name'],
        [campus,department,'DCA','Diploma in Computer Applications'],'campus_id=$1 AND code=$2',[campus,'DCA']);
      const intake = await save('intakes',['campus_id','department_id','programme_id','name','starts_on','opens_on','closes_on','documents_due_on','public_open','checklist'],
        [campus,department,programme.id,'January 2027 DCA','2027-01-01','2026-09-01','2027-01-01','2027-01-08',true,
          ['mark_sheet','photo','identity','transfer_certificate']],
        'programme_id=$1 AND starts_on=$2',[programme.id,'2027-01-01']);
      let sectionB;
      for (const [label,count] of [['Section A',60],['Section B',40]]) {
        const section = await save('sections',['campus_id','department_id','programme_id','intake_id','name','capacity'],
          [campus,department,programme.id,intake.id,label,count],'intake_id=$1 AND name=$2',[intake.id,label]);
        if (label === 'Section B') sectionB = section.id;
      }
      for (const [label,kind,count] of [['Room 101','classroom',60],['Lab 2','lab',30]]) {
        await save('rooms',['campus_id','name','kind','capacity'],[campus,label,kind,count],'campus_id=$1 AND name=$2',[campus,label]);
      }
      for (const [code,label] of [['DB','Database Fundamentals'],['OS','Operating Systems']]) {
        await save('courses',['campus_id','department_id','programme_id','code','name'],
          [campus,department,programme.id,code,label],'programme_id=$1 AND code=$2',[programme.id,code]);
      }
      for (const [kind,terms] of Object.entries(programmeTerms)) await rule(programme.id,kind,terms);
      if (slug === 'malwa' && scope.name === 'Main Campus') {
        await seatFixture(intake.id,sectionB,programme.id,campus,department);
      }
      for (const [prefix,name] of [['neha','Neha Kulkarni'],['arjun','Arjun Rao']]) {
        const email = prefix + '@' + slug + '.example';
        const teacher = await save('users',['email','name','status'],[email,name,'invited'],'email=$1',[email]);
        await db.query(`INSERT INTO role_grants (organization_id,user_id,role,campus_id,department_id,created_by,updated_by)
          VALUES ($1,$2,'teacher',$3,$4,$5,$5) ON CONFLICT DO NOTHING`,[id,teacher.id,campus,department,actor]);
      }
    }
    for (const [kind,months] of [['rejected_application',12],['student',60],['fee_record',84]]) await rule(null,kind,{ months });

    for (const [index,name,number] of [[1,'Riya Verma','9000000187'],[2,'Aman Sharma','9000000188']]) {
      const email = 'applicant-'+index+'@'+slug+'.example';
      const user = await save('users',['email','name','status','password_hash'],
        [email,name,'active',unusablePassword],'email=$1',[email]);
      await db.query(`INSERT INTO role_grants (organization_id,user_id,role,created_by,updated_by)
        VALUES ($1,$2,'applicant',$3,$3) ON CONFLICT DO NOTHING`,[id,user.id,actor]);
      await db.query(`INSERT INTO applicant_mobiles (organization_id,user_id,mobile_key)
        VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,[id,user.id,mobileKey({ securityKey },id,number)]);
    }
    const studentNo = 'STU-DEMO-01';
    const student = await save('students',['student_no','identity_profile'],[studentNo,{ name:'Meera Joshi' }],'student_no=$1',[studentNo]);
    for (const scope of scopes) {
      await save('student_campus_records',['student_id','campus_id','department_id'],
        [student.id,scope.campus_id,scope.department_id],'student_id=$1 AND campus_id=$2 AND department_id=$3',
        [student.id,scope.campus_id,scope.department_id]);
    }
    const oldStudent = await save('students',['student_no','identity_profile'],
      ['STU-DEMO-02',{ name:'Kavita Shah' }],'student_no=$1',['STU-DEMO-02']);
    const first = scopes[0];
    const previousRecord = await save('student_campus_records',['student_id','campus_id','department_id','left_on','private_notes'],
      [oldStudent.id,first.campus_id,first.department_id,'2018-06-30',{ note:'Synthetic contact note' }],
      'student_id=$1 AND campus_id=$2 AND department_id=$3',[oldStudent.id,first.campus_id,first.department_id]);
    await save('fee_records',['student_campus_record_id','campus_id','department_id','receipt_no','amount_paise','closed_on','private_notes'],
      [previousRecord.id,first.campus_id,first.department_id,'RCPT-DEMO-001',1250000,'2018-07-01',{ note:'Synthetic reconciliation contact' }],
      'receipt_no=$1',['RCPT-DEMO-001']);

    async function seatFixture(intake,section,programme,campus,department) {
      for (let index=1; index<=33; index++) {
        const number = 'STU-SECTION-B-'+index;
        const student = await save('students',['student_no'],[number],'student_no=$1',[number]);
        await db.query(`INSERT INTO section_enrollments (organization_id,intake_id,section_id,student_id)
          VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[id,intake,section,student.id]);
      }
      const fee = await one(db,"SELECT id,terms FROM rule_versions WHERE programme_id=$1 AND kind='fee' AND demo_only ORDER BY effective_on DESC LIMIT 1",[programme]);
      const quote = quoteFeePlan(fee.terms,null,'2026-12-12');
      for (let index=1; index<=4; index++) {
        const number = 'APP-DEMO-HOLD-'+index;
        const app = await save('applications',['campus_id','department_id','programme_id','intake_id','application_no','full_name','status','checklist'],
          [campus,department,programme,intake,number,'Reserved seat '+index,'offered',['mark_sheet']],
          'application_no=$1',[number]);
        const offer = await one(db,`INSERT INTO admission_offers
          (organization_id,intake_id,application_id,section_id,reply_by,reason,decided_by)
          VALUES ($1,$2,$3,$4,clock_timestamp()+interval '7 days','Synthetic seat hold fixture',$5)
          ON CONFLICT DO NOTHING RETURNING reply_by`,[id,intake,app.id,section,registrar.id]);
        if (!offer) continue;
        await db.query(`INSERT INTO seat_holds (organization_id,intake_id,application_id,section_id,expires_at)
          VALUES ($1,$2,$3,$4,$5)`,[id,intake,app.id,section,offer.reply_by]);
        await ensureFeePlan(db,{ organizationId:id },app.id,fee.id,quote);
      }
    }

    async function rule(programme,kind,terms) {
      await db.query(`INSERT INTO rule_versions (organization_id,programme_id,kind,effective_on,source,terms,approved_by,approved_at,
        approval_reference,demo_only,created_by,updated_by) VALUES ($1,$2,$3,'2026-09-01','Synthetic Malwa case study',$4,$5,
        '2026-08-31T12:00:00Z','Demo fixture only',$6,$7,$5) ON CONFLICT DO NOTHING`,
      [id,programme,kind,terms,registrar.id,true,actor]);
    }
  });
}
