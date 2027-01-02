import { consumeAllocation, consumeEnrollment, solveTimetableAdapter } from '../src/timetable-records.js';
import { deliverScheduleNotice, prepareScheduleNotice } from '../src/schedule-notices.js';
import { addDays,campusToday } from '../src/academic-load.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gatewayCaptureAdapter, signSandboxEvent } from '../src/payment-gateway.js';
import { gatewayRefundAdapter } from '../src/finance-corrections.js';
import { legacyImportAdapter } from '../src/legacy-exchange.js';
import { after, before, test } from 'node:test';
import { enrollmentAdapter } from '../src/admission-enrollment.js';
import { mobileKey } from '../src/admissions-fields.js';
import { bankImportAdapter } from '../src/bank-reconciliation.js';
import { quoteFeePlan } from '../src/admission-fees.js';
import { expiryFor, expireDueAdmissions } from '../src/admission-status.js';
import { applicantWait } from '../src/admissions-workspace.js';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { connect, one, transaction, verifyRuntimeRole } from '../src/db.js';
import { AdapterFailure, makeWorker, publish } from '../src/jobs.js';
import { requirePermission } from '../src/permissions.js';
import { fieldAAD, seal, unseal } from '../src/security.js';
import { storageAdapters } from '../src/storage.js';

const settings = { ...config(),paymentSandbox:{ slug:'malwa',key:Buffer.from(randomUUID().replaceAll('-','')) } };
assert.equal(settings.NODE_ENV, 'test', 'Use a disposable test database with NODE_ENV=test');
const pool = connect(settings.DATABASE_URL, settings);
const owner = connect(process.env.MIGRATION_DATABASE_URL);
const stored = new Map();
const telemetry = [];
const transient = new Set();
const readFailures = new Set();
const deleteFailures = new Set();
const jobs = { payment: [], accounting: [] };
const memoryStorage = {
  async probe() {},
  async store(file, data) {
    if (transient.delete(file.id)) throw new Error('Simulated storage outage with private details');
    stored.set(file.object_key, Buffer.from(data));
  },
  async read(file) {
    if (readFailures.has(file.object_key)) throw new AdapterFailure('TEMPORARY_UNAVAILABLE');
    if (!stored.has(file.object_key)) throw new AdapterFailure('FILE_UNAVAILABLE');
    return stored.get(file.object_key);
  },
  async remove(file) {
    if (deleteFailures.has(file.object_key)) throw new AdapterFailure('TEMPORARY_UNAVAILABLE');
    stored.delete(file.object_key);
  },
  async link(file) { return 'https://private-files.example/' + file.object_key + '?opaque=fixture'; }
};
const worker = makeWorker({
  pool, report: event => telemetry.push(event), adapters: {
    ...storageAdapters(settings, memoryStorage, async bytes => {
      if (bytes.includes(Buffer.from('synthetic-rejected-marker'))) throw new AdapterFailure('FILE_REJECTED');
    }),
    bank_statement:bankImportAdapter(settings),
    'record.approved': async () => {},
    'record.corrected': async () => {},
    first_instalment_paid: enrollmentAdapter,
    student_enrolled: consumeEnrollment,
    allocation_approved: consumeAllocation,
    timetable_solve: solveTimetableAdapter,
    timetable_published: prepareScheduleNotice,
    timetable_notice_ready: prepareScheduleNotice,
    schedule_notice_delivery: deliverScheduleNotice,
    legacy_exchange:legacyImportAdapter(settings),
    gateway_refund:gatewayRefundAdapter(settings),
    payment_gateway: async ({ job,run,idempotencyKey }) => {
      if (await run(db => one(db,'SELECT id FROM gateway_orders WHERE id=$1',[job.object_id]))) {
        return gatewayCaptureAdapter(settings)({ job,run });
      }
      jobs.payment.push(idempotencyKey);
      if (jobs.payment.length === 1) throw new Error('Raw private provider details');
    },
    accounting_journal: async ({ idempotencyKey }) => {
      jobs.accounting.push(idempotencyKey);
      throw new AdapterFailure('MANUAL_REVIEW');
    }
  }
});

let server, base, malwa, riverdale, main, east, accounts;
const browser = () => ({ cookies: new Map(), csrf: null, id: null });

function expect(response, status, code) {
  assert.equal(response.status, status, JSON.stringify(response.body));
  if (code) assert.equal(response.body.error.code, code);
  return response.body;
}

async function api(client, path, options = {}) {
  const headers = {};
  const method = options.method ?? 'GET';
  if (client.cookies.size) headers.Cookie = [...client.cookies.entries()].map(pair => pair.join('=')).join('; ');
  if (method !== 'GET') {
    if (options.origin !== null) headers.Origin = options.origin ?? settings.APP_ORIGIN;
    if (options.csrf !== null) headers['X-CSRF-Token'] = options.csrf ?? client.csrf ?? '';
    if (options.body !== undefined || options.bytes) headers['Content-Type'] = options.type ?? 'application/json';
  }
  if (options.version) headers['If-Match'] = '"' + options.version + '"';
  if (options.key) headers['Idempotency-Key'] = options.key;
  const response = await fetch(base + '/api/v1' + path, {
    method, headers, body: options.bytes ?? (options.body === undefined ? undefined : JSON.stringify(options.body))
  });
  for (const cookie of response.headers.getSetCookie()) {
    const [pair] = cookie.split(';');
    const index = pair.indexOf('=');
    const key = pair.slice(0,index);
    const value = pair.slice(index+1);
    if (value) client.cookies.set(key,value);
    else client.cookies.delete(key);
  }
  const type = response.headers.get('content-type') ?? '';
  const body = response.status===204 ? null : type.includes('json') ? await response.json()
    : type==='application/pdf' ? Buffer.from(await response.arrayBuffer()) : await response.text();
  return { status: response.status, headers: response.headers, body };
}

async function signIn(user, organization = 'malwa', password = process.env.DEMO_PASSWORD, client = browser()) {
  client.csrf = expect(await api(client, '/auth/csrf'),200).csrf_token;
  const result = await api(client, '/auth/login', { method: 'POST', body: { organization, email: user + '@' + organization + '.example', password } });
  if (result.status === 200) {
    client.csrf = result.body.csrf_token;
    client.id = result.body.id;
  }
  return { client, result };
}

async function staff(user, organization) {
  const { client, result } = await signIn(user, organization);
  expect(result,200);
  return client;
}

const inTenant = (tenant, fn) => transaction(pool, tenant.id, fn);
async function record(client, scope = main, office = 'admissions', extras = {}) {
  const body = { title: 'Fixture ' + randomUUID(), office, campus_id: scope.campus_id, department_id: scope.id, ...extras };
  return expect(await api(client, '/records', { method: 'POST', body, key: randomUUID() }),201);
}

before(async () => {
  await verifyRuntimeRole(pool);
  malwa = await one(pool, "SELECT * FROM campus.tenant_directory WHERE slug='malwa'");
  riverdale = await one(pool, "SELECT * FROM campus.tenant_directory WHERE slug='riverdale'");
  assert.ok(malwa && riverdale, 'Seed the test database first');
  for (const tenant of [malwa,riverdale]) await inTenant(tenant, async db => {
    await db.query('DELETE FROM login_attempts');
    await db.query('DELETE FROM request_limits');
  });
  await pool.query('DELETE FROM campus.public_rate_limits');
  [main,east,accounts] = await inTenant(malwa, async db => {
    const scope = (department,campus) => one(db, `SELECT d.id,d.campus_id FROM departments d JOIN campuses c
      ON (c.organization_id,c.id)=(d.organization_id,d.campus_id) WHERE d.name=$1 AND c.name=$2`, [department,campus]);
    return Promise.all([scope('Computer Applications','Main Campus'),scope('Computer Applications','East Campus'),scope('Accounts','Main Campus')]);
  });

  server = createApp({
    pool, settings: { ...settings, DEMO_MOBILE_CODES:true,DOCUMENT_PROVIDER_FIXTURES:true }, storage: memoryStorage, report: error => telemetry.push(error),
    bankReceiptDate:plan => plan.application_no==='APP-2026-0187' ? '2026-12-10' : undefined,
    async scanBankStatement(bytes) {
      if (bytes.includes(Buffer.from('REJECTED-TEST-FILE'))) throw new AdapterFailure('FILE_REJECTED');
      if (bytes.includes(Buffer.from('SCANNER-UNAVAILABLE'))) throw new AdapterFailure('TEMPORARY_UNAVAILABLE');
    },
    register(router, secure) {
      router.post('/test-ai', secure(async (db, ctx) => {
        const scope = await one(db, `SELECT organization_id,campus_id,id AS department_id
          FROM departments WHERE name='Computer Applications' ORDER BY id LIMIT 1`);
        requirePermission(ctx, 'admissions.ai', { scope });
        return { accepted: true };
      }, { ai: true }));
    }
  }).listen(0, '127.0.0.1');
  await once(server,'listening');
  base = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await Promise.all([pool.end(),owner.end()]);
});

test('PostgreSQL isolates connections and tenants and rejects cross-tenant keys and audit mutation', async () => {
  const single = connect(settings.DATABASE_URL, { ...settings,max:1 });
  try {
    const a = await transaction(single, malwa.id, db => one(db, 'SELECT id FROM organizations'));
    const b = await transaction(single, riverdale.id, db => one(db, 'SELECT id FROM organizations'));
    assert.equal(a.id,malwa.id);
    assert.equal(b.id,riverdale.id);
    assert.equal(await one(single, 'SELECT id FROM campus.organizations'),undefined);
  } finally { await single.end(); }
  await assert.rejects(() => verifyRuntimeRole(owner), /restricted campus runtime/);
  await assert.rejects(() => pool.query('DELETE FROM campus.audit_events'), { code: '42501' });
  await assert.rejects(() => pool.query("UPDATE campus.audit_events SET action='rewritten'"), { code: '42501' });
  const foreign = await inTenant(riverdale, db => one(db, 'SELECT id,campus_id FROM departments LIMIT 1'));
  await assert.rejects(() => inTenant(malwa, db => db.query(`INSERT INTO office_records
    (organization_id,campus_id,department_id,office,owner_id,title,created_by,updated_by)
    VALUES ($1,$2,$3,'admissions',$4,'Cross tenant',$4,$4)`, [malwa.id,foreign.campus_id,foreign.id,malwa.system_actor_id])),
    { code: '23503' });
});

test('sessions use secure cookies, strict origin and CSRF and end on logout', async () => {
  const { client,result } = await signIn('admissions');
  const body = expect(result,200);
  const cookie = result.headers.getSetCookie().find(value => value.startsWith('__Host-ci-session='));
  assert.match(cookie,/HttpOnly/i);
  assert.match(cookie,/Secure/i);
  assert.match(cookie,/SameSite=Strict/i);
  assert.match(cookie,/Max-Age=36000/i);
  assert.ok(new Date(body.expires_at) - Date.now() > 35990000);
  expect(await api(client,'/me'),200);
  expect(await api(client,'/auth/logout',{method:'POST',body:{},origin:'https://other.example'}),403,'ORIGIN_DENIED');
  expect(await api(client,'/auth/logout',{method:'POST',body:{},origin:null}),403,'ORIGIN_DENIED');
  expect(await api(client,'/auth/logout',{method:'POST',body:{},csrf:'invalid'}),403,'CSRF_DENIED');
  expect(await api(client,'/auth/logout',{method:'POST',body:{}}),204);
  expect(await api(client,'/me'),401,'SESSION_REQUIRED');
  const denied = await inTenant(malwa, db => one(db, "SELECT count(*)::int AS count FROM audit_events WHERE actor_id=$1 AND action='access.denied'",[client.id]));
  assert.ok(denied.count >= 3);
});

test('fifth failed login locks the identity for fifteen minutes with generic text', async () => {
  let message;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const { result } = await signIn('registrar-alt','riverdale','invalid-password');
    const error = expect(result,attempt === 5 ? 423 : 401).error;
    message ??= error.message;
    assert.equal(error.message,message);
    if (attempt === 5) assert.equal(result.headers.get('retry-after'),'900');
  }
  const { result } = await signIn('registrar-alt','riverdale');
  assert.equal(expect(result,423,'LOGIN_LOCKED').error.message,message);
  const unknown = await signIn('unknown-user','riverdale','invalid-password');
  assert.equal(expect(unknown.result,401).error.message,message);
  await inTenant(riverdale,db => db.query("UPDATE login_attempts SET locked_until=clock_timestamp()-interval '1 second' WHERE locked_until IS NOT NULL"));
  await staff('registrar-alt','riverdale');
});

test('offices, departments and campuses scope record visibility, and prior write responses are idempotent', async () => {
  const officer = await staff('admissions');
  const otherTenant = await staff('admissions','riverdale');
  const eastOfficer = await staff('admissions-east');
  const registrar = await staff('registrar');
  const accountant = await staff('accounts');
  const body = { title: '=formula cell', office:'admissions',campus_id:main.campus_id,department_id:main.id,
    identity_digits:'3817',guardian_phone:'+919800000001' };
  const key = randomUUID();
  const created = expect(await api(officer,'/records',{method:'POST',body,key}),201);
  assert.equal(expect(await api(officer,'/records',{method:'POST',body,key}),201).id,created.id);
  expect(await api(officer,'/records',{method:'POST',body:{...body,title:'Different title'},key}),422,'IDEMPOTENCY_MISMATCH');
  expect(await api(eastOfficer,'/records/'+created.id),404);
  expect(await api(otherTenant,'/records/'+created.id),404);
  expect(await api(accountant,'/records/'+created.id),403);
  expect(await api(officer,'/records',{method:'POST',body:{...body,department_id:accounts.id},key:randomUUID()}),403);
  const crossCampus = await record(eastOfficer,east);
  const pipeline = expect(await api(registrar,'/records?office=admissions&limit=100'),200);
  assert.ok(pipeline.items.some(item => item.id===created.id));
  assert.ok(pipeline.items.some(item => item.id===crossCampus.id));
  const { title, identity_digits, guardian_phone } = expect(await api(officer,'/records/'+created.id),200);
  assert.equal(title,body.title);
  assert.equal(identity_digits,undefined);
  assert.equal(guardian_phone,undefined);
  const privateFields = expect(await api(officer,'/records/'+created.id+'/private-fields'),200);
  assert.deepEqual(privateFields,{identity_digits:'•••• 3817',guardian_phone:body.guardian_phone});
  const raw = await inTenant(malwa,db => one(db,'SELECT identity_digits,guardian_phone FROM office_records WHERE id=$1',[created.id]));
  assert.ok(raw.identity_digits.ciphertext && raw.guardian_phone.tag);
  assert.ok(!JSON.stringify(raw).includes(body.guardian_phone));
  expect(await api(officer,'/exports/records',{method:'POST',body:{office:'admissions',purpose:'Management review'}}),403);
  const csv = expect(await api(registrar,'/exports/records',{method:'POST',body:{office:'admissions',purpose:'Management review'}}),200);
  assert.match(csv,/"'=formula cell"/);
  assert.ok(csv.includes(crossCampus.id) && !csv.includes(body.guardian_phone));
  const audit = await inTenant(malwa,db => one(db,"SELECT * FROM audit_events WHERE action='record.exported' AND actor_id=$1 ORDER BY occurred_at DESC LIMIT 1",[registrar.id]));
  assert.equal(audit.purpose,'Management review');
  assert.ok(audit.request_id);
});

test('office contact, payment approvals and audit views enforce their own access rules', async () => {
  await pool.query('DELETE FROM campus.public_rate_limits');
  const accountant = await staff('accounts');
  const finance = await staff('finance');
  const registrar = await staff('registrar');
  const admin = await staff('admin');
  const admissions = await staff('admissions');

  const phone = '+919800000016';
  const bank = 'BANK-CAMPUS-TEST';
  const payment = await record(accountant, accounts, 'accounts', { bank_reference: bank, guardian_phone: phone });
  const paymentPath = '/records/' + payment.id;
  assert.deepEqual(expect(await api(accountant, paymentPath + '/private-fields'), 200), {
    guardian_phone: phone, bank_reference: bank
  });
  assert.deepEqual(expect(await api(finance, paymentPath + '/private-fields'), 200), { bank_reference: bank });
  expect(await api(registrar, paymentPath), 403);
  expect(await api(registrar, '/exports/records', {
    method: 'POST', body: { office: 'accounts', purpose: 'Management review' }
  }), 403);
  expect(await api(admin, paymentPath + '/private-fields'), 403);

  const pending = expect(await api(accountant, paymentPath + '/approvals', {
    method: 'POST', version: payment.version, key: randomUUID(), body: { kind: 'initial', approver_id: finance.id }
  }), 201);
  const decision = '/approvals/' + pending.id + '/decision';
  const request = { method: 'POST', version: pending.version, body: { decision: 'approve' } };
  expect(await api(registrar, decision, request), 403);
  expect(await api(finance, decision, request), 200);

  const application = await record(admissions, main, 'admissions', { guardian_phone: phone });
  const applicationPath = '/records/' + application.id;
  assert.deepEqual(expect(await api(registrar, applicationPath + '/private-fields'), 200), { guardian_phone: phone });
  expect(await api(finance, applicationPath + '/private-fields'), 403);
  expect(await api(admissions, applicationPath + '/history'), 403);
  await inTenant(malwa, db => db.query(`INSERT INTO audit_events
    (organization_id,actor_id,action,object_type,object_id,request_id,changes,purpose)
    VALUES ($1,$2,'record.updated','office_record',$3,$4,$5,$6)`,
  [malwa.id, admissions.id, application.id, randomUUID(), { guardian_phone: phone }, phone]));

  for (const history of [
    expect(await api(registrar, applicationPath + '/history'), 200),
    expect(await api(admin, '/admin/audit?object=' + application.id), 200)
  ]) {
    const change = history.items.find(item => item.action === 'record.updated');
    assert.deepEqual(change.changes, { redacted: true });
    assert.equal(change.purpose, null);
    assert.ok(!JSON.stringify(history).includes(phone));
  }
});

test('named approvals are versioned, audit with the action, and corrections preserve the prior decision', async () => {
  const officer = await staff('admissions');
  const registrar = await staff('registrar');
  const alternate = await staff('registrar-alt');
  const draft = await record(officer);
  const route = '/records/'+draft.id;
  expect(await api(officer,route,{method:'PATCH',body:{title:'No version'}}),428);
  const edited = expect(await api(officer,route,{method:'PATCH',version:draft.version,body:{title:'Edited draft'}}),200);
  expect(await api(officer,route,{method:'PATCH',version:draft.version,body:{title:'Stale edit'}}),409,'VERSION_CHANGED');
  expect(await api(officer,route+'/approvals',{method:'POST',version:edited.version,key:randomUUID(),body:{kind:'initial',approver_id:officer.id}}),403,'SELF_APPROVAL');
  const payload = {kind:'initial',approver_id:registrar.id};
  const key = randomUUID();
  const pending = expect(await api(officer,route+'/approvals',{method:'POST',version:edited.version,key,body:payload}),201);
  assert.equal(expect(await api(officer,route+'/approvals',{method:'POST',version:edited.version,key,body:payload}),201).id,pending.id);
  const decisionPath = '/approvals/'+pending.id+'/decision';
  expect(await api(alternate,decisionPath,{method:'POST',version:pending.version,body:{decision:'approve'}}),403,'NAMED_APPROVER_REQUIRED');
  const decision = expect(await api(registrar,decisionPath,{method:'POST',version:pending.version,body:{decision:'approve'}}),200);
  assert.equal(decision.record.status,'approved');
  expect(await api(officer,route,{method:'PATCH',version:decision.record.version,body:{title:'Direct change'}}),409,'INVALID_STATE');
  const correction = expect(await api(officer,route+'/approvals',{method:'POST',version:decision.record.version,key:randomUUID(),
    body:{kind:'correction',approver_id:registrar.id,reason:'Correct source record',changes:{title:'Corrected draft',identity_digits:'1578'}}}),201);
  assert.equal(expect(await api(officer,route),200).title,'Edited draft');
  const corrected = expect(await api(registrar,'/approvals/'+correction.id+'/decision',{method:'POST',version:correction.version,body:{decision:'approve'}}),200);
  assert.equal(corrected.record.title,'Corrected draft');
  const original = await inTenant(malwa,db => one(db,"SELECT status FROM approvals WHERE id=$1",[pending.id]));
  assert.equal(original.status,'approved');
  const evidence = await inTenant(malwa,db => db.query('SELECT action,changes FROM audit_events WHERE object_id=ANY($1::uuid[])',[[pending.id,correction.id]]));
  assert.ok(evidence.rows.some(event => event.action==='access.denied'));
  assert.ok(evidence.rows.some(event => event.action==='approval.approved'));
  assert.ok(evidence.rows.some(event => event.action==='correction.approved'));
  assert.ok(!JSON.stringify(evidence.rows).includes('Corrected draft'));
  const recallable = await record(officer);
  const proposed = expect(await api(officer,'/records/'+recallable.id+'/approvals',{method:'POST',version:recallable.version,
    key:randomUUID(),body:payload}),201);
  expect(await api(officer,'/approvals/'+proposed.id+'/withdraw',{method:'POST',version:proposed.version,
    body:{reason:'Revise the draft before decision'}}),204);
  const recalled = expect(await api(officer,'/records/'+recallable.id),200);
  assert.equal(recalled.status,'draft');
  assert.equal(recalled.approvals[0].status,'withdrawn');
  expect(await api(registrar,'/approvals/'+proposed.id+'/decision',{method:'POST',version:proposed.version,
    body:{decision:'approve'}}),409,'VERSION_CHANGED');
  expect(await api(officer,'/records/'+recallable.id,{method:'PATCH',version:recalled.version,body:{title:'Draft revision'}}),200);

});

