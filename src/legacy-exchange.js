import express from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { lockAcademics } from './academic-load.js';
import { publicationsForSection, recheckRoster } from './timetable-records.js';
import { audit } from './audit.js';
import { getActiveGrants } from './auth.js';
import { statementMoney } from './bank-statement.js';
import { one } from './db.js';
import { missing, page, paginate, parse, Problem, uuid } from './errors.js';
import { AdapterFailure, publish } from './jobs.js';
import { legacyInputLimit, legacyRowLimit, parseLegacyRoster } from './legacy-spreadsheet.js';
import { allows, requirePermissionScopes, requireResourcePermission, scopeSQL } from './permissions.js';
import { fieldAAD, keyedDigest, seal, unseal } from './security.js';
import { scanBytes } from './storage.js';

const type = 'legacy_import';
const capability = 'legacy_exchange.import';
const request = z.strictObject({
  intake_id:uuid,format:z.enum(['csv','xlsx']),
  as_of:z.iso.date().refine(value => value>='0001-01-01'),
  rows:z.string().regex(/^[1-9]\d{0,3}$/).transform(Number).refine(value => value<=legacyRowLimit),
  balance:z.string().transform(value => statementMoney(value)).refine(value => value!==null)
});
const summary = `SELECT i.id,i.intake_id,i.as_of,i.expected_rows,i.expected_balance_paise,
  i.actual_rows,i.actual_balance_paise,i.errors,i.status,i.created_at,i.imported_at,i.job_id,
  p.name AS intake,c.name AS campus,p.campus_id,p.department_id,i.organization_id,
  j.status AS job_status,j.attempts,j.available_at,j.last_error
  FROM legacy_imports i JOIN intakes p ON p.id=i.intake_id JOIN campuses c ON c.id=p.campus_id
  LEFT JOIN jobs j ON j.id=i.job_id`;
const aad = (organization,id) => fieldAAD(organization,id,'legacy_roster');
const view = row => ({
  ...row,expected_balance_paise:Number(row.expected_balance_paise),
  actual_balance_paise:row.actual_balance_paise===null ? null : Number(row.actual_balance_paise)
});

