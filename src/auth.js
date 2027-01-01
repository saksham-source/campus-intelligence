import { z } from 'zod';
import { audit } from './audit.js';
import { one, transaction } from './db.js';
import { email, parse, password, Problem, tenantSlug, unauthenticated, uuid } from './errors.js';
import { capabilities } from './permissions.js';
import { csrfFor, digest, hashPassword, keyedDigest, safeEqual, token, verifyPassword } from './security.js';

const SESSION_COOKIE = '__Host-ci-session';
const CHALLENGE_COOKIE = '__Host-ci-challenge';
const TEN_HOURS = 10 * 3600;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const cookieSettings = { secure: true, httpOnly: true, sameSite: 'strict', path: '/' };
const loginSchema = z.strictObject({ organization: tenantSlug, email, password: z.string().min(1).max(128) });
const claimSchema = z.strictObject({ invitation: z.string().max(100), password });

export function getCookie(req, name) {
  const matches = (req.get('Cookie') || '').split(';').map(part => part.trim())
    .filter(part => part.startsWith(name + '='));
  return matches.length === 1 ? matches[0].slice(name.length + 1) : '';
}

function unpack(value) {
  const pieces = value.split('.');
  if (pieces.length !== 2 || !uuid.safeParse(pieces[0]).success || !secretPattern.test(pieces[1])) return null;
  return { organizationId: pieces[0], secret: pieces[1], value };
}

export function readSession(req) {
  return unpack(getCookie(req, SESSION_COOKIE));
}

export function rejectOrigin(req, settings, required = true) {
  const origin = req.get('Origin');
  if ((required || origin !== undefined) && origin !== settings.APP_ORIGIN) {
    throw new Problem(403, 'ORIGIN_DENIED', 'This request came from an untrusted origin.', { denial: { object_type: 'session' } });
  }
}

export function checkCSRF(req, settings, value, purpose) {
  if (!safeEqual(req.get('X-CSRF-Token'), csrfFor(settings, purpose, value))) {
    throw new Problem(403, 'CSRF_DENIED', 'Refresh and try again.', { denial: { object_type: 'session' } });
  }
}

export function challenge(req, res, settings) {
  rejectOrigin(req, settings, false);
  const existing = getCookie(req, CHALLENGE_COOKIE);
  const challengeToken = secretPattern.test(existing) ? existing : token();
  res.cookie(CHALLENGE_COOKIE, challengeToken, { ...cookieSettings, maxAge: 10 * 60 * 1000 });
  res.json({ csrf_token: csrfFor(settings, 'challenge', challengeToken) });
}

export function checkChallenge(req, settings) {
  rejectOrigin(req, settings);
  const raw = getCookie(req, CHALLENGE_COOKIE);
  if (!secretPattern.test(raw)) throw new Problem(403, 'CSRF_DENIED', 'Refresh and try again.');
  checkCSRF(req, settings, raw, 'challenge');
}

export async function getActiveGrants(db, userId) {
  return (await db.query(`SELECT role,campus_id,department_id,ends_at FROM role_grants
    WHERE user_id=$1 AND (ends_at IS NULL OR ends_at > clock_timestamp())
    ORDER BY role,campus_id,department_id`, [userId])).rows;
}

export async function identify(db, session, requestId, lock = false) {
  const user = await one(db, `SELECT u.id,u.name,u.email,u.status,u.auth_epoch,u.department_id,
    s.auth_epoch AS session_epoch,m.mobile_key AS verified_mobile_key,s.expires_at,s.expires_at > clock_timestamp() AS session_valid,
    o.id AS organization_id,o.name AS organization_name,o.status AS organization_status,
    o.timezone
    FROM sessions s JOIN users u ON (u.organization_id,u.id)=(s.organization_id,s.user_id)
    JOIN organizations o ON o.id=u.organization_id
    LEFT JOIN applicant_mobiles m ON (m.organization_id,m.user_id,m.mobile_key)=(s.organization_id,s.user_id,s.verified_mobile_key)
    WHERE s.token_hash=$1
    ${lock ? 'FOR SHARE OF u' : ''}`, [digest(session.secret)]);
  if (!user) throw unauthenticated();
  const ctx = { organizationId: user.organization_id, actorId: user.id, requestId, user,
    grants: await getActiveGrants(db, user.id), session,
    verifiedMobileUserId: user.verified_mobile_key ? user.id : null };
  if (user.status !== 'active' || user.organization_status !== 'active'
    || user.auth_epoch !== user.session_epoch || !user.session_valid || ctx.grants.length === 0) {
    const error = unauthenticated();
    error.staleActor = ctx;
    error.denial = { object_type: 'session' };
    throw error;
  }
  return ctx;
}

