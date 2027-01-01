import { one } from './db.js';
import { guardianCanRead } from './fee-receipts.js';
import { allows } from './permissions.js';

export async function isSandboxTenant(db, settings) {
  return Boolean(settings.paymentSandbox && await one(db,
    "SELECT o.id FROM organizations o JOIN tenant_directory t ON t.id=o.id WHERE t.slug=$1 AND o.status='active'",[settings.paymentSandbox.slug]));
}

export async function canStartGateway(db,ctx,plan,settings) {
  if (!ctx.grants.some(grant => ['applicant','student','guardian'].includes(grant.role)) || !await isSandboxTenant(db,settings)) return false;
  return allows(ctx,'gateway.applicant.start',plan) || allows(ctx,'gateway.own.start',plan) ||
    await guardianCanRead(db,ctx,plan,'gateway.linked.start');
}
