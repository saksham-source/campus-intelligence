import { mobileKey } from '../src/admissions-fields.js';
import { ensureFeePlan, quoteFeePlan } from '../src/admission-fees.js';
import { one, transaction } from '../src/db.js';
import { hashPassword, keyedDigest, token } from '../src/security.js';

export async function seedBankDemo(pool, slug, securityKey) {
  const tenant = await one(pool,'SELECT id,system_actor_id FROM campus.tenant_directory WHERE slug=$1',[slug]);
  const organizationId = tenant.id;
  const actor = tenant.system_actor_id;
  await transaction(pool,organizationId,async db => {
    await db.query(`INSERT INTO bank_accounts (organization_id,campus_id,name)
      SELECT organization_id,id,'Demo collection account' FROM campuses WHERE organization_id=$1
      ON CONFLICT (organization_id,campus_id,name) DO NOTHING`,[organizationId]);
    if (slug!=='malwa') return;
    const fixture = await one(db,`SELECT c.id AS campus_id,i.department_id,i.programme_id,i.id AS intake_id,
      s.id AS section_id,r.id AS structure_id,r.terms,u.id AS registrar
      FROM campuses c JOIN intakes i ON i.campus_id=c.id JOIN sections s ON s.intake_id=i.id
      JOIN rule_versions r ON r.programme_id=i.programme_id
      JOIN users u ON u.email='registrar@malwa.example'
      WHERE c.name='Main Campus' AND i.name='January 2027 DCA' AND s.name='Section A'
        AND r.demo_only AND r.kind='fee' ORDER BY r.effective_on DESC LIMIT 1`);
    const unusablePassword = await hashPassword(token());
    for (const [code,name,scholarship] of [
      ['RIYA','Riya K Verma','TUITION10'],['RAHUL','Rahul Verma','TUITION10'],
      ['KAVITA','Kavita Shah','TUITION10'],['ARJUN','Arjun Rao',null]
    ]) {
      const applicationNo = 'APP-DEMO-BANK-'+code;
      const account = await one(db,`INSERT INTO users
        (organization_id,email,name,password_hash,status,created_by,updated_by) VALUES ($1,$2,$3,$4,'active',$5,$5)
        ON CONFLICT (organization_id,email) DO NOTHING RETURNING id`,[organizationId,code.toLowerCase()+'-bank-demo@malwa.example',name,unusablePassword,actor])
        ?? await one(db,'SELECT id FROM users WHERE email=$1',[code.toLowerCase()+'-bank-demo@malwa.example']);
      if (code==='RIYA') {
        await db.query(`INSERT INTO role_grants (organization_id,user_id,role,created_by,updated_by)
          VALUES ($1,$2,'applicant',$3,$3) ON CONFLICT DO NOTHING`,[organizationId,account.id,actor]);
        await db.query(`INSERT INTO applicant_mobiles (organization_id,user_id,mobile_key)
          VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,[organizationId,account.id,mobileKey({ securityKey },organizationId,'9000000191')]);
      }
      const app = await one(db,`INSERT INTO applications
        (organization_id,campus_id,department_id,programme_id,intake_id,application_no,full_name,owner_id,status,checklist,created_by,updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'accepted',ARRAY['mark_sheet'],$9,$9)
        ON CONFLICT (organization_id,application_no) DO NOTHING RETURNING id`,
      [organizationId,fixture.campus_id,fixture.department_id,fixture.programme_id,fixture.intake_id,applicationNo,name,account.id,actor]);
      if (!app) continue;
      const offer = await one(db,`INSERT INTO admission_offers (organization_id,intake_id,application_id,section_id,reply_by,reason,decided_by)
        VALUES ($1,$2,$3,$4,clock_timestamp()+interval '30 days','Synthetic bank matching fixture',$5) RETURNING reply_by`,
      [organizationId,fixture.intake_id,app.id,fixture.section_id,fixture.registrar]);
      await db.query(`INSERT INTO seat_holds (organization_id,intake_id,application_id,section_id,expires_at)
        VALUES ($1,$2,$3,$4,$5)`,[organizationId,fixture.intake_id,app.id,fixture.section_id,offer.reply_by]);
      const quote = quoteFeePlan(fixture.terms,scholarship,'2026-12-12');
      const plan = await ensureFeePlan(db,{ organizationId },app.id,fixture.structure_id,quote);
      await db.query('UPDATE fee_plans SET collectible_at=clock_timestamp() WHERE id=$1',[plan.id]);
      if (code==='ARJUN') {
        const reference = keyedDigest({ securityKey },'sandbox-fee-gateway',JSON.stringify([organizationId,'DEMO-GATEWAY-3100']));
        await db.query(`INSERT INTO sandbox_fee_gateway_references (organization_id,reference_key,plan_id)
          VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,[organizationId,reference,plan.id]);
      }
    }
  });
}
