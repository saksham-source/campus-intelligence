import { z } from 'zod';
import { label } from './errors.js';
import { fieldAAD, keyedDigest, seal, unseal } from './security.js';

export const mobile = z.string().regex(/^(?:\+91[ -]?)?[6-9][0-9]{9}$/).transform(value => value.slice(-10));
export const nameKey = (settings, org, name) => keyedDigest(settings, 'admissions-name:' + org,
  name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim());
export const mobileKey = (settings, org, number) => keyedDigest(settings, 'admissions-mobile:' + org, number);
export const protect = (settings, org, id, field, value) =>
  value == null ? null : seal(settings, Buffer.from(JSON.stringify(value)), fieldAAD(org, id, field));
export const reveal = (settings, row, field) => row[field] == null ? null :
  JSON.parse(unseal(settings, row[field], fieldAAD(row.organization_id, row.id, field)).toString());

export const kinds = ['mark_sheet','photo','identity','transfer_certificate'];
export const documentKind = z.enum(kinds);
export const checklist = z.array(documentKind).min(1).max(kinds.length)
  .refine(kinds => new Set(kinds).size === kinds.length);
export const mark = z.number().min(0).max(100).multipleOf(0.01);
export const birthDate = z.iso.date().refine(value => value >= '1900-01-01');
export const address = z.strictObject({
  line: z.string().trim().min(4).max(240), city: label, state: label, pin: z.string().regex(/^[1-9][0-9]{5}$/)
});
export const contact = z.strictObject({ name: label, relation: label, mobile });
export const draftFields = {
  full_name: label.nullable().optional(), birth_date: birthDate.nullable().optional(),
  address: address.nullable().optional(), result: mark.nullable().optional(),
  category: z.string().regex(/^[A-Za-z0-9_-]{1,30}$/).nullable().optional(),
  contact: contact.nullable().optional()
};

export function ageOn(birth, date) {
  return Number(date.slice(0,4)) - Number(birth.slice(0,4)) - Number(date.slice(5) < birth.slice(5));
}
