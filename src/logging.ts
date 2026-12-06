import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';

const oidcPaths = new Set(['/.well-known/openid-configuration', '/auth', '/token', '/jwks', '/me', '/session/end']);

export function logEvent(
  event: string,
  fields: Record<string, string | number | undefined>,
  level: 'info' | 'warn' | 'error' = 'info',
) {
  console[level](JSON.stringify({ time: new Date().toISOString(), level, event, ...fields }));
}

export const logRequest: RequestHandler = (req, res, next) => {
  const requestId = randomUUID();
  const started = performance.now();
  const path = req.path;
  res.setHeader('X-Request-ID', requestId);

  const report = (aborted: boolean) => {
    const route = typeof req.route?.path === 'string' ? req.route.path
      : oidcPaths.has(path) ? path
      : /^\/auth\/[^/]+$/.test(path) ? '/auth/:uid'
      : '(unmatched)';
    const status = aborted ? undefined : res.statusCode;
    logEvent(aborted ? 'http.aborted' : 'http.response', {
      requestId, method: req.method, route, status, durationMs: Math.round(performance.now() - started),
    }, status && status >= 500 ? 'error' : aborted ? 'warn' : 'info');
  };
  res.once('finish', () => report(false));
  res.once('close', () => { if (!res.writableFinished) report(true); });
  next();
};