export function sessionView(ctx, settings) {
  return {
    id: ctx.actorId, name: ctx.user.name, email: ctx.user.email, department_id: ctx.user.department_id,
    roles: [...new Set(ctx.grants.map(grant => grant.role))], grants: ctx.grants, permissions: capabilities(ctx),
    organization: { id: ctx.organizationId, name: ctx.user.organization_name, timezone: ctx.user.timezone },
    expires_at: ctx.user.expires_at,
    csrf_token: csrfFor(settings, 'session', ctx.session.value)
  };
}

function limited(seconds = 60) {
  return new Problem(429, 'RATE_LIMITED', 'Too many requests. Try again shortly.', { retryAfter: seconds });
}

export async function chargeUserLimit(db, ctx, bucket) {
  const max = bucket === 'ai' ? 10 : 120;
  const allowance = await one(db, `INSERT INTO request_limits (organization_id,user_id,bucket,hits,touched_at)
    VALUES ($1,$2,$3,ARRAY[statement_timestamp()],statement_timestamp())
    ON CONFLICT (organization_id,user_id,bucket) DO UPDATE SET hits=
      array(SELECT h FROM unnest(request_limits.hits) h WHERE h > clock_timestamp() - interval '1 minute')
        || array[clock_timestamp()], touched_at=clock_timestamp()
    WHERE (SELECT count(*) FROM unnest(request_limits.hits) h WHERE h > clock_timestamp() - interval '1 minute') < $4
    RETURNING true AS counted`, [ctx.organizationId, ctx.actorId, bucket, max]);
  return Boolean(allowance);
}

export async function chargePublic(pool, settings, req, bucket) {
  const identity = keyedDigest(settings, 'public-rate', bucket + ':' + req.ip);
  const allowance = await one(pool, `INSERT INTO campus.public_rate_limits (identity_hash,hits,touched_at)
    VALUES ($1,ARRAY[statement_timestamp()],statement_timestamp())
    ON CONFLICT (identity_hash) DO UPDATE SET hits=
      array(SELECT h FROM unnest(public_rate_limits.hits) h WHERE h > clock_timestamp() - interval '1 minute')
        || array[clock_timestamp()], touched_at=clock_timestamp()
    WHERE (SELECT count(*) FROM unnest(public_rate_limits.hits) h WHERE h > clock_timestamp() - interval '1 minute') < 30
    RETURNING true AS counted`, [identity]);
  if (!allowance) throw limited();
}

function invalidLogin(seconds) {
  return new Problem(seconds ? 423 : 401, seconds ? 'LOGIN_LOCKED' : 'INVALID_LOGIN',
    'Unable to sign in with those details.', { retryAfter: seconds });
}

