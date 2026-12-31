import { z } from 'zod';
import { audit } from './audit.js';
import { parse, uuid } from './errors.js';
import { requirePermissionScopes, scopeSQL } from './permissions.js';
import { csvText } from './records.js';

const filter = { campus_id:uuid.optional(), programme_id:uuid.optional() };
const report = 'admissions_report';
const purpose = z.enum(['Admissions operations','Management review','Compliance review']);

async function admissionsFunnel(db,scopes,filters) {
  const params = [scopes,filters.campus_id ?? null,filters.programme_id ?? null];
  const stageRows = await db.query(`SELECT a.campus_id,c.name AS campus,d.name AS department,p.name AS programme,
    i.name AS intake,i.id AS intake_id,a.status,count(*)::int AS applications FROM applications a
    JOIN campuses c ON c.id=a.campus_id JOIN departments d ON d.id=a.department_id
    JOIN programmes p ON p.id=a.programme_id JOIN intakes i ON i.id=a.intake_id
    WHERE ${scopeSQL('a',1)} AND ($2::uuid IS NULL OR a.campus_id=$2) AND ($3::uuid IS NULL OR a.programme_id=$3)
      AND a.merged_into IS NULL
    GROUP BY a.campus_id,c.name,d.name,p.name,i.name,i.id,a.status ORDER BY c.name,d.name,p.name,i.name,a.status`,params);
  return stageRows.rows;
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
    const filters = parse(z.strictObject(filter),req.query);
    const items = await admissionsFunnel(db,scopes,filters);
    await audit(db,ctx,'report.admissions_read',report,null,{ changes:{ campus_id:filters.campus_id ?? null,count:items.length } });
    return { items };
  }));

  router.get('/reports/student-campuses',secure(async (db,ctx,req) => {
    const scopes = requirePermissionScopes(ctx,'reports.admissions.aggregate',report);
    const { campus_id } = parse(z.strictObject({ campus_id:uuid.optional() }),req.query);
    const result = await studentReport(db,scopes,campus_id);
    await audit(db,ctx,'report.student_campuses_read',report,null,{ changes:{ campus_id:campus_id ?? null,count:result.campuses.length } });
    return result;
  }));

  router.post('/exports/admissions-funnel',secure(async (db,ctx,req) => {
    const scopes = requirePermissionScopes(ctx,'admissions.export',report);
    const { purpose:why,...filters } = parse(z.strictObject({ ...filter,purpose }),req.body);
    const items = await admissionsFunnel(db,scopes,filters);
    const columns = ['campus','department','programme','intake','status','applications'];
    const csv = [columns.join(','),...items.map(row => columns.map(column => csvText(row[column])).join(','))].join('\r\n') + '\r\n';
    await audit(db,ctx,'report.admissions_exported',report,null,{ purpose:why,changes:{ campus_id:filters.campus_id ?? null,count:items.length } });
    return { http:200,body:csv,headers:{ 'Content-Type':'text/csv; charset=utf-8',
      'Content-Disposition':'attachment; filename="admissions-funnel.csv"' } };
  }));

  router.post('/exports/student-campuses',secure(async (db,ctx,req) => {
    const scopes = requirePermissionScopes(ctx,'reports.admissions.aggregate',report);
    const { campus_id,purpose:why } = parse(z.strictObject({ campus_id:uuid.optional(),purpose }),req.body);
    const { campuses,unique_students } = await studentReport(db,scopes,campus_id);
    const csv = ['campus,active_students',...campuses.map(row => [csvText(row.campus),row.active_students].join(',')),
      'Unique students,' + unique_students].join('\r\n') + '\r\n';
    await audit(db,ctx,'report.student_campuses_exported',report,null,{ purpose:why,changes:{ campus_id:campus_id ?? null,count:campuses.length } });
    return { http:200,body:csv,headers:{ 'Content-Type':'text/csv; charset=utf-8',
      'Content-Disposition':'attachment; filename="student-campuses.csv"' } };
  }));
}
