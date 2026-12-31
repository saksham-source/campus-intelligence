import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import argon2 from 'argon2';

const argonSettings = { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1 };
export const hashPassword = value => argon2.hash(value, argonSettings);
export const verifyPassword = (hash, password) => argon2.verify(hash, password);
export const token = () => randomBytes(32).toString('base64url');
export const digest = value => createHash('sha256').update(value).digest();
export const keyedDigest = (settings, purpose, value) => createHmac('sha256', settings.securityKey).update(purpose).update('\0').update(value).digest();
export const csrfFor = (settings, purpose, value) => keyedDigest(settings, 'csrf:' + purpose, value).toString('base64url');

export function safeEqual(left, right) {
  if (typeof left !== 'string' || left.length !== right.length) return false;
  const supplied = Buffer.from(left);
  const expected = Buffer.from(right);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function fieldAAD(organization, row, field) {
  return Buffer.from(JSON.stringify([organization, row, field]));
}

export function seal(settings, bytes, context) {
  const kid = settings.FIELD_ACTIVE_KEY;
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', settings.fieldKeys.get(kid), nonce);
  cipher.setAAD(context);
  const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return { kid, nonce: nonce.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
}

export function unseal(settings, envelope, context) {
  const key = settings.fieldKeys.get(envelope.kid);
  if (!key) throw new Error('Encrypted data key unavailable');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce, 'base64'), { authTagLength: 16 });
  decipher.setAAD(context);
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]);
}
