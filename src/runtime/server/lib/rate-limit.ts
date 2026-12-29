import { useRuntimeConfig } from '#imports';
import { createError, setResponseHeader, type H3Event } from 'h3';
import {
  getClientIp as getProxyClientIp,
  normalizeProxyTrustConfig
} from './request-identity';
import { getBasicAuthDb } from '../db/client';

type Operation =
  | 'basic-auth:sign-in'
  | 'basic-auth:register'
  | 'basic-auth:refresh'
  | 'basic-auth:sign-out'
  | 'basic-auth:change-password';

interface RateLimitRule {
  windowMs: number;
  maxRequests: number;
}

interface Entry {
  timestamps: number[];
}

type RateLimitBackend = 'sqlite' | 'memory';

const RULES: Record<Operation, RateLimitRule> = {
  'basic-auth:sign-in': { windowMs: 60_000, maxRequests: 20 },
  'basic-auth:register': { windowMs: 60_000, maxRequests: 10 },
  'basic-auth:refresh': { windowMs: 60_000, maxRequests: 120 },
  'basic-auth:sign-out': { windowMs: 60_000, maxRequests: 60 },
  'basic-auth:change-password': { windowMs: 60_000, maxRequests: 20 }
};

const store = new Map<string, Entry>();
const MAX_WINDOW_MS = Math.max(...Object.values(RULES).map((rule) => rule.windowMs));
const SWEEP_INTERVAL_MS = 60_000;
let lastSweepAt = 0;
const RATE_LIMIT_BACKEND_ENV = 'OR3_BASIC_AUTH_RATE_LIMIT_BACKEND';
const DEFAULT_RATE_LIMIT_BACKEND: RateLimitBackend = 'sqlite';

function getClientIp(event: H3Event): string {
  const runtimeConfig = useRuntimeConfig(event);
  const proxyConfig = normalizeProxyTrustConfig(runtimeConfig.security?.proxy);
  return getProxyClientIp(event, proxyConfig) ?? event.node.req.socket.remoteAddress ?? 'unknown';
}

function getKey(subject: string, operation: Operation): string {
  return `${subject}:${operation}`;
}

function getWindowKey(subject: string, operation: Operation, windowStartMs: number): string {
  return `${subject}:${operation}:${windowStartMs}`;
}

function resolveRateLimitBackend(): RateLimitBackend {
  const raw = (process.env[RATE_LIMIT_BACKEND_ENV] ?? '').trim().toLowerCase();
  if (raw === 'memory') return 'memory';
  return DEFAULT_RATE_LIMIT_BACKEND;
}

function pruneRateLimitStore(now: number): void {
  if (now - lastSweepAt < SWEEP_INTERVAL_MS) {
    return;
  }

  const cutoff = now - MAX_WINDOW_MS;
  for (const [key, entry] of store) {
    const recent = entry.timestamps.filter((timestamp) => timestamp > cutoff);
    if (recent.length === 0) {
      store.delete(key);
      continue;
    }

    entry.timestamps = recent;
  }

  lastSweepAt = now;
}

function pruneSqliteRateLimitStore(now: number): void {
  if (now - lastSweepAt < SWEEP_INTERVAL_MS) {
    return;
  }

  getBasicAuthDb()
    .prepare('DELETE FROM basic_auth_rate_limits WHERE updated_at <= ?')
    .run(now - MAX_WINDOW_MS);

  lastSweepAt = now;
}

function enforceInMemoryRateLimit(event: H3Event, operation: Operation, now: number): void {
  enforceInMemoryRateLimitForSubject(event, operation, getClientIp(event), now);
}

function enforceInMemoryRateLimitForSubject(
  event: H3Event,
  operation: Operation,
  subject: string,
  now: number
): void {
  pruneRateLimitStore(now);

  const key = getKey(subject, operation);
  const rule = RULES[operation];
  const windowStart = now - rule.windowMs;

  const current = store.get(key) ?? { timestamps: [] };
  const recent = current.timestamps.filter((timestamp) => timestamp > windowStart);

  if (recent.length >= rule.maxRequests) {
    const oldest = recent[0] ?? now;
    const retryAfterMs = Math.max(0, oldest + rule.windowMs - now);
    const retryAfterSeconds = Math.ceil(retryAfterMs / 1000);

    setResponseHeader(event, 'Retry-After', retryAfterSeconds);
    setResponseHeader(event, 'X-RateLimit-Limit', String(rule.maxRequests));
    setResponseHeader(event, 'X-RateLimit-Remaining', '0');

    throw createError({
      statusCode: 429,
      statusMessage: 'Too many requests'
    });
  }

  recent.push(now);
  store.set(key, { timestamps: recent });

  setResponseHeader(event, 'X-RateLimit-Limit', String(rule.maxRequests));
  setResponseHeader(
    event,
    'X-RateLimit-Remaining',
    String(Math.max(0, rule.maxRequests - recent.length))
  );
}

