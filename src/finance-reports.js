import { z } from 'zod';
import { audit } from './audit.js';
import { one } from './db.js';
import { missing, page, paginate, parse, Problem, uuid } from './errors.js';
import { idempotent } from './idempotency.js';
import { requirePermissionScopes, requireResourcePermission, scopeSQL } from './permissions.js';

const exportType = 'accounting_journal';
const exportCapability = 'accounting_journal.export';
const date = z.iso.date().refine(value => value>='0001-01-01');
const scopeFilter = z.strictObject({ campus_id:uuid.optional(),department_id:uuid.optional() });
const exportRequest = z.strictObject({
  campus_id:uuid,department_id:uuid.optional(),from:date,to:date,confirm:z.literal(true)
});
const exportFields = `id,'JRN-'||lpad(journal_number::text,greatest(6,length(journal_number::text)),'0') AS journal_number,
  campus_id,department_id,from_date,to_date,exported_at`;

function rupees(value) {
  const amount = BigInt(value);
  const digits = (amount<0n ? -amount : amount).toString().padStart(3,'0');
  return (amount<0n ? '-' : '')+digits.slice(0,-2)+'.'+digits.slice(-2);
}

const bankRemainder = `SELECT a.campus_id,a.department_id,a.organization_id,b.state,f.issued_on AS day,
    (r.reversed_at AT TIME ZONE o.timezone)::date AS reversed_on,f.amount_paise-s.parts AS amount
  FROM fee_records f JOIN bank_ledger_postings l ON l.fee_payment_id=f.payment_id
  JOIN bank_payments b ON b.id=l.bank_payment_id JOIN bank_accounts a ON a.id=b.account_id
  JOIN organizations o ON o.id=a.organization_id LEFT JOIN fee_reversals r ON r.payment_id=f.payment_id
  CROSS JOIN LATERAL (SELECT sum(p.amount_paise) AS parts FROM fee_receipt_payments x
    JOIN fee_payments p ON p.id=x.payment_id WHERE x.receipt_id=f.id) s
  WHERE f.amount_paise>s.parts`;

