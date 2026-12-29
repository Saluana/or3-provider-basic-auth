import { createHmac, timingSafeEqual } from 'node:crypto';
import { setCookie, getCookie, deleteCookie, type H3Event } from 'h3';
import { getBasicAuthConfig } from './config';
import {
  ACCESS_COOKIE_NAME,
  ACCESS_COOKIE_PATH,
  LEGACY_ACCESS_COOKIE_NAME,
  LEGACY_REFRESH_COOKIE_NAME,
  LEGACY_REFRESH_COOKIE_PATHS,
  LEGACY_REFRESH_PROOF_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  REFRESH_COOKIE_PATH,
  REFRESH_PROOF_COOKIE_NAME
} from '../../lib/constants';

function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

function developmentCookieName(name: string): string {
  const scope = process.env.OR3_PLUGIN_DEV_COOKIE_SCOPE;
  return scope ? `${name}_${scope}` : name;
}

function scopedCookieName(productionName: string, legacyName: string): string {
  return isProduction() ? productionName : developmentCookieName(legacyName);
}

export function accessCookieName(): string {
  return scopedCookieName(ACCESS_COOKIE_NAME, LEGACY_ACCESS_COOKIE_NAME);
}

export function refreshCookieName(): string {
  return scopedCookieName(REFRESH_COOKIE_NAME, LEGACY_REFRESH_COOKIE_NAME);
}

function refreshProofCookieName(): string {
  return scopedCookieName(REFRESH_PROOF_COOKIE_NAME, LEGACY_REFRESH_PROOF_COOKIE_NAME);
}

function refreshProof(token: string): string {
  return createHmac('sha256', getBasicAuthConfig().refreshSecret)
    .update('or3-basic-auth:refresh-grace-proof:v1:')
    .update(token)
    .digest('base64url');
}

/** Only a browser issued both cookies can recover an already-rotated refresh token. */
export function hasRefreshGraceProof(event: H3Event, token: string): boolean {
  const proof = getCookie(event, refreshProofCookieName());
  if (!proof || Buffer.byteLength(proof) !== 43) return false;
  return timingSafeEqual(Buffer.from(proof), Buffer.from(refreshProof(token)));
}

function refreshCookieBase() {
  return {
    httpOnly: true as const,
    sameSite: 'lax' as const,
    secure: isProduction(),
    path: REFRESH_COOKIE_PATH
  };
}

function deleteCookieAtPaths(event: H3Event, name: string, paths: readonly string[]): void {
  for (const path of paths) {
    deleteCookie(event, name, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProduction(),
      path
    });
  }
}

function clearUnprefixedProductionCookies(event: H3Event): void {
  if (!isProduction()) return;

  deleteCookieAtPaths(event, developmentCookieName(LEGACY_ACCESS_COOKIE_NAME), [ACCESS_COOKIE_PATH]);
  deleteCookieAtPaths(
    event,
    developmentCookieName(LEGACY_REFRESH_COOKIE_NAME),
    [REFRESH_COOKIE_PATH, ...LEGACY_REFRESH_COOKIE_PATHS]
  );
  deleteCookieAtPaths(
    event,
    developmentCookieName(LEGACY_REFRESH_PROOF_COOKIE_NAME),
    [REFRESH_COOKIE_PATH, ...LEGACY_REFRESH_COOKIE_PATHS]
  );
}

export function setAccessCookie(event: H3Event, token: string, maxAgeSeconds: number): void {
  if (isProduction()) {
    deleteCookieAtPaths(
      event,
      developmentCookieName(LEGACY_ACCESS_COOKIE_NAME),
      [ACCESS_COOKIE_PATH]
    );
  }
  setCookie(event, accessCookieName(), token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProduction(),
    path: ACCESS_COOKIE_PATH,
    maxAge: maxAgeSeconds
  });
}

export function setRefreshCookie(event: H3Event, token: string, maxAgeSeconds: number): void {
  // Drop old-path and unprefixed cookies without ever accepting them as input.
  if (isProduction()) {
    deleteCookieAtPaths(
      event,
      developmentCookieName(LEGACY_REFRESH_COOKIE_NAME),
      [REFRESH_COOKIE_PATH, ...LEGACY_REFRESH_COOKIE_PATHS]
    );
    deleteCookieAtPaths(
      event,
      developmentCookieName(LEGACY_REFRESH_PROOF_COOKIE_NAME),
      [REFRESH_COOKIE_PATH, ...LEGACY_REFRESH_COOKIE_PATHS]
    );
  } else {
    deleteCookieAtPaths(event, refreshCookieName(), LEGACY_REFRESH_COOKIE_PATHS);
  }

  const options = { ...refreshCookieBase(), maxAge: maxAgeSeconds };
  setCookie(event, refreshCookieName(), token, options);
  setCookie(event, refreshProofCookieName(), refreshProof(token), options);
}

export function clearAuthCookies(event: H3Event): void {
  deleteCookie(event, accessCookieName(), {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProduction(),
    path: ACCESS_COOKIE_PATH
  });

  const options = refreshCookieBase();
  deleteCookie(event, refreshCookieName(), options);
  deleteCookie(event, refreshProofCookieName(), options);

  if (!isProduction()) {
    deleteCookieAtPaths(event, refreshCookieName(), LEGACY_REFRESH_COOKIE_PATHS);
    deleteCookieAtPaths(
      event,
      refreshProofCookieName(),
      LEGACY_REFRESH_COOKIE_PATHS
    );
  }
  clearUnprefixedProductionCookies(event);
}