test('a sensitive write rolls back if the same-transaction audit insert fails', async () => {
  const officer = await staff('admissions');
  const draft = await record(officer);
  await owner.query("ALTER TABLE campus.audit_events ADD CONSTRAINT integration_test_audit CHECK (action <> 'record.updated') NOT VALID");
  try {
    expect(await api(officer,'/records/'+draft.id,{method:'PATCH',version:draft.version,body:{title:'Trace must commit'}}),503);
    const unchanged = expect(await api(officer,'/records/'+draft.id),200);
    assert.equal(unchanged.title,draft.title);
    assert.equal(unchanged.version,draft.version);
  } finally {
    await owner.query('ALTER TABLE campus.audit_events DROP CONSTRAINT integration_test_audit');
  }
});

test('administrators invite staff, cannot edit themselves, and existing sessions respect disable and grant expiry', async () => {
  const admin = await staff('admin');
  const users = expect(await api(admin,'/admin/users?limit=100'),200);
  const self = users.items.find(user => user.id===admin.id);
  expect(await api(admin,'/admin/users/'+self.id,{method:'PATCH',version:self.version,body:{grants:[{role:'registrar'}]}}),403,'SELF_USER_ADMIN');
  expect(await api(admin,'/admin/users/'+self.id.toUpperCase(),{method:'PATCH',version:self.version,body:{grants:[{role:'registrar'}]}}),403,'SELF_USER_ADMIN');
  assert.deepEqual(expect(await api(admin,'/me'),200).roles,['system_admin']);
  const emailPrefix = 'invite-' + randomUUID().slice(0,8);
  const invitation = expect(await api(admin,'/admin/users',{method:'POST',body:{name:'Synthetic Invite',email: emailPrefix+'@malwa.example',
    department_id:main.id,grants:[{role:'admissions',campus_id:main.campus_id,department_id:main.id}]}}),201);
  const invited = browser();
  invited.csrf = expect(await api(invited,'/auth/csrf'),200).csrf_token;
  const password = randomUUID();
  const secret = new URL(invitation.invitation.url).hash.slice(8);
  expect(await api(invited,'/auth/claim-invitation',{method:'POST',body:{invitation:secret,password}}),204);
  invited.csrf = expect(await api(invited,'/auth/csrf'),200).csrf_token;
  expect(await api(invited,'/auth/claim-invitation',{method:'POST',body:{invitation:secret,password}}),400,'INVALID_INVITE');
  const { result } = await signIn(emailPrefix,'malwa',password,invited);
  expect(result,200);
  assert.equal(invited.id,invitation.user.id);
  const changed = expect(await api(admin,'/admin/users/'+invited.id,{method:'PATCH',version:2,body:{
    department_id:east.id,grants:[{role:'admissions',campus_id:east.campus_id,department_id:east.id,ends_at:new Date(Date.now()+60000).toISOString()}]
  }}),200);
  const me = expect(await api(invited,'/me'),200);
  assert.equal(me.grants[0].campus_id,east.campus_id);
  await inTenant(malwa,db=>db.query("UPDATE role_grants SET ends_at=clock_timestamp()-interval '1 second' WHERE user_id=$1",[invited.id]));
  expect(await api(invited,'/me'),401,'SESSION_REQUIRED');
  const restored = expect(await api(admin,'/admin/users/'+invited.id,{method:'PATCH',version:changed.version,body:{
    grants:[{role:'admissions',campus_id:east.campus_id,department_id:east.id}]
  }}),200);
  expect(await api(invited,'/me'),200);
  expect(await api(admin,'/admin/users/'+invited.id,{method:'PATCH',version:restored.version,body:{status:'disabled'}}),200);
  expect(await api(invited,'/me'),401,'SESSION_REQUIRED');
  expect(await api(admin,'/records?office=admissions'),403);
  const denial = await inTenant(malwa,db=>one(db,"SELECT action FROM audit_events WHERE object_id=$1 AND action='access.denied' LIMIT 1",[self.id]));
  assert.equal(denial.action,'access.denied');
});

test('an accepted upload is scanned and retried durably, and signed links are scoped and audited', async () => {
  const officer = await staff('admissions');
  const accountant = await staff('accounts');
  const outsider = await staff('admissions','riverdale');
  const draft = await record(officer);
  const path = '/records/'+draft.id+'/files';
  const upload = bytes => api(officer,path,{method:'POST',type:'application/pdf',bytes,version:draft.version,key:randomUUID()});
  expect(await upload(Buffer.from('not a pdf')),422,'INVALID_FILE');
  const queued = expect(await upload(Buffer.from('%PDF-1.7 synthetic fixture')),202);
  const filePath = '/files/'+queued.file.id+'/access';
  expect(await api(officer,filePath,{method:'POST',body:{}}),409,'FILE_NOT_READY');
  transient.add(queued.file.id);
  await worker({batch:50});
  const retry = expect(await api(officer,'/jobs/'+queued.job_id),200);
  assert.equal(retry.status,'retry');
  assert.equal(retry.max_retries,2);
  assert.equal(retry.last_error,'TEMPORARY_UNAVAILABLE');
  await inTenant(malwa,db=>db.query('UPDATE jobs SET available_at=now() WHERE id=$1',[queued.job_id]));
  await worker({batch:50});
  assert.equal(expect(await api(officer,'/jobs/'+queued.job_id),200).status,'succeeded');
  expect(await api(outsider,filePath,{method:'POST',body:{}}),404);
  expect(await api(accountant,filePath,{method:'POST',body:{}}),403);
  const signed = expect(await api(officer,filePath,{method:'POST',body:{}}),200);
  assert.equal(signed.expires_in,300);
  assert.equal(new URL(signed.url).origin,'https://private-files.example');
  const raw = await inTenant(malwa,db=>one(db,'SELECT object_key FROM private_files WHERE id=$1',[queued.file.id]));
  assert.ok(stored.has(raw.object_key));
  expect(await api(officer,'/records/'+draft.id,{method:'DELETE',version:draft.version}),204);
  expect(await api(officer,filePath,{method:'POST',body:{}}),404);
  await worker({batch:50});
  assert.ok(!stored.has(raw.object_key));
  const audit = await inTenant(malwa,db=>db.query('SELECT action FROM audit_events WHERE object_id=$1',[queued.file.id]));
  assert.ok(audit.rows.some(row=>row.action==='file.access_granted'));
  assert.ok(audit.rows.some(row=>row.action==='access.denied'));
  assert.ok(audit.rows.some(row=>row.action==='file.object_deleted'));
  const rejectedDraft = await record(officer);
  const rejected = expect(await api(officer,'/records/'+rejectedDraft.id+'/files',{
    method:'POST',type:'application/pdf',bytes:Buffer.from('%PDF-1.7 synthetic-rejected-marker'),version:rejectedDraft.version,key:randomUUID()
  }),202);
  await worker({batch:50});
  const failed = expect(await api(officer,'/jobs/'+rejected.job_id),200);
  assert.equal(failed.status,'failed');
  assert.equal(failed.last_error,'FILE_REJECTED');
  assert.equal(failed.alert_status,'open');
  expect(await api(officer,'/jobs/'+rejected.job_id+'/retry',{method:'POST',body:{}}),409,'JOB_NOT_RETRYABLE');
});

test('integration policies keep the original job identity and route manual failures to Accounts', async () => {
  const accountant = await staff('accounts');
  const outsider = await staff('admissions');
  const object = await record(accountant, accounts, 'accounts');
  const ctx = {organizationId:malwa.id,actorId:accountant.id,requestId:randomUUID()};
  const scope = {office:'accounts',campus_id:accounts.campus_id,department_id:accounts.id};
  const gateway = await inTenant(malwa,db=>publish(db,ctx,scope,'payment_gateway',object.id,'gateway:'+object.id,{dispatch:true}));
  const exchange = await inTenant(malwa,db=>publish(db,ctx,scope,'accounting_journal',object.id,'journal:'+object.id,{dispatch:true}));
  await worker({batch:50});
  const waiting = expect(await api(accountant,'/jobs/'+gateway.job_id),200);
  assert.equal(waiting.max_retries,5);
  assert.equal(waiting.status,'retry');
  const manual = expect(await api(accountant,'/jobs/'+exchange.job_id),200);
  assert.equal(manual.max_retries,0);
  assert.equal(manual.status,'failed');
  assert.equal(manual.alert_status,'open');
  assert.match(manual.recovery,/journal number/);
  expect(await api(outsider,'/jobs/'+exchange.job_id),404);
  await inTenant(malwa,db=>db.query('UPDATE jobs SET available_at=now() WHERE id=$1',[gateway.job_id]));
  await worker({batch:50});
  assert.equal(expect(await api(accountant,'/jobs/'+gateway.job_id),200).status,'succeeded');
  assert.deepEqual(jobs.payment,[gateway.job_id,gateway.job_id]);
  assert.deepEqual(jobs.accounting,[exchange.job_id]);
  assert.ok(!JSON.stringify(telemetry).includes('private provider details'));
  const health = await fetch(base+'/healthz');
  assert.equal(health.status,200);
  assert.deepEqual((await health.json()).checks,{database:true,worker:true,storage:true});
});

test('AI quota and authenticated request quota apply across concurrent session requests', async () => {
  const office = await staff('admissions','riverdale');
  const ai = await Promise.all(Array.from({length:11},()=>api(office,'/test-ai',{method:'POST',body:{}})));
  assert.equal(ai.filter(response=>response.status===200).length,10);
  assert.equal(ai.filter(response=>response.status===429).length,1);
  const teacher = await staff('department','riverdale');
  for (let batch=0; batch<6; batch++) {
    const requests = await Promise.all(Array.from({length:20},()=>api(teacher,'/me')));
    assert.ok(requests.every(response=>response.status===200));
  }
  const blocked = await api(teacher,'/me');
  expect(blocked,429,'RATE_LIMITED');
  assert.equal(blocked.headers.get('retry-after'),'60');
  const original = { ...teacher,cookies:new Map(teacher.cookies) };
  expect(await api(teacher,'/auth/logout',{ method:'POST',body:{},csrf:'invalid' }),403,'CSRF_DENIED');
  expect(await api(teacher,'/auth/logout',{ method:'POST',body:{} }),204);
  expect(await api(original,'/me'),401,'SESSION_REQUIRED');
});

test('field encryption binds the ciphertext to its organization, record and field', () => {
  const record = randomUUID();
  const aad = fieldAAD(malwa.id,record,'guardian_phone');
  const original = seal(settings,'+919800000001',aad);
  assert.equal(unseal(settings,original,aad).toString(),'+919800000001');
  assert.throws(()=>unseal(settings,original,fieldAAD(riverdale.id,record,'guardian_phone')));
  assert.throws(()=>unseal(settings,original,fieldAAD(malwa.id,randomUUID(),'guardian_phone')));
  assert.throws(()=>unseal(settings,original,fieldAAD(malwa.id,record,'bank_reference')));
});

let mainIntake, eastIntake, durableApplication, firstDocument, currentDocument, replacementKeys;
const admissionsApp = (client, body) => api(client,'/applications',{ method:'POST',body,key:randomUUID() });
const docPath = id => '/application-documents/' + id;
const appPath = id => '/applications/' + id;
const sampleAddress = { line:'42 Sample Road',city:'Indore',state:'Madhya Pradesh',pin:'452001' };
const certificateBytes = Buffer.from('%PDF-1.7\nSynthetic certificate');

async function applicant(mobile, organization='malwa') {
  const client = browser();
  client.csrf = expect(await api(client,'/auth/csrf'),200).csrf_token;
  const start = expect(await api(client,'/auth/mobile/start',{ method:'POST',body:{ organization,mobile } }),202);
  const body = { organization,mobile,challenge_id:start.challenge_id,code:start.demo_code };
  const otherBrowser = browser();
  otherBrowser.csrf = expect(await api(otherBrowser,'/auth/csrf'),200).csrf_token;
  expect(await api(otherBrowser,'/auth/mobile/verify',{ method:'POST',body }),422,'INVALID_CODE');
  expect(await api(client,'/auth/mobile/verify',{ method:'POST',body:{ ...body,code:body.code === '000000' ? '111111' : '000000' } }),422,'INVALID_CODE');
  const session = expect(await api(client,'/auth/mobile/verify',{ method:'POST',body }),200);
  client.id = session.id;
  client.csrf = session.csrf_token;
  expect(await api(otherBrowser,'/auth/mobile/verify',{ method:'POST',body }),422,'INVALID_CODE');
  return client;
}

async function refreshDraft(client,id) {
  return expect(await api(client,appPath(id)),200);
}

test('campus masters, approved rule versions and scoped reports use one tenant-wide student identity',async () => {
  await pool.query('DELETE FROM campus.public_rate_limits');
  const admin = await staff('admin');
  const registrar = await staff('registrar');
  const west = await staff('admissions');
  const eastStaff = await staff('admissions-east');
  const other = await staff('registrar','riverdale');
  const seeded = expect(await api(admin,'/masters'),200);
  const room = seeded.rooms.find(row => row.name==='Lab 2' && row.campus_id===main.campus_id);
  assert.equal(room.capacity,30);
  assert.ok(seeded.sections.some(row => row.name==='Section A' && row.capacity===60 && row.campus_id===main.campus_id));
  assert.ok(seeded.sections.some(row => row.name==='Section B' && row.capacity===40 && row.campus_id===main.campus_id));

  await inTenant(malwa,async db => {
    await db.query(`UPDATE intakes SET opens_on=(now() AT TIME ZONE 'Asia/Kolkata')::date-5,closes_on=(now() AT TIME ZONE 'Asia/Kolkata')::date+5
      WHERE starts_on>(now() AT TIME ZONE 'Asia/Kolkata')::date+5`);
    await db.query(`UPDATE intakes SET opens_on=(now() AT TIME ZONE 'Asia/Kolkata')::date-5,closes_on=(now() AT TIME ZONE 'Asia/Kolkata')::date,starts_on=(now() AT TIME ZONE 'Asia/Kolkata')::date
      WHERE NOT ((now() AT TIME ZONE 'Asia/Kolkata')::date BETWEEN opens_on AND closes_on)`);
    await db.query(`UPDATE rule_versions SET effective_on=(now() AT TIME ZONE 'Asia/Kolkata')::date-1 WHERE effective_on>(now() AT TIME ZONE 'Asia/Kolkata')::date`);
  });
  const mainList = expect(await api(west,'/intakes'),200).items;
  const eastList = expect(await api(eastStaff,'/intakes'),200).items;
  mainIntake = mainList[0];
  eastIntake = eastList[0];
  assert.ok(mainIntake.is_open && eastIntake.is_open);
  assert.equal(mainList.length,1);
  assert.equal(mainIntake.campus_id,main.campus_id);
  assert.equal(eastIntake.campus_id,east.campus_id);
  expect(await api(west,'/masters/rooms',{ method:'POST',body:{ campus_id:east.campus_id,capacity:20,name:'Not allowed',kind:'lab' } }),403);
  const createdRoom = expect(await api(admin,'/masters/rooms',{ method:'POST',body:{
    campus_id:east.campus_id,capacity:26,name:'Testing Lab '+randomUUID(),kind:'lab' } }),201);
  assert.equal(createdRoom.campus_id,east.campus_id);

  const shared = expect(await api(registrar,'/reports/student-campuses'),200);
  assert.equal(shared.campuses.length,2);
  assert.equal(shared.unique_students,1);
  assert.ok(shared.campuses.every(row => row.active_students===1));
  const foreign = expect(await api(other,'/reports/student-campuses'),200);
  assert.equal(foreign.campuses.length,1);
  assert.equal(foreign.campuses[0].campus,'Central Campus');
  assert.equal(expect(await api(registrar,'/reports/student-campuses?campus_id='+foreign.campuses[0].campus_id),200).unique_students,0);
  const exported = expect(await api(registrar,'/exports/student-campuses',{ method:'POST',body:{ purpose:'Management review' } }),200);
  assert.match(exported,/Unique students,1/);
  assert.doesNotMatch(exported,/Central Campus|Meera Joshi/);
  expect(await api(west,'/reports/student-campuses'),403);
  await inTenant(malwa,db => db.query(`UPDATE role_grants g SET campus_id=$1,department_id=$2 FROM users u
    WHERE g.user_id=u.id AND u.email='registrar-alt@malwa.example' AND g.role='registrar'`,[east.campus_id,east.id]));
  const campusRegistrar = await staff('registrar-alt');
  const scoped = expect(await api(campusRegistrar,'/reports/student-campuses'),200);
  assert.deepEqual(scoped.campuses.map(row => row.campus_id),[east.campus_id]);
  const scopedCsv = expect(await api(campusRegistrar,'/exports/student-campuses',{ method:'POST',
    body:{ purpose:'Management review' } }),200);
  assert.match(scopedCsv,/East Campus/);
  assert.doesNotMatch(scopedCsv,/Main Campus/);

  const future = await inTenant(malwa,db => one(db,"SELECT ((now() AT TIME ZONE 'Asia/Kolkata')::date+40)::text AS date"));
  const proposed = expect(await api(admin,'/settings/rules',{ method:'POST',body:{
    programme_id:mainIntake.programme_id,kind:'eligibility',effective_on:future.date,
    source:'Synthetic policy amendment fixture',terms:{ minimum_age:17,maximum_age:65,minimum_result:55,requires_pass:true }
  } }),201);
  expect(await api(admin,'/settings/rules/'+proposed.id+'/approve',{
    method:'POST',version:proposed.version,body:{ approval_reference:'Synthetic minute 43' }
  }),403);
  expect(await api(other,'/settings/rules/'+proposed.id+'/approve',{
    method:'POST',version:proposed.version,body:{ approval_reference:'Synthetic minute 43' }
  }),404);
  expect(await api(registrar,'/settings/rules/'+proposed.id+'/approve',{
    method:'POST',version:proposed.version,body:{ approval_reference:'Synthetic minute 43' }
  }),200);
  const rules = expect(await api(registrar,'/settings/rules'),200).items;
  assert.equal(rules.find(rule => rule.id===proposed.id).terms.minimum_result,55);
  assert.ok(rules.some(rule => rule.programme_id===mainIntake.programme_id && rule.terms.minimum_result===50));
});

test('duplicate enquiries keep their histories and one application survives concurrent conversion and creation',async () => {
  const admissions = await staff('admissions');
  const eastStaff = await staff('admissions-east');
  const foreign = await staff('admissions','riverdale');
  const visitor = browser();
  visitor.csrf = expect(await api(visitor,'/auth/csrf'),200).csrf_token;
  const next = await inTenant(malwa,db => one(db,`SELECT ((now() AT TIME ZONE 'Asia/Kolkata')::date+2)::text AS date`));
  const intake_id = mainIntake.id;
  const full_name = 'Riya Verma';
  const mobile = '9000000187';
  const birth_date = '2008-03-14';
  const publicEntry = expect(await api(visitor,'/public/malwa/enquiries',{
    method:'POST',body:{ intake_id,full_name,mobile,birth_date }
  }),201);
  const walkIn = expect(await api(admissions,'/enquiries',{
    method:'POST',body:{ intake_id,full_name,mobile,birth_date,next_contact:next.date,channel:'walk_in' }
  }),201);
  const head = expect(await api(admissions,'/enquiries/'+walkIn.id),200);
  const possible = head.duplicates.find(row => row.id===publicEntry.reference);
  assert.ok(possible);
  assert.equal(possible.channel,'public');
  expect(await api(eastStaff,'/enquiries/'+walkIn.id),404);
  expect(await api(foreign,'/enquiries/'+walkIn.id),404);
  expect(await api(admissions,'/enquiries/'+walkIn.id+'/convert',{ method:'POST',version:head.version,body:{} }),409,'ENQUIRY_DUPLICATES');
  const joined = expect(await api(admissions,'/enquiries/'+walkIn.id+'/merge',{ method:'POST',version:head.version,
    body:{ duplicate_id:possible.id,duplicate_version:possible.version,reason:'Applicant confirmed both contacts' } }),200);
  assert.equal(joined.owner_id,walkIn.owner_id);
  assert.equal(joined.next_contact,walkIn.next_contact);
  const rows = await Promise.all(Array.from({ length:3 },() => api(admissions,'/enquiries/'+walkIn.id+'/convert',
    { method:'POST',version:joined.version,body:{} })));
  const ids = rows.map(response => expect(response,200).id);
  assert.equal(new Set(ids).size,1);
  const history = expect(await api(admissions,'/enquiries/'+walkIn.id),200);
  assert.deepEqual(new Set(history.history.map(row => row.channel)),new Set(['public','walk_in']));
  assert.ok(history.activity.some(row => row.action==='enquiry.merged'));
  assert.ok(history.activity.some(row => row.action==='enquiry.converted'));

  const parallel = await Promise.all([1,2].map(() => admissionsApp(admissions,{
    intake_id,full_name:'Concurrent Fixture',mobile:'9000000126',birth_date:'2007-01-22'
  })));
  assert.deepEqual(parallel.map(response => response.status).sort(),[201,409]);
  assert.equal(parallel.find(response => response.status===409).body.error.code,'POSSIBLE_DUPLICATE');

  const otherMobile = expect(await admissionsApp(admissions,{ intake_id,full_name,mobile:'9000000127',birth_date }),201);
  const matches = expect(await api(admissions,appPath(ids[0])+'/duplicates'),200).items;
  const match = matches.find(row => row.id===otherMobile.id);
  assert.ok(match);
  const primary = await refreshDraft(admissions,ids[0]);
  expect(await api(admissions,appPath(ids[0])+'/merge',{ method:'POST',version:primary.version,
    body:{ duplicate_id:match.id,duplicate_version:match.version,reason:'Same applicant and date confirmed' } }),200);
  assert.ok((await refreshDraft(admissions,ids[0])).merged_applications.some(row => row.id===otherMobile.id));
  assert.equal((await refreshDraft(admissions,otherMobile.id)).merge_reason,'Same applicant and date confirmed');
  durableApplication = ids[0];

  expect(await admissionsApp(eastStaff,{ intake_id,full_name,mobile,birth_date }),404);
  const eastApp = expect(await admissionsApp(eastStaff,{ intake_id:eastIntake.id,full_name,mobile,birth_date }),201);
  assert.equal(eastApp.campus_id,east.campus_id);
  const registrar = await staff('registrar');
  const report = expect(await api(registrar,'/reports/admissions-funnel'),200).items;
  assert.deepEqual(new Set(report.map(row => row.campus_id)),new Set([main.campus_id,east.campus_id]));
  const exportHead = await staff('admissions-head');
  const csv = expect(await api(exportHead,'/exports/admissions-funnel',{ method:'POST',
    body:{ purpose:'Admissions operations',campus_id:main.campus_id } }),200);
  assert.match(csv,/Main Campus/);
  assert.doesNotMatch(csv,/East Campus|Riya Verma/);
});