const movementSQL = `
  WITH plans AS MATERIALIZED (
    SELECT p.id,p.application_id,p.terms,o.timezone FROM fee_plans p JOIN applications a ON a.id=p.application_id
    JOIN organizations o ON o.id=p.organization_id
    WHERE a.campus_id=$1 AND ($2::uuid IS NULL OR a.department_id=$2)
  ), receipts AS MATERIALIZED (
    SELECT p.id,p.plan_id,p.amount_paise,p.method,plan.timezone,f.issued_on AS day,
      (r.reversed_at AT TIME ZONE plan.timezone)::date AS reversed_on
    FROM plans plan JOIN fee_payments p ON p.plan_id=plan.id JOIN fee_receipt_payments l ON l.payment_id=p.id
    JOIN fee_records f ON f.id=l.receipt_id LEFT JOIN fee_reversals r ON r.payment_id=p.id
  ), postings AS (
    SELECT r.plan_id,a.instalment_number,a.amount_paise,r.day,r.reversed_on
    FROM receipts r JOIN fee_allocations a ON a.payment_id=r.id
    UNION ALL
    SELECT r.plan_id,NULL,r.amount_paise-coalesce((SELECT sum(a.amount_paise) FROM fee_allocations a WHERE a.payment_id=r.id),0),
      r.day,r.reversed_on FROM receipts r WHERE r.method<>'credit'
    UNION ALL
    SELECT r.plan_id,NULL,-r.amount_paise,r.day,r.reversed_on FROM receipts r WHERE r.method='credit'
    UNION ALL
    SELECT NULL::uuid,NULL,b.amount,b.day,b.reversed_on FROM (${bankRemainder}) b
    WHERE b.campus_id=$1 AND ($2::uuid IS NULL OR b.department_id=$2)
    UNION ALL
    SELECT l.plan_id,a.instalment_number,a.amount_paise,(l.reconciled_at AT TIME ZONE p.timezone)::date,NULL
    FROM plans p JOIN legacy_fee_reconciliations l ON l.plan_id=p.id JOIN legacy_fee_allocations a ON a.receipt_id=l.receipt_id
    UNION ALL
    SELECT l.plan_id,NULL,l.credit_paise,(l.reconciled_at AT TIME ZONE p.timezone)::date,NULL
    FROM plans p JOIN legacy_fee_reconciliations l ON l.plan_id=p.id
    UNION ALL
    SELECT j.plan_id,e.instalment_number,-e.amount_paise,(j.executed_at AT TIME ZONE p.timezone)::date,NULL
    FROM plans p JOIN payment_adjustments j ON j.plan_id=p.id JOIN fee_refund_entries e ON e.adjustment_id=j.id
    WHERE j.kind='refund' AND j.status='executed'
  ), daily AS (
    SELECT p.plan_id,p.instalment_number,event.day,sum(event.amount_paise) AS delta FROM postings p
    CROSS JOIN LATERAL (VALUES (p.day,p.amount_paise),(p.reversed_on,-p.amount_paise)) event(day,amount_paise)
    WHERE event.day<=$4 AND event.amount_paise<>0
    GROUP BY p.plan_id,p.instalment_number,event.day
  ), balances AS (
    SELECT *,sum(delta) OVER (PARTITION BY plan_id,instalment_number ORDER BY day) AS net FROM daily
  ), demands AS (
    SELECT d.plan_id,d.number,d.amount_paise-d.deposit_paise AS income,
      coalesce(sum(d.amount_paise-d.deposit_paise) OVER (PARTITION BY d.plan_id ORDER BY d.number ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS offset
    FROM fee_demands d JOIN plans p ON p.id=d.plan_id
    WHERE EXISTS (SELECT FROM daily m WHERE m.plan_id=p.id)
  ), head_amounts AS (
    SELECT p.id,coalesce(l.head,'other') AS head,
      sum(l.amount_paise)-CASE WHEN l.head='tuition' THEN coalesce((p.terms->'scholarship'->>'amount_paise')::bigint,0) ELSE 0 END AS amount
    FROM plans p CROSS JOIN LATERAL jsonb_to_recordset(p.terms->'lines') l(head text,amount_paise bigint)
    WHERE l.head IS DISTINCT FROM 'deposit' AND EXISTS (SELECT FROM daily m WHERE m.plan_id=p.id)
    GROUP BY p.id,l.head,p.terms
  ), heads AS (
    SELECT id,head,amount,coalesce(sum(amount) OVER (PARTITION BY id ORDER BY CASE head
      WHEN 'tuition' THEN 1 WHEN 'lab' THEN 2 WHEN 'exam' THEN 3 ELSE 4 END ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS start
    FROM (SELECT id,head,sum(amount) AS amount FROM head_amounts GROUP BY id,head) h
  ), movements AS (
    SELECT b.day,'unapplied_credit' AS head,b.delta AS amount FROM balances b WHERE b.instalment_number IS NULL AND b.day>=$3
    UNION ALL
    SELECT b.day,'deposit',greatest(b.net-d.income,0)-greatest(b.net-b.delta-d.income,0)
    FROM balances b JOIN demands d ON (d.plan_id,d.number)=(b.plan_id,b.instalment_number) WHERE b.day>=$3
    UNION ALL
    SELECT b.day,h.head,
      least(h.amount,greatest(least(b.net,d.income)+d.offset-h.start,0))
      -least(h.amount,greatest(least(b.net-b.delta,d.income)+d.offset-h.start,0))
    FROM balances b JOIN demands d ON (d.plan_id,d.number)=(b.plan_id,b.instalment_number)
    JOIN heads h ON h.id=b.plan_id WHERE b.day>=$3
  )
  SELECT day,head,sum(amount)::text AS total FROM movements GROUP BY day,head HAVING sum(amount)<>0 ORDER BY day,head`;

