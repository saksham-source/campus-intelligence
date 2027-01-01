import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options:{ truth:{ type:'string' },results:{ type:'string' } } });
if (!values.truth || !values.results) throw new Error('Provide --truth and --results after scoring.');
const [truth, output] = await Promise.all([
  readFile(values.truth,'utf8'),readFile(values.results,'utf8').then(JSON.parse)
]);
const [columns,...lines] = truth.trim().split(/\r?\n/);
if (columns!=='row_number,reference,expected_plan_ids,scenario,expected_receipt') throw new Error('Unexpected truth CSV header.');

const results = new Map();
for (const row of output.results) {
  if (results.has(row.row_number)) throw new Error('Repeated result row '+row.row_number+'.');
  results.set(row.row_number,row);
}
const counts = { correct:0,incorrect:0,unresolved:0,duplicate_lines:0 };
const scenarios = {};
for (const line of lines) {
  const [number,reference,targets,scenario,receipt] = line.split(',');
  if (!/^\d+$/.test(number) || !reference || !targets || !scenario) throw new Error('Invalid truth record.');
  const row = results.get(Number(number));
  const actual = [...new Set(row?.plan_ids ?? [])].sort().join('|');
  const expected = targets.split('|').sort().join('|');
  if (row) results.delete(Number(number));
  if (scenario==='duplicate') counts.duplicate_lines++;
  const outcome = !actual ? 'unresolved' : row.reference===reference && actual===expected &&
    (!receipt || !row.receipt_no || row.receipt_no===receipt) ? 'correct' : 'incorrect';
  counts[outcome]++;
  scenarios[scenario] ??= { correct:0,incorrect:0,unresolved:0 };
  scenarios[scenario][outcome]++;
}
if (results.size) throw new Error('The scoring output contains lines outside this statement.');
console.log(JSON.stringify({ ...counts,scenarios },null,2));
