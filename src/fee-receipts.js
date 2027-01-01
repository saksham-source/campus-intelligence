import PDFDocument from 'pdfkit';
import { audit } from './audit.js';
import { one } from './db.js';
import { missing, parse, uuid } from './errors.js';
import { allows } from './permissions.js';

export async function guardianCanRead(db, ctx, plan, capability = 'fees.linked.read') {
  if (!ctx.grants.some(grant => grant.role==='guardian')) return false;
  const link = await one(db,`SELECT g.guardian_id FROM fee_guardian_access g
    JOIN section_enrollments e ON e.application_id=$2
    JOIN students s ON s.id=e.student_id AND s.user_id=g.authorized_by
    WHERE g.plan_id=$1 AND g.guardian_id=$3`,[plan.plan_id ?? plan.id,plan.application_id,ctx.actorId]);
  return Boolean(link && allows(ctx,capability,{
    ...plan,guardian_user_id:ctx.actorId,guardian_link_verified:true,guardian_link_active:true,topic_allowed:true
  }));
}

async function canReadPart(db,ctx,part) {
  return allows(ctx,'accounts.read',part) || allows(ctx,'applications.own.read',part)
    || allows(ctx,'fees.own.read',part) || await guardianCanRead(db,ctx,part);
}

export async function receiptDetails(db,ctx,id) {
  const receipt = await one(db,`SELECT f.id,f.receipt_no,f.payment_id,f.amount_paise,f.application_id,
    coalesce(f.issued_on,(f.created_at AT TIME ZONE o.timezone)::date) AS issued_on,o.name AS institution,
    f.organization_id,b.campus_id AS bank_campus_id,b.department_id AS bank_department_id
    FROM fee_records f JOIN organizations o ON o.id=f.organization_id
    LEFT JOIN bank_ledger_postings l ON l.fee_payment_id=f.payment_id
    LEFT JOIN bank_payments bp ON bp.id=l.bank_payment_id LEFT JOIN bank_accounts b ON b.id=bp.account_id
    WHERE f.id=$1 AND f.amount_paise>0`,[id]);
  if (!receipt) throw missing('fee_receipt',id);
  const { rows } = await db.query(`WITH plans AS (
    SELECT p.id AS payment_id,p.plan_id,p.application_id,p.amount_paise,p.method,p.received_on,p.verification_note,
      coalesce(c.amount_paise,0) AS credit_paise,r.reversed_at,r.reason AS reversal_reason,
      (SELECT jsonb_agg(jsonb_build_object('instalment_number',x.instalment_number,'amount_paise',x.amount_paise)
        ORDER BY x.instalment_number) FROM fee_allocations x WHERE x.payment_id=p.id) AS allocations
    FROM fee_receipt_payments f JOIN fee_payments p ON p.id=f.payment_id
    LEFT JOIN fee_reversals r ON r.payment_id=p.id
    LEFT JOIN fee_credits c ON c.payment_id=p.id AND c.verified_by IS NULL
    WHERE f.receipt_id=$1
    UNION ALL
    SELECT NULL,p.id,a.id,f.amount_paise,'legacy',NULL,NULL,coalesce(l.credit_paise,0),NULL,NULL,
      (SELECT jsonb_agg(jsonb_build_object('instalment_number',x.instalment_number,'amount_paise',x.amount_paise)
        ORDER BY x.instalment_number) FROM legacy_fee_allocations x WHERE x.receipt_id=f.id)
    FROM fee_records f JOIN applications a ON a.id=f.application_id
    LEFT JOIN fee_plans p ON p.application_id=a.id
    LEFT JOIN legacy_fee_reconciliations l ON l.receipt_id=f.id
    WHERE f.id=$1 AND f.payment_id IS NULL
  )
  SELECT p.*,a.organization_id,a.campus_id,a.department_id,a.application_no,a.owner_id,
    s.user_id AS student_user_id,a.status='enrolled' AND s.id IS NOT NULL AS enrollment_active
  FROM plans p JOIN applications a ON a.id=p.application_id
  LEFT JOIN section_enrollments e ON e.application_id=a.id LEFT JOIN students s ON s.id=e.student_id
  ORDER BY (p.payment_id=$2) DESC NULLS LAST,a.application_no,p.plan_id`,[id,receipt.payment_id]);
  const permitted = [];
  for (const part of rows) {
    if (await canReadPart(db,ctx,part)) permitted.push(part);
  }
  if (!permitted.length) throw missing('fee_receipt',id);
  const full = rows.every(part => allows(ctx,'accounts.read',part)) &&
    (!receipt.bank_campus_id || allows(ctx,'accounts.read',{
      organization_id:receipt.organization_id,campus_id:receipt.bank_campus_id,department_id:receipt.bank_department_id
    }));
  const [first] = permitted;
  const combined = permitted.length>1;
  const subtotal = permitted.reduce((sum,part) => sum+Number(part.amount_paise),0);
  return {
    id:receipt.id,receipt_no:receipt.receipt_no,issued_on:receipt.issued_on,institution:receipt.institution,
    payment_id:first.payment_id,plan_id:first.plan_id,application_no:combined ? null : first.application_no,
    method:first.method,received_on:first.received_on,reversed_at:first.reversed_at,
    amount_paise:full ? Number(receipt.amount_paise) : subtotal,
    unapplied_paise:full ? Number(receipt.amount_paise)-subtotal : 0,
    allocations:permitted.flatMap(part => (part.allocations ?? []).map(row => ({
      ...row,...(combined && { application_no:part.application_no })
    }))),
    credit_paise:permitted.reduce((sum,part) => sum+Number(part.credit_paise),0),
    verification_note:full ? first.verification_note : null,
    reversal_reason:full ? first.reversal_reason : undefined
  };
}

