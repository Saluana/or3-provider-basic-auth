import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hashPassword } from '../password';
import {
  createAccount,
  createAccountAndSession,
  createAuthSession,
  findAccountByEmail,
  findSessionById,
  isSessionUsable,
  rotateSession,
  updatePasswordAndRevokeSessions,
  revokeAllSessionsForAccount
} from '../session-store';
import { hashRefreshToken } from '../jwt';
import { getBasicAuthDb, resetBasicAuthDbForTests } from '../../db/client';

function applyRuntimeConfigStub() {
  (globalThis as typeof globalThis & { useRuntimeConfig?: unknown }).useRuntimeConfig = () => ({
    auth: {
      enabled: true,
      provider: 'basic-auth'
    }
  });
}

describe('session store', () => {
  beforeEach(() => {
    vi.useRealTimers();
    process.env.OR3_BASIC_AUTH_DB_PATH = ':memory:';
    process.env.OR3_BASIC_AUTH_JWT_SECRET = 'test-jwt-secret';
    process.env.OR3_BASIC_AUTH_REFRESH_SECRET = 'test-refresh-secret';
    resetBasicAuthDbForTests();
    applyRuntimeConfigStub();
  });

  it('rotates refresh sessions and revokes the old session', async () => {
    const account = createAccount({
      email: 'user@example.com',
      passwordHash: await hashPassword('pw-12345678')
    });

    const originalToken = 'refresh-token-a';
    createAuthSession({
      accountId: account.id,
      sessionId: 'sid-a',
      refreshTokenHash: hashRefreshToken(originalToken),
      expiresAtMs: Date.now() + 60_000
    });

    const result = rotateSession({
      currentSessionId: 'sid-a',
      currentRefreshHash: hashRefreshToken(originalToken),
      newSessionId: 'sid-b',
      newRefreshHash: hashRefreshToken('refresh-token-b'),
      newRefreshToken: 'refresh-token-b',
      newExpiresAtMs: Date.now() + 120_000
    });

    expect(result.ok).toBe(true);
    expect(findSessionById('sid-a')?.revoked_at).not.toBeNull();
    expect(isSessionUsable(findSessionById('sid-b'))).toBe(true);
  });

  it('prunes expired rows and preserves 10,000 live sessions during rotation', async () => {
    const account = createAccount({
      email: 'bounded@example.com',
      passwordHash: await hashPassword('pw-12345678')
    });
    const now = Date.now();

    createAuthSession({
      accountId: account.id,
      sessionId: 'expired-session',
      refreshTokenHash: hashRefreshToken('expired-token'),
      expiresAtMs: now - 1
    });
    createAuthSession({
      accountId: account.id,
      sessionId: 'current-session',
      refreshTokenHash: hashRefreshToken('current-token'),
      expiresAtMs: now + 60 * 60_000
    });

    expect(findSessionById('expired-session')).toBeNull();

    const db = getBasicAuthDb();
    const insert = db.prepare(
      `INSERT INTO basic_auth_sessions (
        id, account_id, refresh_token_hash, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?)`
    );
    db.transaction(() => {
      for (let index = 1; index < 10_000; index += 1) {
        insert.run(`filler-${index}`, account.id, 'filler-hash', now + 60 * 60_000, now);
      }
    })();

    const countSessions = () =>
      (
        db
          .prepare('SELECT COUNT(*) AS count FROM basic_auth_sessions WHERE account_id = ?')
          .get(account.id) as { count: number }
      ).count;
    expect(countSessions()).toBe(10_000);

    const rotation = {
      currentSessionId: 'current-session',
      currentRefreshHash: hashRefreshToken('current-token'),
      newSessionId: 'successor',
      newRefreshHash: hashRefreshToken('next'),
      newRefreshToken: 'next',
      newExpiresAtMs: now + 60 * 60_000,
      nowMs: now,
      graceMs: 30_000
    };
    expect(rotateSession(rotation).ok).toBe(true);
    expect(isSessionUsable(findSessionById('filler-1'))).toBe(true);
    expect(rotateSession({ ...rotation, hasGraceProof: true })).toMatchObject({
      ok: true, reused: true, sessionId: 'successor'
    });
    expect(countSessions()).toBe(10_001);
  });

  it('upgrades a populated v3 database without blocking on the expired backlog', () => {
    const dir = mkdtempSync(join(tmpdir(), 'basic-auth-v3-'));
    process.env.OR3_BASIC_AUTH_DB_PATH = join(dir, 'auth.sqlite');
    try {
      const account = createAccount({ email: 'migration@example.com', passwordHash: 'hash' });
      const db = getBasicAuthDb();
      db.exec('DROP TRIGGER basic_auth_sessions_bound_before_insert; PRAGMA user_version = 3');
      const now = Date.now();
      const insert = db.prepare(`INSERT INTO basic_auth_sessions
        (id, account_id, refresh_token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`);
      db.transaction(() => {
        for (let i = 0; i < 1000; i++) insert.run(String(i), account.id, 'hash', now - 1, now - 100);
        insert.run('live', account.id, 'hash', now + 60_000, now);
      })();
      resetBasicAuthDbForTests();
      const migrated = getBasicAuthDb();
      expect(migrated.pragma('user_version', { simple: true })).toBe(4);
      const expired = migrated.prepare('SELECT count(*) FROM basic_auth_sessions WHERE expires_at <= ?').pluck();
      expect(expired.get(now)).toBe(1000);
      for (let i = 1; i <= 4; i++) {
        createAuthSession({
          accountId: account.id, sessionId: 'new-' + i, refreshTokenHash: 'hash', expiresAtMs: now + 60_000
        });
        expect(expired.get(now)).toBe(Math.max(0, 1000 - i * 256));
      }
      expect(isSessionUsable(findSessionById('live'))).toBe(true);
    } finally {
      resetBasicAuthDbForTests();
      process.env.OR3_BASIC_AUTH_DB_PATH = ':memory:';
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls account creation back when session creation fails', async () => {
    const existing = createAccount({
      email: 'existing@example.com',
      passwordHash: await hashPassword('pw-12345678')
    });
    createAuthSession({
      accountId: existing.id,
      sessionId: 'duplicate-session-id',
      refreshTokenHash: hashRefreshToken('existing-refresh-token'),
      expiresAtMs: Date.now() + 60_000
    });

    expect(() =>
      createAccountAndSession({
        account: {
          id: 'new-account-id',
          email: 'new@example.com',
          passwordHash: 'new-password-hash'
        },
        session: {
          accountId: 'new-account-id',
          sessionId: 'duplicate-session-id',
          refreshTokenHash: hashRefreshToken('new-refresh-token'),
          expiresAtMs: Date.now() + 60_000
        }
      })
    ).toThrow();

    expect(findAccountByEmail('new@example.com')).toBeNull();
  });

  it('reuses successor tokens for concurrent refresh within the grace window', async () => {
    const account = createAccount({
      email: 'user@example.com',
      passwordHash: await hashPassword('pw-12345678')
    });

    const now = Date.now();
    createAuthSession({
      accountId: account.id,
      sessionId: 'sid-a',
      refreshTokenHash: hashRefreshToken('token-a'),
      expiresAtMs: now + 60_000
    });

    const first = rotateSession({
      currentSessionId: 'sid-a',
      currentRefreshHash: hashRefreshToken('token-a'),
      newSessionId: 'sid-b',
      newRefreshHash: hashRefreshToken('token-b'),
      newRefreshToken: 'token-b',
      newExpiresAtMs: now + 60_000,
      nowMs: now,
      graceMs: 30_000
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const concurrent = rotateSession({
      currentSessionId: 'sid-a',
      hasGraceProof: true,
      currentRefreshHash: hashRefreshToken('token-a'),
      newSessionId: 'sid-c',
      newRefreshHash: hashRefreshToken('token-c'),
      newRefreshToken: 'token-c',
      newExpiresAtMs: now + 60_000,
      nowMs: now + 1_000,
      graceMs: 30_000
    });

    expect(concurrent.ok).toBe(true);
    if (!concurrent.ok) return;
    expect(concurrent.reused).toBe(true);
    expect(concurrent.sessionId).toBe('sid-b');
    expect(concurrent.refreshToken).toBe('token-b');
    expect(isSessionUsable(findSessionById('sid-b'))).toBe(true);
    expect(findSessionById('sid-c')).toBeNull();
  });

  it('detects replay after the grace window and revokes all account sessions', async () => {
    const account = createAccount({
      email: 'user@example.com',
      passwordHash: await hashPassword('pw-12345678')
    });

    const now = Date.now();
    createAuthSession({
      accountId: account.id,
      sessionId: 'sid-a',
      refreshTokenHash: hashRefreshToken('token-a'),
      expiresAtMs: now + 60_000
    });

    const rotation = rotateSession({
      currentSessionId: 'sid-a',
      currentRefreshHash: hashRefreshToken('token-a'),
      newSessionId: 'sid-b',
      newRefreshHash: hashRefreshToken('token-b'),
      newRefreshToken: 'token-b',
      newExpiresAtMs: now + 60_000,
      nowMs: now,
      graceMs: 30_000
    });
    expect(rotation.ok).toBe(true);

    const replay = rotateSession({
      currentSessionId: 'sid-a',
      hasGraceProof: true,
      currentRefreshHash: hashRefreshToken('token-a'),
      newSessionId: 'sid-c',
      newRefreshHash: hashRefreshToken('token-c'),
      newRefreshToken: 'token-c',
      newExpiresAtMs: now + 60_000,
      nowMs: now + 31_000,
      graceMs: 30_000
    });

    expect(replay.ok).toBe(false);
    if (replay.ok) return;
    expect(replay.reason).toBe('replayed');

    expect(isSessionUsable(findSessionById('sid-b'))).toBe(false);
  });

  it('increments token version and revokes sessions after password changes', async () => {
    const account = createAccount({
      email: 'user@example.com',
      passwordHash: await hashPassword('pw-12345678')
    });

    createAuthSession({
      accountId: account.id,
      sessionId: 'sid-a',
      refreshTokenHash: hashRefreshToken('token-a'),
      expiresAtMs: Date.now() + 60_000
    });

    updatePasswordAndRevokeSessions(account.id, await hashPassword('new-password-123'));

    expect(isSessionUsable(findSessionById('sid-a'))).toBe(false);
  });

  it('revokes all sessions for an account', async () => {
    const account = createAccount({
      email: 'user@example.com',
      passwordHash: await hashPassword('pw-12345678')
    });

    createAuthSession({
      accountId: account.id,
      sessionId: 'sid-a',
      refreshTokenHash: hashRefreshToken('token-a'),
      expiresAtMs: Date.now() + 60_000
    });

    revokeAllSessionsForAccount(account.id);

    expect(isSessionUsable(findSessionById('sid-a'))).toBe(false);
  });
});
