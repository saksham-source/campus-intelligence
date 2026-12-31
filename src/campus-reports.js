import { z } from 'zod';
import { admissionsPurpose, csvDownload, parseFilters, stages } from './admissions-workspace.js';
import { audit } from './audit.js';
import { parse, Problem, uuid } from './errors.js';
import { permissionScopes, requirePermissionScopes, scopeSQL } from './permissions.js';
import { csvText } from './records.js';

const filter = { campus_id:uuid.optional(), programme_id:uuid.optional(),intake:uuid.optional() };
const report = 'admissions_report';
const purpose = admissionsPurpose;
const intakeFilters = z.strictObject(filter);

async function admissionsFunnel(db,scopes,filters) {
  const params = [scopes,filters.campus_id ?? null,filters.programme_id ?? null,filters.intake ?? null];
  const stageRows = await db.query(`SELECT a.campus_id,c.name AS campus,d.name AS department,p.name AS programme,
    i.name AS intake,i.id AS intake_id,a.status,a.stage,count(*)::int AS applications FROM applications a
    JOIN campuses c ON c.id=a.campus_id JOIN departments d ON d.id=a.department_id
    JOIN programmes p ON p.id=a.programme_id JOIN intakes i ON i.id=a.intake_id
    WHERE ${scopeSQL('a',1)} AND ($2::uuid IS NULL OR a.campus_id=$2) AND ($3::uuid IS NULL OR a.programme_id=$3)
      AND ($4::uuid IS NULL OR a.intake_id=$4) AND a.merged_into IS NULL
    GROUP BY a.campus_id,c.name,d.name,p.name,i.name,i.id,a.status,a.stage ORDER BY c.name,d.name,p.name,i.name,a.status`,params);
  return stageRows.rows;
}

async function stageDropOff(db,scopes,filters) {
  const rows = (await db.query(`SELECT e.stage,count(*)::int AS reached,
    count(*) FILTER (WHERE a.stage='closed' AND NOT EXISTS (
      SELECT FROM admissions_stage_events later WHERE later.application_id=e.application_id
        AND later.stage=(ARRAY['documents','review','offered','enrolled','none'])[array_position($5::text[],e.stage)]))::int AS closed_before_next,
    count(*) FILTER (WHERE a.stage=e.stage)::int AS currently_here
    FROM admissions_stage_events e JOIN applications a ON a.id=e.application_id
    WHERE ${scopeSQL('a',1)} AND ($2::uuid IS NULL OR a.campus_id=$2)
      AND ($3::uuid IS NULL OR a.programme_id=$3) AND ($4::uuid IS NULL OR a.intake_id=$4)
      AND a.merged_into IS NULL AND e.stage=ANY($5::text[]) GROUP BY e.stage`,
  [scopes,filters.campus_id ?? null,filters.programme_id ?? null,filters.intake ?? null,stages.slice(0,-1)])).rows;
  return stages.slice(0,-1).map(stage => {
    const row = rows.find(row => row.stage===stage) ?? { stage,reached:0,closed_before_next:0,currently_here:0 };
    return { ...row,drop_off_percent:row.reached ? Math.round(row.closed_before_next*1000/row.reached)/10 : null };
  });
}

export function overviewRoutes(router,secure) {
  router.get('/overview/pipeline',secure(async (db,ctx) => {
    const scope = requirePermissionScopes(ctx,'overview.read','overview');
    const items = (await db.query(`SELECT i.id AS intake_id,i.name AS intake,c.name AS campus,d.name AS department,p.name AS programme,
      count(a.id) FILTER (WHERE a.stage='new')::int AS new,
      count(a.id) FILTER (WHERE a.stage='documents')::int AS documents,
      count(a.id) FILTER (WHERE a.stage='review')::int AS review,
      count(a.id) FILTER (WHERE a.stage='offered')::int AS offered,
      count(a.id) FILTER (WHERE a.stage='enrolled')::int AS enrolled,
      count(a.id) FILTER (WHERE a.stage='closed')::int AS closed,
      (SELECT count(*)::int FROM enquiries e WHERE e.intake_id=i.id AND e.merged_into IS NULL) AS enquiries,
      greatest(i.updated_at,max(a.updated_at)) AS as_of
      FROM intakes i JOIN programmes p ON p.id=i.programme_id JOIN campuses c ON c.id=i.campus_id
      JOIN departments d ON d.id=i.department_id LEFT JOIN applications a ON a.intake_id=i.id AND a.merged_into IS NULL
      WHERE ${scopeSQL('i',1)}
      GROUP BY i.id,i.name,c.name,d.name,p.name,i.updated_at ORDER BY c.name,d.name,i.starts_on DESC,i.id LIMIT 101`,[scope])).rows;
    return { items:items.slice(0,100),truncated:items.length>100 };
  }));

  router.get('/overview/stalled',secure(async (db,ctx,req) => {
    requirePermissionScopes(ctx,'overview.read','overview');
    const admissions = permissionScopes(ctx,'admissions.read');
    const { waiting_days_gt=2 } = parseFilters(z.strictObject({
      waiting_days_gt:z.string().regex(/^\d{1,4}$/).transform(Number).optional()
    }),req.query);
    const items = (await db.query(`SELECT a.id,a.application_no AS title,'admissions' AS office,a.stage,
      u.name AS owner,a.stage_entered_at AS waiting_since,
      floor(extract(epoch FROM (statement_timestamp()-a.stage_entered_at))/86400)::int AS waiting_days
      FROM applications a LEFT JOIN users u ON u.id=a.assigned_to
      WHERE ${scopeSQL('a',1)} AND a.anonymized_at IS NULL AND a.stage IN ('new','documents','review','offered')
        AND a.stage_entered_at <= statement_timestamp()-($2::int+1)*interval '1 day'
      ORDER BY a.stage_entered_at,a.id LIMIT 100`,[admissions,waiting_days_gt])).rows;
    const next = { new:'Check draft progress',documents:'Review the checklist',review:'Record a registrar decision',
      offered:'Check offer reply or first instalment' };
    return { items:items.map(row => ({ ...row,next_action:next[row.stage] })) };
  }));
}