test('verified applicants recover drafts, validate required fields and replace unavailable files without inheriting decisions',async () => {
  const client = await applicant('9000000187');
  const outsider = await applicant('9000000188');
  const admissions = await staff('admissions');
  const accountsUser = await staff('accounts');
  const minorBirth = await inTenant(malwa,db => one(db,"SELECT ((now() AT TIME ZONE 'Asia/Kolkata')::date-interval '17 years 8 months')::date::text AS dob"));
  const minor = expect(await admissionsApp(outsider,{ intake_id:mainIntake.id,full_name:'Aman Sharma',
    birth_date:minorBirth.dob,address:sampleAddress,result:67,category:'general' }),201);
  const missingGuardian = expect(await api(outsider,appPath(minor.id)+'/submit',{
    method:'POST',version:minor.version,body:{}
  }),422,'APPLICATION_INCOMPLETE');
  assert.equal(missingGuardian.error.fields.contact,'required');
  const eastStaff = await staff('admissions-east');
  const request = { intake_id:mainIntake.id,birth_date:'2008-03-14',full_name:'Riya Verma' };
  const claimed = expect(await admissionsApp(client,request),201);
  assert.equal(claimed.id,durableApplication);
  assert.equal(expect(await api(client,'/applications?own=true'),200).items[0].id,durableApplication);
  expect(await api(outsider,appPath(claimed.id)),404);
  const path = appPath(claimed.id);
  const draft = await refreshDraft(client,claimed.id);
  expect(await api(client,path+'/submit',{ method:'POST',version:draft.version,body:{} }),422,'APPLICATION_INCOMPLETE');
  expect(await api(client,path,{ method:'PATCH',version:draft.version,body:{ result:101 } }),400);
  expect(await api(client,path,{ method:'PATCH',version:draft.version,body:{ address:{ ...sampleAddress,pin:'052001' } } }),400);
  expect(await api(client,path,{ method:'PATCH',version:draft.version,body:{ birth_date:'2099-01-02' } }),422,'INVALID_BIRTH_DATE');
  const saved = expect(await api(client,path,{ method:'PATCH',version:draft.version,body:{
    address:sampleAddress,result:74.25,category:'general',contact:{ name:'Sanjay Verma',relation:'Parent',mobile:'9000000119' }
  } }),200);
  assert.equal((await refreshDraft(client,claimed.id)).result,74.25);
  const submitted = expect(await api(client,path+'/submit',{ method:'POST',version:saved.version,body:{} }),200);
  assert.equal(submitted.status,'submitted');
  assert.equal((await refreshDraft(client,claimed.id)).rule_snapshot.eligibility.minimum_result,50);

  const uploadPath = path+'/documents/mark_sheet';
  expect(await api(client,uploadPath,{ method:'POST',bytes:Buffer.from('not an image'),type:'image/png',key:randomUUID() }),422,'INVALID_FILE');
  const upload = async options => expect(await api(client,uploadPath,{ method:'POST',type:'application/pdf',key:randomUUID(),
    bytes:certificateBytes,...options }),202);
  const first = await upload();
  firstDocument = first.document.id;
  expect(await api(client,docPath(firstDocument)+'/content'),409,'FILE_NOT_READY');
  await worker({ batch:50 });
  const firstRef = await inTenant(malwa,db => one(db,`SELECT f.object_key FROM application_documents d
    JOIN private_files f ON f.id=d.file_id WHERE d.id=$1`,[firstDocument]));
  assert.ok(stored.has(firstRef.object_key));
  const ready = (await refreshDraft(admissions,claimed.id)).documents.find(row => row.id===firstDocument);
  assert.equal(ready.status,'uploaded');
  expect(await api(outsider,docPath(firstDocument)+'/content'),404);
  expect(await api(eastStaff,docPath(firstDocument)+'/content'),404);
  expect(await api(accountsUser,docPath(firstDocument)+'/content'),403);
  const content = await api(client,docPath(firstDocument)+'/content');
  assert.equal(content.status,200);
  assert.match(content.headers.get('content-disposition'),/^attachment/);
  readFailures.add(firstRef.object_key);
  expect(await api(client,docPath(firstDocument)+'/content'),503,'STORAGE_UNAVAILABLE');
  readFailures.delete(firstRef.object_key);
  assert.equal((await refreshDraft(client,claimed.id)).documents.find(row => row.kind==='mark_sheet').status,'uploaded');

  const review = { certificate_name:'Riya S. Verma',result:74.25,passed:true };
  expect(await api(admissions,docPath(firstDocument)+'/decision',{ method:'POST',version:ready.version,
    body:{ decision:'verified',fields:review } }),422,'MANUAL_NAME_COMPARISON');
  expect(await api(admissions,docPath(firstDocument)+'/decision',{ method:'POST',version:ready.version,
    body:{ decision:'returned',reason:'Blurred name and marks. Upload a clear image of the entire sheet.' } }),200);
  assert.match((await refreshDraft(client,claimed.id)).documents.find(row => row.kind==='mark_sheet').photo_guidance,/corners/);

  const identity = expect(await api(client,path+'/documents/identity',{ method:'POST',
    type:'application/pdf',bytes:certificateBytes,key:randomUUID() }),202);
  await worker({ batch:50 });
  const idDoc = (await refreshDraft(admissions,claimed.id)).documents.find(row => row.kind==='identity');
  expect(await api(admissions,docPath(identity.document.id)+'/decision',{ method:'POST',version:idDoc.version,
    body:{ decision:'verified',fields:{ identity_last_four:'123456789000' } }
  }),400);
  expect(await api(admissions,docPath(identity.document.id)+'/decision',{ method:'POST',version:idDoc.version,
    body:{ decision:'verified',fields:{ identity_last_four:'0187' } }
  }),200);
  assert.equal((await refreshDraft(admissions,claimed.id)).documents.find(row => row.kind==='identity').identity_last_four,'0187');
  const encryptedIdentity = await inTenant(malwa,db => one(db,'SELECT identity_digits FROM application_documents WHERE id=$1',[idDoc.id]));
  assert.equal(typeof encryptedIdentity.identity_digits.ciphertext,'string');
  const scanFail = await upload({ bytes:Buffer.from('%PDF-1.7\nsynthetic-rejected-marker') });
  await worker({ batch:50 });
  assert.equal((await refreshDraft(client,claimed.id)).documents.find(row => row.kind==='mark_sheet').processing_error,'FILE_REJECTED');
  const second = await upload();
  await worker({ batch:50 });
  const nextDoc = (await refreshDraft(client,claimed.id)).documents.find(row => row.kind==='mark_sheet');
  assert.equal(nextDoc.status,'uploaded');
  expect(await api(admissions,docPath(second.document.id)+'/decision',{ method:'POST',version:nextDoc.version,
    body:{ decision:'verified',fields:{ ...review,name_comparison_confirmed:true } } }),200);
  const secondRef = await inTenant(malwa,db => one(db,`SELECT f.object_key FROM application_documents d
    JOIN private_files f ON f.id=d.file_id WHERE d.id=$1`,[second.document.id]));
  stored.delete(secondRef.object_key);
  expect(await api(client,docPath(second.document.id)+'/content'),409,'REUPLOAD_REQUIRED');
  assert.equal((await refreshDraft(client,claimed.id)).documents.find(row => row.kind==='mark_sheet').decision,'verified');

  const latest = await upload();
  currentDocument = latest.document.id;
  const latestRef = await inTenant(malwa,db => one(db,`SELECT f.id,f.object_key FROM application_documents d
    JOIN private_files f ON f.id=d.file_id WHERE d.id=$1`,[currentDocument]));
  transient.add(latestRef.id);
  await worker({ batch:50 });
  assert.equal((await refreshDraft(client,claimed.id)).documents.find(row => row.kind==='mark_sheet').processing_error,'TEMPORARY_UNAVAILABLE');
  await inTenant(malwa,db => db.query('UPDATE jobs SET available_at=clock_timestamp() WHERE id=$1',[latest.job_id]));
  await worker({ batch:50 });
  const recovered = await refreshDraft(client,claimed.id);
  assert.equal(recovered.documents.find(row => row.kind==='mark_sheet').status,'uploaded');
  assert.equal(recovered.documents.find(row => row.kind==='mark_sheet').decision,null);
  assert.ok(recovered.document_history.some(row => row.id===second.document.id && row.decision==='verified'));
  assert.ok(recovered.document_history.some(row => row.id===firstDocument && row.decision==='returned'));
  replacementKeys = [firstRef.object_key,latestRef.object_key];
  assert.ok(await inTenant(malwa,db => one(db,"SELECT id FROM jobs WHERE id=$1 AND status='failed'",[scanFail.job_id])));
});

test('retention uses the final rejection date, survives replay and storage retries, and preserves financial and audit evidence',async () => {
  const registrar = await staff('registrar');
  const foreign = await staff('registrar','riverdale');
  const admissions = await staff('admissions');
  const pending = await refreshDraft(registrar,durableApplication);
  expect(await api(registrar,appPath(durableApplication)+'/reject',{ method:'POST',version:pending.version,
    body:{ reason:'Synthetic final rejection for retention verification.' } }),200);
  const finance = await inTenant(malwa,async db => {
    const before = await one(db,'SELECT id,receipt_no,amount_paise FROM fee_records LIMIT 1');
    await db.query('UPDATE fee_records SET application_id=$1 WHERE id=$2',[durableApplication,before.id]);
    await db.query(`UPDATE applications SET rejected_at=((now() AT TIME ZONE 'Asia/Kolkata')::date-interval '12 months'+interval '1 day')::timestamptz
      WHERE id=$1`,[durableApplication]);
    return before;
  });
  let due = expect(await api(registrar,'/retention/deadlines?kind=rejected_application'),200);
  assert.ok(!due.items.some(row => row.id===durableApplication));
  const requestBody = { kind:'rejected_application',object_id:durableApplication,purpose:'Applicant data disposal request',
    retention_reason:'Preserve statutory receipt and decision audit evidence' };
  expect(await api(registrar,'/retention/requests',{ method:'POST',body:requestBody }),422,'RETENTION_NOT_DUE');
  await inTenant(malwa,db => db.query(`UPDATE applications SET rejected_at=((now() AT TIME ZONE 'Asia/Kolkata')::date-interval '12 months')::timestamptz
    WHERE id=$1`,[durableApplication]));
  due = expect(await api(registrar,'/retention/deadlines?kind=rejected_application'),200);
  const eligible = due.items.find(row => row.id===durableApplication);
  assert.ok(eligible?.demo_only);
  assert.ok(eligible.approval_reference);
  assert.equal(expect(await api(foreign,'/retention/deadlines?kind=rejected_application'),200).items.length,0);
  expect(await api(admissions,'/retention/requests',{ method:'POST',body:requestBody }),403);
  expect(await api(foreign,'/retention/requests',{ method:'POST',body:requestBody }),404);
  const req = expect(await api(registrar,'/retention/requests',{ method:'POST',body:requestBody }),201);
  const replayReq = expect(await api(registrar,'/retention/requests',{ method:'POST',body:requestBody }),200);
  assert.equal(replayReq.id,req.id);
  const execute = () => api(registrar,'/retention/requests/'+req.id+'/execute',{ method:'POST',body:{},version:req.version });
  const queued = expect(await execute(),200);
  assert.equal(queued.status,'deleting_files');
  assert.equal(expect(await execute(),200).status,'deleting_files');
  const redacted = await refreshDraft(registrar,durableApplication);
  assert.equal(redacted.full_name,null);
  assert.equal(redacted.address,null);
  assert.equal(redacted.contact,null);
  expect(await api(registrar,docPath(currentDocument)+'/content'),404);
  deleteFailures.add(replacementKeys[1]);
  await worker({ batch:50 });
  assert.ok(!stored.has(replacementKeys[0]));
  assert.ok(stored.has(replacementKeys[1]));
  assert.equal(expect(await execute(),200).status,'deleting_files');
  deleteFailures.delete(replacementKeys[1]);
  await inTenant(malwa,db => db.query(`UPDATE jobs SET available_at=clock_timestamp() WHERE id IN
    (SELECT job_id FROM deletion_request_files WHERE request_id=$1)`,[req.id]));
  await worker({ batch:50 });
  assert.ok(!stored.has(replacementKeys[1]));
  assert.equal(expect(await execute(),200).status,'completed');
  assert.equal(expect(await execute(),200).status,'completed');
  const results = await inTenant(malwa,async db => ({
    ledger:await one(db,'SELECT id,receipt_no,amount_paise,application_id FROM fee_records WHERE id=$1',[finance.id]),
    audit:(await db.query('SELECT action FROM audit_events WHERE object_id=ANY($1::uuid[])',[[req.id,firstDocument]])).rows.map(row => row.action)
  }));
  assert.deepEqual(results.ledger,{ ...finance,application_id:durableApplication });
  assert.equal(results.audit.filter(action => action==='retention.completed').length,1);
  assert.ok(results.audit.includes('document.returned'));
  for (const kind of ['student','fee_record']) {
    const eligible = expect(await api(registrar,'/retention/deadlines?kind='+kind),200).items[0];
    assert.ok(eligible?.rule_id);
    assert.notEqual(eligible.rule_id,req.rule_id);
    const request = expect(await api(registrar,'/retention/requests',{ method:'POST',body:{
      ...requestBody,kind,object_id:eligible.id
    } }),201);
    assert.equal(expect(await api(registrar,'/retention/requests/'+request.id+'/execute',{
      method:'POST',version:request.version,body:{}
    }),200).status,'completed');
  }
  const retained = await inTenant(malwa,db => one(db,'SELECT amount_paise,private_notes FROM fee_records WHERE id=$1',[finance.id]));
  assert.equal(retained.amount_paise,finance.amount_paise);
  assert.equal(retained.private_notes,null);
});

test('instalment rounding preserves the exact payable paise and tuition-only scholarship', () => {
  const quote = quoteFeePlan({ currency:'INR',lines:[
    { label:'Tuition',head:'tuition',amount_paise:10000 },
    { label:'Library deposit',head:'deposit',amount_paise:1101 }
  ],scholarships:[{ code:'TUITION10',tuition_percent:10 }],instalments:[
    { percent:50,due_on:'2026-12-12' },{ percent:25,due_on:'2027-04-01' },{ percent:25,due_on:'2027-07-01' }
  ] },'TUITION10','2026-12-12');
  assert.equal(quote.scholarship.amount_paise,1000);
  assert.equal(quote.deposit_paise,1101);
  assert.deepEqual(quote.instalments.map(row => row.amount_paise),[5100,2500,2501]);
  assert.equal(quote.instalments.reduce((sum,row) => sum+row.amount_paise,0),quote.payable_paise);
});

