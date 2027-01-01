import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { statementHeader } from '../../src/bank-statement.js';

const valueDate = '2026-12-10';
const due = '2026-12-12';
const names = ['Arjun Rao','Preeti Saini','Amar Singh','Shazia Khan','Meera Shah','Divya Patel','Aamir Mir','Tara Bose'];
const caseStudy = { reference:'634412098871',payer:'Sanjay K Verma',narration:'UPI-SANJAY K VERMA-COLLEGE FEE',
  amount:2860000,student:'APP-2026-0187',receipt:'RCT-2026-1129' };
const variants = ['none','low','high'];

const csv = value => '"'+String(value).replaceAll('"','""')+'"';
const decimal = amount => (amount/100).toFixed(2);

function whole(value,min,max,name) {
  if (!/^\d+$/.test(value) || Number(value)<min || Number(value)>max) throw new Error(name+' must be between '+min+' and '+max+'.');
  return Number(value);
}

function candidate(application_no,full_name,balance_paise,guardian_name,due_on=due,number=1) {
  return { plan_id:application_no,application_no,full_name,guardian_name,balance_paise,due_on,number };
}

function payer(name,index,variation) {
  const [first,last] = name.split(' ');
  if (variation==='none') return name;
  if (variation==='low') return index%2===0 ? name : first+' '+last[0];
  return [name,first[0]+' '+last,first,'Campus Road Stationery'][index%4];
}

const { values } = parseArgs({ options:{
  output:{ type:'string' },lines:{ type:'string',default:'214' },
  with_reference_percent:{ type:'string',default:'45' },name_variation:{ type:'string',default:'high' },
  statement_variant:{ type:'string',default:'0' },repeat_lines:{ type:'string' },wrong_total:{ type:'boolean',default:false }
} });
if (!values.output) throw new Error('Provide --output with a fixture directory.');
const count = whole(values.lines,1,150000,'lines');
const repeats = whole(values.repeat_lines ?? String(Math.min(20,count-1)),0,count-1,'repeat_lines');
const rate = whole(values.with_reference_percent,0,100,'with_reference_percent');
if (!variants.includes(values.name_variation)) throw new Error('name_variation must be none, low or high.');

const variant = whole(values.statement_variant,0,999,'statement_variant');
const unique = count-repeats;
const entries = [];
const ledger = [
  candidate(caseStudy.student,'Riya Verma',caseStudy.amount,'Sanjay Kumar Verma'),
  candidate('APP-2026-0171','Rahul Verma',caseStudy.amount,'Suresh Verma'),
  candidate('APP-2026-0166','Kavita Jain',caseStudy.amount,'Mahesh Jain')
];
entries.push({ ...caseStudy,targets:[caseStudy.student],scenario:'case_study' });
const referenceCount = Math.round((unique-1)*rate/100);
for (let index=1;index<unique;index++) {
  const application = (variant ? 'APP-S'+variant+'-' : 'APP-SYN-')+String(index).padStart(6,'0');
  const amount = 3250000+index*101+variant*137;
  const name = names[(index-1+variant)%names.length];
  const hasReference = Math.floor(index*referenceCount/(unique-1))!==Math.floor((index-1)*referenceCount/(unique-1));
  const scenario = index===2 ? 'split' : index===3 ? 'excess_credit' : hasReference ? 'strong_reference' : 'weak_reference';
  const targets = [application];
  const firstAmount = scenario==='split' ? Math.floor(amount*0.6) : scenario==='excess_credit' ? amount-75000 : amount;
  ledger.push(candidate(application,name,firstAmount));
  if (scenario==='split') {
    const second = application+'-B';
    ledger.push(candidate(second,'Aditi Rao',amount-firstAmount));
    targets.push(second);
  }
  // Keep one clean name variant for the first available strong match.
  const clean = hasReference && !entries.some(row => row.scenario==='strong_reference');
  entries.push({ reference:(variant ? 'SYNTH-'+variant+'-' : 'SYNTH-')+String(index).padStart(6,'0'),payer:clean ? name : payer(name,index+variant,values.name_variation),
    narration:hasReference ? 'UPI '+targets.join(' / ')+' COLLEGE FEE' : 'UPI COLLEGE FEE',
    amount,targets,scenario });
}
const rows = entries.concat(Array.from({ length:repeats },(_,index) => ({
  ...entries[index%entries.length],scenario:'duplicate'
})));
const statement = [statementHeader,...rows.map(row =>
  [valueDate,csv(row.reference),csv(row.payer),csv(row.narration),decimal(row.amount),''].join(','))].join('\n')+'\n';
if (Buffer.byteLength(statement)>10*1024*1024) throw new Error('The generated CSV exceeds 10 MB. Reduce --lines.');
const truth = ['row_number,reference,expected_plan_ids,scenario,expected_receipt',
  ...rows.map((row,index) => [index+2,row.reference,row.targets.join('|'),row.scenario,row.receipt ?? ''].join(','))].join('\n')+'\n';
const total = rows.reduce((sum,row) => sum+row.amount,0);
const manifest = {
  value_date:valueDate,opening:'0.00',closing:decimal(total),
  ...(values.wrong_total && { wrong_closing:decimal(total-120000),wrong_total_difference_paise:120000 })
};
await mkdir(values.output,{ recursive:true });
for (const [file,content] of [
  ['statement.csv',statement],['ledger.json',JSON.stringify(ledger,null,2)+'\n'],['truth.csv',truth],
  ['totals.json',JSON.stringify(manifest,null,2)+'\n'],...(values.wrong_total ? [['wrong-total.csv',statement]] : [])
]) await writeFile(join(values.output,file),content,{ flag:'wx' });
