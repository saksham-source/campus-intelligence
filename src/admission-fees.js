import { z } from 'zod';
import { label, Problem } from './errors.js';
import { one } from './db.js';

const datesAscending = rows => rows.every((row,index) => index === 0 || rows[index-1].due_on < row.due_on);
const distinctCodes = rows => new Set(rows.map(row => row.code)).size === rows.length;
export const feeTerms = z.strictObject({
  currency:z.literal('INR'),
  lines:z.array(z.strictObject({
    label, amount_paise:z.number().int().min(0).max(1000000000),
    head:z.enum(['tuition','lab','exam','deposit','other']).optional()
  })).min(1).max(30),
  scholarships:z.array(z.strictObject({
    code:z.string().regex(/^[A-Z0-9_-]{1,30}$/),
    tuition_percent:z.number().int().min(1).max(100)
  })).max(30).refine(distinctCodes).optional(),
  instalments:z.array(z.strictObject({ percent:z.number().int().min(1).max(100),due_on:z.iso.date() })).min(1).max(12)
    .refine(rows => datesAscending(rows) && rows.reduce((sum,row) => sum+row.percent,0) === 100).optional()
}).refine(data => !data.scholarships?.length || data.lines.some(line => line.head === 'tuition' && line.amount_paise > 0));

export function quoteFeePlan(terms, scholarshipCode, replyDate) {
  const structure = feeTerms.safeParse(terms);
  if (!structure.success) throw new Problem(422,'FEE_TERMS_INVALID','Choose an approved fee structure with valid terms.');
  const { currency,lines,scholarships,instalments } = structure.data;
  const selected = scholarships?.find(row => row.code === scholarshipCode);
  if (scholarshipCode && !selected) throw new Problem(422,'SCHOLARSHIP_NOT_APPROVED','Choose a scholarship from the approved fee structure.');
  const total = lines.reduce((sum,line) => sum+line.amount_paise,0);
  const tuition = lines.reduce((sum,line) => sum+(line.head === 'tuition' ? line.amount_paise : 0),0);
  const deposit = lines.reduce((sum,line) => sum+(line.head === 'deposit' ? line.amount_paise : 0),0);
  const reduction = selected ? Math.round(tuition*selected.tuition_percent/100) : 0;
  const payable = total-reduction;
  let remaining = payable;
  const schedule = instalments ?? [{ percent:100,due_on:replyDate }];
  const demands = schedule.map(({ percent,due_on },index) => {
    const amount = index === schedule.length-1 ? remaining : Math.min(remaining,100*Math.round(payable*percent/10000));
    remaining -= amount;
    return { number:index+1,percent,due_on,amount_paise:amount };
  });
  if (demands[0].amount_paise <= 0) throw new Problem(422,'FEE_TERMS_INVALID','The first instalment must have a positive amount.');
  return { currency,lines,total_paise:total,deposit_paise:deposit,payable_paise:payable,
    scholarship:selected ? { ...selected,amount_paise:reduction } : null,instalments:demands };
}

// The application is locked by the caller. The unique application key also covers Finance retries.
export async function ensureFeePlan(db, ctx, applicationId, structureId, terms) {
  await db.query(`INSERT INTO fee_plans (organization_id,application_id,fee_structure_id,terms)
    VALUES ($1,$2,$3,$4) ON CONFLICT (organization_id,application_id) DO NOTHING`,[ctx.organizationId,applicationId,structureId,terms]);
  return one(db,`SELECT id,fee_structure_id,terms,collectible_at,closed_at FROM fee_plans WHERE application_id=$1`,[applicationId]);
}