export function authRoutes(router, { pool, settings, dummyHash }) {
  router.get('/auth/csrf', (req, res) => challenge(req, res, settings));

  router.post('/auth/login', async (req, res) => {
    checkChallenge(req, settings);
    const body = parse(loginSchema, req.body);
    await chargePublic(pool, settings, req, 'login');
    const tenant = await one(pool, 'SELECT id,system_actor_id FROM campus.tenant_directory WHERE slug=$1', [body.organization]);
    if (!tenant) {
      await verifyPassword(await dummyHash, body.password);
      throw invalidLogin();
    }
    const outcome = await transaction(pool, tenant.id, async db => {
      const identity = keyedDigest(settings, 'login-identity', body.email);
      await db.query(`INSERT INTO login_attempts (organization_id,identity_hash)
        VALUES ($1,$2) ON CONFLICT DO NOTHING`, [tenant.id, identity]);
      const attempt = await one(db, `SELECT greatest(0,ceil(extract(epoch FROM locked_until-clock_timestamp())))::int AS wait
        FROM login_attempts WHERE identity_hash=$1 FOR UPDATE`, [identity]);
      const user = await one(db, `SELECT u.id,u.status,u.password_hash,u.auth_epoch,o.status AS organization_status
        FROM users u JOIN organizations o ON o.id=u.organization_id WHERE u.email=$1 FOR SHARE OF u`, [body.email]);
      const ctx = { organizationId: tenant.id, actorId: user?.id ?? tenant.system_actor_id, requestId: req.requestId };
      const passwordOK = await verifyPassword(attempt.wait ? await dummyHash : user?.password_hash ?? await dummyHash, body.password);
      if (attempt.wait) {
        await audit(db, ctx, 'auth.login_locked', 'user', user?.id);
        return { problem: invalidLogin(attempt.wait) };
      }
      if (!passwordOK || user?.status !== 'active' || user.organization_status !== 'active'
        || (await getActiveGrants(db, user.id)).length === 0) {
        const { wait } = await one(db, `WITH recent AS (
          SELECT array(SELECT f FROM unnest(failures) f WHERE f > clock_timestamp() - interval '15 minutes')
            || array[clock_timestamp()] AS failures FROM login_attempts WHERE identity_hash=$1
          )
          UPDATE login_attempts a SET failures=recent.failures,touched_at=clock_timestamp(),
            locked_until=CASE WHEN cardinality(recent.failures)>=5 THEN clock_timestamp()+interval '15 minutes' END
          FROM recent WHERE a.identity_hash=$1
          RETURNING CASE WHEN locked_until IS NULL THEN NULL ELSE 900 END AS wait`, [identity]);
        await audit(db, ctx, 'auth.login_denied', 'user', user?.id);
        return { problem: invalidLogin(wait) };
      }
      await db.query('DELETE FROM login_attempts WHERE identity_hash=$1', [identity]);
      const secret = token();
      const session = unpack(tenant.id + '.' + secret);
      const previous = readSession(req);
      if (previous?.organizationId === tenant.id) {
        const revoked = await one(db, 'DELETE FROM sessions WHERE token_hash=$1 AND user_id=$2 RETURNING user_id',
          [digest(previous.secret), user.id]);
        if (revoked) await audit(db, ctx, 'auth.session_rotated', 'user', user.id);
      }
      await db.query(`INSERT INTO sessions (token_hash,organization_id,user_id,auth_epoch,expires_at)
        VALUES ($1,$2,$3,$4,clock_timestamp()+interval '10 hours')`, [digest(secret), tenant.id, user.id, user.auth_epoch]);
      await audit(db, ctx, 'auth.signed_in', 'user', user.id);
      return { session, view: sessionView(await identify(db, session, req.requestId), settings) };
    });
    if (outcome.problem) throw outcome.problem;
    res.clearCookie(CHALLENGE_COOKIE, cookieSettings);
    res.cookie(SESSION_COOKIE, outcome.session.value, { ...cookieSettings, maxAge: TEN_HOURS * 1000 });
    res.json(outcome.view);
  });

  router.post('/auth/claim-invitation', async (req, res) => {
    checkChallenge(req, settings);
    const body = parse(claimSchema, req.body);
    await chargePublic(pool, settings, req, 'invite');
    const invitation = unpack(body.invitation);
    const invalid = new Problem(400, 'INVALID_INVITE', 'This invitation is invalid or expired.');
    if (!invitation) throw invalid;
    const hashed = digest(invitation.secret);
    const candidate = await transaction(pool, invitation.organizationId, db =>
      one(db, 'SELECT user_id FROM invitations WHERE token_hash=$1 AND expires_at > clock_timestamp()', [hashed]));
    if (!candidate) throw invalid;
    const passwordHash = await hashPassword(body.password);
    const activated = await transaction(pool, invitation.organizationId, async db => {
      const user = await one(db, 'SELECT id,status,auth_epoch FROM users WHERE id=$1 FOR UPDATE', [candidate.user_id]);
      const claimed = user?.status === 'invited' && await one(db, `DELETE FROM invitations
        WHERE token_hash=$1 AND user_id=$2 AND auth_epoch=$3 AND expires_at > clock_timestamp() RETURNING user_id`,
      [hashed, user.id, user.auth_epoch]);
      const organization = await one(db, 'SELECT status FROM organizations WHERE id=$1', [invitation.organizationId]);
      if (!claimed || organization?.status !== 'active' || !(await getActiveGrants(db, user.id)).length) return false;
      await db.query(`UPDATE users SET password_hash=$2,status='active',version=version+1,
        updated_at=clock_timestamp(),updated_by=id WHERE id=$1`, [user.id, passwordHash]);
      await audit(db, { organizationId: invitation.organizationId, actorId: user.id, requestId: req.requestId },
        'user.invitation_claimed', 'user', user.id);
      return true;
    });
    if (!activated) throw invalid;
    res.clearCookie(CHALLENGE_COOKIE, cookieSettings).status(204).end();
  });
}

