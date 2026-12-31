export async function audit(db, ctx, action, objectType, objectId, { changes = {}, purpose = null } = {}) {
  await db.query(`INSERT INTO audit_events
    (organization_id,actor_id,action,object_type,object_id,request_id,changes,purpose)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
  [ctx.organizationId, ctx.actorId, action, objectType, objectId ?? null, ctx.requestId, changes, purpose]);
}
