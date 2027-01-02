import { escalateCampusRequests } from './campus-calendar.js';
import { expireDueAdmissions } from './admission-status.js';
import { audit } from './audit.js';
import { one, transaction } from './db.js';
import { missing, page, paginate, parse, Problem, uuid } from './errors.js';
import { allows, permissionScopes, requirePermission, scopeSQL } from './permissions.js';

const policies = {
  internal: { delays: [15, 60], recovery: 'Retry the original job. Contact the system administrator if it fails again.' },
  storage: { delays: [15, 60], recovery: 'Check private storage and scanning availability, then retry the original job.' },
  email: { delays: [30, 120, 300], recovery: 'Check delivery configuration and retry the same message. The portal copy remains available.' },
  payment_gateway: { delays: [30, 120, 450, 900, 2100], recovery: 'Check the provider’s status for the original order before retrying.' },
  bank_statement: { delays: [15, 60], recovery: 'Correct the source statement and use the office’s import review.' },
  accounting_journal: { delays: [], recovery: 'Confirm the journal number with Accounts before replaying the exchange.' },
  legacy_exchange: { delays: [15,60], recovery: 'Review the source rows with Accounts before replaying the exchange.' }
};
const builtIn = { gateway_refund:'payment_gateway', 'file.store': 'storage', 'file.delete': 'storage', 'record.approved': 'internal', 'record.corrected': 'internal', first_instalment_paid:'internal', student_enrolled:'internal', allocation_approved:'internal', timetable_solve:'internal', timetable_published:'internal', timetable_notice_ready:'internal', schedule_notice_delivery:'internal' };
const terminalCodes = new Set(['FILE_REJECTED', 'FILE_UNAVAILABLE', 'ADAPTER_UNCONFIGURED', 'MANUAL_REVIEW', 'BANK_SCOPE_CHANGED']);

export class AdapterFailure extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function integrationFor(event) {
  const integration = Object.hasOwn(builtIn, event) ? builtIn[event] : event;
  return Object.hasOwn(policies, integration) ? integration : 'internal';
}

async function dispatch(db, event, actorId) {
  const integration = integrationFor(event.event_type);
  const job = await one(db, `INSERT INTO jobs (organization_id,event_id,integration,max_retries,created_by,updated_by)
    VALUES ($1,$2,$3,$4,$5,$5) ON CONFLICT (organization_id,event_id) DO NOTHING RETURNING id`,
  [event.organization_id,event.id,integration,policies[integration].delays.length,actorId]);
  await db.query(`UPDATE outbox SET dispatched_at=clock_timestamp(),version=version+1,
    updated_at=clock_timestamp(),updated_by=$2 WHERE id=$1 AND dispatched_at IS NULL`, [event.id, actorId]);
  return job?.id ?? (await one(db, 'SELECT id FROM jobs WHERE event_id=$1', [event.id])).id;
}

export async function publish(db, ctx, scope, type, objectId, producerKey, { dispatch: immediate = false, payload = {} } = {}) {
  if (!Object.hasOwn(builtIn, type) && !Object.hasOwn(policies, type)) throw new Error('Undeclared outbox event type');
  const event = await one(db, `INSERT INTO outbox (organization_id,producer_key,event_type,office,campus_id,department_id,
    actor_id,object_id,request_id,created_by,updated_by,payload) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$7,$7,$10)
    ON CONFLICT (organization_id,producer_key) DO NOTHING RETURNING *`,
  [ctx.organizationId,producerKey,type,scope.office,scope.campus_id,scope.department_id,ctx.actorId,objectId,ctx.requestId,payload])
    ?? await one(db, 'SELECT * FROM outbox WHERE producer_key=$1', [producerKey]);
  if (event.event_type !== type || event.object_id !== objectId) throw new Error('Outbox identity already used for another action');
  return { event_id: event.id, ...(immediate && { job_id: await dispatch(db, event, ctx.actorId) }) };
}

function jobScope(ctx, job) {
  const cap = job.office + '.jobs';
  const scope = { ...job, organization_id: ctx.organizationId };
  if (!allows(ctx, cap, scope)) throw missing('job', job.id);
  return scope;
}

const jobView = `j.id,j.integration,j.status,j.attempts,j.max_retries,j.last_error,j.available_at,j.version,
  o.office,o.campus_id,o.department_id,o.object_id,o.event_type,o.request_id,a.status AS alert_status,a.recovery`;