export function financeReportRoutes(router,secure,settings) {
  router.get('/reports/collection',secure(async (db,ctx,req) => {
    const scopes = requirePermissionScopes(ctx,'reports.collection.aggregate','collection_report');
    const { campus_id,department_id } = parse(scopeFilter,req.query);
    const report = await one(db,`WITH plans AS MATERIALIZED (
        SELECT p.id,p.application_id,p.closed_at FROM fee_plans p JOIN applications a ON a.id=p.application_id
        WHERE ${scopeSQL('a',1)} AND ($2::uuid IS NULL OR a.campus_id=$2) AND ($3::uuid IS NULL OR a.department_id=$3)
      ), due AS (
        SELECT coalesce(sum(d.balance_paise),0) AS total FROM plans p JOIN fee_demand_balances d ON d.plan_id=p.id
        JOIN fee_plans f ON f.id=p.id WHERE f.collectible_at IS NOT NULL AND p.closed_at IS NULL
      ), received AS (
        SELECT coalesce(sum(p.amount_paise),0) AS total FROM plans plan JOIN fee_payments p ON p.plan_id=plan.id
        LEFT JOIN fee_reversals r ON r.payment_id=p.id WHERE p.method<>'credit' AND r.payment_id IS NULL
      ), unassigned AS (
        SELECT coalesce(sum(b.amount),0) AS total FROM (${bankRemainder}) b WHERE b.state='receipted' AND b.reversed_on IS NULL
          AND ${scopeSQL('b',1)} AND ($2::uuid IS NULL OR b.campus_id=$2) AND ($3::uuid IS NULL OR b.department_id=$3)
      ), legacy AS (
        SELECT coalesce(sum(f.amount_paise),0) AS total FROM plans p JOIN legacy_fee_reconciliations l ON l.plan_id=p.id
        JOIN fee_records f ON f.id=l.receipt_id
      ), refunds AS (
        SELECT coalesce(sum(j.amount_paise),0) AS total FROM plans p JOIN payment_adjustments j ON j.plan_id=p.id
        WHERE j.kind='refund' AND j.status='executed'
      ), unmatched AS (
        SELECT coalesce(sum(p.amount_paise),0) AS total,count(*) AS count FROM bank_payments p JOIN bank_accounts a ON a.id=p.account_id
        WHERE ${scopeSQL('a',1)} AND ($2::uuid IS NULL OR a.campus_id=$2) AND ($3::uuid IS NULL OR a.department_id=$3)
          AND p.state IN ('in_queue','waiting_for_guardian')
      )
      SELECT due.total::text AS due_paise,(received.total+unassigned.total+legacy.total-refunds.total)::text AS received_paise,
        unmatched.total::text AS unmatched_paise,unmatched.count::int AS unmatched_count
      FROM due,received,unassigned,legacy,refunds,unmatched`,[scopes,campus_id ?? null,department_id ?? null]);
    await audit(db,ctx,'collection_report.read','collection_report',campus_id ?? null);
    return report;
  }));

  router.get('/accounting-journals',secure(async (db,ctx,req) => {
    const scopes = requirePermissionScopes(ctx,exportCapability,exportType);
    const { cursor,limit=15 } = parse(page,req.query);
    const { rows } = await db.query(`SELECT ${exportFields} FROM accounting_journal_exports j WHERE ${scopeSQL('j',1)}
      AND ($2::uuid IS NULL OR (j.exported_at,j.id)<(SELECT exported_at,id FROM accounting_journal_exports WHERE id=$2))
      ORDER BY exported_at DESC,id DESC LIMIT $3`,[scopes,cursor ?? null,limit+1]);
    return paginate(rows,limit);
  }));

  router.post('/accounting-journals',secure(async (db,ctx,req) => {
    const data = parse(exportRequest,req.body);
    requireResourcePermission(ctx,exportCapability,{ type:exportType,scope:{ ...data,organization_id:ctx.organizationId } });
    const days = (Date.parse(data.to)-Date.parse(data.from))/86400000;
    if (days<0 || days>365) throw new Problem(422,'INVALID_DATE_RANGE','Choose a date range of up to 366 days.');
    const campus = await one(db,`SELECT c.id,(clock_timestamp() AT TIME ZONE o.timezone)::date AS today
      FROM campuses c JOIN organizations o ON o.id=c.organization_id WHERE c.id=$1
      AND ($2::uuid IS NULL OR EXISTS (SELECT FROM departments d WHERE d.campus_id=c.id AND d.id=$2))`,
    [data.campus_id,data.department_id ?? null]);
    if (!campus) throw missing(exportType);
    if (data.to>campus.today) throw new Problem(422,'INVALID_DATE_RANGE','Choose an end date of today or earlier.');
    return idempotent(db,ctx,req,settings,'journal.export',data,async () => {
      const { rows } = await db.query(movementSQL,[data.campus_id,data.department_id ?? null,data.from,data.to]);
      const csv = ['date,fee_head,net_amount_inr',...rows.map(row => [row.day,row.head,rupees(row.total)].join(','))].join('\r\n')+'\r\n';
      const journal = await one(db,`WITH counter AS (
        INSERT INTO accounting_journal_counters (organization_id,last_number) VALUES ($1,1)
        ON CONFLICT (organization_id) DO UPDATE SET last_number=accounting_journal_counters.last_number+1
        RETURNING last_number
      ) INSERT INTO accounting_journal_exports
        (organization_id,campus_id,department_id,from_date,to_date,exported_by,csv,journal_number)
        SELECT $1,$2,$3,$4,$5,$6,$7,last_number FROM counter RETURNING ${exportFields}`,
      [ctx.organizationId,data.campus_id,data.department_id ?? null,data.from,data.to,ctx.actorId,csv]);
      await audit(db,ctx,'accounting_journal.exported',exportType,journal.id,{ changes:{ entries:rows.length } });
      return { http:201,body:journal };
    },{ permanent:true });
  }));

  router.get('/accounting-journals/:id/csv',secure(async (db,ctx,req) => {
    const id = parse(uuid,req.params.id);
    const journal = await one(db,`SELECT ${exportFields},organization_id,csv FROM accounting_journal_exports WHERE id=$1`,[id]);
    if (!journal) throw missing(exportType,id);
    requireResourcePermission(ctx,exportCapability,{ type:exportType,id,scope:journal });
    await audit(db,ctx,'accounting_journal.downloaded',exportType,id);
    return { http:200,body:journal.csv,headers:{
      'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="'+journal.journal_number+'.csv"',
      'X-Journal-Number':journal.journal_number,'Cache-Control':'no-store'
    } };
  }));
}