test('verified results, registrar decisions and a last-seat race preserve the offer, fee plan, queue and ledger', async () => {
  const officer = await staff('admissions');
  const registrar = await staff('registrar');
  const finance = await staff('finance');
  const applicantA = await applicant('9000000187');
  const applicantB = await applicant('9000000188');
  const { section,fee } = await inTenant(malwa,async db => ({
    section:await one(db,`INSERT INTO sections (organization_id,campus_id,department_id,programme_id,intake_id,name,capacity,created_by,updated_by)
      SELECT organization_id,campus_id,department_id,programme_id,id,'Test final seat',1,$2,$2 FROM intakes WHERE id=$1 RETURNING id`,
    [mainIntake.id,officer.id]),
    fee:await one(db,"SELECT id FROM rule_versions WHERE programme_id=$1 AND kind='fee' AND approved_at IS NOT NULL",[mainIntake.programme_id])
  }));
  const run = (client,id,action,version,body={}) => api(client,appPath(id)+'/'+action,{ method:'POST',version,body });
  async function prepare(client,name,birthDate) {
    const created=expect(await admissionsApp(client,{ intake_id:mainIntake.id,birth_date:birthDate,full_name:name,
      address:sampleAddress,result:99,category:'general',contact:{ name:'Demo Guardian',relation:'Parent',mobile:'9000000119' } }),201);
    expect(await run(client,created.id,'submit',created.version),200);
    const opened=await refreshDraft(officer,created.id);
    const reviewed=expect(await run(officer,created.id,'start-review',opened.version),200);
    assert.equal(reviewed.status,'in_review');
    assert.ok((await refreshDraft(officer,created.id)).blocking_documents.some(row=>row.kind==='transfer_certificate'));
    expect(await run(officer,created.id,'recommend',reviewed.version),422,'DOCUMENT_MISSING');
    for (const kind of opened.checklist) expect(await api(client,appPath(created.id)+'/documents/'+kind,{
      method:'POST',type:'application/pdf',bytes:certificateBytes,key:randomUUID()
    }),202);
    await worker({ batch:50 });
    return created.id;
  }
  async function verify(id,value,passed,returnTransfer = false) {
    const row=await refreshDraft(officer,id);
    for (const doc of row.documents) {
      const data=doc.kind==='transfer_certificate' && returnTransfer
        ? { decision:'returned',reason:'Upload a readable transfer certificate.' }
        : { decision:'verified',fields:doc.kind==='mark_sheet' ? { certificate_name:row.full_name,result:value,passed }
          : doc.kind==='identity' ? { identity_last_four:'0187' } : {} };
      expect(await api(officer,docPath(doc.id)+'/decision',{ method:'POST',version:doc.version,body:data }),200);
    }
    return refreshDraft(officer,id);
  }
  const a=await prepare(applicantA,'Seat Applicant One','2008-04-14');
  const b=await prepare(applicantB,'Seat Applicant Two','2008-05-13');
  const approved=await verify(a,50,true);
  const blocked=await verify(b,74.25,true,true);
  assert.equal(approved.eligibility.status,'eligible');
  assert.equal(approved.eligibility.checks[1].measured,'50%');
  assert.equal(approved.eligibility.checks[2].measured,'18 years');
  assert.deepEqual(approved.sections.find(row => row.name==='Section B'),{
    id:approved.sections.find(row => row.name==='Section B').id,name:'Section B',capacity:40,enrolled:33,active_holds:4,free_seats:3,next_candidate:null
  });
  assert.equal(blocked.eligibility,null);
  const terms={ section_id:section.id,fee_structure_id:fee.id,scholarship_code:'TUITION10',
    reply_by:new Date(Date.now()+60000).toISOString(),reason:'Approved for the admissions fixture.' };
  const err=expect(await run(registrar,b,'offer',blocked.version,terms),422,'DOCUMENT_MISSING');
  assert.ok(err.error.fields.documents.includes('Transfer certificate'));
  const savedA=expect(await run(officer,a,'recommend',approved.version),200);
  expect(await run(officer,a,'offer',savedA.version,terms),403);
  expect(await api(applicantA,appPath(a),{ method:'PATCH',version:savedA.version,body:{ status:'enrolled' } }),409,'INVALID_STATE');
  const replacement=expect(await api(applicantB,appPath(b)+'/documents/transfer_certificate',{
    method:'POST',type:'application/pdf',bytes:certificateBytes,key:randomUUID()
  }),202);
  await worker({ batch:50 });
  expect(await api(officer,docPath(replacement.document.id)+'/decision',{ method:'POST',version:replacement.document.version,
    body:{ decision:'verified',fields:{} } }),200);
  const savedB=expect(await run(officer,b,'recommend',blocked.version),200);
  const results=await Promise.all([run(registrar,a,'offer',savedA.version,terms),run(registrar,b,'offer',savedB.version,terms)]);
  assert.deepEqual(results.map(result=>result.status).sort(),[201,409]);
  const winnerIndex=results.findIndex(result=>result.status===201);
  const winner=[a,b][winnerIndex];
  const loser=[b,a][winnerIndex];
  const winningApplicant=[applicantA,applicantB][winnerIndex];
  const losingApplicant=[applicantB,applicantA][winnerIndex];
  const won=expect(results[winnerIndex],201);
  expect(results[1-winnerIndex],409,'NO_SEAT');
  const plan=won.offer.fee_plan;
  assert.equal(plan.collectible_at,null);
  assert.equal(plan.terms.total_paise,6200000);
  assert.equal(plan.terms.deposit_paise,200000);
  assert.equal(plan.terms.scholarship.amount_paise,480000);
  assert.equal(plan.terms.payable_paise,5720000);
  assert.deepEqual(plan.terms.instalments.map(row=>row.amount_paise),[2860000,1430000,1430000]);
  assert.equal(expect(await run(registrar,winner,'offer',won.version-1,terms),200).offer.fee_plan.id,plan.id);
  expect(await run(registrar,winner,'offer',won.version,{ ...terms,scholarship_code:null }),409,'OFFER_EXISTS');
  const eligible=await refreshDraft(registrar,loser);
  const waitlisted=expect(await run(registrar,loser,'waitlist',eligible.version,
    { section_id:section.id,reason:'The last seat was held by another application.' }),200);
  assert.equal(waitlisted.status,'eligible');
  assert.equal((await refreshDraft(losingApplicant,loser)).waiting_list.section,'Test final seat');
  expect(await run(losingApplicant,winner,'accept',won.version,{ confirm:true }),404);
  expect(await run(winningApplicant,winner,'accept',won.version,{ confirm:false }),400);
  const accepted=expect(await run(winningApplicant,winner,'accept',won.version,{ confirm:true }),200);
  assert.equal(accepted.status,'accepted');
  assert.equal(accepted.offer.fee_plan.id,plan.id);
  assert.ok(accepted.offer.fee_plan.collectible_at);
  const receiptNo='TEST-PARTIAL-'+randomUUID();
  await inTenant(malwa,db => db.query(`INSERT INTO fee_records
    (organization_id,campus_id,department_id,application_id,receipt_no,amount_paise,created_by,updated_by)
    VALUES ($1,$2,$3,$4,$5,1000000,$6,$6)`,[malwa.id,main.campus_id,main.id,winner,receiptNo,finance.id]));
  const withdrawn=expect(await run(winningApplicant,winner,'withdraw',accepted.version,
    { confirm:true,reason:'I am taking a place at another campus.' }),200);
  assert.equal(withdrawn.status,'withdrawn');
  expect(await run(winningApplicant,winner,'withdraw',accepted.version,
    { confirm:true,reason:'I am taking a place at another campus.' }),200);
  assert.equal((await refreshDraft(winningApplicant,winner)).offer.hold_status,'released');
  assert.equal((await refreshDraft(registrar,loser)).sections.find(row=>row.id===section.id).next_candidate.id,loser);
  const reviews=expect(await api(finance,'/admission-finance-reviews'),200).items;
  assert.ok(reviews.some(row=>row.id===winner && row.flags[0].reason==='withdrawn_with_payment'));
  const accountant = await staff('accounts');
  const eastAccounts = await staff('accounts-east');
  const sectionB = eligible.sections.find(row => row.name==='Section B');
  const freshOffer=expect(await run(registrar,loser,'offer',waitlisted.version,{ ...terms,section_id:sectionB.id }),201);
  const ledgerId = freshOffer.offer.fee_plan.id;
  const ledgerPath = '/fee-plans/'+ledgerId;
  const paymentPath = ledgerPath+'/payments';
  const ledger = async (client=accountant) => expect(await api(client,ledgerPath),200);
  const offered = await ledger();
  assert.equal(offered.can_post,false);
  assert.deepEqual(offered.instalments.map(row => [row.due_on,row.amount_paise,row.deposit_paise]),[
    ['2026-12-12',2860000,100000],['2027-04-01',1430000,50000],['2027-07-01',1430000,50000]
  ]);
  assert.ok(expect(await api(accountant,'/fee-plans?q='+offered.application_no),200).items.some(item => item.id===ledgerId));
  expect(await api(eastAccounts,ledgerPath),404);
  expect(await api(winningApplicant,ledgerPath),404);
  const payment = { amount_paise:1000000,method:'bank_transfer',received_on:'2026-12-10',
    reference:'DEMO-'+randomUUID(),verification_note:'Verified in the synthetic bank statement.',confirm:true };
  const post = (body,version,key=randomUUID()) => api(accountant,paymentPath,{ method:'POST',body,version,key });
  expect(await post(payment,offered.version),409,'PLAN_NOT_COLLECTIBLE');
  const freshAccepted=expect(await run(losingApplicant,loser,'accept',freshOffer.version,{ confirm:true }),200);
  const acceptedPlan = await ledger();
  assert.equal(acceptedPlan.id,ledgerId);
  assert.equal(acceptedPlan.can_post,true);
  expect(await post({ ...payment,received_on:'2099-01-01' },acceptedPlan.version),422,'FUTURE_PAYMENT');
  expect(await post({ ...payment,amount_paise:10.5 },acceptedPlan.version),400,'INVALID_REQUEST');
  expect(await post({ ...payment,instalment_number:4 },acceptedPlan.version),422,'INSTALMENT_NOT_OPEN');

  const paymentKey = randomUUID();
  const retries = await Promise.all([post(payment,acceptedPlan.version,paymentKey),post(payment,acceptedPlan.version,paymentKey)]);
  assert.deepEqual(retries.map(result => result.status).sort(),[200,201],JSON.stringify(retries));
  assert.equal(retries[0].body.receipt.id,retries[1].body.receipt.id);
  assert.equal(retries[0].body.status,'accepted');
  expect(await post({ ...payment,amount_paise:1 },acceptedPlan.version,paymentKey),422,'IDEMPOTENCY_MISMATCH');
  expect(await post({ ...payment,reference:'NEW-'+randomUUID() },acceptedPlan.version),409,'VERSION_CHANGED');

  const partial = await ledger(losingApplicant);
  assert.equal(partial.balance_paise,4720000);
  assert.equal(partial.deposit_paid_paise,0);
  assert.equal(partial.student_id,null);
  expect(await post(payment,partial.version),409,'PAYMENT_REFERENCE_EXISTS');
  const settlement = { ...payment,amount_paise:1860000,reference:'SETTLE-'+randomUUID() };
  const settlementKey = randomUUID();
  const full = expect(await post(settlement,partial.version,settlementKey),201);
  assert.equal(full.status,'enrollment_pending');
  assert.equal((await ledger()).enrollment_state,'enrollment_pending');
  assert.equal((await refreshDraft(losingApplicant,loser)).enrollment_state,'enrollment_pending');
  await worker({ batch:100 });
  await worker({ batch:100 });
  assert.equal(expect(await post(settlement,partial.version,settlementKey),200).receipt.id,full.receipt.id);
  const balance = await ledger();
  assert.equal(balance.balance_paise,2860000);
  assert.equal(balance.deposit_paid_paise,100000);
  assert.equal(balance.fee_income_paid_paise,2760000);
  assert.equal(balance.student_id!==null,true);
  assert.equal(balance.section,'Section B');
  assert.equal(balance.terms.payable_paise,5720000);
  expect(await run(losingApplicant,loser,'withdraw',freshAccepted.version+1,
    { confirm:true,reason:'Withdrawal after enrollment is unavailable.' }),409,'INVALID_STATE');
  const verifiedState=await refreshDraft(losingApplicant,loser);
  assert.equal(verifiedState.offer.hold_status,'used');
  assert.equal(verifiedState.enrollment.student_no,balance.student_no);
  const receiptPath = '/fee-receipts/'+full.receipt.id;
  assert.equal(expect(await api(losingApplicant,receiptPath),200).verification_note,null);
  assert.equal(expect(await api(accountant,receiptPath),200).verification_note,payment.verification_note);
  expect(await api(eastAccounts,receiptPath),404);

  const later = expect(await post({ ...payment,amount_paise:1500000,instalment_number:2,
    reference:'LATER-'+randomUUID() },balance.version),201).receipt;
  assert.deepEqual(later.allocations,[{ instalment_number:2,amount_paise:1430000 }]);
  const credited = await ledger();
  assert.equal(credited.unapplied_credit_paise,70000);
  const history = expect(await api(accountant,ledgerPath+'/receipts?limit=2'),200);
  assert.deepEqual(history.items.map(row => row.id),[later.id,full.receipt.id]);
  assert.equal(expect(await api(accountant,ledgerPath+'/receipts?cursor='+history.next_cursor),200).items[0].id,retries[0].body.receipt.id);
  const creditPath = ledgerPath+'/credits/'+later.payment_id+'/applications';
  const creditRequest = { method:'POST',version:credited.version,key:randomUUID(),body:{
    amount_paise:70000,instalment_number:3,verification_note:'Apply the verified overpayment.',confirm:true
  } };
  const creditRequests = [creditRequest,{ ...creditRequest,key:randomUUID() }];
  const attempts = await Promise.all(creditRequests.map(options => api(accountant,creditPath,options)));
  assert.deepEqual(attempts.map(result => result.status).sort(),[201,409],JSON.stringify(attempts));
  const appliedIndex = attempts.findIndex(result => result.status===201);
  const applied = attempts[appliedIndex].body.receipt;
  const originalCreditRequest = creditRequests[appliedIndex];
  expect(await api(accountant,creditPath,{ ...creditRequest,key:randomUUID(),version:(await ledger()).version }),422,'OVER_ALLOCATED');
  assert.equal((await ledger()).unapplied_credit_paise,0);
  const persisted = await inTenant(malwa,db => one(db,
    "SELECT expires_at='infinity'::timestamptz AS retained FROM idempotency_results WHERE key=$1",[originalCreditRequest.key]));
  assert.ok(persisted.retained);
  assert.equal(expect(await api(accountant,creditPath,originalCreditRequest),201).receipt.id,applied.id);
  const reversal = { method:'POST',version:(await ledger()).version,key:randomUUID(),body:{ reason:'The bank returned the test payment.',confirm:true,approver_id:finance.id } };
  const reversalPath = '/fee-payments/'+later.payment_id+'/reversal';
  expect(await api(finance,reversalPath,reversal),403);
  expect(await api(accountant,reversalPath,{ ...reversal,body:{ ...reversal.body,approver_id:accountant.id } }),403,'SELF_APPROVAL');
  const pending = expect(await api(accountant,reversalPath,reversal),201);
  assert.equal(expect(await api(accountant,reversalPath,reversal),201).id,pending.id);
  const approvalPath = '/approvals/'+pending.id+'/decision';
  const vote = { method:'POST',version:pending.version,body:{ decision:'approve' } };
  expect(await api(accountant,approvalPath,vote),403,'SELF_APPROVAL');
  assert.ok(expect(await api(finance,'/approvals?limit=100'),200).items.some(row => row.id===pending.id));
  assert.equal(expect(await api(finance,approvalPath,vote),200).approval.status,'approved');
  assert.equal(expect(await api(finance,approvalPath,vote),200).approval.status,'approved');
  assert.ok(expect(await api(accountant,'/fee-receipts/'+applied.id),200).reversed_at);
  const creditHistory = expect(await api(accountant,ledgerPath+'/credits'),200).items[0];
  assert.ok(creditHistory.reversed_at);
  assert.ok(creditHistory.applications[0].reversed_at);
  const corrected = await ledger();
  assert.equal(corrected.balance_paise,2860000);
  assert.equal(corrected.unapplied_credit_paise,0);
  assert.equal(corrected.student_id,balance.student_id);
  assert.ok(expect(await api(accountant,'/admission-finance-reviews'),200).items.some(row =>
    row.id===loser && row.flags.some(flag => flag.reason==='payment_reversed')));
  await inTenant(malwa,async db=>{
    assert.ok(await one(db,'SELECT receipt_no FROM fee_records WHERE receipt_no=$1',[receiptNo]));
    const enrollment = await one(db,"SELECT payload FROM outbox WHERE event_type='student_enrolled' AND object_id=$1",[loser]);
    assert.deepEqual(enrollment.payload,{ section_id:sectionB.id,student_id:balance.student_id });
    assert.equal((await one(db,"SELECT count(*)::int AS count FROM outbox WHERE event_type='student_enrolled' AND object_id=$1",[loser])).count,1);
    assert.ok(await one(db,`SELECT id FROM audit_events WHERE actor_id=$1 AND object_id=$2 AND action='access.denied'
      AND changes->>'code'='SELF_APPROVAL'`,[accountant.id,pending.id]));
    assert.equal((await one(db,"SELECT count(*)::int AS count FROM outbox WHERE event_type='first_instalment_paid' AND object_id=$1",[loser])).count,1);
    assert.equal((await one(db,'SELECT count(*)::int AS count FROM fee_payments WHERE plan_id=$1',[ledgerId])).count,4);
    assert.equal((await one(db,'SELECT count(*)::int AS count FROM section_enrollments WHERE application_id=$1',[loser])).count,1);
    assert.equal((await one(db,'SELECT count(*)::int AS count FROM fee_reversals WHERE payment_id=$1',[later.payment_id])).count,1);
  });
  await assert.rejects(inTenant(malwa,db => db.query('UPDATE fee_records SET amount_paise=1 WHERE id=$1',[full.receipt.id])),{ code:'23514' });
  await assert.rejects(inTenant(malwa,db => db.query("UPDATE fee_plans SET terms='{}' WHERE id=$1",[ledgerId])),{ code:'42501' });
});

test('expiry distinguishes incomplete applications, staff verification, unanswered offers and unpaid acceptance',async () => {
  const registrar=await staff('registrar');
  const seeded=await transaction(owner,malwa.id,async db=>{
    const i=await one(db,`INSERT INTO intakes
      (organization_id,campus_id,department_id,programme_id,name,starts_on,opens_on,closes_on,documents_due_on,checklist,created_by,updated_by)
      SELECT organization_id,campus_id,department_id,programme_id,'Expired fixture',current_date-10,current_date-15,current_date-12,
        current_date-11,ARRAY['mark_sheet'],$2,$2 FROM intakes WHERE id=$1 RETURNING *`,[mainIntake.id,registrar.id]);
    const ids={};
    for (const [name,status] of [['draft','draft'],['missing','submitted'],['awaiting','in_review'],['returned','in_review']]) {
      ids[name]=(await one(db,`INSERT INTO applications
        (organization_id,campus_id,department_id,programme_id,intake_id,full_name,status,checklist,created_by,updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,ARRAY['mark_sheet'],$8,$8) RETURNING id`,
      [malwa.id,i.campus_id,i.department_id,i.programme_id,i.id,'Expired QA '+name,status,registrar.id])).id;
    }
    for (const kind of ['awaiting','returned']) {
      const key=malwa.id.replaceAll('-','')+'/'+randomUUID().replaceAll('-','')+randomUUID().replaceAll('-','');
      const file=await one(db,`INSERT INTO private_files
        (organization_id,application_id,object_key,content_type,sha256,status,created_by,updated_by)
        VALUES ($1,$2,$3,'application/pdf',decode(repeat('00',32),'hex'),'ready',$4,$4) RETURNING id`,
      [malwa.id,ids[kind],key,registrar.id]);
      const returned=kind==='returned';
      await db.query(`INSERT INTO application_documents
        (organization_id,application_id,file_id,kind,decision,reviewed_by,reviewed_at,return_reason,created_by,updated_by)
        VALUES ($1,$2,$3,'mark_sheet',$4::text,CASE WHEN $4::text IS NULL THEN NULL ELSE $5::uuid END,
          CASE WHEN $4 IS NULL THEN NULL ELSE clock_timestamp() END,$6,$5,$5)`,
      [malwa.id,ids[kind],file.id,returned ? 'returned' : null,registrar.id,returned ? 'Replace the missing page.' : null]);
    }
    const [unanswered,unpaid]=await db.query(`SELECT a.id FROM applications a JOIN seat_holds h ON h.application_id=a.id
      WHERE a.application_no LIKE 'APP-DEMO-HOLD-%' ORDER BY a.application_no LIMIT 2`).then(r=>r.rows);
    const beforeExpiry=await one(db,`SELECT s.capacity-(SELECT count(*) FROM section_enrollments e WHERE e.section_id=s.id)
      -(SELECT count(*) FROM seat_holds active WHERE active.section_id=s.id AND active.status='active'
        AND active.expires_at>clock_timestamp()) AS free FROM sections s
      JOIN seat_holds h ON h.section_id=s.id WHERE h.application_id=$1`,[unpaid.id]);
    await db.query(`UPDATE seat_holds SET expires_at=clock_timestamp()-interval '1 seconds' WHERE application_id=ANY($1::uuid[])`,
      [[unanswered.id,unpaid.id]]);
    await db.query("UPDATE applications SET status='accepted' WHERE id=$1",[unpaid.id]);
    await db.query("UPDATE fee_plans SET collectible_at=clock_timestamp()-interval '1 minute' WHERE application_id=$1",[unpaid.id]);
    assert.ok(await expiryFor(db,ids.draft));
    assert.ok(await expiryFor(db,ids.missing));
    assert.ok(await expiryFor(db,ids.returned));
    assert.equal(await expiryFor(db,ids.awaiting),undefined);
    return { ids:{ ...ids,unanswered:unanswered.id,unpaid:unpaid.id },freeBefore:Number(beforeExpiry.free) };
  });
  assert.equal((await refreshDraft(registrar,seeded.ids.unpaid)).sections.find(section=>section.name==='Section B').free_seats,seeded.freeBefore+2);
  const run=fn=>inTenant(malwa,fn);
  const ctx={ organizationId:malwa.id,actorId:malwa.system_actor_id };
  await Promise.all([expireDueAdmissions(run,ctx),expireDueAdmissions(run,ctx)]);
  await expireDueAdmissions(run,ctx);
  for (const [name,id] of Object.entries(seeded.ids)) {
    const row=await refreshDraft(registrar,id);
    if (name==='awaiting') {
      assert.equal(row.status,'in_review');
      continue;
    }
    assert.equal(row.status,'expired');
    assert.ok(row.closure_deadline);
    assert.ok(row.closure_reason);
    assert.equal(await run(db=>one(db,"SELECT count(*)::int AS count FROM audit_events WHERE object_id=$1 AND action='application.expired'",[id])).then(row=>row.count),1);
    if (['unanswered','unpaid'].includes(name)) assert.equal(row.offer.hold_status,'expired');
  }
  const unpaid=await refreshDraft(registrar,seeded.ids.unpaid);
  assert.match(unpaid.closure_reason,/first instalment/);
  assert.equal(unpaid.sections.find(section=>section.name==='Section B').free_seats,seeded.freeBefore+2);
  assert.ok(unpaid.offer.fee_plan.closed_at);
  const finance=await staff('finance');
  const planPath = '/fee-plans/'+unpaid.offer.fee_plan.id;
  const plan = expect(await api(finance,planPath),200);
  const late = await run(db => one(db,`INSERT INTO fee_records
    (organization_id,campus_id,department_id,application_id,receipt_no,amount_paise,created_by,updated_by)
    VALUES ($1,$2,$3,$4,'TEST-LATE-RECEIPT',$5,$6,$6) RETURNING id`,
  [malwa.id,main.campus_id,main.id,seeded.ids.unpaid,plan.instalments[0].amount_paise,finance.id]));
  expect(await api(finance,planPath+'/legacy-receipts/'+late.id+'/reconciliation',{
    method:'POST',version:plan.version,body:{ reason:'Verified late receipt from the bank.',confirm:true }
  }),200);
  await worker({ batch:100 });
  assert.equal((await refreshDraft(registrar,seeded.ids.unpaid)).status,'expired');
  assert.ok(expect(await api(finance,'/admission-finance-reviews'),200).items.some(row =>
    row.id===seeded.ids.unpaid && row.flags.some(flag => flag.reason==='late_payment')));

});