export function jobRoutes(router, secure) {
  router.get('/jobs', secure(async (db, ctx, req) => {
    const { limit = 25, cursor } = parse(page, req.query);
    const scopes = ['system','admissions','accounts','timetable'].map(office => permissionScopes(ctx, office + '.jobs'));
    if (scopes.every(scope => scope === '[]')) requirePermission(ctx, 'system.jobs', { type: 'job' });
    const rows = (await db.query(`SELECT ${jobView} FROM jobs j JOIN outbox o ON (j.organization_id,j.event_id)=(o.organization_id,o.id)
      LEFT JOIN office_alerts a ON (a.organization_id,a.job_id)=(j.organization_id,j.id)
      WHERE ($1::uuid IS NULL OR j.id>$1) AND
        ((o.office='system' AND ${scopeSQL('o', 2)}) OR (o.office='admissions' AND ${scopeSQL('o', 3)}) OR
         (o.office='accounts' AND ${scopeSQL('o', 4)}) OR
         (o.office='timetable' AND ${scopeSQL('o', 5)}))
      ORDER BY j.id LIMIT $6`, [cursor ?? null, ...scopes, limit + 1])).rows;
    await audit(db, ctx, 'job.list_read', 'job', null, { changes: { count: Math.min(limit, rows.length) } });
    return paginate(rows, limit);
  }));

  router.get('/jobs/:id', secure(async (db, ctx, req) => {
    const id = parse(uuid, req.params.id);
    const job = await one(db, `SELECT ${jobView} FROM jobs j JOIN outbox o ON (j.organization_id,j.event_id)=(o.organization_id,o.id)
      LEFT JOIN office_alerts a ON (a.organization_id,a.job_id)=(j.organization_id,j.id) WHERE j.id=$1`, [id]);
    if (!job) throw missing('job', id);
    jobScope(ctx, job);
    await audit(db, ctx, 'job.status_read', 'job', id);
    return job;
  }));

  router.post('/jobs/:id/retry', secure(async (db, ctx, req) => {
    const id = parse(uuid, req.params.id);
    const reference = await one(db, `SELECT j.id,o.object_id,o.event_type,o.office,o.campus_id,o.department_id
      FROM jobs j JOIN outbox o ON (j.organization_id,j.event_id)=(o.organization_id,o.id) WHERE j.id=$1`, [id]);
    if (!reference) throw missing('job', id);
    const scope = jobScope(ctx, reference);
    let retryCapability = reference.office === 'system' ? 'system.jobs' : reference.office + '.write';
    if (reference.office==='timetable') {
      retryCapability = reference.event_type==='timetable_solve' ? 'timetable.draft' : 'schedule_notices.send';
    }
    if (reference.event_type === 'file.delete' && await one(db,'SELECT job_id FROM deletion_request_files WHERE job_id=$1',[id])) {
      retryCapability = 'retention.manage';
    }
    requirePermission(ctx,retryCapability,{ type:'job',id,scope });
    if (reference.event_type === 'file.store') {
      const file = await one(db, `SELECT f.id FROM private_files f WHERE f.id=$1 AND f.status='failed' AND (f.record_id IS NOT NULL OR EXISTS (
        SELECT FROM application_documents d JOIN applications a ON a.id=d.application_id
        WHERE d.file_id=f.id AND d.replaced_at IS NULL AND a.status IN ('draft','submitted','in_review'))) FOR UPDATE OF f`, [reference.object_id]);
      if (!file) throw new Problem(409, 'JOB_NOT_RETRYABLE', 'This upload can no longer be retried.');
      await db.query(`UPDATE private_files SET status='pending',version=version+1,
        updated_at=clock_timestamp(),updated_by=$2 WHERE id=$1`, [file.id,ctx.actorId]);
    }
    if (reference.event_type === 'bank_statement'
      && !await one(db,'SELECT import_id FROM bank_import_staging WHERE import_id=$1',[reference.object_id])) {
      throw new Problem(409,'JOB_NOT_RETRYABLE','Upload the statement again to start a new job.');
    }
    const job = await one(db, `UPDATE jobs SET status='queued',attempts=0,available_at=clock_timestamp(),
      version=version+1,updated_at=clock_timestamp(),updated_by=$2
      WHERE id=$1 AND status='failed' AND NOT (last_error = ANY($3::text[])) RETURNING id,status,version`,
    [id,ctx.actorId,[...terminalCodes]]);
    if (!job) throw new Problem(409, 'JOB_NOT_RETRYABLE', 'Follow the recovery instructions for this job.');
    await audit(db, ctx, 'job.retried', 'job', id);
    return job;
  }));
}

