import { campusOperationsRoutes } from './campus-operations.js';
import { timetableRoutes } from './timetable-routes.js';
import { workloadRoutes } from './workload-routes.js';
import { financePlanningRoutes } from './finance-planning.js';
import { legacyExchangeRoutes } from './legacy-exchange.js';
import { paymentGatewayRoutes, paymentWebhook } from './payment-gateway.js';
import { decidePaymentApproval, paymentAdjustmentRoutes, withdrawPaymentApproval } from './fee-reversal-workflow.js';
import { receiptRoutes } from './fee-receipts.js';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import { publicAdmissionsRoutes } from './admissions-public.js';
import { admissionDecisionRoutes } from './admission-decisions.js';
import { applicationRoutes } from './applications.js';
import { documentRoutes, documentView } from './application-documents.js';
import { campusMasterRoutes } from './campus-masters.js';
import { documentAssistanceRoutes } from './document-assistance.js';
import { bankRoutes } from './bank-reconciliation.js';
import { feeLedgerRoutes } from './fee-ledger.js';
import { enrollmentWorkspaceRoutes } from './enrollment-workspace.js';
import { financeReportRoutes } from './finance-reports.js';
import { financeCorrectionRoutes } from './finance-corrections.js';
import { admissionsWorkspaceRoutes } from './admissions-workspace.js';
import { campusReportRoutes, overviewRoutes } from './campus-reports.js';
import { enquiryRoutes } from './enquiries.js';
import { retentionRoutes } from './retention.js';
import { adminRoutes } from './admin.js';
import { authRoutes, registerSessionRoutes, secured } from './auth.js';
import { one } from './db.js';
import { scheduleNoticeRoutes } from './schedule-notices.js';
import { Problem } from './errors.js';
import { jobRoutes } from './jobs.js';
import { recordRoutes } from './records.js';
import { hashPassword, token } from './security.js';
import { fileRoutes, maxFileBytes } from './storage.js';
import { log } from './telemetry.js';

const apiRoot = '/api/v1';
const requestStatus = new Map([
  ['entity.parse.failed', [400, 'INVALID_JSON', 'Send valid JSON.']],
  ['entity.too.large', [413, 'BODY_TOO_LARGE', 'This request is too large.']],
  ['encoding.unsupported', [415, 'ENCODING_UNSUPPORTED', 'Send the request without compression.']],
  ['charset.unsupported', [415, 'ENCODING_UNSUPPORTED', 'Use UTF-8 for JSON requests.']],
  ['request.size.invalid', [400, 'INVALID_REQUEST', 'The declared request size is incorrect.']],
  ['request.aborted', [400, 'INVALID_REQUEST', 'The request did not finish.']]
]);

function checkedHealth(pool, storage) {
  let nextCheck = 0;
  let recent;
  return async () => {
    if (Date.now() >= nextCheck) {
      nextCheck = Date.now() + 10000;
      recent = Promise.allSettled([
        one(pool, "SELECT last_seen > clock_timestamp()-interval '90 seconds' AS worker FROM campus.worker_health"),
        storage.probe()
      ]).then(([database, files]) => ({
        database: database.status === 'fulfilled',
        worker: database.status === 'fulfilled' && Boolean(database.value?.worker),
        storage: files.status === 'fulfilled'
      }));
    }
    return recent;
  };
}

