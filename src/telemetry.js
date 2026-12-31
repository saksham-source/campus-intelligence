import * as Sentry from '@sentry/node';

export function log(event, { level = 'info', request_id, status, method, duration_ms, code } = {}) {
  console[level === 'error' ? 'error' : 'log'](JSON.stringify({
    timestamp: new Date().toISOString(), level, event, request_id, status, method, duration_ms, code
  }));
}

export function errorReporter(settings) {
  if (settings.SENTRY_DSN) {
    Sentry.init({
      dsn: settings.SENTRY_DSN,
      environment: settings.NODE_ENV,
      defaultIntegrations: false,
      sendDefaultPii: false,
      beforeSend(event) {
        return {
          event_id: event.event_id, timestamp: event.timestamp, level: event.level, environment: event.environment,
          platform: 'node', message: event.message, tags: event.tags, fingerprint: event.fingerprint
        };
      }
    });
  }
  return ({ event, request_id, code }) => {
    log(event, { level: 'error', request_id, code });
    if (settings.SENTRY_DSN) Sentry.captureMessage(event, {
      level: 'error', tags: { request_id, code }, fingerprint: [event, code ?? 'unknown']
    });
  };
}
