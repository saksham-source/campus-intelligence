import { consumeAllocation, consumeEnrollment, solveTimetableAdapter } from './timetable-records.js';
import { deliverScheduleNotice, prepareScheduleNotice } from './schedule-notices.js';
import { legacyImportAdapter } from './legacy-exchange.js';
import { gatewayRefundAdapter } from './finance-corrections.js';
import { gatewayCaptureAdapter } from './payment-gateway.js';
import { enrollmentAdapter } from './admission-enrollment.js';
import { setTimeout } from 'node:timers/promises';
import { bankImportAdapter } from './bank-reconciliation.js';
import { config } from './config.js';
import { connect, verifyRuntimeRole } from './db.js';
import { makeWorker } from './jobs.js';
import { createStorage, storageAdapters } from './storage.js';
import { errorReporter, log } from './telemetry.js';

let pool;
let report = ({ event, code }) => log(event, { level: 'error', code });
try {
  const settings = config();
  report = errorReporter(settings);
  pool = connect(settings.DATABASE_URL, settings);
  await verifyRuntimeRole(pool);
  const stop = new AbortController();
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => stop.abort());
  const storage = createStorage(settings);
  const runOnce = makeWorker({
    pool, report, adapters: {
      ...storageAdapters(settings, storage),
      gateway_refund:gatewayRefundAdapter(settings),
      payment_gateway:gatewayCaptureAdapter(settings),
      legacy_exchange:legacyImportAdapter(settings),
      bank_statement:bankImportAdapter(settings),
      // The approval event is available for later modules; the foundation has no downstream side effects.
      'record.approved': async () => {},
      'record.corrected': async () => {},
      first_instalment_paid: enrollmentAdapter,
      student_enrolled: consumeEnrollment,
      allocation_approved: consumeAllocation,
      timetable_solve: solveTimetableAdapter,
      timetable_published: prepareScheduleNotice,
      timetable_notice_ready: prepareScheduleNotice,
      schedule_notice_delivery: deliverScheduleNotice
    }
  });
  log('worker.started');
  while (!stop.signal.aborted) {
    try { await runOnce(); }
    catch { report({ event: 'worker.cycle_failed', code: 'CHECK_DATABASE' }); }
    await setTimeout(1500, undefined, { signal: stop.signal }).catch(error => {
      if (error.name !== 'AbortError') throw error;
    });
  }
} catch {
  report({ event: 'worker.startup_failed', code: 'CHECK_CONFIG_AND_RUNTIME_ROLE' });
  process.exitCode = 1;
} finally {
  await pool?.end();
}
