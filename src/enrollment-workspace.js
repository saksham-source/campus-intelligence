import { z } from 'zod';
import { audit } from './audit.js';
import { one } from './db.js';
import { missing, page, paginate, parse, reason, uuid } from './errors.js';
import { idempotent } from './idempotency.js';
import { requirePermissionScopes, requireResourcePermission, scopeSQL } from './permissions.js';

const timetable = 'enrollment_timetable';
const enrollment = `FROM section_enrollments e JOIN applications a ON a.id=e.application_id
  JOIN students s ON s.id=e.student_id JOIN sections section ON section.id=e.section_id JOIN intakes i ON i.id=e.intake_id
  JOIN campuses c ON c.id=a.campus_id`;
const summary = `a.id AS application_id,a.application_no,a.full_name,s.id AS student_id,s.student_no,
  section.id AS section_id,section.name AS section,i.name AS intake,c.name AS campus`;
const finding = `LEFT JOIN LATERAL (
  SELECT outcome,finding,recorded_at FROM enrollment_timetable_findings t WHERE t.application_id=a.id
  ORDER BY t.recorded_at DESC,t.id DESC LIMIT 1
) f ON true`;

export function enrollmentWorkspaceRoutes(router,secure,settings) {
  router.get('/students/:id/admissions-record',secure(async (db,ctx,req) => {
    const id = parse(uuid,req.params.id);
    const scopes = requirePermissionScopes(ctx,'admissions.read','student');
    const { rows } = await db.query(`SELECT ${summary},f.outcome AS timetable_outcome,f.finding,f.recorded_at ${enrollment}
      ${finding} WHERE s.id=$2 AND ${scopeSQL('a',1)} ORDER BY i.name,a.application_no LIMIT 100`,[scopes,id]);
    if (!rows.length) throw missing('student',id);
    await audit(db,ctx,'student.admissions_record_read','student',id);
    return { items:rows };
  }));

  router.get('/timetable/enrollment-handoffs',secure(async (db,ctx,req) => {
    const scopes = requirePermissionScopes(ctx,'timetable.draft',timetable);
    const { limit=25,cursor } = parse(page,req.query);
    const { rows } = await db.query(`SELECT ${summary},a.id,f.outcome,f.finding,f.recorded_at ${enrollment}
      ${finding} WHERE ${scopeSQL('a',1)} AND ($2::uuid IS NULL OR a.id>$2) ORDER BY a.id LIMIT $3`,
    [scopes,cursor ?? null,limit+1]);
    return paginate(rows,limit);
  }));

  router.post('/timetable/enrollment-handoffs/:id/findings',secure(async (db,ctx,req) => {
    const id = parse(uuid,req.params.id);
    const data = parse(z.strictObject({ outcome:z.enum(['clear','conflict']),finding:reason }),req.body);
    const scope = await one(db,`SELECT a.organization_id,a.campus_id,a.department_id ${enrollment} WHERE a.id=$1`,[id]);
    if (!scope) throw missing(timetable,id);
    requireResourcePermission(ctx,'timetable.draft',{ type:timetable,id,scope });
    return idempotent(db,ctx,req,settings,'timetable.finding:'+id,data,async () => {
      const row = await one(db,`INSERT INTO enrollment_timetable_findings (organization_id,application_id,outcome,finding,recorded_by)
        VALUES ($1,$2,$3,$4,$5) RETURNING id,outcome,finding,recorded_at`,[ctx.organizationId,id,data.outcome,data.finding,ctx.actorId]);
      await audit(db,ctx,'timetable.enrollment_finding_recorded',timetable,id,{ changes:{ outcome:data.outcome } });
      return { http:201,body:row };
    });
  }));
}
