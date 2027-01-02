import { seedAcademics } from './seed-academics.js';
import { randomUUID } from 'node:crypto';
import { connect, one, transaction } from '../src/db.js';
import { hashPassword } from '../src/security.js';
import { seedBankDemo } from './seed-bank-demo.js';
import { seedAdmissions } from './seed-admissions.js';

const { MIGRATION_DATABASE_URL, DATABASE_CA, NODE_ENV, DEMO_PASSWORD, SECURITY_KEY } = process.env;
if (!MIGRATION_DATABASE_URL || !DEMO_PASSWORD || DEMO_PASSWORD.length < 12 || DEMO_PASSWORD.length > 128) {
  throw new Error('Set MIGRATION_DATABASE_URL and a private DEMO_PASSWORD of 12–128 characters.');
}
if (!SECURITY_KEY || Buffer.from(SECURITY_KEY,'base64').length !== 32) throw new Error('Set SECURITY_KEY to seed applicant mobile verification.');
const pool = connect(MIGRATION_DATABASE_URL, { production: NODE_ENV === 'production', DATABASE_CA, max: 1 });

async function seedTenant(slug, name, campusNames, hash) {
  const id = randomUUID();
  const system = randomUUID();
  await transaction(pool, id, async db => {
    const inserted = await one(db, `INSERT INTO tenant_directory (id,slug,system_actor_id) VALUES ($1,$2,$3)
      ON CONFLICT (slug) DO NOTHING RETURNING id`, [id,slug,system]);
    if (!inserted) return;
    await db.query('INSERT INTO organizations (id,name,created_by,updated_by) VALUES ($1,$2,$3,$3)', [id,name,system]);
    await db.query(`INSERT INTO users (id,organization_id,email,name,status,created_by,updated_by)
      VALUES ($1,$2,$3,'System worker','system',$1,$1)`, [system,id,'system@' + slug + '.example']);
    const scopes = [];
    for (const campusName of campusNames) {
      const campus = await one(db, 'INSERT INTO campuses (organization_id,name,created_by,updated_by) VALUES ($1,$2,$3,$3) RETURNING id',
        [id,campusName,system]);
      const department = await one(db, `INSERT INTO departments (organization_id,campus_id,name,created_by,updated_by)
        VALUES ($1,$2,'Computer Applications',$3,$3) RETURNING id`, [id,campus.id,system]);
      const accounts = await one(db, `INSERT INTO departments (organization_id,campus_id,name,created_by,updated_by)
        VALUES ($1,$2,'Accounts',$3,$3) RETURNING id`, [id,campus.id,system]);
      scopes.push({ campus: campus.id, department: department.id, accounts: accounts.id });
    }
    const first = scopes[0];
    const accounts = { campus: first.campus, department: first.accounts };
    const accounts2 = scopes[1] && { campus: scopes[1].campus, department: scopes[1].accounts };
    const staff = [
      ['admin','System Administrator','system_admin',null],
      ['admissions','Admissions Officer','admissions',first],
      ['admissions-head','Admissions Head','admissions_head',null],
      ['registrar','Registrar','registrar',null],
      ['registrar-alt','Alternate Registrar','registrar',null],
      ['accounts','Accounts Officer','accounts',accounts],
      ['finance','Finance Head','finance_head',null],
      ['department','Department Head','department_head',first],
      ['timetable','Timetable Coordinator','timetable_coordinator',first],
      ...(scopes[1] ? [['admissions-east','East Campus Admissions','admissions',scopes[1]],
        ['accounts-east','East Campus Accounts','accounts',accounts2]] : [])
    ];
    const seeded = new Map();
    for (const [prefix, displayName, role, scope] of staff) {
      const user = await one(db, `INSERT INTO users (organization_id,email,name,password_hash,status,department_id,created_by,updated_by)
        VALUES ($1,$2,$3,$4,'active',$5,$6,$6) RETURNING id`,
      [id,prefix + '@' + slug + '.example',displayName,hash,scope?.department ?? null,system]);
      await db.query(`INSERT INTO role_grants (organization_id,user_id,role,campus_id,department_id,created_by,updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$6)`, [id,user.id,role,scope?.campus ?? null,role==='accounts' ? null : scope?.department ?? null,system]);
      seeded.set(prefix, user.id);
    }
    for (const [title, office, scope, owner, status] of [
      ['January intake readiness', 'admissions', first, 'admissions', 'draft'],
      ['Admissions checklist review', 'admissions', first, 'admissions', 'approved'],
      ['Monthly intake reconciliation', 'accounts', accounts, 'accounts', 'draft'],
      ...(scopes[1] ? [['East campus intake readiness','admissions',scopes[1],'admissions-east','draft']] : [])
    ]) {
      await db.query(`INSERT INTO office_records (organization_id,campus_id,department_id,office,title,status,owner_id,created_by,updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)`, [id,scope.campus,scope.department,office,title,status,seeded.get(owner),system]);
    }
  });
}

async function seedScheduleGuardians(hash) {
  const { id,system_actor_id:actor } = await one(pool,"SELECT id,system_actor_id FROM campus.tenant_directory WHERE slug='malwa'");
  await transaction(pool,id,async db=>{
    for (const [address,name] of [['guardian-sanjay','Sanjay Kumar Verma'],['guardian-schedule-demo','Schedule Demo Guardian']]) {
      const user = await one(db,`INSERT INTO users (organization_id,email,name,password_hash,status,created_by,updated_by)
        VALUES ($1,$2,$3,$4,'active',$5,$5) ON CONFLICT (organization_id,email) DO UPDATE
        SET password_hash=excluded.password_hash RETURNING id`,[id,address+'@malwa.example',name,hash,actor]);
      await db.query(`INSERT INTO role_grants (organization_id,user_id,role,created_by,updated_by)
        VALUES ($1,$2,'guardian',$3,$3) ON CONFLICT DO NOTHING`,[id,user.id,actor]);
    }
  });
}

try {
  const hash = await hashPassword(DEMO_PASSWORD);
  await seedTenant('malwa', 'Malwa Institute', ['Main Campus','East Campus'], hash);
  await seedTenant('riverdale', 'Riverdale Training Institute', ['Central Campus'], hash);
  const securityKey = Buffer.from(SECURITY_KEY,'base64');
  for (const slug of ['malwa','riverdale']) {
    await seedAdmissions(pool,slug,securityKey);
    await seedBankDemo(pool,slug,securityKey);
    await seedAcademics(pool,slug,hash);
  }
  await seedScheduleGuardians(hash);
  console.log('Synthetic organizations available: malwa and riverdale.');
} finally {
  await pool.end();
}
