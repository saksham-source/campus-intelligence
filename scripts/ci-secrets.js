import { randomBytes } from 'node:crypto';

if (process.env.NODE_ENV !== 'test') throw new Error('CI secrets are for a disposable test environment');
const makeSecret = () => randomBytes(32).toString('base64');
const settings = {
  SECURITY_KEY: makeSecret(),
  FIELD_KEYS: JSON.stringify({ [process.env.FIELD_ACTIVE_KEY ?? 'ci']: makeSecret() }),
  DEMO_PASSWORD: makeSecret()
};
for (const [name, value] of Object.entries(settings)) console.log(name + '=' + value);
