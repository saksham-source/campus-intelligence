import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { scoreCandidates } from '../../src/bank-matching.js';
import { parseStatement, statementMoney } from '../../src/bank-statement.js';

const features = ['amount','reference','name','date'];
const starter = [40,30,20,10];
const { values } = parseArgs({ options:{ statement:{ type:'string',multiple:true } } });
if (new Set(values.statement).size!==values.statement?.length || (values.statement?.length ?? 0)<2) {
  throw new Error('Provide at least two different approved training statement directories.');
}
const pairs = [];
const statementDigests = [];
let approvals = 0;
for (const directory of values.statement) {
  const [statement,ledger,truth,totals] = await Promise.all(['statement.csv','ledger.json','truth.csv','totals.json']
    .map(file => readFile(join(directory,file))));
  const digest = createHash('sha256').update(statement).digest('hex');
  if (statementDigests.includes(digest)) throw new Error('Two training statements have identical content.');
  statementDigests.push(digest);
  const manifest = JSON.parse(totals);
  const { credits } = parseStatement(statement,{
    today:manifest.value_date,opening:statementMoney(manifest.opening),closing:statementMoney(manifest.closing)
  });
  const [header,...labels] = truth.toString('utf8').trim().split(/\r?\n/);
  if (header!=='row_number,reference,expected_plan_ids,scenario,expected_receipt') throw new Error('Invalid training labels.');
  const byRow = new Map(labels.map(line => {
    const [row,reference,target,scenario] = line.split(',');
    return [Number(row),{ reference,target,scenario }];
  }));
  const candidates = JSON.parse(ledger).map(row => ({ ...row,total_due:row.balance_paise }));
  for (const payment of credits) {
    const label = byRow.get(payment.row_number);
    if (!label || label.reference!==payment.reference) throw new Error('The training truth does not match the statement.');
    if (['duplicate','split','excess_credit'].includes(label.scenario)) continue;
    const ranked = scoreCandidates(payment,candidates);
    const approved = ranked.find(row => row.plan_id===label.target && row.balance_paise===payment.amount_paise);
    if (!approved) throw new Error('The approved candidate was not present in the training ledger.');
    const alternatives = ranked.filter(row => row!==approved).slice(0,10);
    if (!alternatives.length) continue;
    approvals++;
    for (const other of alternatives) {
      pairs.push(features.map((name,index) => (approved.reasons[name]-other.reasons[name])/starter[index]));
    }
  }
}
if (!pairs.length) throw new Error('No labelled matches have alternative candidates.');

// Fit pairwise logistic loss. A small penalty towards the PRD weights
// resolves near-equivalent fits, while the simplex enforces nonnegative weights summing to 100.
function simplex(vector) {
  const sorted = [...vector].sort((a,b) => b-a);
  let sum = 0;
  let offset = 0;
  sorted.forEach((value,index) => {
    sum += value;
    const candidate = (sum-100)/(index+1);
    if (value>candidate) offset = candidate;
  });
  return vector.map(value => Math.max(0,value-offset));
}
let weights = starter;
for (let iteration=0; iteration<500; iteration++) {
  const gradient = weights.map((value,index) => (value-starter[index])*0.00025);
  for (const pair of pairs) {
    const margin = pair.reduce((sum,value,index) => sum+value*weights[index],0);
    const scale = 1/((1+Math.exp(margin/12))*12*pairs.length);
    pair.forEach((value,index) => { gradient[index] -= value*scale; });
  }
  weights = simplex(weights.map((value,index) => value-90*gradient[index]));
}
weights = weights.map(value => Math.round(value*100)/100);
const maxIndex = weights.indexOf(Math.max(...weights));
weights[maxIndex] = Math.round((100-weights.reduce((sum,value,index) => sum+(index===maxIndex ? 0 : value),0))*100)/100;
const artifact = {
  formula_version:'bank-pairwise-v1',source:'approved_single_instalment_training_labels',statement_sha256:statementDigests,
  approved_matches:approvals,alternatives:pairs.length,
  weights:Object.fromEntries(features.map((name,index) => [name,weights[index]]))
};
console.log(JSON.stringify(artifact,null,2));
