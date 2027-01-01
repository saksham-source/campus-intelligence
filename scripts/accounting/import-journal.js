import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { csvRecords, statementMoney } from '../../src/bank-statement.js';

const { values } = parseArgs({ options:{ journal:{ type:'string' },sandbox:{ type:'string' } } });
const number = values.journal && /^(JRN-\d{6,})\.csv$/.exec(basename(values.journal))?.[1];
if (!number || !values.sandbox) throw new Error('Provide --journal JRN-000001.csv and --sandbox <sqlite-file>.');
const bytes = await readFile(values.journal);
const digest = createHash('sha256').update(bytes).digest('hex');
const records = csvRecords(new TextDecoder('utf-8',{ fatal:true }).decode(bytes));
if (records.next().value?.fields.join(',')!=='date,fee_head,net_amount_inr') throw new Error('Unexpected journal header.');
const feeAccounts = new Map([
  ['tuition','Tuition income'],['lab','Lab income'],['exam','Exam income'],['other','Other fee income'],
  ['deposit','Refundable deposit liability'],['unapplied_credit','Unapplied receipts liability']
]);
const lines = [];
const unique = new Set();
for (const { number:row,fields,invalid } of records) {
  const [day,head,amount] = fields;
  const paise = statementMoney(amount ?? '',{ signed:true });
  const key = day+'/'+head;
  if (invalid || fields.length!==3 || !z.iso.date().safeParse(day).success || !feeAccounts.has(head) || !paise || unique.has(key)) {
    throw new Error('Invalid or repeated journal entry on row '+row+'.');
  }
  unique.add(key);
  lines.push({ day,head,account:feeAccounts.get(head),paise });
}
const db = new DatabaseSync(values.sandbox);
try {
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS imports (journal TEXT PRIMARY KEY,digest TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS movements (
      journal TEXT NOT NULL REFERENCES imports(journal), day TEXT NOT NULL, fee_head TEXT NOT NULL, account TEXT NOT NULL,
      amount_paise INTEGER NOT NULL, PRIMARY KEY (journal,day,fee_head)
    ) STRICT;
    BEGIN IMMEDIATE;
  `);
  const previous = db.prepare('SELECT digest FROM imports WHERE journal=?').get(number);
  if (previous && previous.digest!==digest) throw new Error('The journal number was used with different source contents.');
  if (!previous) {
    db.prepare('INSERT INTO imports VALUES (?,?)').run(number,digest);
    const insert = db.prepare('INSERT INTO movements VALUES (?,?,?,?,?)');
    for (const row of lines) insert.run(number,row.day,row.head,row.account,row.paise);
  }
  const totals = db.prepare(`SELECT fee_head,account,count(*) AS entries,sum(amount_paise) AS paise FROM movements
    WHERE journal=? GROUP BY fee_head,account ORDER BY fee_head`).all(number);
  db.exec('COMMIT');
  console.log(JSON.stringify({ journal:number,status:previous ? 'duplicate' : 'imported',totals },null,2));
} finally {
  db.close();
}
