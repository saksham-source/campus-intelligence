import { z } from 'zod';

const key = z.base64().refine(value => Buffer.from(value, 'base64').length === 32);
const origin = z.url().refine(value => /^https?:\/\//.test(value) && new URL(value).origin === value);
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().regex(/^postgres(?:ql)?:\/\//),
  DATABASE_CA: z.string().optional(),
  APP_ORIGIN: origin,
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  BIND_HOST: z.string().min(1).optional(),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(3).default(0),
  SECURITY_KEY: key,
  FIELD_KEYS: z.string().min(1),
  FIELD_ACTIVE_KEY: z.string().regex(/^[A-Za-z0-9_-]{1,24}$/),
  S3_BUCKET: z.string().min(3),
  S3_REGION: z.string().default('ap-south-1'),
  S3_ENDPOINT: z.url().optional(),
  S3_SIGNING_ENDPOINT: origin.optional(),
  CLAMD_HOST: z.string().min(1).optional(),
  CLAMD_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
  DEMO_MOBILE_CODES: z.enum(['true','false']).default('false').transform(value => value === 'true'),
  SENTRY_DSN: z.url().optional()
});

export function config(env = process.env) {
  const result = envSchema.safeParse(env);
  if (!result.success) throw new Error('Invalid environment variables: ' + result.error.issues.map(issue => issue.path.join('.')).join(', '));
  const values = result.data;
  const fieldKeys = z.record(z.string().regex(/^[A-Za-z0-9_-]{1,24}$/), key).parse(JSON.parse(values.FIELD_KEYS));
  if (!Object.hasOwn(fieldKeys, values.FIELD_ACTIVE_KEY)) throw new Error('FIELD_ACTIVE_KEY is not present in FIELD_KEYS');
  if (fieldKeys[values.FIELD_ACTIVE_KEY] === values.SECURITY_KEY) throw new Error('Security and field-encryption keys must be distinct');
  const signingEndpoint = values.S3_SIGNING_ENDPOINT ?? values.S3_ENDPOINT;
  if (signingEndpoint && new URL(signingEndpoint).origin === values.APP_ORIGIN) {
    throw new Error('Private files require a separate origin');
  }
  if (values.NODE_ENV === 'production' && (!values.APP_ORIGIN.startsWith('https://')
    || [values.S3_ENDPOINT, values.S3_SIGNING_ENDPOINT].some(endpoint => endpoint && !endpoint.startsWith('https://'))
    || !values.CLAMD_HOST)) {
    throw new Error('Production requires HTTPS for the app and file origin, and a private ClamAV endpoint');
  }
  return {
    ...values,
    BIND_HOST: values.BIND_HOST ?? (values.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1'),
    securityKey: Buffer.from(values.SECURITY_KEY, 'base64'),
    fieldKeys: new Map(Object.entries(fieldKeys).map(([id, value]) => [id, Buffer.from(value, 'base64')])),
    production: values.NODE_ENV === 'production'
  };
}
