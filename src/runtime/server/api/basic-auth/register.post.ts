import { randomUUID } from 'node:crypto';
import { useRuntimeConfig } from '#imports';
import { createError, defineEventHandler, setCookie, type H3Event } from 'h3';
import { USERNAME, loginKey } from '../../../login';
import { consumeChallenge, sendChallenge, signupMailer } from '../../lib/signup-verification';
import { z } from 'zod';
import { getAuthWorkspaceStore } from '~~/server/auth/store/registry';
import {
  getInviteTokenFromEvent,
  resolveRegistrationMode,
  validateInviteRegistration,
  type RegistrationDecision,
  type RegistrationMode
} from '~~/server/auth/registration';
import { setAccessCookie, setRefreshCookie } from '../../lib/cookies';
import { getBasicAuthConfig } from '../../lib/config';
import {
  createInvalidRequestError,
  createInvalidCredentialsError
} from '../../lib/errors';
import { signAccessToken, signRefreshToken, hashRefreshToken } from '../../lib/jwt';
import { hashPassword } from '../../lib/password';
import { enforceBasicAuthRateLimit } from '../../lib/rate-limit';
import {
  createAccountAndSession,
  findAccountByEmail,
  normalizeEmail,
  getSessionMetadataFromEvent
} from '../../lib/session-store';
import { enforceMutationOriginPolicy } from '../../lib/request-security';
import { newPasswordFitsBcrypt } from '../../../password-policy';
import { assertBasicAuthReady, noStore, parseBodyWithSchema } from './_helpers';

const registerSchema = z
  .object({
    email: z.string().email().max(320).optional(),
    username: z.string().trim().regex(USERNAME).optional(),
    contactEmail: z.string().email().max(320).optional(),
    challenge: z.string().uuid().optional(),
    code: z.string().regex(/^\d{8}$/).optional(),
    password: z.string().min(8).max(512).refine(newPasswordFitsBcrypt, {
      message: 'Password is too long. Please shorten it.'
    }),
    confirmPassword: z.string().min(8).max(512).refine(newPasswordFitsBcrypt, {
      message: 'Password is too long. Please shorten it.'
    }),
    displayName: z.string().trim().min(1).max(120).optional(),
    inviteToken: z.string().trim().min(1).max(4096).optional()
  })
  .refine(value => Boolean(value.email) !== Boolean(value.username))
  .refine(value => !value.contactEmail || value.username)
  .refine(value => Boolean(value.challenge) === Boolean(value.code) && (!value.code || value.email))
  .refine((value) => value.password === value.confirmPassword, {
    message: 'Passwords must match'
  });

function mapRegistrationErrorToHttp(
  reason: Extract<RegistrationDecision, { allowed: false }>['reason'],
  mode: RegistrationMode
): never {
  if (reason === 'disabled') {
    throw createError({
      statusCode: 403,
      statusMessage: 'Registration is currently disabled. Please contact an administrator.'
    });
  }
  if (reason === 'invite_secret_missing' || reason === 'invite_unsupported') {
    throw createError({
      statusCode: 503,
      statusMessage: 'Invite-only registration is temporarily unavailable.'
    });
  }
  if (reason === 'invite_email_mismatch') {
    throw createError({
      statusCode: 403,
      statusMessage: 'This invitation is for a different email address. Check for typos or use the email that received the invite.'
    });
  }
  if (reason === 'invite_required') {
    throw createError({ statusCode: 403, statusMessage: 'Enter an invite code to create an account.' });
  }
  // Open registration treats the code as optional, so clearing it is a way forward.
  const nextStep = mode === 'open'
    ? 'Clear the invite code to sign up without one, or ask for a new invitation.'
    : reason === 'invite_expired'
      ? 'Ask for a new invitation.'
      : 'Check your invite link or ask for a new invitation.';
  const invalidMessage = reason === 'invite_expired'
    ? 'This invitation has expired.'
    : 'This invite code isn\'t valid. It may be mistyped, already used, or cancelled.';
  throw createError({ statusCode: 403, statusMessage: `${invalidMessage} ${nextStep}` });
}

