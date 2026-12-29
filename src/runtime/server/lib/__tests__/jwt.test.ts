import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import type { H3Event } from 'h3';
import {
  getAccessTokenFromEvent,
  getRefreshTokenFromEvent,
  hashRefreshToken,
  signAccessToken,
  signRefreshToken,
  verifyAccessToken,
  verifyRefreshToken
} from '../jwt';
import { clearAuthCookies, setAccessCookie, setRefreshCookie } from '../cookies';

function applyRuntimeConfigStub() {
  (globalThis as typeof globalThis & { useRuntimeConfig?: unknown }).useRuntimeConfig = () => ({
    auth: {
      enabled: true,
      provider: 'basic-auth'
    }
  });
}

describe('jwt helpers', () => {
  let originalNodeEnv: string | undefined;

  beforeEach(() => {
    originalNodeEnv = process.env.NODE_ENV;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    process.env.OR3_BASIC_AUTH_JWT_SECRET = 'test-jwt-secret';
    process.env.OR3_BASIC_AUTH_REFRESH_SECRET = 'test-refresh-secret';
    process.env.OR3_BASIC_AUTH_ACCESS_TTL_SECONDS = '1';
    process.env.OR3_BASIC_AUTH_REFRESH_TTL_SECONDS = '10';
    process.env.OR3_BASIC_AUTH_DB_PATH = ':memory:';
    delete process.env.OR3_PLUGIN_DEV_COOKIE_SCOPE;
    applyRuntimeConfigStub();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.OR3_PLUGIN_DEV_COOKIE_SCOPE;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  });

  it('signs and verifies access tokens', async () => {
    const token = await signAccessToken({
      sub: 'user-1',
      sid: 'session-1',
      ver: 0,
      email: 'user@example.com'
    });

    const claims = await verifyAccessToken(token);

    expect(claims?.sub).toBe('user-1');
    expect(claims?.sid).toBe('session-1');
    expect(claims?.ver).toBe(0);
    expect(claims?.typ).toBe('access');
  });

  it('rejects access token after expiry', async () => {
    const token = await signAccessToken({
      sub: 'user-1',
      sid: 'session-1',
      ver: 0
    });

    vi.setSystemTime(new Date('2026-01-01T00:00:02.000Z'));

    await expect(verifyAccessToken(token)).resolves.toBeNull();
  });

  it('signs and verifies refresh tokens', async () => {
    const token = await signRefreshToken({
      sub: 'user-1',
      sid: 'session-1',
      ver: 2
    });

    const claims = await verifyRefreshToken(token);

    expect(claims?.sub).toBe('user-1');
    expect(claims?.sid).toBe('session-1');
    expect(claims?.ver).toBe(2);
    expect(claims?.typ).toBe('refresh');
    expect(typeof claims?.jti).toBe('string');
  });

  it('rejects refresh tokens signed with another secret', async () => {
    const token = await signRefreshToken({
      sub: 'user-1',
      sid: 'session-1',
      ver: 0
    });

    process.env.OR3_BASIC_AUTH_REFRESH_SECRET = 'different-secret';

    await expect(verifyRefreshToken(token)).resolves.toBeNull();
  });

  it('rejects tokens signed with unsupported algorithms', async () => {
    const token = jwt.sign(
      {
        sid: 'session-1',
        ver: 0,
        typ: 'access'
      },
      process.env.OR3_BASIC_AUTH_JWT_SECRET!,
      {
        algorithm: 'HS384',
        subject: 'user-1',
        expiresIn: 60
      }
    );

    await expect(verifyAccessToken(token)).resolves.toBeNull();
  });

  it('extracts access token from cookie header', () => {
    const event = {
      node: {
        req: {
          headers: {
            cookie: 'or3_access=token-123; other=value'
          }
        }
      }
    } as unknown as Parameters<typeof getAccessTokenFromEvent>[0];

    expect(getAccessTokenFromEvent(event)).toBe('token-123');
  });

  it('reads only the cookie for the active plugin development profile', () => {
    process.env.OR3_PLUGIN_DEV_COOKIE_SCOPE = 'profile1';
    const event = {
      node: { req: { headers: { cookie: 'or3_access=ordinary; or3_access_profile1=local; or3_access_profile2=other' } } }
    } as unknown as Parameters<typeof getAccessTokenFromEvent>[0];

    expect(getAccessTokenFromEvent(event)).toBe('local');
    process.env.OR3_PLUGIN_DEV_COOKIE_SCOPE = 'profile2';
    expect(getAccessTokenFromEvent(event)).toBe('other');
  });

  it('accepts only the host-prefixed access cookie in production', () => {
    process.env.NODE_ENV = 'production';
    const event = {
      node: {
        req: {
          headers: {
            cookie: 'or3_access=attacker; __Host-or3_access=application'
          }
        }
      }
    } as unknown as Parameters<typeof getAccessTokenFromEvent>[0];

    expect(getAccessTokenFromEvent(event)).toBe('application');
    event.node.req.headers.cookie = 'or3_access=attacker';
    expect(getAccessTokenFromEvent(event)).toBeNull();
  });

  it('reads refresh cookies only on their server-side endpoints', () => {
    const event = {
      node: {
        req: {
          url: '/api/private',
          headers: { cookie: 'or3_refresh=refresh-token' }
        }
      }
    } as unknown as Parameters<typeof getRefreshTokenFromEvent>[0];

    expect(getRefreshTokenFromEvent(event)).toBeNull();
    event.node.req.url = '/api/basic-auth/refresh';
    expect(getRefreshTokenFromEvent(event)).toBe('refresh-token');
  });

  it('issues production auth cookies with the host-prefix contract', () => {
    process.env.NODE_ENV = 'production';
    const cookies: string[] = [];
    const event = {
      node: {
        res: {
          getHeader: () => cookies,
          setHeader: (_name: string, value: string | string[]) => {
            cookies.splice(0, cookies.length, ...[value].flat());
          },
          removeHeader: () => { cookies.length = 0; },
          appendHeader: (_name: string, value: string) => { cookies.push(value); }
        }
      }
    } as unknown as H3Event;

    setAccessCookie(event, 'access', 60);
    setRefreshCookie(event, 'refresh', 120);

    const issued = cookies.filter(cookie => !cookie.split(';', 1)[0]?.endsWith('='));
    expect(issued.map(cookie => cookie.split('=')[0])).toEqual([
      '__Host-or3_access',
      '__Host-or3_refresh',
      '__Host-or3_refresh_proof'
    ]);
    expect(issued.every(cookie => /; Secure/i.test(cookie))).toBe(true);
    expect(issued.every(cookie => /; Path=\/(?:;|$)/i.test(cookie))).toBe(true);
    expect(issued.every(cookie => !/; Domain=/i.test(cookie))).toBe(true);

    cookies.length = 0;
    clearAuthCookies(event);
    const cleared = cookies.filter(cookie => cookie.startsWith('__Host-'));
    expect(cleared).toHaveLength(3);
    for (const cookie of cleared) {
      expect(cookie).toContain('Max-Age=0');
      expect(cookie).toContain('Secure');
      expect(cookie).toMatch(/; Path=\/(?:;|$)/);
      expect(cookie).not.toContain('Domain=');
    }
  });

  it('requires a new production sign-in for an unprefixed refresh cookie', () => {
    process.env.NODE_ENV = 'production';
    const event = {
      node: { req: { originalUrl: '/api/auth/session', url: '/', headers: { cookie: 'or3_refresh=old' } } }
    } as unknown as H3Event;
    expect(getRefreshTokenFromEvent(event)).toBeNull();
    event.node.req.headers.cookie += '; __Host-or3_refresh=current';
    expect(getRefreshTokenFromEvent(event)).toBe('current');
  });

  it('hashes refresh tokens deterministically', () => {
    const first = hashRefreshToken('abc123');
    const second = hashRefreshToken('abc123');

    expect(first).toBe(second);
    expect(first).toHaveLength(64);
  });
});