export function legacyExchangeRoutes(router,secure,settings,scanner = bytes => scanBytes(settings,bytes)) {
  router.get('/legacy-imports/intakes',secure(async (db,ctx) => {
    const scopes = requirePermissionScopes(ctx,capability,type);
    const { rows } = await db.query(`SELECT i.id,i.name,c.name AS campus,p.name AS programme
      FROM intakes i JOIN campuses c ON c.id=i.campus_id JOIN programmes p ON p.id=i.programme_id
      WHERE ${scopeSQL('i',1)} ORDER BY c.name,i.starts_on DESC,i.name LIMIT 200`,[scopes]);
    return { items:rows };
  }));

  router.get('/legacy-imports',secure(async (db,ctx,req) => {
    const scopes = requirePermissionScopes(ctx,capability,type);
    const { limit=25,cursor } = parse(page,req.query);
    const { rows } = await db.query(summary+` WHERE ${scopeSQL('p',1)}
      AND ($2::uuid IS NULL OR (i.created_at,i.id)<(SELECT created_at,id FROM legacy_imports WHERE id=$2))
      ORDER BY i.created_at DESC,i.id DESC LIMIT $3`,[scopes,cursor ?? null,limit+1]);
    return paginate(rows.map(view),limit);
  }));

  router.get('/legacy-imports/:id',secure(async (db,ctx,req) => {
    const id = parse(uuid,req.params.id);
    const row = await one(db,summary+' WHERE i.id=$1',[id]);
    if (!row) throw missing(type,id);
    requireResourcePermission(ctx,capability,{ type,id,scope:row });
    const { rows } = await db.query(`SELECT s.name AS section,count(*)::int AS students,sum(b.opening_paise)::bigint AS opening_paise
      FROM legacy_opening_balances b JOIN section_enrollments e USING (organization_id,intake_id,student_id)
      JOIN sections s ON s.id=e.section_id WHERE b.import_id=$1 GROUP BY s.name ORDER BY s.name`,[id]);
    await audit(db,ctx,'legacy_import.read',type,id);
    return { ...view(row),sections:rows.map(section => ({ ...section,opening_paise:Number(section.opening_paise) })) };
  }));

  router.get('/legacy-imports/:id/roster',secure(async (db,ctx,req) => {
    const id = parse(uuid,req.params.id);
    const entry = await one(db,summary+' WHERE i.id=$1',[id]);
    if (!entry || entry.status!=='imported') throw missing(type,id);
    requireResourcePermission(ctx,capability,{ type,id,scope:entry });
    const { limit=25,cursor } = parse(page,req.query);
    const { rows } = await db.query(`SELECT s.id,s.student_no,s.identity_profile,section.name AS section,b.opening_paise,b.source_row
      FROM legacy_opening_balances b JOIN students s ON s.id=b.student_id
      JOIN section_enrollments e ON (e.organization_id,e.intake_id,e.student_id)=(b.organization_id,b.intake_id,b.student_id)
      JOIN sections section ON section.id=e.section_id WHERE b.import_id=$1 AND ($2::uuid IS NULL OR s.id>$2)
      ORDER BY s.id LIMIT $3`,[id,cursor ?? null,limit+1]);
    await audit(db,ctx,'legacy_import.roster_read',type,id,{ changes:{ count:Math.min(limit,rows.length) } });
    return paginate(rows.map(({ identity_profile,...row }) => ({
      ...row,opening_paise:Number(row.opening_paise),full_name:identity_profile?.kid
        ? JSON.parse(unseal(settings,identity_profile,fieldAAD(ctx.organizationId,row.id,'student_identity')).toString('utf8')).full_name
        : null
    })),limit);
  }));

  router.post('/legacy-imports',secure(async (db,ctx,req) => {
    const data = parse(request,req.query);
    const intake = await one(db,`SELECT i.*,(clock_timestamp() AT TIME ZONE o.timezone)::date AS today
      FROM intakes i JOIN organizations o ON o.id=i.organization_id WHERE i.id=$1`,[data.intake_id]);
    if (!intake) throw missing('intake',data.intake_id);
    requireResourcePermission(ctx,capability,{ type,id:intake.id,scope:intake });
    if (data.as_of>intake.today) throw new Problem(422,'FUTURE_OPENING_BALANCE','Choose an opening balance date on or before today.');
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new Problem(422,'FILE_REQUIRED','Select a roster file.');
    const fingerprint = keyedDigest(settings,'legacy-roster',Buffer.concat([Buffer.from(JSON.stringify(data)+'\n'),req.body]));
    const existing = await one(db,summary+' WHERE i.intake_id=$1 AND i.source_digest=$2',[intake.id,fingerprint]);
    if (existing) return view(existing);
    try { await scanner(req.body); }
    catch (error) {
      if (error instanceof AdapterFailure && error.code==='FILE_REJECTED') {
        throw new Problem(422,'FILE_REJECTED','Upload a safe roster file.');
      }
      throw new Problem(503,'SCANNER_UNAVAILABLE','File scanning is temporarily unavailable. Try this import again.');
    }
    const parsed = await parseLegacyRoster(req.body,data.format);
    if (parsed.count!==data.rows) parsed.errors.push({ row:null,message:'The source roster count does not match this file.' });
    if (parsed.balance!==data.balance) parsed.errors.push({ row:null,message:'The source opening balance does not match this file.' });
    const id = randomUUID();
    const staged = parsed.errors.length ? null : seal(settings,Buffer.from(JSON.stringify(parsed.rows)),aad(ctx.organizationId,id));
    const saved = await one(db,`INSERT INTO legacy_imports
      (id,organization_id,intake_id,campus_id,department_id,requested_by,source_digest,as_of,expected_rows,
        expected_balance_paise,actual_rows,actual_balance_paise,status,errors,staged_rows)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
      ON CONFLICT (organization_id,intake_id,source_digest) DO NOTHING RETURNING id`,
    [id,ctx.organizationId,intake.id,intake.campus_id,intake.department_id,ctx.actorId,fingerprint,data.as_of,data.rows,
      data.balance,parsed.count,parsed.balance,staged ? 'queued' : 'invalid',JSON.stringify(parsed.errors),staged]);
    if (!saved) return view(await one(db,summary+' WHERE i.intake_id=$1 AND i.source_digest=$2',[intake.id,fingerprint]));
    if (staged) {
      const { job_id } = await publish(db,ctx,{ ...intake,office:'accounts' },'legacy_exchange',id,'legacy.import:'+id,{ dispatch:true });
      await db.query('UPDATE legacy_imports SET job_id=$2 WHERE id=$1',[id,job_id]);
    }
    await audit(db,ctx,staged ? 'legacy_import.queued' : 'legacy_import.invalid',type,id,{ changes:{ rows:parsed.count } });
    return { http:staged ? 202 : 201,body:view(await one(db,summary+' WHERE i.id=$1',[id])) };
  },{ prepare:express.raw({ type:() => true,limit:legacyInputLimit,inflate:false }) }));
}

