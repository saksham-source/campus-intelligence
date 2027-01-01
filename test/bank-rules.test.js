import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { automaticCandidate, scoreCandidates } from '../src/bank-matching.js';
import { parseStatement, statementHeader, statementMoney } from '../src/bank-statement.js';

test('bank rule explains fixture scores, normalizes initials and requires a margin greater than 15', () => {
  const source = { amount_paise:2860000,value_date:'2026-12-10',payer:'UPI / Ms. Riya Verma',narration:'College fee' };
  const plan = { number:1,due_on:'2026-12-12',balance_paise:2860000,total_due:5720000 };
  const applicants = [
    { plan_id:'1',application_no:'APP-123',full_name:'Riya K Verma' },
    { plan_id:'2',application_no:'APP-234',full_name:'Rahul Verma' },
    { plan_id:'3',application_no:'APP-345',full_name:'Kavita Shah' }
  ].map(row => ({ ...plan,...row }));
  const ranked = scoreCandidates(source,applicants);
  assert.deepEqual(ranked.map(row => row.score),[68,59,50]);
  assert.deepEqual(ranked[0].reasons,{ amount:40,reference:0,name:18,date:10,gateway_exact:false });
  assert.equal(automaticCandidate(ranked),null);
  const identified = scoreCandidates({ ...source,narration:'UPI-APP-123-COLLEGE FEE' },applicants);
  assert.equal(automaticCandidate(identified).score,98);
  const initial = scoreCandidates({ ...source,payer:'Riya V.' },applicants);
  assert.equal(initial[0].reasons.name,18);
  const gateway = scoreCandidates(source,[{ ...applicants[0],gateway_exact:true }])[0];
  assert.equal(gateway.reasons.gateway_exact,true);
  assert.equal(gateway.score,98);
  assert.equal(automaticCandidate([{ score:90 },{ score:75 }]),null);
  assert.equal(automaticCandidate([{ score:90 },{ score:74 }]).score,90);
  assert.equal(automaticCandidate([{ score:89 }]),null);
  const total = scoreCandidates({ ...source,amount_paise:5720000,value_date:'2026-12-04' },applicants);
  assert.equal(total[0].reasons.amount,15);
  assert.equal(total[0].reasons.date,0);
});

test('CSV supports BOM, escaped quotes, debit balances and physical record numbers', () => {
  const data = text => Buffer.from('\ufeff'+statementHeader+'\r\n'+text);
  const settings = { today:'2027-01-01',opening:-1000,closing:725 };
  const parsed = parseStatement(data('2026-12-10,UPI-01,"Payer, Test","Fee ""paid""\r\nfirst",20.00,\r\n2026-12-11,DEBIT-02,,,0,2.75\r\n'),settings);
  assert.equal(parsed.count,2);
  assert.deepEqual(parsed.credits,[{
    row_number:2,value_date:'2026-12-10',reference:'UPI-01',payer:'Payer, Test',narration:'Fee "paid" first',amount_paise:2000
  }]);
  assert.throws(() => parseStatement(data('2026-12-10,UPI-01,Payer,"Two\nlines",20,\r\n2099-01-01,,,,0,\r\n'),settings),
    error => error.code==='BAD_ROW' && error.fields.rows.join(',')==='4');
  assert.throws(() => parseStatement(data('2026-12-10,UPI-01,Payer,,20,\r\n'),settings),error =>
    error.code==='TOTAL_MISMATCH' && error.fields.difference_paise===275);
  assert.equal(statementMoney('-0.01',{ signed:true }),-1);
  assert.equal(statementMoney('1e3'),null);
  assert.throws(() => parseStatement(Buffer.alloc(10*1024*1024+1),settings),{ code:'BAD_ROW' });
});


test('synthetic statements score without truth and report the wrong declared total separately',() => {
  const directory = mkdtempSync(join(tmpdir(),'campus-statement-'));
  const truth = directory+'-truth.csv';
  const run = (script,args) => execFileSync(process.execPath,['scripts/bank-fixtures/'+script+'.js',...args],{ encoding:'utf8' });
  try {
    run('generate',['--output',directory,'--wrong_total']);
    const totals = JSON.parse(readFileSync(join(directory,'totals.json'),'utf8'));
    renameSync(join(directory,'truth.csv'),truth);
    const scoreArgs = ['--statement',join(directory,'statement.csv'),'--ledger',join(directory,'ledger.json'),'--closing',totals.closing];
    const results = join(directory,'scored.json');
    writeFileSync(results,run('score',scoreArgs));
    const { results:scored } = JSON.parse(readFileSync(results,'utf8'));
    assert.equal(scored.length,214);
    assert.deepEqual([scored[0].reference,scored[0].score,scored[0].plan_ids],['634412098871',68,[]]);
    const evaluation = JSON.parse(run('evaluate',['--truth',truth,'--results',results]));
    assert.deepEqual([evaluation.correct,evaluation.incorrect,evaluation.unresolved,evaluation.duplicate_lines],[46,0,168,20]);
    const rejected = spawnSync(process.execPath,['scripts/bank-fixtures/score.js',...scoreArgs.slice(0,-1),totals.wrong_closing],{ encoding:'utf8' });
    assert.equal(rejected.status,1);
    assert.deepEqual(JSON.parse(rejected.stderr),{ code:'TOTAL_MISMATCH',fields:{ difference_paise:120000 } });
  } finally {
    rmSync(directory,{ recursive:true,force:true });
    rmSync(truth,{ force:true });
  }
});
