import { randomUUID } from 'node:crypto';
import type { H3Event } from 'h3';
import type { BasicAuthAccount } from '../db/schema';
import { getBasicAuthConfig } from './config';
import { setAccessCookie, setRefreshCookie } from './cookies';
import { createInvalidRequestError } from './errors';
import { hashRefreshToken, signAccessToken, signRefreshToken } from './jwt';
import { createAuthSession, getSessionMetadataFromEvent } from './session-store';

/** A new session for someone who has already been checked, with its cookies on this response. */
export async function startSession(event: H3Event, account: BasicAuthAccount): Promise<void> {
  const config = getBasicAuthConfig();
  if (config.refreshTtlSeconds <= 0 || config.accessTtlSeconds <= 0) {
    throw createInvalidRequestError();
  }

  const sessionId = randomUUID();
  const refreshToken = await signRefreshToken({
    sub: account.id,
    sid: sessionId,
    ver: account.token_version
  });

  createAuthSession({
    accountId: account.id,
    sessionId,
    refreshTokenHash: hashRefreshToken(refreshToken),
    expiresAtMs: Date.now() + config.refreshTtlSeconds * 1000,
    metadata: getSessionMetadataFromEvent(event)
  });

  const accessToken = await signAccessToken({
    sub: account.id,
    sid: sessionId,
    ver: account.token_version,
    email: account.email,
    display_name: account.display_name
  });

  setAccessCookie(event, accessToken, config.accessTtlSeconds);
  setRefreshCookie(event, refreshToken, config.refreshTtlSeconds);
}
