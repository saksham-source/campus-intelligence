import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { automaticCandidate, formulaVersion, scoreCandidates } from '../../src/bank-matching.js';
import { parseStatement, statementMoney } from '../../src/bank-statement.js';

const { values } = parseArgs({ options:{
  statement:{ type:'string' },ledger:{ type:'string' },opening:{ type:'string',default:'0' },
  'all-candidates':{ type:'boolean',default:false },formula:{ type:'string' },closing:{ type:'string' },today:{ type:'string',default:'2026-12-10' }
} });
if (!values.statement || !values.ledger || !values.closing) throw new Error('Provide --statement, --ledger and --closing.');
const opening = statementMoney(values.opening,{ signed:true });
const closing = statementMoney(values.closing,{ signed:true });
if (opening===null || closing===null) throw new Error('Enter balances in decimal rupees.');

try {
  const input = await readFile(values.statement);
  const model = values.formula ? JSON.parse(await readFile(values.formula,'utf8')) : null;
  const maxima = { amount:40,reference:30,name:20,date:10 };
  if (model) {
    const weights = Object.keys(maxima).map(name => model.weights?.[name]);
    if (model.formula_version!=='bank-pairwise-v1' || weights.some(value => !Number.isFinite(value) || value<0)
        || Math.abs(weights.reduce((sum,value) => sum+value,0)-100)>0.001 || !Array.isArray(model.statement_sha256)) {
      throw new Error('Invalid learned formula. Four nonnegative weights must sum to 100.');
    }
    if (model.statement_sha256.includes(createHash('sha256').update(input).digest('hex'))) {
      throw new Error('The learned model must be evaluated on a held-out statement.');
    }
  }
  const imported = parseStatement(input,{ today:values.today,opening,closing });
  const ledger = JSON.parse(await readFile(values.ledger,'utf8'));
  const plans = new Map();
  const index = new Map();
  for (const row of ledger) {
    if (row.balance_paise<=0) continue;
    if (!plans.has(row.plan_id)) plans.set(row.plan_id,[]);
    plans.get(row.plan_id).push(row);
  }
  const compareAll = model || values['all-candidates'];
  if (compareAll && (ledger.length>5000 || imported.credits.length>5000)) {
    throw new Error('Full-candidate evaluation supports up to 5,000 candidates and lines per statement.');
  }
  function updateIndex(rows,adding) {
    const total = rows.reduce((sum,row)=>sum+row.balance_paise,0);
    for (const row of rows) {
      const key = row.plan_id+':'+row.number;
      for (const amount of new Set([row.balance_paise,total])) {
        if (adding) {
          if (!index.has(amount)) index.set(amount,new Map());
          index.get(amount).set(key,{ ...row,total_due:total });
        } else index.get(amount)?.delete(key);
      }
    }
  }
  for (const rows of plans.values()) updateIndex(rows,true);
  const decisions = new Map();
  const results = [];
  for (const payment of imported.credits) {
    const canonical = decisions.get(payment.reference);
    if (canonical) {
      results.push({ ...canonical,row_number:payment.row_number,duplicate:true });
      continue;
    }
    // Below 75 points a candidate cannot affect the automatic decision or the 15-point margin.
    const candidates = compareAll ? [...plans.values()].flatMap(rows => {
      const total_due = rows.reduce((sum,row) => sum+row.balance_paise,0);
      return rows.map(row => ({ ...row,total_due }));
    }) : [...(index.get(payment.amount_paise)?.values() ?? [])];
    const ranked = scoreCandidates(payment,candidates);
    if (model) {
      for (const row of ranked) {
        row.score = Object.entries(maxima).reduce((sum,[name,max]) => sum+row.reasons[name]/max*model.weights[name],0);
      }
      ranked.sort((left,right) => right.score-left.score);
    }
    const top = automaticCandidate(ranked);
    const accepted = top?.balance_paise===payment.amount_paise ? top : null;
    if (accepted) {
      const rows = plans.get(accepted.plan_id);
      updateIndex(rows,false);
      const remaining = rows.filter(row=>row.number!==accepted.number);
      plans.set(accepted.plan_id,remaining);
      updateIndex(remaining,true);
    }
    const result = {
      row_number:payment.row_number,reference:payment.reference,
      plan_ids:accepted ? [accepted.plan_id] : [],score:ranked[0]?.score ?? 0,
      ...(ranked[0] && { candidate_reasons:ranked[0].reasons })
    };
    decisions.set(payment.reference,result);
    results.push(result);
  }
  process.stdout.write(JSON.stringify({ formula_version:model?.formula_version ?? formulaVersion,results },null,2)+'\n');
} catch (error) {
  if (!error.code || !Number.isInteger(error.status)) throw error;
  console.error(JSON.stringify({ code:error.code,fields:error.fields }));
  process.exitCode = 1;
}
