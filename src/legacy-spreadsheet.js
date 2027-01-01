import { readSheet } from 'read-excel-file/node';
import yauzl from 'yauzl';
import { csvRecords, maxCredit, statementMoney } from './bank-statement.js';
import { Problem } from './errors.js';

export const legacyInputLimit = 2*1024*1024;
export const legacyRowLimit = 2000;
export const legacyHeader = 'student_no,student_name,section,section_capacity,opening_balance';
const expandedLimit = 8*1024*1024;
const identifying = /^[A-Z0-9][A-Z0-9._/-]{1,59}$/;
const readable = value => typeof value==='string' && value.length>=2 && value.length<=120 && !/[\p{Cc}\p{Cf}]/u.test(value);
const unsupported = () => new Problem(422,'INVALID_WORKBOOK','Upload a UTF-8 CSV or a single-sheet XLSX with values and the roster template header.');

async function checkArchive(bytes) {
  const archive = await yauzl.fromBufferPromise(bytes,{ validateEntrySizes:true,strictFileNames:true });
  let size = 0;
  let worksheets = 0;
  const names = new Set();
  try {
    if (archive.entryCount>100) throw unsupported();
    for await (const entry of archive.eachEntry()) {
      size += entry.uncompressedSize;
      const name = entry.fileName;
      if (size>expandedLimit || names.has(name) || entry.isEncrypted() ||
          /(?:vbaProject|embeddings|externalLinks)/i.test(name)) throw unsupported();
      names.add(name);
      if (name.endsWith('/')) continue;
      const worksheet = /^xl\/worksheets\/[^/]+\.xml$/.test(name);
      if (worksheet && ++worksheets>1) throw unsupported();
      const chunks = [];
      const stream = await archive.openReadStreamPromise(entry);
      for await (const chunk of stream) if (worksheet) chunks.push(chunk);
      if (!worksheet) continue;
      const xml = Buffer.concat(chunks).toString('utf8');
      if (/<(?:\w+:)?f[\s/>]|<!DOCTYPE/i.test(xml)) throw unsupported();
      for (const [,column,row] of xml.matchAll(/<(?:\w+:)?c\b[^>]*\br=["']([A-Z]+)(\d+)["']/g)) {
        if (column.length>1 || 'ABCDE'.indexOf(column)<0 || Number(row)>legacyRowLimit+1) throw unsupported();
      }
    }
    if (worksheets!==1) throw unsupported();
  } finally {
    archive.close();
  }
}

async function inputRows(bytes,format) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length>legacyInputLimit) throw unsupported();
  if (format==='csv') {
    const text = new TextDecoder('utf-8',{ fatal:true }).decode(bytes);
    return csvRecords(text);
  }
  await checkArchive(bytes);
  const sheet = await readSheet(bytes,{ parseNumber:value => value });
  return sheet.map((fields,index) => ({ number:index+1,fields }));
}

export async function parseLegacyRoster(bytes,format) {
  let input;
  try { input = (await inputRows(bytes,format))[Symbol.iterator](); }
  catch { throw unsupported(); }
  const header = input.next().value;
  if (!header || header.invalid || header.fields.length!==5 || header.fields.join(',')!==legacyHeader) throw unsupported();

  const rows = [];
  const errors = [];
  const seen = new Set();
  let count = 0;
  let balance = 0;
  for (const row of input) {
    const fields = row.fields.map(value => typeof value==='string' ? value.trim() : value);
    if (!row.invalid && fields.every(value => value==='' || value===null)) continue;
    if (++count>legacyRowLimit) throw new Problem(422,'TOO_MANY_ROWS','A roster can contain up to 2,000 students.');
    const [studentNumber,name,section,capacity,opening] = fields;
    const student_no = typeof studentNumber==='string' ? studentNumber.toUpperCase() : '';
    const opening_paise = typeof opening==='string' ? statementMoney(opening) : null;
    let message;
    if (row.invalid || fields.length!==5 || !identifying.test(student_no) || !readable(name) || !readable(section) ||
        typeof capacity!=='string' || !/^[1-9]\d{0,3}$/.test(capacity) || opening_paise===null || opening_paise>maxCredit) {
      message = 'Check the student number, name, section, capacity and opening balance.';
    } else if (seen.has(student_no)) message = 'The student number is repeated in this file.';
    if (message) {
      if (errors.length<100) errors.push({ row:row.number,message });
      continue;
    }
    seen.add(student_no);
    balance += opening_paise;
    rows.push({ row:row.number,student_no,name,section,capacity:Number(capacity),opening_paise });
  }
  if (!count) errors.push({ row:2,message:'Add at least one roster record.' });
  return { rows,errors,count,balance };
}