async function studentReport(db,scopes,campusId) {
  const rows = await db.query(`WITH scoped AS (
    SELECT r.campus_id,c.name AS campus,r.student_id FROM student_campus_records r JOIN campuses c ON c.id=r.campus_id
    WHERE ${scopeSQL('r',1)} AND ($2::uuid IS NULL OR r.campus_id=$2) AND r.left_on IS NULL
  ) SELECT campus_id,campus,count(DISTINCT student_id)::int AS active_students FROM scoped
    GROUP BY GROUPING SETS ((campus_id,campus),()) ORDER BY campus NULLS LAST,campus_id`,[scopes,campusId ?? null]);
  const total = rows.rows.at(-1);
  return { campuses:rows.rows.slice(0,-1), unique_students:total.active_students };
}

export function campusReportRoutes(router,secure) {
  router.get('/reports/admissions-funnel',secure(async (db,ctx,req) => {
    const scopes = requirePermissionScopes(ctx,'reports.admissions.aggregate',report);
    const filters = parseFilters(intakeFilters,req.query);
    const items = await admissionsFunnel(db,scopes,filters);
    await audit(db,ctx,'report.admissions_read',report,null,{ changes:{ campus_id:filters.campus_id ?? null,count:items.length } });
    return { items,drop_off:await stageDropOff(db,scopes,filters) };
  }));

  router.get('/reports/student-campuses',secure(async (db,ctx,req) => {
    const scopes = requirePermissionScopes(ctx,'reports.student_campuses',report);
    const { campus_id } = parse(z.strictObject({ campus_id:uuid.optional() }),req.query);
    const result = await studentReport(db,scopes,campus_id);
    await audit(db,ctx,'report.student_campuses_read',report,null,{ changes:{ campus_id:campus_id ?? null,count:result.campuses.length } });
    return result;
  }));

  router.post('/exports/admissions-funnel',secure(async (db,ctx,req) => {
    const scopes = requirePermissionScopes(ctx,'admissions.export',report);
    const { purpose:why,...filters } = parse(z.strictObject({ ...filter,purpose }),req.body);
    const items = await admissionsFunnel(db,scopes,filters);
    if (items.length>50000) throw new Problem(422,'EXPORT_LIMIT','Filter the export to at most 50,000 rows.');
    const columns = ['campus','department','programme','intake','stage','status','applications'];
    await audit(db,ctx,'report.admissions_exported',report,null,{ purpose:why,changes:{ campus_id:filters.campus_id ?? null,count:items.length } });
    return csvDownload('admissions-funnel.csv',columns,items);
  }));

  router.post('/exports/student-campuses',secure(async (db,ctx,req) => {
    const scopes = requirePermissionScopes(ctx,'reports.student_campuses',report);
    const { campus_id,purpose:why } = parse(z.strictObject({ campus_id:uuid.optional(),purpose }),req.body);
    const { campuses,unique_students } = await studentReport(db,scopes,campus_id);
    const csv = ['campus,active_students',...campuses.map(row => [csvText(row.campus),row.active_students].join(',')),
      'Unique students,' + unique_students].join('\r\n') + '\r\n';
    await audit(db,ctx,'report.student_campuses_exported',report,null,{ purpose:why,changes:{ campus_id:campus_id ?? null,count:campuses.length } });
    return { http:200,body:csv,headers:{ 'Content-Type':'text/csv; charset=utf-8',
      'Content-Disposition':'attachment; filename="student-campuses.csv"' } };
  }));
}