export async function handleRegister(event: H3Event) {
  assertBasicAuthReady(event);
  noStore(event);
  enforceMutationOriginPolicy(event);
  enforceBasicAuthRateLimit(event, 'basic-auth:register');

  const body = await parseBodyWithSchema(event, registerSchema);
  const email = body.email ? normalizeEmail(body.email) : undefined;
  const key = loginKey(email ?? body.username!);

  const runtimeConfig = useRuntimeConfig();
  const mode = resolveRegistrationMode(runtimeConfig);

  if (mode === 'disabled') {
    mapRegistrationErrorToHttp('disabled', mode);
  }

  const inviteToken = body.inviteToken ?? getInviteTokenFromEvent(event);
  let inviteCookie: string | null = null;
  if (mode === 'invite_only' && !inviteToken) {
    mapRegistrationErrorToHttp('invite_required', mode);
  }

  if (inviteToken) {
    // An unrelated retained team cookie can be cleared by the host. Never
    // supply an optional contact address to invitation validation.
    const syncConfig = runtimeConfig as {
      sync?: { provider?: string };
      public?: { sync?: { provider?: string } };
    };
    const storeId =
      syncConfig.sync?.provider ??
      syncConfig.public?.sync?.provider ??
      'convex';
    const store = getAuthWorkspaceStore(storeId);
    if (!store) {
      mapRegistrationErrorToHttp('invite_unsupported', mode);
    }
    const decision = await validateInviteRegistration({
      event,
      store,
      mode,
      email: email ?? '',
      inviteToken: body.inviteToken
    });
    if (!decision.allowed) {
      mapRegistrationErrorToHttp(decision.reason, mode);
    }
    if (decision.invite && !email) mapRegistrationErrorToHttp('invite_email_mismatch', mode);
    inviteCookie = decision.invite ? decision.invite.cookieValue ?? decision.invite.token : null;
  }

  if (!inviteCookie) {
    if (mode !== 'open') mapRegistrationErrorToHttp('invite_required', mode);
    const mailer = await signupMailer(event);
    if (mailer) {
      if (!email) throw createError({ statusCode: 400, statusMessage: 'Enter your email to verify this account.' });
      if (!body.challenge) return sendChallenge(email, mailer);
      consumeChallenge(email, body.challenge, body.code!);
    } else if (email) {
      throw createError({ statusCode: 400, statusMessage: 'Choose a username or enter an invitation code to register with email.' });
    }
  }

  const existing = findAccountByEmail(key);
  if (existing) {
    throw createInvalidCredentialsError();
  }

  const passwordHash = await hashPassword(body.password);

  const config = getBasicAuthConfig();
  if (config.refreshTtlSeconds <= 0 || config.accessTtlSeconds <= 0) {
    throw createInvalidRequestError();
  }

  const displayName = body.displayName?.trim() || body.username || null;
  const accountId = randomUUID();
  const sessionId = randomUUID();
  const refreshToken = await signRefreshToken({
    sub: accountId,
    sid: sessionId,
    ver: 0
  });

  const accessToken = await signAccessToken({
    sub: accountId,
    sid: sessionId,
    ver: 0,
    email,
    display_name: displayName
  });

  createAccountAndSession({
    unverifiedContact: body.contactEmail,
    account: {
      id: accountId,
      email: key,
      passwordHash,
      displayName
    },
    session: {
      accountId,
      sessionId,
      refreshTokenHash: hashRefreshToken(refreshToken),
      expiresAtMs: Date.now() + config.refreshTtlSeconds * 1000,
      metadata: getSessionMetadataFromEvent(event)
    }
  });

  setAccessCookie(event, accessToken, config.accessTtlSeconds);
  setRefreshCookie(event, refreshToken, config.refreshTtlSeconds);

  if (inviteCookie) {
    setCookie(event, 'or3_invite_token', inviteCookie, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      maxAge: 10 * 60,
    });
  }

  return { ok: true };
}

export default defineEventHandler(handleRegister);
