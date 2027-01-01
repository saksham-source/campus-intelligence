import { z } from 'zod';
import { Problem } from './errors.js';
import { maxFileBytes } from './upload-limits.js';

export const statementHeader = 'value_date,reference,payer,narration,credit,debit';
export const maxCredit = 30_000_000_000;
const maxErrors = 100;
const maxRows = 150_000;
const maxBalance = 1_000_000_000_000_000;
const date = z.iso.date();
const reference = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;

export function statementMoney(input, { signed = false } = {}) {
  if (!/^-?\d{1,14}(?:\.\d{1,2})?$/.test(input) || (!signed && input.startsWith('-'))) return null;
  const [whole, fraction = ''] = input.replace(/^-/, '').split('.');
  const paise = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(paise) && paise <= maxBalance ? paise * (input.startsWith('-') ? -1 : 1) : null;
}

function badRows(rows, count, message = 'Check the highlighted statement rows.') {
  return new Problem(422, 'BAD_ROW', message, { fields: { rows, invalid_row_count: count } });
}

// A record starts on its physical line, including when a quoted field spans lines.
export function* csvRecords(text) {
  let line = 1;
  let start = 1;
  let field = '';
  let fields = [];
  let quoted = false;
  let closed = false;
  let invalid = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const newline = char === '\n' || char === '\r';
    if (char === '\r' && text[i + 1] === '\n') i++;
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else { quoted = false; closed = true; }
      } else {
        if (newline) line++;
        if (field.length < 512) field += newline ? ' ' : char;
        else invalid = true;
      }
    } else if (char === ',' || newline) {
      if (fields.length <= 6) fields.push(field);
      field = '';
      closed = false;
      if (newline) {
        yield { number: start, fields, invalid };
        fields = [];
        invalid = false;
        start = ++line;
      }
    } else if (char === '"' && !field && !closed) quoted = true;
    else if (closed || char === '"' || field.length >= 512) invalid = true;
    else field += char;
  }
  if (field || fields.length || quoted || closed || invalid) {
    yield { number: start, fields: [...fields, field], invalid: invalid || quoted };
  }
}

export function parseStatement(bytes, { today, opening, closing }) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxFileBytes) {
    throw badRows([1], 1, 'Upload a UTF-8 bank statement CSV up to 10 MB.');
  }
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw badRows([1], 1, 'Save the statement as UTF-8 CSV and try again.'); }
  if (/[\p{Cc}\p{Cf}]/u.test(text.replace(/[\r\n]/g, ''))) {
    let first = 0;
    const lines = text.split(/\r\n|\n|\r/);
    const errors = [];
    for (const [index, line] of lines.entries()) if (/[\p{Cc}\p{Cf}]/u.test(line)) {
      first++;
      if (errors.length < maxErrors) errors.push(index + 1);
    }
    throw badRows(errors, first, 'The statement contains unsupported control characters.');
  }
  const parsed = csvRecords(text);
  const header = parsed.next().value;
  if (header?.invalid || header?.fields.join(',') !== statementHeader) {
    throw badRows([1], 1, 'The CSV header must match the bank statement template.');
  }
  const credits = [];
  const errors = [];
  let invalidCount = 0;
  let count = 0;
  let creditTotal = 0n;
  let debitTotal = 0n;
  for (const row of parsed) {
    if (!row.invalid && row.fields.length === 1 && !row.fields[0].trim()) continue;
    if (++count > maxRows) throw badRows([row.number], 1, 'A statement can contain up to 150,000 transactions.');
    const [value_date, ref, payer, narration, credit, debit] = row.fields.map(value => value.trim());
    const incoming = credit ? statementMoney(credit) : 0;
    const outgoing = debit ? statementMoney(debit) : 0;
    if (row.invalid || row.fields.length !== 6 || !date.safeParse(value_date).success || value_date < '0001-01-01'
      || value_date > today || !reference.test(ref) || [...(payer ?? '')].length > 120 || [...(narration ?? '')].length > 200
      || incoming === null || outgoing === null || incoming > maxCredit || outgoing > maxCredit
      || (incoming > 0) === (outgoing > 0)) {
      if (errors.length < maxErrors) errors.push(row.number);
      invalidCount++;
      continue;
    }
    creditTotal += BigInt(incoming);
    debitTotal += BigInt(outgoing);
    if (incoming) credits.push({ row_number: row.number, value_date, reference: ref.toUpperCase(), payer, narration, amount_paise: incoming });
  }
  if (invalidCount) throw badRows(errors, invalidCount);
  if (!count) throw badRows([2], 1, 'Include at least one bank transaction.');
  const delta = BigInt(opening) + creditTotal - debitTotal - BigInt(closing);
  if (delta) throw new Problem(422, 'TOTAL_MISMATCH', 'The calculated closing balance differs from the statement.', {
    fields: { difference_paise: Number(delta) }
  });
  return { count, credits, creditTotal: Number(creditTotal), debitTotal: Number(debitTotal) };
}
