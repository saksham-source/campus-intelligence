import { z } from 'zod';
import { audit } from './audit.js';
import { parse, uuid } from './errors.js';
import { requirePermissionScopes, scopeSQL } from './permissions.js';

const filter = z.strictObject({ campus_id:uuid.optional(),department_id:uuid.optional() });
const average = values => Math.round(values.reduce((sum,value) => sum+value,0)/values.length);
const moving = values => average(values.slice(-3));

export function estimateLateCollections(series) {
  if (series.length<8) return null;
  const amounts = series.map(row => Number(row.late_paise));
  const holdout = series.slice(-4).map(({ period },offset) => {
    const index = series.length-4+offset;
    const history = amounts.slice(0,index);
    return {
      period,actual_paise:amounts[index],forecast_paise:moving(history),baseline_paise:history.at(-1)
    };
  });
  const [year,month] = series.at(-1).period.split('-').map(Number);
  const next = new Date(Date.UTC(year,month,1)).toISOString().slice(0,7);
  return {
    version:'late-collection-rolling-3-v1',from:series[0].period,to:series.at(-1).period,
    period:next,forecast_paise:moving(amounts),baseline_paise:amounts.at(-1),
    mae_paise:average(holdout.map(row => Math.abs(row.actual_paise-row.forecast_paise))),
    baseline_mae_paise:average(holdout.map(row => Math.abs(row.actual_paise-row.baseline_paise))),
    holdout
  };
}

export function financePlanningRoutes(router,secure) {
  router.get('/reports/finance-planning',secure(async (db,ctx,req) => {
    const scopes = requirePermissionScopes(ctx,'accounts.read','finance_planning');
    const { campus_id,department_id } = parse(filter,req.query);
    const args = [scopes,campus_id ?? null,department_id ?? null];
    const { rows:ages } = await db.query(`WITH clock AS (
        SELECT (clock_timestamp() AT TIME ZONE timezone)::date AS day FROM organizations
      ), unmatched AS (
        SELECT CASE WHEN clock.day-p.value_date<=7 THEN 1 WHEN clock.day-p.value_date<=30 THEN 2 ELSE 3 END AS band,
          p.amount_paise FROM bank_payments p JOIN bank_accounts a ON a.id=p.account_id CROSS JOIN clock
        WHERE p.state IN ('in_queue','waiting_for_guardian') AND ${scopeSQL('a',1)}
          AND ($2::uuid IS NULL OR a.campus_id=$2) AND ($3::uuid IS NULL OR a.department_id=$3)
      ) SELECT b.band,count(u.band)::int AS payments,coalesce(sum(u.amount_paise),0)::text AS amount_paise
      FROM generate_series(1,3) AS b(band) LEFT JOIN unmatched u ON u.band=b.band
      GROUP BY b.band ORDER BY b.band`,args);
    const { rows:history } = await db.query(`WITH clock AS (
        SELECT date_trunc('month',clock_timestamp() AT TIME ZONE timezone)::date AS current_month FROM organizations
      ), months AS (
        SELECT d::date AS month FROM clock,generate_series(current_month-interval '12 months',
          current_month-interval '1 month',interval '1 month') AS d
      ), payments AS (
        SELECT date_trunc('month',p.received_on)::date AS month,
          sum(x.amount_paise) FILTER (WHERE p.received_on>d.due_on) AS late_paise,count(*)::int AS payments
        FROM clock,fee_payments p JOIN fee_allocations x ON x.payment_id=p.id
        JOIN fee_demands d ON d.plan_id=x.plan_id AND d.number=x.instalment_number
        JOIN applications a ON a.id=p.application_id
        WHERE p.received_on>=clock.current_month-interval '12 months' AND p.received_on<clock.current_month
          AND p.method<>'credit' AND NOT EXISTS (SELECT FROM fee_reversals r WHERE r.payment_id=p.id)
          AND ${scopeSQL('a',1)} AND ($2::uuid IS NULL OR a.campus_id=$2) AND ($3::uuid IS NULL OR a.department_id=$3)
        GROUP BY date_trunc('month',p.received_on)
      ) SELECT to_char(m.month,'YYYY-MM') AS period,coalesce(p.late_paise,0)::text AS late_paise,
        coalesce(p.payments,0) AS payments FROM months m LEFT JOIN payments p USING (month) ORDER BY m.month`,args);
    const first = history.findIndex(row => row.payments>0);
    const real = first>=0 && history.slice(first).filter(row => row.payments>0).length>=6
      ? estimateLateCollections(history.slice(first)) : null;
    const synthetic = [210000,245000,230000,267000,250000,278000,270000,288000,295000,286000,310000,304000];
    const forecast = real ?? estimateLateCollections(history.map((row,index) => ({ period:row.period,late_paise:synthetic[index] })));
    await audit(db,ctx,'finance_planning.read','finance_planning',campus_id ?? null);
    return { ages,forecast:{ ...forecast,source:real ? 'scoped_posted_allocations' : 'synthetic_example' } };
  }));
}