function enforceSqliteRateLimit(event: H3Event, operation: Operation, now: number): void {
  enforceSqliteRateLimitForSubject(event, operation, getClientIp(event), now);
}

function enforceSqliteRateLimitForSubject(
  event: H3Event,
  operation: Operation,
  subject: string,
  now: number
): void {
  pruneSqliteRateLimitStore(now);

  const rule = RULES[operation];
  const windowStart = Math.floor(now / rule.windowMs) * rule.windowMs;
  const windowKey = getWindowKey(subject, operation, windowStart);
  const db = getBasicAuthDb();

  const loadCount = db.prepare(
    'SELECT request_count FROM basic_auth_rate_limits WHERE key = ?'
  );
  const insertCount = db.prepare(`
    INSERT INTO basic_auth_rate_limits (key, subject, operation, window_started_at, request_count, updated_at)
    VALUES (?, ?, ?, ?, 1, ?)
  `);
  const incrementCount = db.prepare(`
    UPDATE basic_auth_rate_limits
    SET request_count = request_count + 1, updated_at = ?
    WHERE key = ?
  `);

  const evaluate = db.transaction(() => {
    const existing = loadCount.get(windowKey) as { request_count: number } | undefined;
    if (!existing) {
      insertCount.run(windowKey, subject, operation, windowStart, now);
      return { blocked: false, requestCount: 1 };
    }

    if (existing.request_count >= rule.maxRequests) {
      return { blocked: true, requestCount: existing.request_count };
    }

    incrementCount.run(now, windowKey);
    return { blocked: false, requestCount: existing.request_count + 1 };
  });

  const result = evaluate.immediate();
  if (result.blocked) {
    const retryAfterMs = Math.max(0, windowStart + rule.windowMs - now);
    const retryAfterSeconds = Math.ceil(retryAfterMs / 1000);
    setResponseHeader(event, 'Retry-After', retryAfterSeconds);
    setResponseHeader(event, 'X-RateLimit-Limit', String(rule.maxRequests));
    setResponseHeader(event, 'X-RateLimit-Remaining', '0');
    throw createError({
      statusCode: 429,
      statusMessage: 'Too many requests'
    });
  }

  setResponseHeader(event, 'X-RateLimit-Limit', String(rule.maxRequests));
  setResponseHeader(
    event,
    'X-RateLimit-Remaining',
    String(Math.max(0, rule.maxRequests - result.requestCount))
  );
}

export function enforceBasicAuthRateLimit(event: H3Event, operation: Operation): void {
  const now = Date.now();
  if (resolveRateLimitBackend() === 'memory') {
    enforceInMemoryRateLimit(event, operation, now);
    return;
  }

  enforceSqliteRateLimit(event, operation, now);
}

/** Stable account quota that cannot be bypassed by changing client addresses. */
export function enforceBasicAuthAccountRateLimit(
  event: H3Event,
  operation: Operation,
  accountId: string
): void {
  const now = Date.now();
  const subject = `account:${accountId}`;
  if (resolveRateLimitBackend() === 'memory') {
    enforceInMemoryRateLimitForSubject(event, operation, subject, now);
    return;
  }

  enforceSqliteRateLimitForSubject(event, operation, subject, now);
}

export function resetBasicAuthRateLimitStore(): void {
  store.clear();
  lastSweepAt = 0;
  try {
    getBasicAuthDb().prepare('DELETE FROM basic_auth_rate_limits').run();
  } catch {
    // Ignore DB initialization errors in test cleanup paths.
  }
}

export function getBasicAuthRateLimitStoreSizeForTests(): number {
  if (resolveRateLimitBackend() === 'memory') {
    return store.size;
  }

  try {
    const row = getBasicAuthDb()
      .prepare('SELECT COUNT(*) as count FROM basic_auth_rate_limits')
      .get() as { count: number } | undefined;
    return row?.count ?? 0;
  } catch {
    return 0;
  }
}