export function receiptPDF(receipt) {
  return new Promise((resolve,reject) => {
    const pdf = new PDFDocument({ size:'A4',margin:54,info:{ Title:receipt.receipt_no } });
    const chunks = [];
    pdf.on('data',chunk => chunks.push(chunk));
    pdf.once('error',reject);
    pdf.once('end',() => resolve(Buffer.concat(chunks)));
    const money = paise => 'INR '+(paise/100).toLocaleString('en-IN',{ minimumFractionDigits:2,maximumFractionDigits:2 });
    pdf.fillColor('#344352').fontSize(11).text(receipt.institution);
    pdf.moveDown(0.6).fillColor('#18242d').font('Helvetica-Bold').fontSize(24).text('Payment receipt');
    pdf.fontSize(14).text(receipt.receipt_no).moveDown();
    pdf.font('Helvetica').fontSize(11).text('Issued '+receipt.issued_on);
    if (receipt.received_on) pdf.text('Payment date '+receipt.received_on);
    if (receipt.application_no) pdf.text('Application '+receipt.application_no);
    if (receipt.reversed_at) pdf.fillColor('#852c26').text('Reversed').fillColor('#18242d');
    pdf.moveDown();
    for (const row of receipt.allocations) {
      const applicant = row.application_no ? row.application_no+'  |  ' : '';
      pdf.text(applicant+'Instalment '+row.instalment_number+'  ·  '+money(row.amount_paise));
    }
    if (receipt.credit_paise) pdf.text('Unapplied ledger credit  ·  '+money(receipt.credit_paise));
    if (receipt.unapplied_paise) pdf.text('Unapplied at issue  ·  '+money(receipt.unapplied_paise));
    pdf.moveDown().font('Helvetica-Bold').fontSize(14).text('Original receipt amount  '+money(receipt.amount_paise));
    pdf.end();
  });
}

export function receiptRoutes(router,secure) {
  const get = pdf => secure(async (db,ctx,req) => {
    const id = parse(uuid,req.params.id);
    const receipt = await receiptDetails(db,ctx,id);
    await audit(db,ctx,pdf ? 'fee_receipt.downloaded' : 'fee_receipt.read','fee_receipt',id);
    if (!pdf) return receipt;
    const filename = receipt.receipt_no.replace(/[^A-Za-z0-9_-]/g,'-').slice(0,100) || 'receipt';
    return { http:200,headers:{ 'Content-Type':'application/pdf','X-Content-Type-Options':'nosniff',
      'Content-Disposition':'attachment; filename="'+filename+'.pdf"' },body:await receiptPDF(receipt) };
  });
  router.get('/fee-receipts/:id',get(false));
  router.get('/fee-receipts/:id/pdf',get(true));
}