export function createApp({ pool, settings, storage, report = () => {}, register, scanBankStatement, bankReceiptDate }) {
  const app = express();
  const health = checkedHealth(pool, storage);
  const api = express.Router();
  const secure = secured({ pool, settings });
  app.disable('x-powered-by');
  app.set('trust proxy', settings.TRUST_PROXY_HOPS);
  app.use((req, res, next) => {
    req.requestId = randomUUID();
    res.set('X-Request-ID', req.requestId);
    const start = performance.now();
    res.on('finish', () => log('http.request', {
      request_id: req.requestId, status: res.statusCode, method: req.method, duration_ms: Math.round(performance.now() - start)
    }));
    next();
  });
  app.use(helmet({
    contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'"],
      imgSrc: ["'self'",'blob:'], frameAncestors: ["'none'"], upgradeInsecureRequests: settings.production ? [] : null } },
    strictTransportSecurity: settings.production ? { maxAge: 31536000, includeSubDomains: true } : false,
    referrerPolicy: { policy: 'no-referrer' }
  }));
  app.get('/healthz', async (req, res) => {
    const checks = await health();
    const ok = Object.values(checks).every(Boolean);
    res.set('Cache-Control', 'no-store').status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'unavailable', checks });
  });
  app.use((req, res, next) => {
    if (settings.production && !req.secure) return next(new Problem(400, 'HTTPS_REQUIRED', 'Connect over HTTPS.'));
    next();
  });
  app.use(apiRoot, api);
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  paymentWebhook(api,{ pool,settings });
  api.post('/timetables',express.json({ limit:'384kb',inflate:false }));
  api.use(express.json({ limit: '32kb', inflate: false }));
  authRoutes(api, { pool, settings, dummyHash: hashPassword(token()) });
  registerSessionRoutes(api, secure, settings);
  adminRoutes(api, secure, settings);
  recordRoutes(api, secure, settings,{ decide:decidePaymentApproval,withdraw:withdrawPaymentApproval });
  jobRoutes(api, secure);
  const rawFiles = express.raw({ type: () => true, limit: maxFileBytes, inflate: false });
  fileRoutes(api, secure, settings, storage, rawFiles);
  publicAdmissionsRoutes(api, { pool, settings });
  campusMasterRoutes(api, secure);
  enquiryRoutes(api, secure, settings);
  admissionsWorkspaceRoutes(api, secure);
  applicationRoutes(api, secure, settings, documentView);
  admissionDecisionRoutes(api, secure, settings);
  feeLedgerRoutes(api, secure, settings);
  paymentGatewayRoutes(api, secure, settings);
  receiptRoutes(api, secure);
  paymentAdjustmentRoutes(api, secure, settings);
  financeReportRoutes(api, secure, settings);
  financePlanningRoutes(api, secure);
  legacyExchangeRoutes(api, secure, settings, scanBankStatement);
  enrollmentWorkspaceRoutes(api, secure, settings);
  workloadRoutes(api, secure);
  timetableRoutes(api, secure);
  scheduleNoticeRoutes(api, secure);
  campusOperationsRoutes(api, secure, { settings,storage,rawFiles });
  financeCorrectionRoutes(api, secure, settings);
  bankRoutes(api, secure, settings, rawFiles, scanBankStatement, bankReceiptDate);
  documentRoutes(api, secure, settings, storage, rawFiles);
  documentAssistanceRoutes(api, secure, settings, storage);
  campusReportRoutes(api, secure);
  overviewRoutes(api, secure);
  retentionRoutes(api, secure, settings);
  if (register) register(api, secure);
  api.use((req, res, next) => next(new Problem(404, 'NOT_FOUND', 'This endpoint could not be found.')));
  app.use(express.static(fileURLToPath(new URL('../public/', import.meta.url)), { dotfiles: 'deny', redirect: false }));
  app.use((req, res, next) => next(new Problem(404, 'NOT_FOUND', 'This page could not be found.')));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    let problem = error;
    if (!(error instanceof Problem)) {
      if (requestStatus.has(error.type)) problem = new Problem(...requestStatus.get(error.type));
      else if (['40P01','40001','55P03'].includes(error.code)) {
        problem = new Problem(409, 'CONCURRENT_CHANGE', 'Another request changed this data. Refresh and try again.');
      } else {
        const code = typeof error.code === 'string' && /^[A-Z0-9_]{2,24}$/.test(error.code) ? error.code : 'UNEXPECTED';
        report({ event: 'http.internal_error', request_id: req.requestId, code });
        problem = new Problem(503, 'UNAVAILABLE', 'The service is temporarily unavailable.');
      }
    }
    if (problem.retryAfter) res.set('Retry-After', String(problem.retryAfter));
    return res.set('Cache-Control', 'no-store').status(problem.status).json({
      error: { code: problem.code, message: problem.message, fields: problem.fields, request_id: req.requestId }
    });
  });
  return app;
}