test('staff guidance keeps suggested facts separate until officer verification and records official-source reviews',async () => {
  await inTenant(malwa,db=>db.query('DELETE FROM request_limits'));
  const reviewer = await staff('admissions');
  const outsideCampus = await staff('admissions-east');
  const registrar = await staff('registrar');
  const alternate = await inTenant(malwa,db=>one(db,"SELECT id FROM users WHERE email='registrar-alt@malwa.example'"));
  await inTenant(malwa,db=>db.query("UPDATE role_grants SET campus_id=NULL,department_id=NULL WHERE user_id=$1",[alternate.id]));
  const anotherRegistrar = await staff('registrar-alt');
  const admin = await staff('admin');
  const department = await staff('department');
  const created = await inTenant(malwa,db=>one(db,`INSERT INTO applications
    (organization_id,campus_id,department_id,programme_id,intake_id,full_name,checklist,birth_date,status,rule_snapshot,created_by,updated_by)
    SELECT i.organization_id,i.campus_id,i.department_id,i.programme_id,i.id,'Riya Verma',ARRAY['mark_sheet'],
      '2005-06-01','in_review',jsonb_build_object('eligibility',r.terms || jsonb_build_object('id',r.id)),$2,$2
    FROM intakes i JOIN rule_versions r ON r.programme_id=i.programme_id AND r.kind='eligibility'
      AND r.approved_at IS NOT NULL WHERE i.id=$1 ORDER BY r.effective_on DESC LIMIT 1 RETURNING id,version`,[mainIntake.id,reviewer.id]));
  const path = appPath(created.id);
  const uploaded = expect(await api(reviewer,path+'/documents/mark_sheet',{ method:'POST',bytes:certificateBytes,
    type:'application/pdf',key:randomUUID() }),202).document;
  await worker({ batch:50 });
  const read = (actor,fixture) => api(actor,'/ai/read-document',{ method:'POST',body:{ document_id:uploaded.id,...(fixture && { fixture }) } });
  expect(await read(outsideCampus,'valid'),404);
  expect(await read(admin,'valid'),403);
  assert.equal(expect(await read(reviewer),200).reason,'provider_unavailable');
  assert.equal(expect(await read(reviewer,'invalid'),200).reason,'invalid');
  assert.equal(expect(await read(reviewer,'unavailable'),200).reason,'unavailable');
  const outcome = expect(await read(reviewer,'valid'),200);
  assert.equal(outcome.suggestions.result.value,68);
  assert.equal(outcome.suggestions.result.page,1);
  const afterSuggestions = await refreshDraft(reviewer,created.id);
  assert.equal(afterSuggestions.status,'in_review');
  assert.equal(afterSuggestions.eligibility,null);
  assert.equal(afterSuggestions.documents[0].status,'uploaded');

  const official = docPath(uploaded.id)+'/official-checks';
  for (const [fixture,wanted] of [['success','match'],['mismatch','mismatch'],['outage','unavailable'],['inconclusive','inconclusive']]) {
    const check = expect(await api(reviewer,official,{ method:'POST',body:{ fixture } }),200);
    assert.equal(check.outcome,wanted);
    assert.equal(check.demo,true);
    assert.equal(check.approval_ref,'synthetic-fixtures');
    if (wanted!=='match') expect(await api(reviewer,official+'/'+check.id+'/review',{
      method:'POST',body:{ outcome:'acknowledged' } }),422,'MANUAL_REVIEW_REQUIRED');
    expect(await api(reviewer,official+'/'+check.id+'/review',{
      method:'POST',body:{ outcome:wanted==='match' ? 'acknowledged' : 'manual_review' } }),200);
  }
  assert.equal(expect(await api(reviewer,official),200).items.length,4);
  expect(await api(admin,official),403);

  const verify = { decision:'verified',fields:{ certificate_name:'Riya Verma',result:76,passed:true,issue_date:'2025-06-01' } };
  expect(await api(reviewer,docPath(uploaded.id)+'/decision',{ method:'POST',version:uploaded.version,
    body:{ ...verify,suggestion_call_id:randomUUID() } }),422,'SUGGESTION_NOT_AVAILABLE');
  expect(await api(reviewer,docPath(uploaded.id)+'/decision',{ method:'POST',version:uploaded.version,
    body:{ ...verify,suggestion_call_id:outcome.call_id } }),200);
  const updated = await refreshDraft(reviewer,created.id);
  assert.equal(updated.documents[0].verified_fields.result,76);
  assert.equal(updated.eligibility.status,'eligible');

  expect(await api(reviewer,path+'/assignment',{ method:'PATCH',version:updated.version,body:{ owner_id:outsideCampus.id } }),
    422,'OWNER_NOT_AVAILABLE');
  const assigned = expect(await api(reviewer,path+'/assignment',{ method:'PATCH',version:updated.version,
    body:{ owner_id:reviewer.id } }),200);
  const queue = expect(await api(reviewer,'/applications?stage=documents&owner=me&q='+updated.application_no),200);
  assert.ok(queue.items.some(row=>row.id===created.id && row.stage_entered_at && row.next_action));
  expect(await api(reviewer,'/applications?unknown=demo'),400,'UNKNOWN_FILTER');
  expect(await api(reviewer,'/exports/applications',{ method:'POST',body:{ purpose:'Compliance review' } }),403);
  const rec = expect(await api(reviewer,path+'/recommend',{ method:'POST',version:assigned.version,
    body:{ approver_id:registrar.id } }),200);
  const inbox = expect(await api(registrar,'/approvals?limit=100'),200);
  assert.ok(inbox.items.some(row=>row.id===created.id && row.kind==='admission_offer'));
  expect(await api(anotherRegistrar,'/approvals/'+created.id+'/decision',{ method:'POST',version:rec.version,
    body:{ decision:'reject',reason:'Synthetic reason should be denied.' } }),403,'NAMED_APPROVER_REQUIRED');
  const result = await refreshDraft(registrar,created.id);
  const offer = { decision:'approve',section_id:result.sections[0].id,fee_structure_id:result.fee_structure.id,
    reply_by:new Date(Date.now()+300000).toISOString() };
  assert.equal(expect(await api(registrar,'/approvals/'+created.id+'/decision',{ method:'POST',version:rec.version,body:offer }),201).status,'offered');
  assert.ok(!(expect(await api(registrar,'/approvals?limit=100'),200).items.some(row=>row.id===created.id)));
  assert.ok(expect(await api(department,'/overview/pipeline'),200).items.every(row=>row.campus==='Main Campus'));
  assert.deepEqual(expect(await api(department,'/overview/stalled'),200).items,[]);
  const redacted = expect(await api(admin,'/admin/audit?office=admissions&object='+uploaded.id),200).items;
  assert.ok(redacted.some(row=>row.action==='ai.document_read' && row.changes.redacted));
  assert.doesNotMatch(JSON.stringify(redacted),/Riya Verma|synthetic-success|verified_fields/);
});

test('wait estimates use completed decisions and skip applications that need applicant action',async () => {
  await inTenant(malwa,async db => {
    const source = await one(db,`INSERT INTO intakes (organization_id,campus_id,department_id,programme_id,name,
      starts_on,opens_on,closes_on,checklist,created_by,updated_by)
      SELECT organization_id,campus_id,department_id,programme_id,'Synthetic wait test',current_date+90,
        current_date,current_date+90,ARRAY['mark_sheet'],$2,$2 FROM intakes WHERE id=$1 RETURNING *`,
    [mainIntake.id,malwa.system_actor_id]);
    const sample = await one(db,`INSERT INTO applications (organization_id,campus_id,department_id,programme_id,intake_id,
      status,checklist,created_by,updated_by) VALUES ($1,$2,$3,$4,$5,'eligible',ARRAY['mark_sheet'],$6,$6) RETURNING *`,
    [malwa.id,source.campus_id,source.department_id,source.programme_id,source.id,malwa.system_actor_id]);
    assert.deepEqual(await applicantWait(db,sample,true),{ days:null });
    assert.equal(await applicantWait(db,sample,false),null);
    assert.equal(await applicantWait(db,{ ...sample,stage:'documents' },true),null);
    assert.equal(await applicantWait(db,{ ...sample,information_request:'Send additional details.' },true),null);
    for (const days of [1,2,3,4,5]) {
      const decision = await one(db,`INSERT INTO applications (organization_id,campus_id,department_id,programme_id,intake_id,
        status,stage_entered_at,rejected_at,checklist,created_by,updated_by)
        VALUES ($1,$2,$3,$4,$5,'rejected',statement_timestamp()-interval '1 day',statement_timestamp()-interval '1 day',
          ARRAY['mark_sheet'],$6,$6) RETURNING id`,
      [malwa.id,source.campus_id,source.department_id,source.programme_id,source.id,malwa.system_actor_id]);
      await db.query(`INSERT INTO admissions_stage_events (organization_id,application_id,stage,entered_at)
        SELECT organization_id,application_id,'review',entered_at-$2*interval '1 day'
        FROM admissions_stage_events WHERE application_id=$1 AND stage='closed'`,[decision.id,days]);
    }
    assert.deepEqual(await applicantWait(db,sample,true),{ days:3,samples:5,period_days:90 });
  });
});

test('history export rejects more than 50,000 matching events and honors record and office filters',async () => {
  await pool.query('DELETE FROM campus.public_rate_limits');
  const admin = await staff('admin');
  const object = randomUUID();
  await inTenant(malwa,db=>db.query(`INSERT INTO audit_events
    (organization_id,actor_id,action,object_type,object_id,request_id,changes)
    SELECT $1,$2,'user.export_fixture','user',$3,gen_random_uuid(),'{"private":"TEST-PRIVATE-HISTORY"}'
      FROM generate_series(1,50001)`,[malwa.id,admin.id,object]));
  const data = { purpose:'Compliance review',object,office:'administration' };
  expect(await api(admin,'/admin/audit/export',{ method:'POST',body:data }),422,'EXPORT_LIMIT');
  const filtered = expect(await api(admin,'/admin/audit/export',{ method:'POST',body:{ ...data,office:'accounts' } }),200);
  assert.equal(filtered.trim().split('\n').length,1);
  const page = expect(await api(admin,'/admin/audit?object='+object+'&office=administration&limit=2'),200);
  assert.equal(page.items.length,2);
  assert.ok(page.next_cursor);
  assert.ok(page.items.every(row=>row.changes.redacted));
  assert.doesNotMatch(JSON.stringify(page),/TEST-PRIVATE-HISTORY/);
});

test('bank imports are atomic, preserve duplicate links, and show explainable decisions across the ledger',async () => {
  const accountant = await staff('accounts');
  const outsider = await staff('accounts-east');
  const finance = await staff('finance');
  const auditor = await staff('admin');
  const riya = await applicant('9000000191');
  const bank = expect(await api(accountant,'/bank-accounts'),200).items.find(row => row.campus==='Main Campus');
  assert.ok(bank.can_import);
  const weakRef = 'WEAK-'+randomUUID()+'-4101';
  const autoRef = 'DEMO-GATEWAY-3100';
  const header = 'value_date,reference,payer,narration,credit,debit\n';
  const weak = '2026-12-10,'+weakRef+',Riya Verma,UPI COLLEGE FEE,28600,\n';
  const strong = '2026-12-10,'+autoRef+',Arjun Rao,UPI COLLEGE FEE,31000,\n';
  const statement = (client,lines,closing,extra={}) => api(client,
    '/bank-statements?'+new URLSearchParams({ account_id:bank.id,opening:'0',closing:String(closing),...(extra.query ?? {}) }),
    { method:'POST',type:'text/csv',bytes:Buffer.from(header+lines),key:extra.key ?? randomUUID() });
  const invalid = expect(await statement(accountant,weak+'2099-01-01,,Private Person,,0,\n',28600),422,'BAD_ROW');
  assert.deepEqual(invalid.error.fields.rows,[3]);
  const mismatch = expect(await statement(accountant,weak,27400),422,'TOTAL_MISMATCH');
  assert.equal(mismatch.error.fields.difference_paise,120000);
  expect(await statement(accountant,weak.replace(weakRef,'REJECTED-TEST-FILE'),28600),422,'FILE_REJECTED');
  expect(await statement(accountant,weak.replace(weakRef,'SCANNER-UNAVAILABLE'),28600),503,'SCAN_UNAVAILABLE');
  expect(await statement(outsider,weak,28600),404);
  assert.equal(expect(await api(accountant,'/bank-statements'),200).items.length,0);

  const uploadKey = randomUUID();
  const first = expect(await statement(accountant,weak+strong,59600,{ key:uploadKey }),201);
  assert.deepEqual([first.new_count,first.duplicate_count,first.matched_count,first.queued_count],[2,0,1,1]);
  assert.equal(expect(await statement(accountant,weak+strong,59600,{ key:uploadKey }),201).id,first.id);
  const lines = expect(await api(accountant,'/bank-statements/'+first.id+'/lines'),200).items;
  const [queuedId,autoId] = lines.map(row => row.payment_id);
  const path = '/payments/'+queuedId;
  const original = expect(await api(accountant,path),200);
  assert.equal(original.state,'in_queue');
  assert.deepEqual(original.events[1].evidence.candidates.slice(0,3).map(row => row.score),[68,59,50]);
  const candidates = expect(await api(accountant,path+'/candidates'),200).items;
  assert.deepEqual(candidates.slice(0,3).map(row => [row.full_name,row.score]),
    [['Riya K Verma',68],['Rahul Verma',59],['Kavita Shah',50]]);
  const auto = expect(await api(accountant,'/payments/'+autoId),200);
  assert.deepEqual(auto.events.map(row => row.to_state),['imported','matched','receipted']);
  assert.equal(auto.events[1].actor_kind,'system_rule');
  assert.equal(auto.events[1].actor_id,malwa.system_actor_id);
  assert.equal(auto.events[1].evidence.candidates[0].score,100);
  assert.equal(auto.events[1].evidence.candidates[0].reasons.gateway_exact,true);
  assert.equal(auto.receipts.length,1);
  expect(await api(outsider,path),404);
  expect(await api(riya,path),403);
  expect(await api(auditor,path+'/candidates'),403);

  const repeat = expect(await statement(accountant,weak+weak,57200,{ query:{ background:'true' } }),202);
  assert.equal(repeat.status,'queued');
  assert.equal(expect(await api(accountant,'/jobs/'+repeat.job_id),200).integration,'bank_statement');
  await worker({ batch:100 });
  const repeatReport = expect(await api(accountant,'/bank-statements/'+repeat.id),200);
  assert.deepEqual([repeatReport.status,repeatReport.new_count,repeatReport.duplicate_count],['completed',0,2]);
  const copies = expect(await api(auditor,'/payments/'+queuedId+'/import-lines'),200).items.filter(row => row.duplicate);
  assert.equal(copies.length,2);
  const line = expect(await api(auditor,'/bank-import-lines/'+copies[0].id),200);
  assert.equal(line.import_id,repeat.id);
  assert.equal(line.payment_id,queuedId);
  assert.equal(line.reference,'Masked');
  assert.equal(line.narration,'Masked');
  assert.equal(expect(await api(accountant,path),200).state,'in_queue');

  const competingLine = '2026-12-10,MARGIN-'+randomUUID()+',Riya K Verma,APP-DEMO-BANK-RIYA APP-DEMO-BANK-RAHUL,28600,\n';
  const competing = expect(await statement(accountant,competingLine,28600),201);
  assert.deepEqual([competing.matched_count,competing.queued_count],[0,1]);
  const [contested] = expect(await api(accountant,'/bank-statements/'+competing.id+'/lines'),200).items;
  const contest = expect(await api(accountant,'/payments/'+contested.payment_id),200);
  const [leader,runnerUp] = contest.events[1].evidence.candidates;
  assert.equal(leader.score,100);
  assert.ok(leader.score-runnerUp.score<15);
  assert.equal(contest.state,'in_queue');

  const target = candidates[0].plan_id;
  const consentPath = '/fee-plans/'+target+'/guardian-contact';
  expect(await api(riya,consentPath,{ method:'PUT',body:{
    authorized:true,name:'Synthetic Guardian',phone:'9000000119'
  } }),200);
  const dueAt = new Date(Date.now()+86_400_000).toISOString();
  const queued = expect(await api(accountant,path+'/guardian-followup',{ method:'POST',version:original.version,
    body:{ plan_id:target,due_at:dueAt,verification_note:'Confirm the transaction with the guardian.' }
  }),200);
  assert.equal(queued.state,'waiting_for_guardian');
  assert.deepEqual(expect(await api(accountant,path),200).followup,
    { plan_id:target,due_at:dueAt,assigned_to_me:true });
  assert.ok(!expect(await api(accountant,'/payments?account_id='+bank.id),200).items.some(row => row.id===queuedId));
  const contact = expect(await api(accountant,path+'/guardian-followup/contact'),200);
  assert.equal(contact.contact.phone,'9000000119');
  expect(await api(finance,path+'/guardian-followup/contact'),403);
  const outcome = { outcome:'verified',last_four:'4100',contact_verified:true,verification_note:'Used the authorized synthetic call script.' };
  const decide = options => api(accountant,path+'/guardian-followup/outcome',{
    method:'POST',version:queued.version,body:{ ...outcome,...options }
  });
  expect(await decide({}),422,'REFERENCE_MISMATCH');
  expect(await decide({ contact_verified:false,last_four:'4101' }),422,'CONTACT_NOT_VERIFIED');
  const returned = expect(await decide({ last_four:'4101' }),200);
  assert.equal(returned.state,'in_queue');
  assert.ok(expect(await api(accountant,'/payments?account_id='+bank.id),200).items.some(row => row.id===queuedId));
  assert.equal(expect(await api(accountant,path),200).events.at(-1).evidence.guardian_outcome,'verified');
  const allocation = { allocations:[{ plan_id:target,amount_paise:2860000,instalment_number:1 }],
    verification_note:'Confirmed the last four source digits with the guardian.',confirm:true };
  const allocate = (key,body=allocation) => api(accountant,path+'/allocations',{
    method:'POST',key,version:returned.version,body
  });
  expect(await allocate(randomUUID(),{ ...allocation,allocations:[
    allocation.allocations[0],{ plan_id:candidates[1].plan_id,amount_paise:100,instalment_number:1 }
  ] }),422,'OVER_ALLOCATED');
  const allocationKey = randomUUID();
  const posted = expect(await allocate(allocationKey),201);
  assert.equal(expect(await allocate(allocationKey),201).receipts[0].id,posted.receipts[0].id);
  const ledger = expect(await api(riya,'/fee-plans/'+target),200);
  assert.deepEqual([ledger.balance_paise,ledger.fee_income_paid_paise,ledger.deposit_paid_paise],[2860000,2760000,100000]);
  const reverse = { method:'POST',version:posted.payment.version,key:randomUUID(),body:{
    reason:'Returned credit requires independent review.',return_to_queue:true,confirm:true,approver_id:finance.id
  } };
  const pending = expect(await api(accountant,path+'/reversal',reverse),201);
  const decisionPath = '/approvals/'+pending.id+'/decision';
  expect(await api(accountant,decisionPath,{ method:'POST',version:pending.version,body:{ decision:'approve' } }),403,'SELF_APPROVAL');
  assert.equal(expect(await api(finance,decisionPath,{ method:'POST',version:pending.version,body:{ decision:'approve' } }),200).payment.state,'in_queue');
  const corrected = expect(await api(accountant,path),200);
  assert.ok(corrected.receipts[0].reversed);
  assert.deepEqual(corrected.events.slice(-2).map(row => row.to_state),['reversed','in_queue']);
  assert.equal(expect(await api(riya,'/fee-plans/'+target),200).balance_paise,5720000);

  const finish = expect(await api(accountant,path+'/not-a-fee',{ method:'POST',version:corrected.version,
    body:{ reason:'The corrected bank record shows unrelated income.',confirm:true } }),200);
  assert.equal(finish.state,'not_a_fee');
  const audit = expect(await api(auditor,path),200);
  assert.equal(audit.payer,undefined);
  assert.doesNotMatch(JSON.stringify(audit),/Riya Verma|UPI COLLEGE|4101|Synthetic Guardian|unrelated income/);
  const stored = await inTenant(malwa,db=>one(db,'SELECT source_secret FROM bank_payments WHERE id=$1',[queuedId]));
  assert.doesNotMatch(JSON.stringify(stored),/4101|Riya|UPI COLLEGE/);
  assert.ok(stored.source_secret.ciphertext);
});

