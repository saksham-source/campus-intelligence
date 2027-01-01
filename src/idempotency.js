import { one } from './db.js';
import { Problem } from './errors.js';
import { keyedDigest } from './security.js';

export function requestKey(req) {
  const key = req.get('Idempotency-Key');
  if (!key || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
    throw new Problem(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key of 8–128 letters, digits, underscores or hyphens.');
  }
  return key;
}

export async function idempotent(db, ctx, req, settings, action, data, work, { permanent = false } = {}) {
  const key = requestKey(req);
  const bodyHash = keyedDigest(settings, 'idempotency', JSON.stringify(data));
  const identity = [ctx.organizationId, ctx.actorId, action, key];
  const entry = await one(db, `INSERT INTO idempotency_results
    (organization_id,actor_id,action,key,body_hash,expires_at) VALUES ($1,$2,$3,$4,$5,CASE WHEN $6 THEN 'infinity'::timestamptz ELSE clock_timestamp()+interval '24 hours' END)
    ON CONFLICT (organization_id,actor_id,action,key) DO UPDATE SET
      body_hash=excluded.body_hash, response=NULL, expires_at=excluded.expires_at
    WHERE idempotency_results.expires_at <= clock_timestamp() RETURNING key`, [...identity, bodyHash, permanent]);
  if (!entry) {
    const previous = await one(db, `SELECT response,body_hash FROM idempotency_results
      WHERE organization_id=$1 AND actor_id=$2 AND action=$3 AND key=$4`, identity);
    if (!previous.body_hash.equals(bodyHash)) {
      throw new Problem(422, 'IDEMPOTENCY_MISMATCH', 'This key has already been used for a different request.');
    }
    return previous.response;
  }
  const result = await work();
  await db.query(`UPDATE idempotency_results SET response=$5 WHERE organization_id=$1 AND actor_id=$2 AND action=$3 AND key=$4`,
    [...identity, result]);
  return result;
}