function failureCode(error) {
  if (error instanceof AdapterFailure && (terminalCodes.has(error.code) || error.code === 'TEMPORARY_UNAVAILABLE')) return error.code;
  return 'TEMPORARY_UNAVAILABLE';
}

async function loadJob(db, actorId) {
  const task = await one(db, `SELECT j.*,o.event_type,o.object_id,o.request_id,o.office
    FROM jobs j JOIN outbox o ON (j.organization_id,j.event_id)=(o.organization_id,o.id)
    WHERE (j.status IN ('queued','retry') AND j.available_at <= clock_timestamp())
      OR (j.status='running' AND j.lease_until <= clock_timestamp())
    ORDER BY j.available_at,j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED`);
  if (!task) return null;
  const abandoned = task.status === 'running' && task.attempts > task.max_retries;
  const updated = await one(db, `UPDATE jobs SET status='running', lease_token=gen_random_uuid(),
    lease_until=clock_timestamp()+interval '2 minutes', attempts=attempts+$2,
    version=version+1,updated_at=clock_timestamp(),updated_by=$3 WHERE id=$1 RETURNING attempts,lease_token`,
  [task.id, abandoned ? 0 : 1, actorId]);
  return { ...task, ...updated, abandoned };
}

async function finish(db, ctx, job, error) {
  const owned = await one(db, "SELECT id FROM jobs WHERE id=$1 AND lease_token=$2 AND status='running' FOR UPDATE", [job.id, job.lease_token]);
  if (!owned) return;
  const policy = policies[job.integration];
  const code = error ? failureCode(error) : null;
  const retry = error && !terminalCodes.has(code) && !job.abandoned && job.attempts <= job.max_retries;
  const status = error ? retry ? 'retry' : 'failed' : 'succeeded';
  await db.query(`UPDATE jobs SET status=$2,last_error=$3,available_at=clock_timestamp()+($4*interval '1 second'),
    lease_token=NULL,lease_until=NULL,version=version+1,updated_at=clock_timestamp(),updated_by=$5 WHERE id=$1`,
  [job.id,status,code,retry ? (policy.delays[job.attempts - 1] ?? 60) : 0,ctx.actorId]);
  if (job.event_type === 'timetable_solve' && error && !retry) {
    await db.query("UPDATE timetable_runs SET status='failed' WHERE id=$1 AND status IN ('queued','running','stopping')",
      [job.object_id]);
  }
  if (job.event_type === 'file.store' && !retry) {
    await db.query(`UPDATE private_files SET status=$2,version=version+1,updated_at=clock_timestamp(),updated_by=$3
      WHERE id=$1 AND status='pending'`, [job.object_id,error ? 'failed' : 'ready',ctx.actorId]);
    if (!error || terminalCodes.has(code)) await db.query('DELETE FROM file_staging WHERE file_id=$1', [job.object_id]);
    await audit(db, ctx, error ? 'file.store_failed' : 'file.stored', 'private_file', job.object_id,
      { changes: { job_id: job.id, ...(error && { error: code }) } });
  }
  if (job.event_type === 'file.delete' && !error) {
    await audit(db, ctx, 'file.object_deleted', 'private_file', job.object_id, { changes: { job_id: job.id } });
    const deletion = await one(db, `SELECT q.id FROM deletion_requests q JOIN deletion_request_files f
      ON f.request_id=q.id WHERE f.job_id=$1 FOR UPDATE OF q`, [job.id]);
    if (deletion) {
      const finished = await one(db, `UPDATE deletion_requests q SET completed_at=clock_timestamp(),version=version+1,
        updated_by=$2,updated_at=clock_timestamp() WHERE q.id=$1 AND completed_at IS NULL AND NOT EXISTS (
          SELECT FROM deletion_request_files f JOIN jobs j ON j.id=f.job_id WHERE f.request_id=q.id AND j.status<>'succeeded')
        RETURNING id,object_id,kind,retained`, [deletion.id,ctx.actorId]);
      if (finished) await audit(db,ctx,'retention.completed','deletion_request',finished.id,
        { changes:{ object_id:finished.object_id,kind:finished.kind,retained:finished.retained } });
    }
  }
  if (status === 'failed') {
    const recovery = code === 'FILE_REJECTED' ? 'Ask the record owner for a safe replacement file.' : policy.recovery;
    await db.query(`INSERT INTO office_alerts (organization_id,job_id,recovery,created_by,updated_by) VALUES ($1,$2,$3,$4,$4)
      ON CONFLICT (organization_id,job_id) DO UPDATE SET status='open',recovery=excluded.recovery,
        version=office_alerts.version+1,updated_at=clock_timestamp(),updated_by=excluded.updated_by`,
    [ctx.organizationId,job.id,recovery,ctx.actorId]);
  }
  if (status === 'succeeded') await db.query(`UPDATE office_alerts SET status='resolved',version=version+1,
    updated_at=clock_timestamp(),updated_by=$2 WHERE job_id=$1 AND status='open'`, [job.id,ctx.actorId]);
  if (error) await audit(db, ctx, 'job.' + status, 'job', job.id, { changes: { integration: job.integration, error: code, attempts: job.attempts } });
}