test('a background credit can split into two ledgers, and verified legacy receipts leave provisional status',async () => {
  const accountant = await staff('accounts');
  const finance = await staff('finance');
  const bank = expect(await api(accountant,'/bank-accounts'),200).items.find(row => row.campus==='Main Campus');
  const origin = '/bank-statements?'+new URLSearchParams({ account_id:bank.id,opening:'0',closing:'57700',background:'true' });
  const upload = {
    method:'POST',type:'text/csv',key:randomUUID(),bytes:Buffer.from(
      'value_date,reference,payer,narration,credit,debit\n2026-12-10,SPLIT-'+randomUUID()+',Test payer,,57700,\n')
  };
  const imported = expect(await api(accountant,origin,upload),202);
  await worker({ batch:100 });
  assert.equal(expect(await api(accountant,'/bank-statements/'+imported.id),200).queued_count,1);
  const [line] = expect(await api(accountant,'/bank-statements/'+imported.id+'/lines'),200).items;
  const paymentPath = '/payments/'+line.payment_id;
  const bankPayment = expect(await api(accountant,paymentPath),200);
  const plans = await Promise.all(['RAHUL','KAVITA'].map(async person =>
    expect(await api(accountant,'/fee-plans?q=APP-DEMO-BANK-'+person),200).items[0]));
  const request = { method:'POST',version:bankPayment.version,key:randomUUID(),body:{
    allocations:plans.map(plan => ({ plan_id:plan.id,instalment_number:1,amount_paise:2860000 })),
    verification_note:'The bank proof identifies two verified beneficiaries.',confirm:true
  } };
  expect(await api(accountant,paymentPath+'/allocations',{ ...request,key:randomUUID(),body:{ ...request.body,
    allocations:[{ ...request.body.allocations[0],amount_paise:2860100 },request.body.allocations[1]]
  } }),422,'OVER_ALLOCATED');
  const decision = expect(await api(accountant,paymentPath+'/allocations',request),201);
  assert.equal(decision.receipts.length,1);
  const [receipt] = decision.receipts;
  assert.equal(expect(await api(accountant,paymentPath+'/allocations',request),201).receipts[0].id,receipt.id);
  assert.equal(receipt.amount_paise,5770000);
  assert.equal(receipt.unapplied_paise,50000);
  assert.equal(receipt.allocations.length,2);
  for (const plan of plans) {
    const ledger = expect(await api(accountant,'/fee-plans/'+plan.id),200);
    assert.deepEqual([ledger.balance_paise,ledger.unapplied_credit_paise,ledger.enrollment_state],[2860000,0,'enrollment_pending']);
  }
  await worker({ batch:100 });
  const receiptPath = '/fee-receipts/'+receipt.id;
  expect(await api(browser(),receiptPath+'/pdf'),401);
  const office = await api(accountant,receiptPath+'/pdf');
  assert.equal(office.headers.get('content-type'),'application/pdf');
  assert.match(office.headers.get('content-disposition'),new RegExp(receipt.receipt_no));
  assert.equal(expect(office,200).subarray(0,5).toString(),'%PDF-');

  const sessions = [];
  for (const [index,plan] of plans.entries()) {
    const child = ['rahul','kavita'][index];
    const guardian = 'guardian-'+child;
    await inTenant(malwa,async db => {
      const { password_hash } = await one(db,"SELECT password_hash FROM users WHERE email='accounts@malwa.example'");
      const { owner_id:studentId } = await one(db,'SELECT owner_id FROM applications WHERE id=$1',[plan.application_id]);
      await db.query('UPDATE users SET password_hash=$2 WHERE id=$1',[studentId,password_hash]);
      const { id:guardianId } = await one(db,`INSERT INTO users (organization_id,email,name,password_hash,status,created_by,updated_by)
        VALUES ($1,$2,'Synthetic guardian',$3,'active',$4,$4) RETURNING id`,
      [malwa.id,guardian+'@malwa.example',password_hash,malwa.system_actor_id]);
      await db.query(`INSERT INTO role_grants (organization_id,user_id,role,created_by,updated_by)
        VALUES ($1,$2,'student',$4,$4),($1,$3,'guardian',$4,$4) ON CONFLICT DO NOTHING`,
      [malwa.id,studentId,guardianId,malwa.system_actor_id]);
    });
    const studentClient = await staff(child+'-bank-demo');
    const guardianClient = await staff(guardian);
    expect(await api(guardianClient,receiptPath+'/pdf'),404);
    const sharing = '/fee-plans/'+plan.id+'/guardian-access/'+guardianClient.id;
    expect(await api(studentClient,sharing,{ method:'PUT',body:{ authorized:true } }),204);
    assert.deepEqual(expect(await api(guardianClient,'/fee-plans'),200).items.map(row => row.id),[plan.id]);
    for (const client of [studentClient,guardianClient]) {
      const scoped = expect(await api(client,receiptPath),200);
      assert.equal(scoped.receipt_no,receipt.receipt_no);
      assert.equal(scoped.issued_on,receipt.issued_on);
      assert.deepEqual(scoped.allocations,[{ instalment_number:1,amount_paise:2860000 }]);
      assert.equal(scoped.amount_paise,2860000);
      assert.equal(scoped.application_no,plan.application_no);
      assert.equal(scoped.unapplied_paise,0);
      const bytes = expect(await api(client,receiptPath+'/pdf'),200);
      assert.equal(bytes.subarray(0,5).toString(),'%PDF-');
      assert.ok(bytes.length<office.body.length);
    }
    expect(await api(studentClient,sharing,{ method:'PUT',body:{ authorized:false } }),204);
    expect(await api(guardianClient,receiptPath+'/pdf'),404);
    sessions.push(studentClient);
  }
  expect(await api(sessions[0],'/fee-plans/'+plans[1].id+'/receipts'),404);

  const beneficiary = { method:'POST',version:decision.payment.version,key:randomUUID(),body:{
    plan_id:plans[0].id,verification_note:'Confirmed the remainder owner with the payer.',confirm:true
  } };
  expect(await api(accountant,paymentPath+'/credit-beneficiary',beneficiary),201);
  expect(await api(accountant,paymentPath+'/credit-beneficiary',beneficiary),201);
  expect(await api(accountant,paymentPath+'/credit-beneficiary',{ ...beneficiary,key:randomUUID() }),409,'NO_UNAPPLIED_PAYMENT');
  assert.equal(expect(await api(accountant,'/fee-plans/'+plans[0].id),200).unapplied_credit_paise,50000);
  const pending = expect(await api(accountant,paymentPath+'/reversal',{ method:'POST',key:randomUUID(),version:decision.payment.version,
    body:{ reason:'Returned cheque was verified by Finance.',return_to_queue:false,confirm:true,approver_id:finance.id } }),201);
  const result = expect(await api(finance,'/approvals/'+pending.id+'/decision',{
    method:'POST',version:pending.version,body:{ decision:'approve' }
  }),200);
  assert.equal(result.payment.state,'reversed');
  for (const plan of plans) assert.equal(expect(await api(accountant,'/fee-plans/'+plan.id),200).balance_paise,5720000);
  assert.equal(expect(await api(accountant,'/fee-plans/'+plans[0].id),200).unapplied_credit_paise,0);
  assert.equal(expect(await api(accountant,receiptPath),200).receipt_no,receipt.receipt_no);

  const plan = plans[1];
  const path = '/fee-plans/'+plan.id;
  const legacy = await inTenant(malwa,db=>one(db,`INSERT INTO fee_records
    (organization_id,campus_id,department_id,application_id,receipt_no,amount_paise,created_by,updated_by)
    VALUES ($1,$2,$3,$4,$5,1000000,$6,$6) RETURNING id,receipt_no`,
  [malwa.id,main.campus_id,main.id,plan.application_id,'LEGACY-'+randomUUID(),finance.id]));
  const provisional = expect(await api(accountant,path),200);
  assert.equal(provisional.legacy_receipts,true);
  assert.equal(provisional.can_post,false);
  expect(await api(accountant,path+'/payments',{ method:'POST',key:randomUUID(),version:provisional.version,body:{
    amount_paise:1,method:'cash',received_on:'2026-12-10',reference:'MANUAL-'+randomUUID(),
    verification_note:'Verified with the physical cash log.',confirm:true
  } }),409,'LEGACY_RECEIPTS_PENDING');
  const reconcile = { method:'POST',version:provisional.version,body:{
    reason:'Verified the original receipt in the legacy accounting register.',confirm:true
  } };
  expect(await api(accountant,path+'/legacy-receipts/'+legacy.id+'/reconciliation',reconcile),403);
  expect(await api(finance,path+'/legacy-receipts/'+legacy.id+'/reconciliation',reconcile),200);
  expect(await api(finance,path+'/legacy-receipts/'+legacy.id+'/reconciliation',reconcile),200);
  const reconciled = expect(await api(accountant,path),200);
  assert.deepEqual([reconciled.legacy_receipts,reconciled.can_post,reconciled.balance_paise,reconciled.deposit_paid_paise],
    [false,true,4720000,0]);
  assert.equal(expect(await api(accountant,path+'/legacy-receipts'),200).items[0].receipt_no,legacy.receipt_no);
});

test('credit settles the first instalment once and the leftover follows the enrolled student',async () => {
  const accountant = await staff('accounts');
  const applicantClient = await applicant('9000000191');
  const [plan] = expect(await api(accountant,'/fee-plans?q=APP-DEMO-BANK-RIYA'),200).items;
  const path = '/fee-plans/'+plan.id;
  const ledger = async () => expect(await api(applicantClient,path),200);
  const eventCount = () => inTenant(malwa,db => one(db,`SELECT count(*)::int AS count FROM outbox
    WHERE object_id=$1 AND event_type='first_instalment_paid'`,[plan.application_id])).then(row => row.count);
  const initial = await eventCount();
  const post = async (instalment_number,amount_paise) => api(accountant,path+'/payments',{
    method:'POST',version:(await ledger()).version,key:randomUUID(),body:{
      amount_paise,instalment_number,method:'cash',received_on:'2026-12-10',reference:'CREDIT-'+randomUUID(),
      verification_note:'Verified synthetic payment for the credit flow.',confirm:true
    }
  });
  const later = expect(await post(2,1450000),201).receipt;
  assert.equal(later.credit_paise,20000);
  expect(await post(1,2850000),201);
  assert.equal(await eventCount(),initial);
  const data = { amount_paise:10000,instalment_number:1,verification_note:'Apply credit to first instalment.',confirm:true };
  const options = { method:'POST',version:(await ledger()).version,key:randomUUID(),body:data };
  const apply = path+'/credits/'+later.payment_id+'/applications';
  const paid = expect(await api(accountant,apply,options),201);
  assert.equal(paid.status,'enrollment_pending');
  assert.equal(await eventCount(),initial+1);
  await worker({ batch:100 });
  await worker({ batch:100 });
  const enrolled = await ledger();
  assert.equal(enrolled.status,'enrolled');
  assert.ok(enrolled.student_id);
  assert.equal(enrolled.unapplied_credit_paise,10000);
  assert.equal(expect(await api(accountant,apply,options),201).receipt.id,paid.receipt.id);
  assert.equal(await eventCount(),initial+1);
});

test('collection totals, two-person money corrections and stored accounting journals agree',async () => {
  await inTenant(malwa,db=>db.query('DELETE FROM request_limits'));
  const accountant = await staff('accounts');
  const finance = await staff('finance');
  const registrar = await staff('registrar');
  const eastAccounts = await staff('accounts-east');
  const [plan] = expect(await api(accountant,'/fee-plans?q=APP-DEMO-BANK-RAHUL'),200).items;
  const ledgerPath = '/fee-plans/'+plan.id;
  const initial = expect(await api(accountant,ledgerPath),200);
  const totalsPath = '/reports/collection?campus_id='+main.campus_id;
  const totals = () => api(registrar,totalsPath).then(response => expect(response,200));
  const before = await totals();
  const paid = expect(await api(accountant,ledgerPath+'/payments',{ method:'POST',key:randomUUID(),version:initial.version,body:{
    amount_paise:1530000,instalment_number:2,method:'cash',received_on:'2026-12-10',reference:'FINANCE-'+randomUUID(),
    verification_note:'Counted cash against the synthetic collection register.',confirm:true
  } }),201).receipt;
  assert.equal(paid.credit_paise,100000);
  const requestPath = ledgerPath+'/adjustments';
  const request = (kind,fields) => api(accountant,requestPath,{ method:'POST',key:randomUUID(),body:{
    kind,...fields,approver_id:finance.id,reason:'Verified the original accounting documents.',confirm:true
  } }).then(response=>expect(response,201));
  const decide = (adjustment,body,client=finance,key=randomUUID()) => api(client,'/approvals/'+adjustment.id+'/decision',
    { method:'POST',version:adjustment.version,key,body });
  const waiver = await request('waiver',{ instalment_number:3,amount_paise:5000 });
  expect(await decide(waiver,{ decision:'approve' },accountant),403,'SELF_APPROVAL');
  assert.ok(expect(await api(finance,'/approvals?limit=100'),200).items.some(row=>row.id===waiver.id && row.kind==='payment_waiver'));
  const waiverKey = randomUUID();
  assert.equal(expect(await decide(waiver,{ decision:'approve' },finance,waiverKey),200).status,'executed');
  assert.equal(expect(await decide(waiver,{ decision:'approve' },finance,waiverKey),200).status,'executed');
  const rejected = await request('refund',{ payment_id:paid.payment_id,amount_paise:5000 });
  assert.equal(expect(await decide(rejected,{ decision:'reject',reason:'The initial paperwork was superseded.' }),200).status,'rejected');
  const refund = await request('refund',{ payment_id:paid.payment_id,amount_paise:125000 });
  const approved = expect(await decide(refund,{ decision:'approve' }),200);
  assert.equal(approved.status,'approved');
  assert.equal((await totals()).received_paise,String(BigInt(before.received_paise)+1530000n));
  const settlement = { method:'POST',version:approved.version,key:randomUUID(),
    body:{ reference:'REF-'+randomUUID(),confirm:true } };
  const path = '/payment-adjustments/'+refund.id+'/settlement';
  expect(await api(accountant,path,settlement),403,'SELF_APPROVAL');
  const settled = expect(await api(finance,path,settlement),200);
  assert.equal(settled.status,'executed');
  assert.deepEqual(expect(await api(finance,path,settlement),200),settled);
  const updated = expect(await api(accountant,ledgerPath),200);
  assert.equal(updated.unapplied_credit_paise,0);
  assert.equal(updated.instalments[1].balance_paise,25000);
  assert.equal(updated.instalments[2].waived_paise,5000);
  assert.equal((await totals()).received_paise,String(BigInt(before.received_paise)+1405000n));
  expect(await api(registrar,'/payment-adjustments'),403);
  assert.ok(expect(await api(finance,'/payment-adjustments/reversals'),200).items.some(row=>row.status==='executed'));
  expect(await api(registrar,'/payment-adjustments/reversals'),403);
  const allowedHistory = expect(await api(registrar,'/admin/audit?office=accounts&object='+waiver.id),200);
  assert.ok(allowedHistory.items.some(row=>row.action==='payment_adjustment.executed'));
  const selfDenial = await inTenant(malwa,db=>one(db,`SELECT id FROM audit_events WHERE actor_id=$1 AND object_id=$2
    AND action='access.denied' AND changes->>'code'='SELF_APPROVAL'`,[accountant.id,waiver.id]));
  assert.ok(selfDenial);

  const journalPath = '/accounting-journals';
  const journalOptions = { method:'POST',key:randomUUID(),body:{
    campus_id:main.campus_id,from:updated.today,to:updated.today,confirm:true
  } };
  expect(await api(eastAccounts,journalPath,journalOptions),404);
  expect(await api(registrar,journalPath,journalOptions),403);
  const journal = expect(await api(accountant,journalPath,journalOptions),201);
  assert.deepEqual(expect(await api(accountant,journalPath,journalOptions),201),journal);
  const download = journalPath+'/'+journal.id+'/csv';
  const first = await api(accountant,download);
  assert.match(expect(first,200),/^date,fee_head,net_amount_inr\r\n/);
  assert.match(first.body,/,(tuition|lab|exam|deposit),/);
  assert.equal(first.headers.get('x-journal-number'),journal.journal_number);
  assert.equal(expect(await api(finance,download),200),first.body);
  expect(await api(eastAccounts,download),404);
  assert.equal(expect(await api(accountant,journalPath),200).items[0].exported_at,journal.exported_at);
  const directory = await mkdtemp(join(tmpdir(),'campus-journal-'));
  try {
    const file = join(directory,journal.journal_number+'.csv');
    const ledger = join(directory,'receiving-ledger.sqlite');
    await writeFile(file,first.body);
    const receive = () => JSON.parse(execFileSync(process.execPath,
      ['scripts/accounting/import-journal.js','--journal',file,'--sandbox',ledger],{ encoding:'utf8' }));
    const imported = receive();
    const duplicate = receive();
    assert.equal(imported.status,'imported');
    assert.equal(duplicate.status,'duplicate');
    assert.equal(imported.journal,journal.journal_number);
    assert.deepEqual(imported.totals,duplicate.totals);
    assert.ok(imported.totals.some(row=>row.fee_head==='tuition'));
  } finally {
    await rm(directory,{ recursive:true,force:true });
  }
});

