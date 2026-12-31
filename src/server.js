import { createApp } from './app.js';
import { config } from './config.js';
import { connect, verifyRuntimeRole } from './db.js';
import { createStorage } from './storage.js';
import { errorReporter, log } from './telemetry.js';

let pool;
let report = ({ event, code }) => log(event, { level: 'error', code });
try {
  const settings = config();
  report = errorReporter(settings);
  pool = connect(settings.DATABASE_URL, settings);
  await verifyRuntimeRole(pool);
  const app = createApp({ pool, settings, storage: createStorage(settings), report });
  const server = app.listen(settings.PORT, settings.BIND_HOST, () => log('http.started'));
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.on('error', () => {
    report({ event: 'http.listen_failed', code: 'LISTEN_FAILED' });
    void pool.end();
    process.exitCode = 1;
  });
  for (const signal of ['SIGINT','SIGTERM']) {
    process.once(signal, () => server.close(() => void pool.end()));
  }
} catch {
  report({ event: 'http.startup_failed', code: 'CHECK_CONFIG_AND_RUNTIME_ROLE' });
  await pool?.end();
  process.exitCode = 1;
}