export function makeWorker({ pool, adapters, report = () => {} }) {
  let lastCleanup = 0;
  const lastAdmissionsExpiry = new Map();
  return async function runOnce({ batch = 10 } = {}) {
    const tenants = (await pool.query('SELECT id,system_actor_id FROM campus.tenant_directory ORDER BY id')).rows;
    const clean = Date.now() - lastCleanup > 3600000;
    let worked = 0;
    for (const tenant of tenants) {
      const ctx = { organizationId: tenant.id, actorId: tenant.system_actor_id };
      const run = fn => transaction(pool, tenant.id, fn);
      const active = await run(async db => {
        if ((await one(db, 'SELECT status FROM organizations WHERE id=$1', [tenant.id])).status !== 'active') return false;
        const pending = (await db.query(`SELECT * FROM outbox WHERE dispatched_at IS NULL
          ORDER BY created_at,id LIMIT $1 FOR UPDATE SKIP LOCKED`, [batch])).rows;
        for (const event of pending) await dispatch(db, event, ctx.actorId);
        if (clean) {
          await db.query("DELETE FROM sessions WHERE expires_at < clock_timestamp()-interval '1 day'");
          await db.query('DELETE FROM mobile_challenges WHERE expires_at < clock_timestamp()');
          await db.query('DELETE FROM invitations WHERE expires_at < clock_timestamp()');
          await db.query("DELETE FROM login_attempts WHERE touched_at < clock_timestamp()-interval '1 day'");
          await db.query("DELETE FROM request_limits WHERE touched_at < clock_timestamp()-interval '1 day'");
          await db.query('DELETE FROM idempotency_results WHERE expires_at < clock_timestamp()');
        }
        return true;
      });
      if (!active) continue;
      const lastExpiry = lastAdmissionsExpiry.get(tenant.id) ?? 0;
      if (Date.now()-lastExpiry >= 5*60*1000) {
        await expireDueAdmissions(run,ctx);
        await escalateCampusRequests(run,ctx);
        lastAdmissionsExpiry.set(tenant.id,Date.now());
      }
      for (let index = 0; index < batch; index++) {
        const job = await run(db => loadJob(db, ctx.actorId));
        if (!job) break;
        worked++;
        let failure;
        try {
          if (job.abandoned) throw new AdapterFailure('TEMPORARY_UNAVAILABLE');
          const adapter = Object.hasOwn(adapters, job.event_type) && adapters[job.event_type];
          if (!adapter) throw new AdapterFailure('ADAPTER_UNCONFIGURED');
          // A provider receives the original job ID on every attempt, including manual replay.
          // Handlers must use it as their idempotency key or reconcile the original external effect.
          await adapter({ job, run, idempotencyKey: job.id });
        } catch (error) {
          failure = error;
          report({ event: 'worker.adapter_error', request_id: job.request_id, code: failureCode(error) });
        }
        await run(db => finish(db, { ...ctx, requestId: job.request_id }, job, failure));
      }
    }
    if (clean) {
      await pool.query("DELETE FROM campus.public_rate_limits WHERE touched_at < clock_timestamp()-interval '1 day'");
      lastCleanup = Date.now();
    }
    await pool.query(`INSERT INTO campus.worker_health (singleton,last_seen) VALUES (true,clock_timestamp())
      ON CONFLICT (singleton) DO UPDATE SET last_seen=excluded.last_seen`);
    return worked;
  };
}