async function validateTarget(db,intake,rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.section)) groups.set(row.section,[]);
    groups.get(row.section).push(row);
  }
  // Existing holds use the section row lock. Lock in stable order before counting occupation.
  await db.query('SELECT id FROM sections WHERE intake_id=$1 AND name=ANY($2) ORDER BY id FOR UPDATE',[intake.intake_id,[...groups.keys()]]);
  const sections = new Map((await db.query(`SELECT s.id,s.name,s.capacity,
    ((SELECT count(*) FROM section_enrollments e WHERE e.section_id=s.id)+
     (SELECT count(*) FROM seat_holds h WHERE h.section_id=s.id AND h.status='active' AND h.expires_at>clock_timestamp()))::int AS used
    FROM sections s WHERE s.intake_id=$1 AND s.name=ANY($2)`,[intake.intake_id,[...groups.keys()]])).rows.map(row => [row.name,row]));
  const existing = new Set((await db.query('SELECT upper(student_no) AS student_no FROM students WHERE upper(student_no)=ANY($1)',
    [rows.map(row => row.student_no)])).rows.map(row => row.student_no));
  const errors = [];
  for (const row of rows) if (existing.has(row.student_no)) errors.push({ row:row.row,message:'This student number already exists.' });
  for (const [name,roster] of groups) {
    const previous = sections.get(name);
    const capacity = roster[0].capacity;
    if (roster.some(row => row.capacity!==capacity) || (previous && previous.capacity!==capacity)) {
      errors.push({ row:roster[0].row,message:'The section capacity differs between the source rows or the existing section.' });
    } else if ((previous?.used ?? 0)+roster.length>capacity) {
      errors.push({ row:roster[0].row,message:'The roster and current seat commitments exceed this section capacity.' });
    }
  }
  return { groups,sections,errors:errors.slice(0,100) };
}

