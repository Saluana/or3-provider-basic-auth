import { createHmac, timingSafeEqual } from 'node:crypto';
import { setCookie, getCookie, deleteCookie, type H3Event } from 'h3';
import { getBasicAuthConfig } from './config';
import {
  ACCESS_COOKIE_NAME,
  ACCESS_COOKIE_PATH,
  LEGACY_REFRESH_COOKIE_PATH,
  REFRESH_COOKIE_NAME,
  REFRESH_COOKIE_PATH
} from '../../lib/constants';

const REFRESH_PROOF_COOKIE_NAME = 'or3_refresh_proof';

function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

function scopedCookieName(name: string): string {
  const scope = process.env.OR3_PLUGIN_DEV_COOKIE_SCOPE;
  return scope ? `${name}_${scope}` : name;
}

export function accessCookieName(): string {
  return scopedCookieName(ACCESS_COOKIE_NAME);
}

export function refreshCookieName(): string {
  return scopedCookieName(REFRESH_COOKIE_NAME);
}

function refreshProof(token: string): string {
  return createHmac('sha256', getBasicAuthConfig().refreshSecret)
    .update('or3-basic-auth:refresh-grace-proof:v1:')
    .update(token)
    .digest('base64url');
}

/** Only a browser issued both cookies can recover an already-rotated refresh token. */
export function hasRefreshGraceProof(event: H3Event, token: string): boolean {
  const proof = getCookie(event, scopedCookieName(REFRESH_PROOF_COOKIE_NAME));
  if (!proof || Buffer.byteLength(proof) !== 43) return false;
  return timingSafeEqual(Buffer.from(proof), Buffer.from(refreshProof(token)));
}

function refreshCookieBase() {
  return {
    httpOnly: true as const,
    sameSite: 'lax' as const,
    secure: isProduction()
  };
}

export function setAccessCookie(event: H3Event, token: string, maxAgeSeconds: number): void {
  setCookie(event, accessCookieName(), token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProduction(),
    path: ACCESS_COOKIE_PATH,
    maxAge: maxAgeSeconds
  });
}

export function setRefreshCookie(event: H3Event, token: string, maxAgeSeconds: number): void {
  // Drop legacy-path cookie so browsers don't keep a stale refresh token around.
  deleteCookie(event, refreshCookieName(), {
    ...refreshCookieBase(),
    path: LEGACY_REFRESH_COOKIE_PATH
  });

  const options = { ...refreshCookieBase(), path: REFRESH_COOKIE_PATH, maxAge: maxAgeSeconds };
  setCookie(event, refreshCookieName(), token, options);
  setCookie(event, scopedCookieName(REFRESH_PROOF_COOKIE_NAME), refreshProof(token), options);
}

export function clearAuthCookies(event: H3Event): void {
  deleteCookie(event, accessCookieName(), {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProduction(),
    path: ACCESS_COOKIE_PATH
  });

  const options = { ...refreshCookieBase(), path: REFRESH_COOKIE_PATH };
  deleteCookie(event, refreshCookieName(), options);
  deleteCookie(event, scopedCookieName(REFRESH_PROOF_COOKIE_NAME), options);

  deleteCookie(event, refreshCookieName(), {
    ...refreshCookieBase(),
    path: LEGACY_REFRESH_COOKIE_PATH
  });
}
