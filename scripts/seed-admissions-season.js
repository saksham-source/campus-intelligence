import { mobileKey } from '../src/admissions-fields.js';
import { config } from '../src/config.js';
import { connect, one, transaction } from '../src/db.js';
import { hashPassword, token } from '../src/security.js';

const settings = config();
const migrationUrl = new URL(process.env.MIGRATION_DATABASE_URL);
if (settings.NODE_ENV!=='test' || !settings.DEMO_MOBILE_CODES
  || ![migrationUrl,new URL(settings.DATABASE_URL)].every(url =>
    ['localhost','127.0.0.1','[::1]'].includes(url.hostname))) {
  throw new Error('Use a disposable loopback test database with demo mobile codes enabled.');
}

const pool = connect(migrationUrl.toString(),{ max:1 });
try {
  const tenant = await one(pool,"SELECT id,system_actor_id FROM campus.tenant_directory WHERE slug='malwa'");
  if (!tenant) throw new Error('Seed the Malwa demo first.');
  const { id:tenantId,system_actor_id:actor } = tenant;
  const unavailablePassword = await hashPassword(token());
  const fixture = await transaction(pool,tenantId,async db => {
    const intake = await one(db,`SELECT i.campus_id,i.department_id,i.programme_id,
      (statement_timestamp() AT TIME ZONE o.timezone)::date AS today
      FROM intakes i JOIN campuses c ON c.id=i.campus_id JOIN organizations o ON o.id=i.organization_id
      WHERE c.name='Main Campus' AND i.name='January 2027 DCA'`);
    if (!intake) throw new Error('Seed the Main Campus DCA intake first.');
    const programme = await one(db,`INSERT INTO programmes
      (organization_id,campus_id,department_id,code,name,created_by,updated_by)
      VALUES ($1,$2,$3,'T22','Admissions season fixture',$4,$4)
      ON CONFLICT (organization_id,campus_id,code) DO UPDATE SET name=excluded.name RETURNING id`,
    [tenantId,intake.campus_id,intake.department_id,actor]);
    await db.query(`INSERT INTO rule_versions (organization_id,programme_id,kind,effective_on,source,terms,
      approved_by,approved_at,approval_reference,demo_only,created_by,updated_by)
      SELECT organization_id,$1,kind,effective_on,source,terms,approved_by,approved_at,approval_reference,true,$2,$2
      FROM rule_versions WHERE programme_id=$3 AND demo_only AND approved_at IS NOT NULL ON CONFLICT DO NOTHING`,
    [programme.id,actor,intake.programme_id]);
    const trial = await one(db,`INSERT INTO intakes (organization_id,campus_id,department_id,programme_id,name,
      starts_on,opens_on,closes_on,documents_due_on,public_open,checklist,created_by,updated_by)
      VALUES ($1,$2,$3,$4,'Last application day',$5::date+1,$5::date-1,$5::date,$5::date+2,true,ARRAY['mark_sheet'],$6,$6)
      ON CONFLICT (organization_id,programme_id,starts_on) DO UPDATE SET public_open=true RETURNING id,closes_on`,
    [tenantId,intake.campus_id,intake.department_id,programme.id,intake.today,actor]);
    await db.query(`INSERT INTO users (organization_id,name,email,status,password_hash,created_by,updated_by)
      SELECT $1,'Season applicant '||n,'season-'||n||'@t22.example','active',$2,$3,$3
      FROM generate_series(1,400) n ON CONFLICT (organization_id,email) DO NOTHING`,[tenantId,unavailablePassword,actor]);
    const people = (await db.query(`SELECT id,split_part(split_part(email,'@',1),'-',2)::int AS n
      FROM users WHERE email ~ '^season-[0-9]+@t22[.]example$' ORDER BY n`)).rows;
    const identities = people.map(({ id,n }) => ({ user_id:id,key:mobileKey(settings,tenantId,String(9601000000+n)).toString('hex') }));
    await db.query(`INSERT INTO role_grants (organization_id,user_id,role,created_by,updated_by)
      SELECT $1,user_id,'applicant',$2,$2 FROM jsonb_to_recordset($3::jsonb) AS r(user_id uuid,key text)
      ON CONFLICT DO NOTHING`,[tenantId,actor,JSON.stringify(identities)]);
    await db.query(`INSERT INTO applicant_mobiles (organization_id,user_id,mobile_key,demo_only)
      SELECT $1,user_id,decode(key,'hex'),true FROM jsonb_to_recordset($2::jsonb) AS r(user_id uuid,key text)
      ON CONFLICT (organization_id,user_id) DO UPDATE SET mobile_key=excluded.mobile_key`,[tenantId,JSON.stringify(identities)]);
    return { intake:trial.id,last_day:trial.closes_on,applicants:people.length,synthetic_mobiles:['9601000001','9601000400'] };
  });
  console.log(JSON.stringify(fixture));
} finally {
  await pool.end();
}
