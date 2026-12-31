export const auditHistoryColumns = `e.id,e.actor_id,e.occurred_at,e.action,e.object_type,e.object_id,e.request_id,
  CASE WHEN e.changes='{}'::jsonb THEN '{}'::jsonb ELSE '{"redacted":true}'::jsonb END AS changes,
  CASE WHEN e.action IN ('record.exported','report.admissions_exported','report.student_campuses_exported','application.list_exported','audit.history_exported') AND e.purpose IN
    ('Admissions operations','Finance reconciliation','Management review','Compliance review')
    THEN e.purpose END AS purpose`;

export async function audit(db, ctx, action, objectType, objectId, { changes = {}, purpose = null } = {}) {
  await db.query(`INSERT INTO audit_events
    (organization_id,actor_id,action,object_type,object_id,request_id,changes,purpose)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
  [ctx.organizationId, ctx.actorId, action, objectType, objectId ?? null, ctx.requestId, changes, purpose]);
}