test('the Sanjay Verma bank line replays RCT-2026-1129 and hands Section B to the coordinator',async () => {
  const accountant = await staff('accounts');
  const admissions = await staff('admissions');
  const coordinator = await staff('timetable');
  const east = await staff('admissions-east');
  const caseMobile = '9000000192';
  const fixture = await transaction(owner,malwa.id,async db => {
    const original = await one(db,`SELECT a.*,p.terms,p.fee_structure_id,u.password_hash FROM applications a
      JOIN fee_plans p ON p.application_id=a.id JOIN users u ON u.id=a.owner_id WHERE a.application_no='APP-DEMO-BANK-RIYA'`);
    const user = await one(db,`INSERT INTO users (organization_id,email,name,password_hash,status,created_by,updated_by)
      VALUES ($1,'case-study@malwa.example','Riya Verma',$2,'active',$3,$3) RETURNING id`,
    [malwa.id,original.password_hash,malwa.system_actor_id]);
    await db.query(`INSERT INTO role_grants (organization_id,user_id,role,created_by,updated_by)
      VALUES ($1,$2,'applicant',$3,$3)`,[malwa.id,user.id,malwa.system_actor_id]);
    await db.query('INSERT INTO applicant_mobiles (organization_id,user_id,mobile_key) VALUES ($1,$2,$3)',
      [malwa.id,user.id,mobileKey(settings,malwa.id,caseMobile)]);
    const app = await one(db,`INSERT INTO applications
      (organization_id,campus_id,department_id,programme_id,intake_id,application_no,full_name,birth_date,owner_id,status,checklist,created_by,updated_by)
      VALUES ($1,$2,$3,$4,$5,'APP-2026-0187','Riya Verma','2008-03-14',$6,'offered',ARRAY['mark_sheet','photo','identity','transfer_certificate'],$7,$7) RETURNING id,version`,
    [malwa.id,main.campus_id,main.id,original.programme_id,original.intake_id,user.id,malwa.system_actor_id]);
    const section = await one(db,"SELECT id FROM sections WHERE intake_id=$1 AND name='Section B'",[original.intake_id]);
    const registrar = await one(db,"SELECT id FROM users WHERE email='registrar@malwa.example'");
    const offer = await one(db,`INSERT INTO admission_offers (organization_id,intake_id,application_id,section_id,reply_by,reason,decided_by)
      VALUES ($1,$2,$3,$4,clock_timestamp()+interval '1 day','Replay the synthetic December case study',$5) RETURNING reply_by`,
    [malwa.id,original.intake_id,app.id,section.id,registrar.id]);
    await db.query(`INSERT INTO seat_holds (organization_id,intake_id,application_id,section_id,expires_at) VALUES ($1,$2,$3,$4,$5)`,
      [malwa.id,original.intake_id,app.id,section.id,offer.reply_by]);
    const plan = await one(db,`INSERT INTO fee_plans (organization_id,application_id,fee_structure_id,terms)
      VALUES ($1,$2,$3,$4) RETURNING id`,[malwa.id,app.id,original.fee_structure_id,original.terms]);
    const contact = seal(settings,JSON.stringify({ name:'Sanjay Kumar Verma',phone:'9000000100' }),
      fieldAAD(malwa.id,app.id,'fee_guardian_contact'));
    await db.query('INSERT INTO fee_guardian_contacts (organization_id,application_id,authorized_by,contact_secret) VALUES ($1,$2,$3,$4)',
      [malwa.id,app.id,user.id,contact]);
    await db.query(`INSERT INTO fee_receipt_counters (organization_id,year,last_number) VALUES ($1,2026,1128)
      ON CONFLICT (organization_id,year) DO UPDATE SET last_number=1128 WHERE fee_receipt_counters.last_number<1128`,[malwa.id]);
    return { app,plan };
  });
  // Earlier finance cases may have enrolled another synthetic learner into the same demo intake.
  // Keep those enrollments and remove only a reserved synthetic seat before this focused case.
  await transaction(owner,malwa.id,async db=>{
    const row = await one(db,`SELECT s.id,count(e.student_id)::int AS count FROM sections s
      JOIN applications a ON a.intake_id=s.intake_id AND a.id=$1
      LEFT JOIN section_enrollments e ON e.section_id=s.id WHERE s.name='Section B' GROUP BY s.id`,[fixture.app.id]);
    const extra = row.count-33;
    if (extra>0) {
      const seats = (await db.query(`SELECT m.student_id FROM academic_group_members m
        JOIN academic_groups g ON g.id=m.group_id
        JOIN students s ON s.id=m.student_id WHERE m.section_id=$1 AND g.name='B2'
        AND s.student_no LIKE 'STU-SECTION-B-%' ORDER BY s.student_no DESC LIMIT $2`,[row.id,extra])).rows.map(r=>r.student_id);
      assert.equal(seats.length,extra);
      await db.query('DELETE FROM academic_group_members WHERE section_id=$1 AND student_id=ANY($2::uuid[])',[row.id,seats]);
      await db.query('DELETE FROM section_enrollments WHERE section_id=$1 AND student_id=ANY($2::uuid[]) AND application_id IS NULL',[row.id,seats]);
    }
  });
  const riya = await applicant(caseMobile);
  const accepted = expect(await api(riya,appPath(fixture.app.id)+'/accept',{
    method:'POST',version:fixture.app.version,body:{ confirm:true }
  }),200);
  assert.equal(accepted.offer.fee_plan.id,fixture.plan.id);
  const bank = expect(await api(accountant,'/bank-accounts'),200).items.find(row => row.campus==='Main Campus');
  const upload = expect(await api(accountant,'/bank-statements?'+new URLSearchParams({ account_id:bank.id,opening:'0',closing:'28600' }),{
    method:'POST',type:'text/csv',key:randomUUID(),
    bytes:Buffer.from('value_date,reference,payer,narration,credit,debit\n2026-12-10,634412098871,Sanjay K Verma,UPI-SANJAY K VERMA-COLLEGE FEE,28600,\n')
  }),201);
  assert.equal(upload.queued_count,1);
  const [line] = expect(await api(accountant,'/bank-statements/'+upload.id+'/lines'),200).items;
  const queue = expect(await api(accountant,'/payments?'+new URLSearchParams({
    account_id:bank.id,from:'2026-12-10',to:'2026-12-10',min_amount_paise:'2860000',max_amount_paise:'2860000',
    min_age_days:'0',min_score:'68'
  })),200);
  const payment = queue.items.find(row => row.id===line.payment_id);
  assert.equal(payment.score,68);
  assert.equal(queue.total_amount_paise,String(queue.count*2860000));
  const path = '/payments/'+payment.id;
  const matches = await api(accountant,path+'/candidates');
  assert.equal(expect(matches,200).items.find(row=>row.plan_id===fixture.plan.id).score,68);
  const options = { method:'POST',key:randomUUID(),version:payment.version,body:{
    allocations:[{ plan_id:fixture.plan.id,amount_paise:2860000,instalment_number:1 }],
    verification_note:'Verified the registered contact and the last four digits 8871.',confirm:true
  } };
  const posted = expect(await api(accountant,path+'/allocations',options),201);
  assert.equal(posted.receipts[0].receipt_no,'RCT-2026-1129');
  assert.equal(posted.receipts[0].issued_on,'2026-12-10');
  assert.equal(posted.receipts[0].amount_paise,2860000);
  assert.equal(posted.enrollments[0].status,'enrollment_pending');
  assert.deepEqual(expect(await api(accountant,path+'/allocations',options),201),posted);
  const pdf = await api(accountant,'/fee-receipts/'+posted.receipts[0].id+'/pdf');
  assert.equal(expect(pdf,200).subarray(0,5).toString(),'%PDF-');
  await worker({ batch:100 });
  await worker({ batch:100 });
  const { enrollments:[enrolled] } = expect(await api(accountant,path),200);
  assert.equal(enrolled.status,'enrolled');
  const recordPath = '/students/'+enrolled.student_id+'/admissions-record';
  assert.equal(expect(await api(admissions,recordPath),200).items[0].section,'Section B');
  expect(await api(east,recordPath),404);
  const handoffs = '/timetable/enrollment-handoffs';
  assert.ok(expect(await api(coordinator,handoffs+'?limit=100'),200).items.some(row=>row.id===fixture.app.id && row.section==='Section B'));
  const finding = { method:'POST',key:randomUUID(),body:{
    outcome:'conflict',finding:'Review the Section B laboratory capacity in the synthetic draft timetable.'
  } };
  expect(await api(accountant,handoffs+'/'+fixture.app.id+'/findings',finding),403);
  expect(await api(coordinator,handoffs+'/'+fixture.app.id+'/findings',finding),201);
  assert.equal(expect(await api(admissions,recordPath),200).items[0].timetable_outcome,'conflict');

  await pool.query('DELETE FROM campus.public_rate_limits');
  const department = await staff('department');
  const registrar = await staff('registrar');
  const query = scope => '?'+new URLSearchParams({ term_id:scope.term_id,department_id:scope.department_id });
  const workspaces = expect(await api(department,'/workload/workspaces'),200).items;
  const teaching = workspaces.find(w=>w.term==='DCA teaching term');
  const impossible = workspaces.find(w=>w.term==='DCA lab capacity practice');
  assert.ok(teaching && impossible);
  const term = query(teaching);
  const offers = expect(await api(department,'/workload'+term),200).offerings;
  const groups = offers.filter(o=>o.course==='Database Lab' && o.group);
  assert.deepEqual(groups.map(o=>o.students),[17,17]);
  const compact = expect(await api(department,'/workload'+term+'&include_candidates=false'),200);
  assert.deepEqual(compact.offerings.map(o=>o.id),offers.map(o=>o.id));
  assert.ok(compact.offerings.every(o=>!Object.hasOwn(o,'candidates')));
  const candidatesPath = '/workload/offerings/'+groups[0].id+'/candidates';
  assert.deepEqual(expect(await api(department,candidatesPath),200).items,groups[0].candidates);
  const leena = await staff('leena');
  const kulkarni = await staff('neha');
  const rao = await staff('arjun');
  expect(await api(leena,candidatesPath),403);
  const both = { method:'POST',body:{ offering_ids:groups.map(g=>g.id),teacher_id:kulkarni.id } };
  const invalid = await api(department,'/workload/assignments',both);
  expect(invalid,422,'LOAD_LIMIT');
  assert.deepEqual(invalid.body.error.fields,{ total_hours:20,limit_hours:18 });
  expect(await api(department,'/workload/assignments',{ method:'POST',body:{ offering_ids:[groups[0].id],teacher_id:leena.id } }),422,'NOT_QUALIFIED');
  const stable = api(riya,'/timetables/mine');
  assert.equal(expect(await stable,200).items[0].number,2);
  assert.ok(expect(await api(coordinator,'/timetables'+term),200).items.some(v=>v.status==='published' && v.number===2));

  const before = expect(await api(coordinator,'/timetables'+term),200).items.find(v=>v.number===3);
  const draft = expect(await api(coordinator,'/timetables/'+before.id),200);
  assert.deepEqual(draft.findings.map(f=>f.code),['ROOM_CAPACITY','TEACHER_CLASH']);
  assert.equal(draft.findings[0].students,34);
  assert.equal(draft.findings[0].capacity,30);
  const draftPath = '/timetables/'+draft.id;
  const check = expect(await api(coordinator,draftPath+'/check',{ method:'POST',body:{} }),200);
  assert.equal(check.hard_conflicts,2);
  const compared = expect(await api(coordinator,draftPath+'?compare_to='+draft.base_id),200);
  assert.deepEqual(compared.comparison,draft.comparison);
  const capacityFixture = expect(await api(coordinator,'/timetables'+query(impossible)),200).items[0];
  expect(await api(coordinator,draftPath+'?compare_to='+capacityFixture.id),404);
  const failed = await api(coordinator,'/timetables/'+capacityFixture.id+'/generate',{ method:'POST',version:capacityFixture.version,body:{ engine:'starter' } });
  expect(failed,422,'NOT_SOLVABLE');
  assert.equal(failed.body.error.fields.required_hours,34);
  assert.equal(failed.body.error.fields.available_hours,30);
  for (const [group,teacher,expected] of [[groups[0],kulkarni,18],[groups[1],rao,16]]) {
    const assigned = expect(await api(department,'/workload/assignments',{ method:'POST',
      body:{ offering_ids:[group.id],teacher_id:teacher.id } }),201);
    assert.equal(assigned.teacher.total_hours,expected);
  }
  const summary = expect(await api(registrar,'/workload/summary'+term),200);
  assert.equal(summary.min_hours,10);
  assert.equal(summary.max_hours,18);
  expect(await api(leena,'/workload'+term),403);
  assert.equal(expect(await api(leena,'/workload/mine'),200).workload.name,"Leena D'Souza");
  expect(await api(leena,'/workload/mine/requests',{ method:'POST',body:{ category:'data_error',reason:'Please verify my recorded teaching hours.' } }),201);
  const run = expect(await api(coordinator,'/timetables/'+draft.id+'/repairs',{ method:'POST',version:draft.version,
    body:{ conflict_ids:draft.findings.map(f=>f.id),allow_split_groups:true,max_changes:2,use_suggested_cells:true } }),202);
  await worker({ batch:100 });
  const handle = '/timetables/runs/'+run.id;
  const repaired = expect(await api(coordinator,handle),200);
  assert.equal(repaired.status,'complete');
  assert.equal(repaired.result.hard_conflicts,0);
  assert.equal(repaired.result.changed_meetings,2);
  await solveTimetableAdapter({ job:{ object_id:run.id,organization_id:malwa.id },run:task=>inTenant(malwa,task) });
  assert.equal((await inTenant(malwa,db=>one(db,'SELECT count(*)::int AS count FROM timetable_versions WHERE source_job=$1',[run.id]))).count,1);
  const ready = '/timetables/'+repaired.result.timetable_id;
  const checked = expect(await api(coordinator,ready),200);
  assert.equal(checked.meetings.length,64);
  assert.deepEqual(checked.comparison.teacher_loads.filter(t=>[kulkarni.id,rao.id].includes(t.teacher_id))
    .map(t=>[t.before_hours,t.after_hours,t.limit_hours]).sort(),[[14,16,18],[16,18,18]]);
  assert.deepEqual(checked.meetings.filter(m=>m.locked).map(m=>m.id).sort(),draft.meetings.filter(m=>m.locked).map(m=>m.id).sort());
  assert.ok(checked.meetings.some(m=>m.group==='B1' && m.weekday===2 && m.start_minute===840 && m.teacher_id===kulkarni.id));
  assert.ok(checked.meetings.some(m=>m.group==='B2' && m.weekday===3 && m.start_minute===600 && m.teacher_id===rao.id));
  const stale = await api(coordinator,ready+'/submit',{ method:'POST',version:checked.version+1,body:{} });
  expect(stale,409,'VERSION_CHANGED');
  assert.equal(stale.body.error.fields.cells.length,64);
  expect(await api(leena,ready+'/approve',{ method:'POST',version:checked.version+1,body:{} }),403);
  const submitted = expect(await api(coordinator,ready+'/submit',{ method:'POST',version:checked.version,body:{} }),200);
  assert.equal(submitted.hard_conflicts,0);
  assert.equal(submitted.comparison.changed,2);
  assert.equal(submitted.comparison.total,64);
  const reviewQueue = '/timetables/review-queue';
  assert.ok(expect(await api(registrar,reviewQueue),200).items.some(item=>item.id===submitted.id && item.status==='submitted'));
  expect(await api(kulkarni,reviewQueue),403);
  assert.equal(expect(await api(kulkarni,'/timetables/mine'),200).items[0].number,2);
  const approved = expect(await api(registrar,ready+'/approve',{ method:'POST',version:submitted.version,body:{} }),200);
  const publishedBefore = expect(await api(riya,'/timetables/mine'),200).items[0];
  assert.equal(publishedBefore.number,2);
  const pdfPath = '/timetables/mine/export?format=pdf&version_id='+publishedBefore.id;
  assert.equal(expect(await api(riya,pdfPath),200).subarray(0,5).toString(),'%PDF-');
  const visibleSection = publishedBefore.meetings[0].section_id;
  const otherSection = draft.meetings.find(m=>m.section_id!==visibleSection).section_id;
  assert.equal(expect(await api(riya,pdfPath+'&section_id='+visibleSection),200).subarray(0,5).toString(),'%PDF-');
  expect(await api(riya,pdfPath+'&section_id='+otherSection),404);
  assert.match(expect(await api(riya,pdfPath.replace('format=pdf','format=ics')),200),/BEGIN:VCALENDAR/);
  expect(await api(riya,pdfPath.replace(publishedBefore.id,repaired.result.timetable_id)),404);
  const published = expect(await api(registrar,ready+'/publish',{ method:'POST',version:approved.version,body:{} }),200);
  assert.equal(published.number,4);
  assert.ok(!expect(await api(registrar,reviewQueue),200).items.some(item=>item.id===published.id));
  expect(await api(riya,pdfPath),404);
  const current = expect(await api(riya,'/timetables/mine'),200).items[0];
  assert.equal(current.number,4);
  assert.deepEqual(current.groups,['B2']);
  assert.ok(current.meetings.some(m=>m.group==='B2'));
  assert.ok(!current.meetings.some(m=>m.group==='B1'));
  await worker({ batch:100 });
  const evidence = await inTenant(malwa,db=>one(db,`SELECT
    (SELECT count(*)::int FROM outbox WHERE event_type='timetable_published' AND object_id=$1
      AND payload->'affected_student_ids' ? $2::text) AS publish_events,
    (SELECT count(*)::int FROM timetable_notices WHERE timetable_id=$1 AND student_id=$2::uuid) AS notices`,
  [published.id,enrolled.student_id]));
  assert.deepEqual(evidence,{ publish_events:1,notices:1 });
  const student = await inTenant(malwa,db=>one(db,'SELECT student_no FROM students WHERE id=$1',[enrolled.student_id]));
  const guardian = await staff('guardian-sanjay');
  const denied = await staff('guardian-schedule-demo');
  for (const address of ['guardian-sanjay','guardian-schedule-demo']) {
    const body = { student_no:student.student_no,guardian_email:address+'@malwa.example',
      action:'verify',reason:'Synthetic in-person identity verification' };
    expect(await api(coordinator,'/notices/guardian-links',{ method:'PUT',body }),403);
    expect(await api(registrar,'/notices/guardian-links',{ method:'PUT',body }),200);
  }
  const sharing = expect(await api(riya,'/notices/sharing'),200);
  const link = sharing.items.find(row=>row.guardian==='Sanjay Kumar Verma');
  const share = (client,granted)=>api(client,'/notices/sharing/'+link.id,{ method:'PUT',
    body:{ granted,privacy_version:sharing.privacy_version } });
  expect(await share(denied,true),403);
  expect(await share(riya,true),200);
  const batch = expect(await api(coordinator,'/notices/schedule'),200).items.find(row=>row.kind==='publication');
  const body = { source_event_id:batch.id };
  expect(await api(guardian,'/notices/preview',{ method:'POST',body }),403);
  expect(await api(east,'/notices/preview',{ method:'POST',body }),403);
  const preview = expect(await api(coordinator,'/notices/preview',{ method:'POST',body }),200);
  assert.equal(preview.counts.eligible,1);
  assert.equal(preview.counts.consent_required,1);
  const dispatch = { method:'POST',body:{ ...body,preview_id:preview.id } };
  expect(await api(registrar,'/notices/send',dispatch),409,'PREVIEW_REQUIRED');
  for (const status of await Promise.all([api(coordinator,'/notices/send',dispatch),api(coordinator,'/notices/send',dispatch)])) {
    expect(status,202);
  }
  await worker({ batch:100 });
  const received = expect(await api(guardian,'/notices/guardian'),200).items;
  assert.equal(received.length,1);
  assert.equal(received[0].number,4);
  assert.ok(received[0].meetings.some(m=>m.group==='B2'));
  assert.ok(received[0].meetings.every(m=>m.section==='Section B' && m.group!=='B1'));
  assert.deepEqual(expect(await api(denied,'/notices/guardian'),200).items,[]);
  assert.equal(expect(await api(riya,'/notices/schedule/mine'),200).items[0].kind,'publication');
  assert.equal(expect(await api(rao,'/notices/schedule/mine'),200).items[0].kind,'publication');
  assert.deepEqual(expect(await api(leena,'/notices/schedule/mine'),200).items,[]);
  expect(await share(riya,false),200);
  assert.deepEqual(expect(await api(guardian,'/notices/guardian'),200).items,[]);
});

test('a two-document offer is accepted and settled once through signed sandbox gateway recovery',async () => {
  await inTenant(malwa,db=>db.query('DELETE FROM request_limits'));
  const accountant = await staff('accounts');
  const finance = await staff('finance');
  const officer = await staff('admissions');
  const registrar = await staff('registrar');
  const client = await applicant('9000000187');
  const other = await applicant('9000000188');
  const fixture = await inTenant(malwa,async db => {
    const intake = await one(db,`INSERT INTO intakes
      (organization_id,campus_id,department_id,programme_id,name,starts_on,opens_on,closes_on,public_open,checklist,created_by,updated_by)
      SELECT organization_id,campus_id,department_id,programme_id,'Two-document gateway fixture',starts_on+13,opens_on,closes_on,true,
        ARRAY['mark_sheet','photo'],$2,$2 FROM intakes WHERE id=$1 RETURNING *`,[mainIntake.id,officer.id]);
    const section = await one(db,`INSERT INTO sections
      (organization_id,campus_id,department_id,programme_id,intake_id,name,capacity,created_by,updated_by)
      VALUES ($1,$2,$3,$4,$5,'Section B',4,$6,$6) RETURNING id`,
    [malwa.id,intake.campus_id,intake.department_id,intake.programme_id,intake.id,officer.id]);
    const fee = await one(db,"SELECT id FROM rule_versions WHERE programme_id=$1 AND kind='fee' AND approved_at IS NOT NULL",[intake.programme_id]);
    return { intake,section,fee };
  });
  const draft = expect(await admissionsApp(client,{ intake_id:fixture.intake.id,birth_date:'2008-04-14',
    full_name:'Gateway Fixture Student',address:sampleAddress,result:81,category:'general' }),201);
  const run = (user,action,version,body={}) => api(user,appPath(draft.id)+'/'+action,{ method:'POST',version,body });
  expect(await run(client,'submit',draft.version),200);
  const opened = await refreshDraft(officer,draft.id);
  expect(await run(officer,'start-review',opened.version),200);
  assert.deepEqual(opened.checklist,['mark_sheet','photo']);
  for (const kind of opened.checklist) expect(await api(client,appPath(draft.id)+'/documents/'+kind,{
    method:'POST',type:'application/pdf',bytes:certificateBytes,key:randomUUID()
  }),202);
  await worker({ batch:100 });
  const prepared = await refreshDraft(officer,draft.id);
  for (const doc of prepared.documents) {
    expect(await api(officer,docPath(doc.id)+'/decision',{ method:'POST',version:doc.version,body:{
      decision:'verified',fields:doc.kind==='mark_sheet' ? { certificate_name:draft.full_name,result:81,passed:true } : {}
    } }),200);
  }
  const reviewed = await refreshDraft(officer,draft.id);
  const recommended = expect(await run(officer,'recommend',reviewed.version),200);
  const offer = expect(await run(registrar,'offer',recommended.version,{
    section_id:fixture.section.id,fee_structure_id:fixture.fee.id,scholarship_code:'TUITION10',
    reply_by:new Date(Date.now()+3600000).toISOString(),reason:'Approved for the two-document integration.'
  }),201);
  const plan = offer.offer.fee_plan;
  const ledger = '/fee-plans/'+plan.id;
  const start = (user,instalment=1,key=randomUUID()) => api(user,ledger+'/gateway-orders',{
    method:'POST',key,body:{ instalment_number:instalment }
  });
  expect(await start(client),409,'INSTALMENT_NOT_OPEN');
  const acceptance = expect(await run(client,'accept',offer.version,{ confirm:true }),200);
  assert.equal(acceptance.offer.fee_plan.id,plan.id);
  expect(await start(other),404);
  expect(await start(accountant),404);
  const key = randomUUID();
  const order = expect(await start(client,1,key),201);
  assert.equal(expect(await start(client,1,key),201).id,order.id);
  assert.equal(expect(await start(client),200).id,order.id);
  assert.equal(order.amount_paise,2860000);
  assert.equal(new URL(order.payment_link,base).searchParams.get('reference'),order.reference);

  const event = { event_id:'evt_'+randomUUID(),order_id:order.id,amount_paise:order.amount_paise,currency:'INR' };
  const deliver = async (payload,{ offset=0,invalid=false }={}) => {
    const raw = Buffer.from(JSON.stringify(payload));
    const timestamp = Math.floor(Date.now()/1000)+offset;
    const signature = invalid ? 'a'.repeat(64) : signSandboxEvent(settings.paymentSandbox.key,timestamp,raw);
    const response = await fetch(base+'/api/v1/integrations/payment-events',{ method:'POST',body:raw,headers:{
      'Content-Type':'application/json','X-Payment-Timestamp':String(timestamp),'X-Payment-Signature':signature
    } });
    return { status:response.status,body:await response.json() };
  };
  expect(await deliver(event,{ invalid:true }),401,'INVALID_PAYMENT_SIGNATURE');
  expect(await deliver(event,{ offset:-301 }),401,'STALE_PAYMENT_EVENT');
  expect(await deliver({ ...event,amount_paise:event.amount_paise+1 }),422,'PAYMENT_AMOUNT_MISMATCH');
  assert.equal(expect(await api(accountant,ledger),200).paid_paise,0);
  assert.equal(await inTenant(malwa,db=>one(db,'SELECT id FROM gateway_orders WHERE id=$1 AND job_id IS NOT NULL',[order.id])),undefined);
  await inTenant(malwa,db=>db.query('UPDATE sandbox_provider_orders SET amount_paise=amount_paise+100 WHERE order_id=$1',[order.id]));
  expect(await deliver(event),422,'PAYMENT_AMOUNT_MISMATCH');
  await inTenant(malwa,db=>db.query('UPDATE sandbox_provider_orders SET amount_paise=amount_paise-100 WHERE order_id=$1',[order.id]));
  assert.deepEqual(expect(await deliver(event),202),{ accepted:true,duplicate:false });
  assert.deepEqual(expect(await deliver(event),200),{ accepted:true,duplicate:true });
  await worker({ batch:100 });
  assert.equal(expect(await api(client,'/gateway-orders/'+order.id),200).status,'verifying');
  assert.equal(expect(await api(accountant,ledger),200).paid_paise,0);
  const job = await inTenant(malwa,async db => {
    const job = await one(db,'SELECT job_id FROM gateway_orders WHERE id=$1',[order.id]);
    await db.query("UPDATE sandbox_provider_orders SET status='captured',captured_at=clock_timestamp() WHERE order_id=$1",[order.id]);
    await db.query('UPDATE jobs SET available_at=clock_timestamp() WHERE id=$1',[job.job_id]);
    return job.job_id;
  });
  await worker({ batch:100 });
  const [receipt] = expect(await api(client,ledger+'/receipts'),200).items;
  assert.equal(receipt.amount_paise,2860000);
  assert.equal(expect(await api(finance,'/jobs/'+job),200).attempts,2);
  const paid = expect(await api(client,'/gateway-orders/'+order.id),200);
  assert.equal(paid.receipt_id,receipt.id);
  expect(await api(other,'/gateway-orders/'+order.id),404);
  await worker({ batch:100 });
  assert.equal(expect(await api(client,ledger),200).enrollment_state,'enrolled');
  expect(await deliver(event),200);
  await worker({ batch:100 });
  const handoff = await inTenant(malwa,db=>one(db,`SELECT s.name,h.status,
    (SELECT count(*)::int FROM outbox WHERE event_type='student_enrolled' AND object_id=$1) AS enrolled_events,
    (SELECT count(*)::int FROM fee_records WHERE application_id=$1) AS receipts
    FROM section_enrollments e JOIN sections s ON s.id=e.section_id JOIN seat_holds h ON h.application_id=e.application_id
    WHERE e.application_id=$1`,[draft.id]));
  assert.deepEqual(handoff,{ name:'Section B',status:'used',enrolled_events:1,receipts:1 });

  const requestRefund = amount => api(accountant,ledger+'/adjustments',{ method:'POST',key:randomUUID(),body:{
    kind:'refund',payment_id:receipt.payment_id,amount_paise:amount,approver_id:finance.id,
    reason:'Verified a synthetic return to the original payment route.',confirm:true
  } }).then(response => expect(response,201));
  const approve = (row,actor=finance,key=randomUUID()) => api(actor,'/approvals/'+row.id+'/decision',{
    method:'POST',version:row.version,key,body:{ decision:'approve' }
  });
  const refund = await requestRefund(2000);
  assert.equal(refund.status,'pending');
  expect(await approve(refund,accountant),403,'SELF_APPROVAL');
  const decisionKey = randomUUID();
  const approved = expect(await approve(refund,finance,decisionKey),200);
  assert.equal(approved.refund_route,'sandbox_original');
  assert.deepEqual(expect(await approve(refund,finance,decisionKey),200),approved);
  await worker({ batch:100 });
  assert.equal(expect(await api(finance,'/jobs/'+approved.refund_job.id),200).status,'succeeded');
  assert.equal(expect(await api(accountant,ledger),200).instalments[0].balance_paise,2000);
  const failed = expect(await approve(await requestRefund(3000)),200);
  await inTenant(malwa,db => db.query("UPDATE sandbox_provider_orders SET status='failed',captured_at=NULL WHERE order_id=$1",[order.id]));
  await worker({ batch:100 });
  assert.equal(expect(await api(finance,'/jobs/'+failed.refund_job.id),200).status,'failed');
  assert.equal(expect(await api(accountant,ledger),200).instalments[0].balance_paise,2000);
  const settlement = { method:'POST',version:failed.version,key:randomUUID(),body:{
    reference:'ALTERNATE-'+randomUUID(),route:'alternate',confirm:true
  } };
  const path = '/payment-adjustments/'+failed.id+'/settlement';
  expect(await api(finance,path,settlement),422,'REFUND_REVIEW_REASON_REQUIRED');
  settlement.body.reason = 'Provider declined the original refund. The approved alternate transfer cleared.';
  const alternate = expect(await api(finance,path,settlement),200);
  assert.deepEqual(expect(await api(finance,path,settlement),200),alternate);
  assert.equal(expect(await api(accountant,ledger),200).instalments[0].balance_paise,5000);

  const guardian = await staff('guardian-rahul');
  expect(await start(guardian,2),404);
  expect(await api(client,ledger+'/guardian-access/'+guardian.id,{ method:'PUT',body:{ authorized:true } }),204);
  const guardianOrder = expect(await start(guardian,2),201);
  const capture = '/gateway-orders/'+guardianOrder.id+'/simulated-capture';
  expect(await api(client,capture,{ method:'POST',body:{} }),404);
  const captured = expect(await api(guardian,capture,{ method:'POST',body:{} }),200);
  assert.equal(captured.status,'verifying');
  expect(await api(guardian,capture,{ method:'POST',body:{} }),200);
  await worker({ batch:100 });
  assert.equal(expect(await api(guardian,ledger),200).instalments[1].balance_paise,0);
  expect(await api(client,ledger+'/guardian-access/'+guardian.id,{ method:'PUT',body:{ authorized:false } }),204);
  expect(await api(guardian,'/gateway-orders/'+guardianOrder.id),404);

  const uncertain = expect(await start(client,3),201);
  const delayed = { ...event,event_id:'evt_'+randomUUID(),order_id:uncertain.id,amount_paise:uncertain.amount_paise };
  expect(await deliver(delayed),202);
  const uncertainJob = await inTenant(malwa,db=>one(db,'SELECT job_id FROM gateway_orders WHERE id=$1',[uncertain.id]));
  for (let attempt=1;attempt<=6;attempt++) {
    await inTenant(malwa,db=>db.query('UPDATE jobs SET available_at=clock_timestamp() WHERE id=$1',[uncertainJob.job_id]));
    await worker({ batch:100 });
    assert.equal(expect(await api(finance,'/jobs/'+uncertainJob.job_id),200).attempts,attempt);
  }
  const reviewedJob = expect(await api(finance,'/jobs/'+uncertainJob.job_id),200);
  assert.deepEqual([reviewedJob.status,reviewedJob.alert_status],['failed','open']);
  assert.ok(expect(await api(accountant,'/payment-gateway/review'),200).items.some(row=>row.id===uncertain.id));
  expect(await deliver(delayed),200);
  assert.equal(expect(await api(client,ledger),200).instalments[2].paid_paise,0);
});

