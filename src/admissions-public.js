import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { audit } from './audit.js';
import { chargePublic, checkChallenge, getCookie, rejectOrigin, sendMobileSession, verifiedMobileSession } from './auth.js';
import { mobile, mobileKey } from './admissions-fields.js';
import { captureEnquiry, enquiryInput } from './enquiries.js';
import { findIntake, openIntake } from './campus-masters.js';
import { one, transaction } from './db.js';
import { missing, parse, Problem, tenantSlug, uuid } from './errors.js';
import { digest, keyedDigest } from './security.js';

async function tenantFor(pool, slug) {
  const tenant = await one(pool, 'SELECT id,system_actor_id FROM campus.tenant_directory WHERE slug=$1', [slug]);
  if (!tenant) throw missing('organization');
  return tenant;
}

const otpIdentity = { organization: tenantSlug, mobile };
const codeKey = (settings, id, code) => keyedDigest(settings, 'applicant-code:' + id, code);
const invalidCode = () => new Problem(422, 'INVALID_CODE', 'The code is incorrect or expired. Request a new code if needed.');
const browserKey = req => digest(getCookie(req, '__Host-ci-challenge'));

export function publicAdmissionsRoutes(router, { pool, settings }) {
  router.get('/public/:organization/intakes', async (req, res) => {
    rejectOrigin(req, settings, false);
    await chargePublic(pool, settings, req, 'public-intakes');
    const tenant = await tenantFor(pool, parse(tenantSlug, req.params.organization));
    const rows = await transaction(pool, tenant.id, async db => (await db.query(`SELECT i.id,i.name,i.starts_on::text,
      p.name AS programme,c.name AS campus FROM intakes i JOIN programmes p ON p.id=i.programme_id
      JOIN campuses c ON c.id=i.campus_id JOIN organizations o ON o.id=i.organization_id
      WHERE o.status='active' AND i.public_open AND (now() AT TIME ZONE o.timezone)::date BETWEEN i.opens_on AND i.closes_on
      ORDER BY i.starts_on,p.name,c.name,i.id LIMIT 100`)).rows);
    res.json({ items: rows, demo_mobile_available: settings.DEMO_MOBILE_CODES && !settings.production });
  });

  router.post('/public/:organization/enquiries', async (req, res) => {
    checkChallenge(req, settings);
    await chargePublic(pool, settings, req, 'public-enquiry');
    const tenant = await tenantFor(pool, parse(tenantSlug, req.params.organization));
    const body = parse(z.strictObject(enquiryInput), req.body);
    const enquiry = await transaction(pool, tenant.id, async db => {
      if ((await one(db, 'SELECT status FROM organizations')).status !== 'active') throw missing('organization');
      const intake = await findIntake(db, body.intake_id, true);
      openIntake(intake);
      const ctx = { organizationId: tenant.id, actorId: tenant.system_actor_id, requestId: req.requestId };
      return captureEnquiry(db, ctx, intake, { ...body, channel: 'public' }, settings);
    });
    res.status(201).json({ reference: enquiry.id });
  });

  router.post('/auth/mobile/start', async (req, res) => {
    checkChallenge(req, settings);
    await chargePublic(pool, settings, req, 'mobile-start');
    const body = parse(z.strictObject(otpIdentity), req.body);
    if (settings.production || !settings.DEMO_MOBILE_CODES) {
      throw new Problem(503, 'MOBILE_ADAPTER_UNAVAILABLE', 'Mobile verification is unavailable.');
    }
    const tenant = await tenantFor(pool, body.organization);
    const key = mobileKey(settings, tenant.id, body.mobile);
    const id = randomUUID();
    const code = String(randomInt(0, 1000000)).padStart(6, '0');
    const issued = await transaction(pool, tenant.id, async db => {
      const user = await one(db, `SELECT u.id FROM applicant_mobiles m JOIN users u ON u.id=m.user_id
        JOIN organizations o ON o.id=u.organization_id WHERE m.mobile_key=$1 AND m.demo_only
        AND u.status='active' AND o.status='active'`, [key]);
      if (!user) return false;
      const entry = await one(db, `INSERT INTO mobile_challenges (id,organization_id,mobile_key,browser_key,code_key,expires_at)
        VALUES ($1,$2,$3,$4,$5,clock_timestamp()+interval '5 minutes')
        ON CONFLICT (organization_id,mobile_key) DO UPDATE SET id=excluded.id,browser_key=excluded.browser_key,
          code_key=excluded.code_key,expires_at=excluded.expires_at,attempts=0
        WHERE mobile_challenges.expires_at <= clock_timestamp() RETURNING id`,
      [id,tenant.id,key,browserKey(req),codeKey(settings,id,code)]);
      if (!entry) throw new Problem(429, 'CODE_ALREADY_SENT', 'Use the current code or wait for it to expire.', { retryAfter: 300 });
      return true;
    });
    // Only pre-seeded synthetic accounts can receive a code from this adapter.
    res.status(202).json({ challenge_id: id, expires_in: 300, ...(issued && { demo_code: code }) });
  });

  router.post('/auth/mobile/verify', async (req, res) => {
    checkChallenge(req, settings);
    await chargePublic(pool, settings, req, 'mobile-verify');
    const body = parse(z.strictObject({ ...otpIdentity, challenge_id: uuid, code: z.string().regex(/^\d{6}$/) }), req.body);
    if (settings.production || !settings.DEMO_MOBILE_CODES) throw invalidCode();
    const tenant = await tenantFor(pool, body.organization);
    const key = mobileKey(settings, tenant.id, body.mobile);
    const outcome = await transaction(pool, tenant.id, async db => {
      const user = await one(db, `SELECT u.id,u.auth_epoch FROM applicant_mobiles m JOIN users u ON u.id=m.user_id
        JOIN organizations o ON o.id=u.organization_id WHERE m.mobile_key=$1 AND m.demo_only
        AND u.status='active' AND o.status='active' FOR SHARE OF u`, [key]);
      if (!user) return null;
      const entry = await one(db, `UPDATE mobile_challenges SET attempts=attempts+1
        WHERE id=$1 AND mobile_key=$2 AND browser_key=$3 AND expires_at > clock_timestamp() AND attempts<5
        RETURNING code_key`, [body.challenge_id,key,browserKey(req)]);
      if (!entry || !timingSafeEqual(entry.code_key,codeKey(settings,body.challenge_id,body.code))) {
        if (entry) await audit(db, { organizationId: tenant.id, actorId: user.id, requestId: req.requestId },
          'auth.mobile_verification_failed', 'user', user.id);
        return null;
      }
      await db.query('DELETE FROM mobile_challenges WHERE id=$1', [body.challenge_id]);
      return verifiedMobileSession(db, tenant, user, key, req, settings);
    });
    if (!outcome) throw invalidCode();
    sendMobileSession(res, outcome);
  });
}