export async function verifiedMobileSession(db, tenant, user, mobileKey, req, settings) {
  const secret = token();
  const session = unpack(tenant.id + '.' + secret);
  const previous = readSession(req);
  if (previous?.organizationId === tenant.id) {
    await db.query('DELETE FROM sessions WHERE token_hash=$1 AND user_id=$2', [digest(previous.secret), user.id]);
  }
  await db.query(`INSERT INTO sessions (token_hash,organization_id,user_id,auth_epoch,expires_at,verified_mobile_key)
    VALUES ($1,$2,$3,$4,clock_timestamp()+interval '10 hours',$5)`, [digest(secret), tenant.id, user.id, user.auth_epoch, mobileKey]);
  const ctx = await identify(db, session, req.requestId);
  await audit(db, ctx, 'auth.mobile_verified', 'user', user.id);
  return { session, view: sessionView(ctx, settings) };
}

export function sendMobileSession(res, outcome) {
  res.clearCookie(CHALLENGE_COOKIE, cookieSettings);
  res.cookie(SESSION_COOKIE, outcome.session.value, { ...cookieSettings, maxAge: TEN_HOURS * 1000 });
  res.json(outcome.view);
}

export function registerSessionRoutes(router, secure, settings) {
  router.get('/me', secure(async (db, ctx) => sessionView(ctx, settings)));
  router.post('/auth/logout', secure(async (db, ctx) => {
    await db.query('DELETE FROM sessions WHERE token_hash=$1', [digest(ctx.session.secret)]);
    await audit(db, ctx, 'auth.signed_out', 'user', ctx.actorId);
    return { http: 204, clearSession: true };
  }, { rateLimited: false }));
}

export function secured({ pool, settings }) {
  return (handler, { ai = false, prepare, rateLimited = true } = {}) => async (req, res) => {
    const session = readSession(req);
    if (!session) throw unauthenticated();
    let knownActor;
    try {
      const allowed = await transaction(pool, session.organizationId, async db => {
        knownActor = await identify(db, session, req.requestId);
        return !rateLimited || chargeUserLimit(db, knownActor, 'api');
      });
      if (!allowed) throw limited();
      const mutation = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
      rejectOrigin(req, settings, mutation);
      if (mutation) checkCSRF(req, settings, session.value, 'session');
      if (ai) {
        const allowedAI = await transaction(pool, session.organizationId, async db => {
          const ctx = await identify(db, session, req.requestId);
          return chargeUserLimit(db, ctx, 'ai');
        });
        if (!allowedAI) throw limited();
      }
      if (prepare) await new Promise((resolve, reject) => prepare(req, res, error => error ? reject(error) : resolve()));
      const run = task => transaction(pool, session.organizationId, async db =>
        task(db, await identify(db, session, req.requestId, true)));
      let result = await run((db,ctx) => handler(db,ctx,req));
      if (result?.afterCommit) result = await result.afterCommit(run);
      if (result?.clearSession) res.clearCookie(SESSION_COOKIE, cookieSettings);
      if (result?.headers) res.set(result.headers);
      if (result?.http === 204) res.status(204).end();
      else if (result?.http) res.status(result.http).send(result.body);
      else res.json(result);
    } catch (error) {
      const actor = error.staleActor ?? knownActor;
      if (actor && error.denial) {
        await transaction(pool, actor.organizationId, db => audit(
          db, actor, 'access.denied', error.denial.object_type, error.denial.object_id, { changes: { code: error.code } }
        ));
      }
      throw error;
    }
  };
}