test('legacy roster replay reconciles source counts, balances and capacity under the Accounts scope',async () => {
  const accounts = await staff('accounts');
  const east = await staff('accounts-east');
  const finance = await staff('finance');
  const header = 'student_no,student_name,section,section_capacity,opening_balance\n';
  const params = new URLSearchParams({ intake_id:mainIntake.id,format:'csv',as_of:'2026-12-31',rows:'2',balance:'1250.50' });
  const number = 'LEG-'+randomUUID();
  const content = header+number+'-1,Legacy Student One,Legacy Section Test,2,1200.25\n'+
    number+'-2,Legacy Student Two,Legacy Section Test,2,50.25\n';
  const importRoster = (user,text=content,query=params) => api(user,'/legacy-imports?'+query,{
    method:'POST',type:'text/csv',bytes:Buffer.from(text)
  });
  expect(await importRoster(east),404);
  expect(await importRoster(finance),403);
  const invalid = expect(await importRoster(accounts,content.replace('50.25','50.00')),201);
  assert.equal(invalid.status,'invalid');
  assert.match(invalid.errors[0].message,/source opening balance/);
  const queued = expect(await importRoster(accounts),202);
  assert.equal(queued.status,'queued');
  assert.equal(expect(await importRoster(accounts),200).id,queued.id);
  await worker({ batch:100 });
  const imported = expect(await api(accounts,'/legacy-imports/'+queued.id),200);
  assert.equal(imported.status,'imported');
  assert.ok(imported.imported_at);
  assert.deepEqual(imported.sections,[{ section:'Legacy Section Test',students:2,opening_paise:125050 }]);
  const roster = expect(await api(accounts,'/legacy-imports/'+queued.id+'/roster'),200).items;
  assert.deepEqual(roster.map(row=>[row.source_row,row.full_name,row.opening_paise]).sort(),
    [[2,'Legacy Student One',120025],[3,'Legacy Student Two',5025]]);
  expect(await api(east,'/legacy-imports/'+queued.id+'/roster'),404);
  assert.equal(expect(await importRoster(accounts),200).id,queued.id);
  const invalidAgain = expect(await importRoster(accounts,content.replaceAll(number,number+'-X')),202);
  await worker({ batch:100 });
  const exceeded = expect(await api(accounts,'/legacy-imports/'+invalidAgain.id),200);
  assert.equal(exceeded.status,'invalid');
  assert.match(exceeded.errors[0].message,/exceed this section capacity/);
  const excel = new URLSearchParams({ ...Object.fromEntries(params),format:'xlsx',rows:'1',balance:'1725.50' });
  const xlsx = await readFile(new URL('./fixtures/legacy-roster.xlsx',import.meta.url));
  const workbook = expect(await api(accounts,'/legacy-imports?'+excel,{
    method:'POST',type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',bytes:xlsx
  }),202);
  await worker({ batch:100 });
  const verified = expect(await api(accounts,'/legacy-imports/'+workbook.id),200);
  assert.equal(verified.status,'imported');
  assert.deepEqual(verified.sections,[{ section:'Legacy Workbook Section',students:1,opening_paise:172550 }]);
  const planning = expect(await api(accounts,'/reports/finance-planning?campus_id='+main.campus_id),200);
  assert.equal(planning.ages.length,3);
  assert.equal(planning.forecast.holdout.length,4);
  assert.ok(planning.forecast.mae_paise>=0 && planning.forecast.baseline_mae_paise>=0);
});


test('Campus Desk enforces buffered booking, concurrent requests, private photos and bounded reopen',async()=>{
  await pool.query('DELETE FROM campus.public_rate_limits');
  const desk = await staff('campus-desk');
  const requester = await staff('department');
  const foreign = await staff('admissions','riverdale');
  const campus = main.campus_id;
  const rooms = expect(await api(requester,'/campus-operations/'+campus+'/rooms'),200).items;
  const lab = rooms.find(r=>r.name==='Lab 2');
  const seminar = rooms.find(r=>r.name==='Seminar Room');
  const date = addDays(campusToday(),2);
  const booking = (start,end,purpose)=>({ method:'POST',body:{room_id:seminar.id,
    starts_at:date+'T'+start+':00+05:30',ends_at:date+'T'+end+':00+05:30',attendees:8,purpose } });
  const [a,b] = await Promise.all([api(desk,'/room-bookings',booking('14:00','15:00','Campus toolkit orientation')),
    api(requester,'/room-bookings',booking('14:00','15:00','Concurrent check for the same room'))]);
  assert.deepEqual([a.status,b.status].sort(),[201,409]);
  const collision=await api(requester,'/room-bookings',booking('15:00','16:00','Cleaning turnover coverage'));
  expect(collision,409,'ROOM_UNAVAILABLE');
  assert.equal(collision.body.error.fields.alternatives.length,2);
  assert.match(collision.body.error.fields.alternatives[0].starts_at,/T09:45:00/);
  const oversized=booking('16:00','17:00','Oversized attendee check');
  oversized.body.attendees=11;
  expect(await api(requester,'/room-bookings',oversized),422,'ROOM_FIT');
  expect(await api(foreign,'/room-bookings?campus_id='+campus),404);
  const report=expect(await api(requester,'/service-requests',{ method:'POST',body:{ room_id:lab.id,category:'electrical',
    description:'There was a spark from switch during the laboratory check.' } }),201);
  assert.equal(report.priority,'critical');
  assert.match(report.emergency_contact,/221/);
  const path='/service-requests/'+report.id;
  expect(await api(foreign,path),404);
  expect(await api(requester,path+'/photo',{ method:'POST',type:'image/png',bytes:Buffer.alloc(0) }),422,'INVALID_FILE');
  const photo=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XlqoAAAAASUVORK5CYII=','base64');
  expect(await api(requester,path+'/photo',{ method:'POST',type:'image/png',bytes:photo }),202);
  await worker({ batch:100 });
  assert.equal(expect(await api(desk,path),200).photo_status,'ready');
  const member=expect(await api(desk,path+'/actions',{ method:'POST',version:report.version,
    body:{ action:'assign',technician_id:desk.id } }),200);
  const solved=expect(await api(desk,path+'/actions',{ method:'POST',version:member.version,
    body:{ action:'resolved',reason:'Switch replaced and isolation check completed.' } }),200);
  await inTenant(malwa,db=>db.query("UPDATE service_requests SET resolved_at=clock_timestamp()-interval '2 days' WHERE id=$1",[report.id]));
  const reopened=expect(await api(requester,path+'/actions',{ method:'POST',version:solved.version,
    body:{ action:'reopened',reason:'The same fault came back on the second day.' } }),200);
  assert.equal(reopened.status,'reopened');
  assert.deepEqual(expect(await api(requester,path),200).history.map(e=>e.action),['received','photo_received','assign','resolved','reopened']);
});

test('a valid enrollment keeps its publication, assigns a group, and rechecks consent when delivering',async()=>{
  const actor = malwa.system_actor_id;
  const handle = 'timetable-newcomer-'+randomUUID().slice(0,6);
  const fixture = await inTenant(malwa,async db=>{
    const section = await one(db,`SELECT s.* FROM sections s WHERE s.campus_id=$1 AND s.department_id=$2 AND s.name='Section C'`,
      [main.campus_id,main.id]);
    const user = await one(db,`INSERT INTO users
      (organization_id,email,name,password_hash,status,created_by,updated_by)
      SELECT organization_id,$1,'Synthetic student',password_hash,'active',$2,$2 FROM users
      WHERE email='registrar@malwa.example' RETURNING id`,[handle+'@malwa.example',actor]);
    await db.query(`INSERT INTO role_grants (organization_id,user_id,role,created_by,updated_by)
      VALUES ($1,$2,'student',$3,$3)`,[malwa.id,user.id,actor]);
    const student = await one(db,`INSERT INTO students (organization_id,user_id,student_no,created_by,updated_by)
      VALUES ($1,$2,$3,$4,$4) RETURNING id,student_no`,[malwa.id,user.id,'TTC-'+randomUUID(),actor]);
    const application = await one(db,`INSERT INTO applications
      (organization_id,campus_id,department_id,programme_id,intake_id,owner_id,full_name,birth_date,status,checklist,created_by,updated_by)
      VALUES ($1,$2,$3,$4,$5,$6,'Synthetic student','2006-03-14','enrolled',ARRAY['mark_sheet'],$7,$7) RETURNING id`,
    [malwa.id,section.campus_id,section.department_id,section.programme_id,section.intake_id,user.id,actor]);
    await db.query(`INSERT INTO admission_offers (organization_id,intake_id,application_id,section_id,reply_by,reason,decided_by)
      VALUES ($1,$2,$3,$4,clock_timestamp()+interval '1 day','Synthetic valid schedule fixture',$5)`,
    [malwa.id,section.intake_id,application.id,section.id,actor]);
    await db.query(`INSERT INTO section_enrollments (organization_id,intake_id,section_id,student_id,application_id)
      VALUES ($1,$2,$3,$4,$5)`,[malwa.id,section.intake_id,section.id,student.id,application.id]);
    await db.query(`INSERT INTO student_campus_records
      (organization_id,student_id,campus_id,department_id,created_by,updated_by) VALUES ($1,$2,$3,$4,$5,$5)`,
    [malwa.id,student.id,section.campus_id,section.department_id,actor]);
    const event = await publish(db,{ organizationId:malwa.id,actorId:actor,requestId:randomUUID() },
      { ...section,office:'admissions' },'student_enrolled',application.id,'student_enrolled:'+application.id,{
        payload:{ section_id:section.id,student_id:student.id } });
    const before = await one(db,`SELECT v.id,v.number,(SELECT count(*)::int FROM timetable_versions WHERE term_id=v.term_id) AS versions
      FROM timetable_versions v JOIN academic_terms t ON t.id=v.term_id WHERE v.status='published' AND t.name='DCA teaching term'`);
    return { student,section,application,event,before };
  });
  await worker({ batch:100 });
  await worker({ batch:100 });
  const replay = { job:{ event_id:fixture.event.event_id,object_id:fixture.application.id },run:task=>inTenant(malwa,task) };
  await consumeEnrollment(replay);
  const newcomer = await staff(handle);
  const schedule=expect(await api(newcomer,'/timetables/mine'),200).items[0];
  assert.equal(schedule.id,fixture.before.id);
  assert.deepEqual(schedule.groups,['C1']);
  assert.ok(schedule.meetings.every(m=>m.section_id===fixture.section.id));
  const evidence = await inTenant(malwa,db=>one(db,`SELECT
    (SELECT count(*)::int FROM timetable_versions WHERE term_id=v.term_id) AS versions,
    (SELECT count(*)::int FROM timetable_notices WHERE timetable_id=v.id AND student_id=$2 AND source='enrollment') AS notices,
    (SELECT count(*)::int FROM outbox WHERE event_type='timetable_notice_ready' AND object_id=v.id
      AND payload->'affected_student_ids' @> to_jsonb(ARRAY[$2::text])) AS events
    FROM timetable_versions v WHERE v.id=$1`,[fixture.before.id,fixture.student.id]));
  assert.deepEqual(evidence,{ versions:fixture.before.versions,notices:1,events:1 });
  assert.deepEqual(expect(await api(newcomer,'/notices/schedule/mine'),200).items.map(row=>row.kind),['enrollment']);
  assert.deepEqual(expect(await api(await staff('leena'),'/notices/schedule/mine'),200).items,[]);
  const coordinator = await staff('timetable');
  const registrar = await staff('registrar');
  const guardian = await staff('guardian-schedule-demo');
  const batch = expect(await api(coordinator,'/notices/schedule'),200).items.find(row=>row.kind==='enrollment');
  const selection = { source_event_id:batch.id };
  const preview = ()=>api(coordinator,'/notices/preview',{ method:'POST',body:selection });
  assert.deepEqual(expect(await preview(),200).counts,{ unlinked:1 });
  expect(await api(registrar,'/notices/guardian-links',{ method:'PUT',
    body:{ student_no:fixture.student.student_no,guardian_email:'guardian-schedule-demo@malwa.example',action:'verify',
      reason:'Synthetic in-person identity verification' } }),200);
  const choices = expect(await api(newcomer,'/notices/sharing'),200);
  const share = granted=>api(newcomer,'/notices/sharing/'+choices.items[0].id,{ method:'PUT',
    body:{ granted,privacy_version:choices.privacy_version } });
  const refused = expect(await preview(),200);
  assert.deepEqual(refused.counts,{ consent_required:1 });
  const send = id=>api(coordinator,'/notices/send',{ method:'POST',body:{ ...selection,preview_id:id } });
  expect(await send(refused.id),422,'NO_ELIGIBLE_GUARDIANS');
  expect(await share(true),200);
  const allowed = expect(await preview(),200);
  assert.deepEqual(allowed.counts,{ eligible:1 });
  expect(await send(allowed.id),202);
  expect(await share(false),200);
  await worker({ batch:100 });
  assert.deepEqual(expect(await api(guardian,'/notices/guardian'),200).items,[]);
  const sent = expect(await api(coordinator,'/notices/schedule'),200).items.find(row=>row.id===batch.id);
  assert.deepEqual([sent.delivery_status,sent.delivered,sent.skipped],['succeeded',0,1]);

  const later = await inTenant(malwa,async db=>{
    const section = fixture.section;
    const room = await one(db,`SELECT id,capacity FROM rooms WHERE campus_id=$1 AND name='Room 103'`,[section.campus_id]);
    await db.query('UPDATE rooms SET capacity=13 WHERE id=$1',[room.id]);
    const student = await one(db,`INSERT INTO students (organization_id,student_no,created_by,updated_by)
      VALUES ($1,$2,$3,$3) RETURNING id`,[malwa.id,'TTC-'+randomUUID(),actor]);
    const application = await one(db,`INSERT INTO applications
      (organization_id,campus_id,department_id,programme_id,intake_id,full_name,status,checklist,created_by,updated_by)
      VALUES ($1,$2,$3,$4,$5,'Later synthetic student','enrolled',ARRAY['mark_sheet'],$6,$6) RETURNING id`,
    [malwa.id,section.campus_id,section.department_id,section.programme_id,section.intake_id,actor]);
    await db.query(`INSERT INTO admission_offers (organization_id,intake_id,application_id,section_id,reply_by,reason,decided_by)
      VALUES ($1,$2,$3,$4,clock_timestamp()+interval '1 day','Synthetic later enrollment fixture',$5)`,
    [malwa.id,section.intake_id,application.id,section.id,actor]);
    await db.query(`INSERT INTO section_enrollments (organization_id,intake_id,section_id,student_id,application_id)
      VALUES ($1,$2,$3,$4,$5)`,[malwa.id,section.intake_id,section.id,student.id,application.id]);
    await db.query(`INSERT INTO student_campus_records (organization_id,student_id,campus_id,department_id,created_by,updated_by)
      VALUES ($1,$2,$3,$4,$5,$5)`,[malwa.id,student.id,section.campus_id,section.department_id,actor]);
    const event = await publish(db,{ organizationId:malwa.id,actorId:actor,requestId:randomUUID() },
      { ...section,office:'admissions' },'student_enrolled',application.id,'student_enrolled:'+application.id,
      { payload:{ section_id:section.id,student_id:student.id } });
    return { room,student,event };
  });
  try {
    const job = { event_id:later.event.event_id };
    await Promise.all([0,1].map(()=>consumeEnrollment({ job,run:task=>inTenant(malwa,task) })));
    const live = expect(await api(newcomer,'/timetables/mine'),200).items[0];
    assert.equal(live.id,schedule.id);
    assert.ok(live.findings.length>0 && live.findings.every(f=>f.code==='ROOM_CAPACITY' &&
      f.students===14 && f.capacity===13));
    const result = await inTenant(malwa,db=>one(db,`SELECT
      (SELECT count(*)::int FROM timetable_versions WHERE base_id=$1 AND status='draft') AS drafts,
      (SELECT count(*)::int FROM timetable_notices WHERE timetable_id=$1 AND student_id=$2) AS notices`,
    [live.id,later.student.id]));
    assert.deepEqual(result,{ drafts:1,notices:0 });
  } finally {
    await inTenant(malwa,db=>db.query('UPDATE rooms SET capacity=$2 WHERE id=$1',[later.room.id,later.room.capacity]));
  }
});

test('timetable resource changes record findings against an immutable live schedule',async()=>{
  const admin = await staff('admin');
  const coordinator = await staff('timetable');
  const fixture = await inTenant(malwa,async db=>{
    const version = await one(db,`SELECT v.* FROM timetable_versions v JOIN academic_terms t ON t.id=v.term_id
      WHERE v.status='published' AND t.name='DCA teaching term'`);
    const room = await one(db,"SELECT id,capacity,version FROM rooms WHERE id=$1",
      [version.meetings.find(m=>m.id==='database-a').room_id]);
    const teacher = await one(db,"SELECT id,version FROM users WHERE email='neha@malwa.example'");
    return { version,room,teacher };
  });
  const { version,room,teacher } = fixture;
  const path = '/timetables/'+version.id;
  const data = { term_id:version.term_id,department_id:version.department_id };
  expect(await api(coordinator,'/timetables',{ method:'POST',body:{ ...data,candidate:[] } }),400,'INVALID_REQUEST');
  expect(await api(coordinator,'/masters/rooms/'+room.id,{ method:'PATCH',version:room.version,body:{ capacity:1 } }),403);
  const shrunk = expect(await api(admin,'/masters/rooms/'+room.id,{ method:'PATCH',version:room.version,body:{ capacity:1 } }),200);
  expect(await api(admin,'/masters/rooms/'+room.id,{ method:'PATCH',version:room.version,body:{ capacity:2 } }),409);
  const activeFindings = ()=>inTenant(malwa,db=>db.query(`SELECT finding FROM timetable_findings
    WHERE timetable_id=$1 AND resolved_at IS NULL`,[version.id]).then(result=>result.rows.map(r=>r.finding)));
  assert.ok((await activeFindings()).some(f=>f.code==='ROOM_CAPACITY' && f.meeting_ids.includes('database-a')));
  expect(await api(admin,'/masters/rooms/'+room.id,{ method:'PATCH',version:shrunk.version,body:{ capacity:room.capacity } }),200);
  assert.ok(!(await activeFindings()).some(f=>f.code==='ROOM_CAPACITY'));
  expect(await api(admin,'/admin/users/'+teacher.id,{ method:'PATCH',version:teacher.version,body:{ status:'disabled' } }),200);
  const live = expect(await api(coordinator,path),200);
  assert.equal(live.version,version.version);
  assert.equal(live.status,'published');
  assert.ok((await activeFindings()).some(f=>f.code==='TEACHER_INACTIVE' && f.meeting_ids.includes('database-a')));
  const substitutes = expect(await api(coordinator,path+'/meetings/database-a/options?kind=substitute'),200).items;
  assert.ok(substitutes.every(s=>s.teacher_id!==teacher.id && s.total_hours<=s.limit_hours));
});