export function legacyImportAdapter(settings) {
  return ({ job,run }) => run(async db => {
    await lockAcademics(db,job.organization_id);
    const intake = await one(db,`SELECT l.*,i.programme_id FROM legacy_imports l JOIN intakes i ON i.id=l.intake_id
      WHERE l.id=$1 FOR UPDATE OF l`,[job.object_id]);
    if (!intake || intake.job_id!==job.id) throw new AdapterFailure('MANUAL_REVIEW');
    if (intake.status!=='queued') return;
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('legacy-rosters:'||$1::text,0))",[intake.organization_id]);
    const original = await one(db,"SELECT id FROM users WHERE id=$1 AND status='active' FOR SHARE",[intake.requested_by]);
    const requester = { organizationId:intake.organization_id,actorId:intake.requested_by,
      grants:original ? await getActiveGrants(db,original.id) : [] };
    const ctx = { organizationId:intake.organization_id,actorId:job.updated_by,requestId:job.request_id };
    if (!allows(requester,capability,intake)) throw new AdapterFailure('MANUAL_REVIEW');
    const rows = JSON.parse(unseal(settings,intake.staged_rows,aad(ctx.organizationId,intake.id)).toString('utf8'));
    const { groups,sections,errors } = await validateTarget(db,intake,rows);
    if (errors.length) {
      await db.query("UPDATE legacy_imports SET status='invalid',errors=$2,staged_rows=NULL WHERE id=$1",[intake.id,JSON.stringify(errors)]);
      await audit(db,ctx,'legacy_import.invalid',type,intake.id,{ changes:{ invalid_rows:errors.length } });
      return;
    }
    for (const [name,roster] of groups) {
      if (sections.has(name)) continue;
      const section = await one(db,`INSERT INTO sections (organization_id,campus_id,department_id,programme_id,intake_id,name,capacity,
        created_by,updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) RETURNING id`,
      [ctx.organizationId,intake.campus_id,intake.department_id,intake.programme_id,intake.intake_id,name,roster[0].capacity,ctx.actorId]);
      sections.set(name,section);
    }
    const data = rows.map(row => {
      const id = randomUUID();
      return { ...row,id,section_id:sections.get(row.section).id,
        profile:seal(settings,Buffer.from(JSON.stringify({ full_name:row.name })),fieldAAD(ctx.organizationId,id,'student_identity')) };
    });
    const payload = JSON.stringify(data.map(({ row,id,student_no,section_id,profile,opening_paise }) =>
      ({ row,id,student_no,section_id,profile,opening_paise })));
    await db.query(`INSERT INTO students (organization_id,id,student_no,identity_profile,created_by,updated_by)
      SELECT $1,x.id,x.student_no,x.profile,$2,$2 FROM jsonb_to_recordset($3) x(id uuid,student_no text,profile jsonb)`,
    [ctx.organizationId,ctx.actorId,payload]);
    await db.query(`INSERT INTO student_campus_records (organization_id,student_id,campus_id,department_id,created_by,updated_by)
      SELECT $1,x.id,$2,$3,$4,$4 FROM jsonb_to_recordset($5) x(id uuid)`,
    [ctx.organizationId,intake.campus_id,intake.department_id,ctx.actorId,payload]);
    await db.query(`INSERT INTO section_enrollments (organization_id,intake_id,section_id,student_id)
      SELECT $1,$2,x.section_id,x.id FROM jsonb_to_recordset($3) x(id uuid,section_id uuid)`,[ctx.organizationId,intake.intake_id,payload]);
    await db.query(`INSERT INTO legacy_opening_balances (organization_id,intake_id,student_id,import_id,source_row,opening_paise)
      SELECT $1,$2,x.id,$3,x.row,x.opening_paise FROM jsonb_to_recordset($4) x(id uuid,row int,opening_paise bigint)`,
    [ctx.organizationId,intake.intake_id,intake.id,payload]);
    const verified = await one(db,`SELECT count(*)::int AS roster,coalesce(sum(opening_paise),0)::bigint AS balance
      FROM legacy_opening_balances WHERE import_id=$1`,[intake.id]);
    if (verified.roster!==intake.expected_rows || verified.balance!==intake.expected_balance_paise) throw new AdapterFailure('MANUAL_REVIEW');
    for (const name of groups.keys()) {
      const section = { ...intake,id:sections.get(name).id };
      for (const publication of await publicationsForSection(db,section)) await recheckRoster(db,section,publication);
    }
    await db.query("UPDATE legacy_imports SET status='imported',imported_at=clock_timestamp(),staged_rows=NULL WHERE id=$1",[intake.id]);
    await audit(db,ctx,'legacy_import.imported',type,intake.id,{ changes:{ rows:verified.roster,balance_paise:verified.balance } });
  });
}
