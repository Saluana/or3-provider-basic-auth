import { randomUUID, timingSafeEqual } from 'node:crypto';
import { useRuntimeConfig } from '#imports';
import { getRequestHeader, type H3Event } from 'h3';
import type { BasicAuthAccount, BasicAuthSession } from '../db/schema';
import { createInvalidCredentialsError } from './errors';
import { getBasicAuthDb } from '../db/client';
import { REFRESH_ROTATION_GRACE_MS } from '../../lib/constants';
import {
  getClientIp as getProxyClientIp,
  normalizeProxyTrustConfig
} from './request-identity';
import { sealRotationGraceToken, unsealRotationGraceToken } from './rotation-grace';

export interface CreateAccountInput {
  id?: string;
  email: string;
  passwordHash: string;
  displayName?: string | null;
}

export interface SessionMetadata {
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface CreateSessionInput {
  accountId: string;
  sessionId: string;
  refreshTokenHash: string;
  expiresAtMs: number;
  rotatedFromSessionId?: string | null;
  metadata?: SessionMetadata;
}

export interface RotationInput {
  currentSessionId: string;
  currentRefreshHash: string;
  /** Verified for this predecessor, required only after its first rotation. */
  hasGraceProof?: boolean;
  newSessionId: string;
  newRefreshHash: string;
  /** Plaintext successor refresh token; sealed into the grace window for concurrent reuse. */
  newRefreshToken: string;
  newExpiresAtMs: number;
  metadata?: SessionMetadata;
  /** Injectable clock for tests. */
  nowMs?: number;
  /** Override grace window length for tests. */
  graceMs?: number;
}

export type RotationResult =
  | {
      ok: true;
      accountId: string;
      sessionId: string;
      reused: boolean;
      /** Present when `reused` is true — the already-issued successor refresh token. */
      refreshToken?: string;
    }
  | {
      ok: false;
      reason: 'not_found' | 'expired' | 'revoked' | 'replayed' | 'stale';
    };

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function toHexBuffer(value: string): Buffer {
  return Buffer.from(value, 'hex');
}

function safeHexEquals(left: string, right: string): boolean {
  if (left.length !== right.length) return false;

  const leftBuffer = toHexBuffer(left);
  const rightBuffer = toHexBuffer(right);

  if (leftBuffer.length !== rightBuffer.length) return false;

  return timingSafeEqual(leftBuffer, rightBuffer);
}

export function getSessionMetadataFromEvent(event: H3Event): SessionMetadata {
  const proxyConfig = normalizeProxyTrustConfig(useRuntimeConfig(event).security?.proxy);
  return {
    ipAddress: getProxyClientIp(event, proxyConfig) ?? event.node.req.socket.remoteAddress ?? null,
    userAgent: getRequestHeader(event, 'user-agent') ?? null
  };
}

export function findAccountByEmail(email: string): BasicAuthAccount | null {
  const db = getBasicAuthDb();
  const row = db
    .prepare('SELECT * FROM basic_auth_accounts WHERE email = ? LIMIT 1')
    .get(normalizeEmail(email)) as BasicAuthAccount | undefined;
  return row ?? null;
}

export function findAccountById(id: string): BasicAuthAccount | null {
  const db = getBasicAuthDb();
  const row = db
    .prepare('SELECT * FROM basic_auth_accounts WHERE id = ? LIMIT 1')
    .get(id) as BasicAuthAccount | undefined;
  return row ?? null;
}

export function createAccount(input: CreateAccountInput): BasicAuthAccount {
  const db = getBasicAuthDb();
  const now = Date.now();

  const account: BasicAuthAccount = {
    id: input.id ?? randomUUID(),
    email: normalizeEmail(input.email),
    password_hash: input.passwordHash,
    display_name: input.displayName ?? null,
    token_version: 0,
    created_at: now,
    updated_at: now
  };

  db.prepare(
    `INSERT INTO basic_auth_accounts (
      id, email, password_hash, display_name, token_version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    account.id,
    account.email,
    account.password_hash,
    account.display_name,
    account.token_version,
    account.created_at,
    account.updated_at
  );

  return account;
}

export function createAccountAndSession(input: {
  account: CreateAccountInput & { id: string };
  unverifiedContact?: string;
  session: CreateSessionInput;
}): { account: BasicAuthAccount; session: BasicAuthSession } {
  const db = getBasicAuthDb();
  return db.transaction(() => {
    // Another request may have completed while this one hashed its password.
    if (findAccountByEmail(input.account.email)) throw createInvalidCredentialsError();
    const account = createAccount(input.account);
    if (input.unverifiedContact) {
      db.prepare('INSERT INTO basic_auth_contacts (account_id, unverified_email) VALUES (?, ?)')
        .run(account.id, normalizeEmail(input.unverifiedContact));
    }
    if (input.session.accountId !== account.id) {
      throw new Error('Session account does not match the account being created');
    }
    const session = createAuthSession(input.session);
    return { account, session };
  }).immediate();
}

export function ensureBootstrapAccount(input: CreateAccountInput): BasicAuthAccount {
  const existing = findAccountByEmail(input.email);
  if (existing) return existing;
  return createAccount(input);
}

export function createAuthSession(input: CreateSessionInput): BasicAuthSession {
  const db = getBasicAuthDb();
  const createdAt = Date.now();

  const row: BasicAuthSession = {
    id: input.sessionId,
    account_id: input.accountId,
    refresh_token_hash: input.refreshTokenHash,
    expires_at: input.expiresAtMs,
    revoked_at: null,
    created_at: createdAt,
    rotated_from_session_id: input.rotatedFromSessionId ?? null,
    replaced_by_session_id: null,
    rotation_grace_until: null,
    rotation_grace_refresh_token: null,
    ip_address: input.metadata?.ipAddress ?? null,
    user_agent: input.metadata?.userAgent ?? null
  };

  db.prepare(
    `INSERT INTO basic_auth_sessions (
      id, account_id, refresh_token_hash, expires_at, revoked_at, created_at,
      rotated_from_session_id, replaced_by_session_id,
      rotation_grace_until, rotation_grace_refresh_token,
      ip_address, user_agent
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.id,
    row.account_id,
    row.refresh_token_hash,
    row.expires_at,
    row.revoked_at,
    row.created_at,
    row.rotated_from_session_id,
    row.replaced_by_session_id,
    row.rotation_grace_until,
    row.rotation_grace_refresh_token,
    row.ip_address,
    row.user_agent
  );

  return row;
}

export function findSessionById(sessionId: string): BasicAuthSession | null {
  const db = getBasicAuthDb();
  const row = db
    .prepare('SELECT * FROM basic_auth_sessions WHERE id = ? LIMIT 1')
    .get(sessionId) as BasicAuthSession | undefined;
  return row ?? null;
}

export function revokeSessionById(sessionId: string, revokedAtMs = Date.now()): void {
  const db = getBasicAuthDb();
  db.prepare(
    'UPDATE basic_auth_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?'
  ).run(revokedAtMs, sessionId);
}

/**
 * Revoke a session and every successor it was rotated into, clearing rotation
 * grace on each. A replayed rotated refresh token therefore cannot recover its
 * successor after sign-out.
 */
export function revokeSessionChain(sessionId: string, revokedAtMs = Date.now()): void {
  const db = getBasicAuthDb();
  db.transaction(() => {
    const visited = new Set<string>();
    let currentId: string | null = sessionId;
    while (currentId && !visited.has(currentId)) {
      visited.add(currentId);
      const session = findSessionById(currentId);
      if (!session) break;
      db.prepare(
        `UPDATE basic_auth_sessions
         SET revoked_at = COALESCE(revoked_at, ?),
             rotation_grace_until = NULL,
             rotation_grace_refresh_token = NULL
         WHERE id = ?`
      ).run(revokedAtMs, currentId);
      currentId = session.replaced_by_session_id;
    }
  })();
}

/** First usable session walking from `sessionId` through rotation successors. */
export function findUsableSessionInChain(sessionId: string): BasicAuthSession | null {
  const visited = new Set<string>();
  let current = findSessionById(sessionId);
  while (current && !visited.has(current.id)) {
    if (isSessionUsable(current)) return current;
    visited.add(current.id);
    current = current.replaced_by_session_id
      ? findSessionById(current.replaced_by_session_id)
      : null;
  }
  return null;
}

export function revokeAllSessionsForAccount(accountId: string, revokedAtMs = Date.now()): void {
  const db = getBasicAuthDb();
  db.prepare(
    `UPDATE basic_auth_sessions
     SET revoked_at = COALESCE(revoked_at, ?),
         rotation_grace_until = NULL,
         rotation_grace_refresh_token = NULL
     WHERE account_id = ?`
  ).run(revokedAtMs, accountId);
}

function recoverRotatedSession(
  session: BasicAuthSession,
  isSameTokenHash: boolean,
  hasGraceProof: boolean,
  now: number
): RotationResult {
  if (!session.replaced_by_session_id || !isSameTokenHash) {
    return { ok: false, reason: 'revoked' };
  }
  if (!hasGraceProof) return { ok: false, reason: 'stale' };

  // Logout and password changes clear the grace record deliberately.
  if (session.rotation_grace_until === null || !session.rotation_grace_refresh_token) {
    return { ok: false, reason: 'revoked' };
  }
  if (session.rotation_grace_until <= now) {
    revokeAllSessionsForAccount(session.account_id, now);
    return { ok: false, reason: 'replayed' };
  }

  const successor = findSessionById(session.replaced_by_session_id);
  if (!isSessionUsable(successor)) return { ok: false, reason: 'stale' };
  const refreshToken = unsealRotationGraceToken(session.rotation_grace_refresh_token);
  if (!refreshToken) return { ok: false, reason: 'stale' };

  return {
    ok: true,
    reused: true,
    accountId: session.account_id,
    sessionId: session.replaced_by_session_id,
    refreshToken
  };
}

export function rotateSession(input: RotationInput): RotationResult {
  const db = getBasicAuthDb();
  // Serialize the eligibility read with the replacement write across SQLite connections.
  return db.transaction((): RotationResult => {
    const now = input.nowMs ?? Date.now();
    const currentSession = findSessionById(input.currentSessionId);
    if (!currentSession) return { ok: false, reason: 'not_found' };

    if (currentSession.expires_at <= now) {
      revokeSessionById(currentSession.id, now);
      return { ok: false, reason: 'expired' };
    }

    const isSameTokenHash = safeHexEquals(currentSession.refresh_token_hash, input.currentRefreshHash);
    if (currentSession.revoked_at !== null) {
      return recoverRotatedSession(currentSession, isSameTokenHash, input.hasGraceProof === true, now);
    }
    if (!isSameTokenHash) {
      revokeAllSessionsForAccount(currentSession.account_id, now);
      return { ok: false, reason: 'replayed' };
    }

    const sealedGraceToken = sealRotationGraceToken(input.newRefreshToken);
    createAuthSession({
      accountId: currentSession.account_id,
      sessionId: input.newSessionId,
      refreshTokenHash: input.newRefreshHash,
      expiresAtMs: input.newExpiresAtMs,
      rotatedFromSessionId: currentSession.id,
      metadata: input.metadata
    });

    const graceMs = input.graceMs ?? REFRESH_ROTATION_GRACE_MS;
    db.prepare(
      `UPDATE basic_auth_sessions
       SET revoked_at = ?,
           replaced_by_session_id = ?,
           rotation_grace_until = ?,
           rotation_grace_refresh_token = ?
       WHERE id = ?`
    ).run(now, input.newSessionId, now + graceMs, sealedGraceToken, currentSession.id);

    return {
      ok: true,
      reused: false,
      accountId: currentSession.account_id,
      sessionId: input.newSessionId
    };
  }).immediate();
}

export function updatePasswordAndRevokeSessions(accountId: string, newPasswordHash: string): void {
  const db = getBasicAuthDb();
  const now = Date.now();

  db.transaction(() => {
    db.prepare(
      `UPDATE basic_auth_accounts
       SET password_hash = ?, token_version = token_version + 1, updated_at = ?
       WHERE id = ?`
    ).run(newPasswordHash, now, accountId);

    revokeAllSessionsForAccount(accountId, now);
  })();
}

export function isSessionUsable(session: BasicAuthSession | null): boolean {
  if (!session) return false;
  if (session.revoked_at !== null) return false;
  if (session.expires_at <= Date.now()) return false;
  return true;
}
