import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, createHmac } from 'node:crypto';
import { createServer, IncomingMessage, request, ServerResponse } from 'node:http';
import { Socket, type AddressInfo } from 'node:net';
import { createApp, createEvent, eventHandler, toNodeListener } from 'h3';
import { hashPassword } from '../../../lib/password';
import { createAccount, findAccountByEmail } from '../../../lib/session-store';
import optionsHandler from '../registration-options.get';
import type { SignupMailer } from '../../../lib/signup-verification';
import { getBasicAuthDb, resetBasicAuthDbForTests } from '../../../db/client';
import { resetBasicAuthRateLimitStore } from '../../../lib/rate-limit';
import { handleSignIn } from '../sign-in.post';
import registerHandler from '../register.post';
import { handleRefresh } from '../refresh.post';
import { handleSignOut } from '../sign-out.post';
import { handleChangePassword } from '../change-password.post';
import { basicAuthProvider } from '../../../auth/basic-auth-provider';
import { validateInviteRegistration } from '~~/server/auth/registration';
import type { AuthWorkspaceStore } from '~~/server/auth/store/types';

type CookieJar = Map<string, string>;

let getMailer: (() => Promise<SignupMailer | null>) | undefined;
let registrationMode: 'open' | 'invite_only' | 'disabled' = 'open';
const inviteStore = vi.hoisted(() => ({
  validateInvite: vi.fn(),
  acceptInviteAndProvisionUser: vi.fn(),
  acceptInviteWithPersonalWorkspace: vi.fn(),
  createSignupInvite: vi.fn(),
  listSignupInvites: vi.fn(),
  revokeSignupInvite: vi.fn(),
  validateSignupInvite: vi.fn(),
  acceptSignupInviteAndProvisionUser: vi.fn()
}));
const coreRuntimeConfig = vi.hoisted(() => ({
  auth: {
    registrationMode: 'open' as 'open' | 'invite_only' | 'disabled',
    invite: { tokenSecret: 'invite-secret' }
  }
}));

vi.mock('#imports', () => ({
  useRuntimeConfig: (...args: unknown[]) => {
    const runtimeConfig = (
      globalThis as typeof globalThis & {
        useRuntimeConfig?: (...runtimeArgs: unknown[]) => unknown;
      }
    ).useRuntimeConfig;
    return runtimeConfig ? runtimeConfig(...args) : coreRuntimeConfig;
  }
}));

vi.mock('~~/server/auth/store/registry', () => ({
  getAuthWorkspaceStore: () => inviteStore
}));

function createInviteToken(
  payload: { email: string; exp: number } & ({ workspaceId: string } | { purpose: 'signup'; invite_id: string }),
  secret: string
): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

function hashInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function makeInviteEvent(headers: Record<string, string> = {}) {
  const req = new IncomingMessage(new Socket());
  req.headers = headers;
  return createEvent(req, new ServerResponse(req));
}

function setRegistrationMode(mode: 'open' | 'invite_only' | 'disabled'): void {
  registrationMode = mode;
  coreRuntimeConfig.auth.registrationMode = mode;
}

function applyRuntimeConfigStub() {
  (globalThis as typeof globalThis & { useRuntimeConfig?: unknown }).useRuntimeConfig = () => ({
    auth: {
      enabled: true,
      provider: 'basic-auth',
      registrationMode,
      invite: {
        tokenSecret: 'invite-secret',
        tokenTtlSeconds: 3600,
      }
    },
    public: {
      sync: {
        provider: 'sqlite'
      }
    },
    security: {
      proxy: {
        trustProxy: false
      }
    }
  });
}

function getSetCookies(response: Response): string[] {
  const headerBag = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headerBag.getSetCookie === 'function') {
    return headerBag.getSetCookie();
  }

  const single = response.headers.get('set-cookie');
  return single ? [single] : [];
}

function applySetCookies(jar: CookieJar, setCookies: string[]): void {
  for (const cookie of setCookies) {
    const [pair] = cookie.split(';');
    if (!pair) continue;
    const [name, value] = pair.split('=');
    if (!name) continue;

    if (!value || value.length === 0) {
      jar.delete(name.trim());
      continue;
    }

    jar.set(name.trim(), value);
  }
}

function toCookieHeader(jar: CookieJar): string {
  return Array.from(jar.entries())
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
}

describe('basic-auth endpoint flow', () => {
  let server: ReturnType<typeof createServer> | null = null;
  let baseUrl = '';

  it('validates invite signatures and normalized email addresses', async () => {
    const cases = ['invite-email-match', 'invite-email-mismatch'] as const;
    inviteStore.validateInvite.mockResolvedValue({ ok: true });
    const token = createInviteToken({
      workspaceId: 'workspace-1',
      email: 'Invited@Example.Test',
      exp: Math.floor(Date.now() / 1000) + 60,
    }, 'invite-secret');

    for (const id of cases) {
      const decision = await validateInviteRegistration({
        event: makeInviteEvent(),
        store: inviteStore as unknown as AuthWorkspaceStore,
        mode: 'invite_only',
        email: id === 'invite-email-match'
          ? 'invited@example.test'
          : 'other@example.test',
        inviteToken: token,
      });
      expect(decision.allowed).toBe(id === 'invite-email-match');
    }
  });

  beforeEach(async () => {
    resetBasicAuthRateLimitStore();
    resetBasicAuthDbForTests();

    process.env.OR3_BASIC_AUTH_DB_PATH = ':memory:';
    process.env.OR3_BASIC_AUTH_JWT_SECRET = 'jwt-secret';
    process.env.OR3_BASIC_AUTH_REFRESH_SECRET = 'refresh-secret';
    process.env.OR3_BASIC_AUTH_ACCESS_TTL_SECONDS = '900';
    process.env.OR3_BASIC_AUTH_REFRESH_TTL_SECONDS = '3600';
    process.env.OR3_BASIC_AUTH_ROTATION_GRACE_MS = '50';

    setRegistrationMode('open');
    inviteStore.validateSignupInvite.mockReset().mockResolvedValue({ ok: true });
    inviteStore.validateInvite.mockReset().mockResolvedValue({
      ok: true,
      role: 'viewer'
    });
    inviteStore.acceptInviteAndProvisionUser.mockReset().mockResolvedValue({
      ok: true,
      userId: 'invited-user',
      role: 'viewer',
      createdUser: true
    });
    applyRuntimeConfigStub();

    createAccount({
      email: 'user@example.com',
      passwordHash: await hashPassword('password-1234'),
      displayName: 'Example User'
    });

    getMailer = undefined;
    const app = createApp();
    app.use(eventHandler(event => { event.context.or3SignupMailer = getMailer; }));
    app.use('/api/basic-auth/registration-options', optionsHandler);
    app.use('/api/basic-auth/register', registerHandler);
    app.use('/api/basic-auth/sign-in', eventHandler(handleSignIn));
    app.use('/api/basic-auth/refresh', eventHandler(handleRefresh));
    app.use('/api/basic-auth/sign-out', eventHandler(handleSignOut));
    app.use('/api/basic-auth/change-password', eventHandler(handleChangePassword));
    app.use(
      '/api/auth/session',
      eventHandler(async (event) => {
        const session = await basicAuthProvider.getSession(event);
        return { session };
      })
    );

    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => {
      server!.listen(0, '127.0.0.1', () => resolve());
    });

    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    if (server) {
      const activeServer = server;
      await new Promise<void>((resolve, reject) => {
        activeServer.close((error) => {
          if (error) reject(error);
          else resolve();
        });
        activeServer.closeAllConnections();
      });
    }
    server = null;
    baseUrl = '';
  });

  // Body-boundary failures: trust in Content-Length alone misses chunked bodies;
  // character counts miss multibyte bytes; destroying the socket too early hides
  // the 413; buffering until end lets a client keep the auth request alive.
  it.each(['sign-in', 'register'])('rejects oversized %s bodies before waiting for the upload to finish', async (endpoint) => {
    for (const framing of ['declared', 'chunked'] as const) {
      const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const upload = request(`${baseUrl}/api/basic-auth/${endpoint}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(framing === 'declared'
              ? { 'content-length': String(16 * 1024 + 1) }
              : { 'transfer-encoding': 'chunked' })
          }
        }, (response) => {
          let body = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => { body += chunk; });
          response.on('end', () => {
            resolve({ status: response.statusCode!, body });
            upload.destroy();
          });
          response.on('error', reject);
        });
        upload.on('error', reject);
        upload.setTimeout(2000, () => upload.destroy(new Error('Authentication waited for an oversized upload to finish')));
        upload.flushHeaders();
        // Fewer than 16 Ki characters, but more than 16 KiB of UTF-8 bytes.
        // Do not end the request: the limit must reject while it is streaming.
        if (framing === 'chunked') upload.write('é'.repeat(9 * 1024));
      });
      expect(result.status).toBe(413);
      expect(result.body).toContain('The request body is too large.');
    }
  });

  it.each([
    { type: 'application/json', body: JSON.stringify({ email: 'user@example.com', password: 'password-1234' }) },
    { type: 'application/json; charset=utf-8', body: JSON.stringify({ email: 'user@example.com', password: 'password-1234' }) },
    { type: 'application/x-www-form-urlencoded', body: 'email=user%40example.com&password=password-1234' }
  ])('preserves successful $type sign-in parsing', async ({ type, body }) => {
    const response = await fetch(`${baseUrl}/api/basic-auth/sign-in`, {
      method: 'POST',
      headers: { 'content-type': type, origin: baseUrl },
      body: type.startsWith('application/json') ? body.padEnd(16 * 1024, ' ') : body
    });
    expect(response.status).toBe(200);
    const jar: CookieJar = new Map();
    applySetCookies(jar, getSetCookies(response));
    const session = await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: toCookieHeader(jar) } });
    expect((await session.json()).session?.user?.email).toBe('user@example.com');
  });

  it('rejects malformed JSON and duplicate form credentials without creating a session', async () => {
    for (const input of [
      { type: 'application/json', body: '{"email":' },
      { type: 'application/x-www-form-urlencoded', body: 'email=user%40example.com&email=other%40example.com&password=password-1234' }
    ]) {
      const response = await fetch(`${baseUrl}/api/basic-auth/sign-in`, {
        method: 'POST',
        headers: { 'content-type': input.type },
        body: input.body
      });
      expect(response.status).toBe(400);
      expect(getSetCookies(response)).toEqual([]);
    }
  });

  it('recovers after an interrupted authentication upload', async () => {
    await new Promise<void>((resolve) => {
      const upload = request(`${baseUrl}/api/basic-auth/sign-in`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' }
      });
      upload.on('error', () => {});
      upload.on('close', resolve);
      upload.write('{"email":', () => upload.destroy());
    });
    const response = await fetch(`${baseUrl}/api/basic-auth/sign-in`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'user@example.com', password: 'password-1234' })
    });
    expect(response.status).toBe(200);
    expect(getSetCookies(response).some(cookie => cookie.startsWith('or3_access='))).toBe(true);
  });

  // A rejected cross-origin registration must not expire an existing login.
  it('preserves the signed-in session after a cross-origin registration attempt', async () => {
    const jar: CookieJar = new Map();
    const signedIn = await fetch(`${baseUrl}/api/basic-auth/sign-in`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ email: 'user@example.com', password: 'password-1234' })
    });
    expect(signedIn.status).toBe(200);
    applySetCookies(jar, getSetCookies(signedIn));
    const rejected = await fetch(`${baseUrl}/api/basic-auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://untrusted.example', cookie: toCookieHeader(jar) },
      body: 'email=attacker%40example.com'
    });
    expect(rejected.status).toBe(403);
    expect(getSetCookies(rejected)).toEqual([]);
    applySetCookies(jar, getSetCookies(rejected));
    const session = await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: toCookieHeader(jar) } });
    expect((await session.json()).session?.user?.email).toBe('user@example.com');
  });

  it('sign-in -> session resolution flow works', async () => {
    const jar: CookieJar = new Map();

    const signInResponse = await fetch(`${baseUrl}/api/basic-auth/sign-in`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: baseUrl
      },
      body: JSON.stringify({ email: 'user@example.com', password: 'password-1234' })
    });

    expect(signInResponse.status).toBe(200);
    applySetCookies(jar, getSetCookies(signInResponse));

    const sessionResponse = await fetch(`${baseUrl}/api/auth/session`, {
      headers: {
        cookie: toCookieHeader(jar)
      }
    });

    const payload = await sessionResponse.json();
    expect(payload.session?.provider).toBe('basic-auth');
    expect(payload.session?.user?.email).toBe('user@example.com');
  });

  function signup(fields: Record<string, string>) {
    return fetch(`${baseUrl}/api/basic-auth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ password: 'password-1234', confirmPassword: 'password-1234', ...fields })
    });
  }

  it('keeps a contact private and nonunique across registration, sign-in and session resolution', async () => {
    const contactEmail = 'contact@example.com';
    const options = await fetch(`${baseUrl}/api/basic-auth/registration-options`);
    expect(await options.json()).toEqual({ username: true });
    expect((await signup({ email: contactEmail })).status).toBe(400);
    expect((await signup({ username: contactEmail })).status).toBe(400);
    expect((await signup({ username: 'alice', email: contactEmail })).status).toBe(400);
    const registration = await signup({ username: 'Alice', contactEmail });
    expect(registration.status).toBe(200);
    expect((await signup({ username: 'alice' })).status).toBe(401);
    expect((await signup({ username: 'alice2', contactEmail })).status).toBe(200);
    expect((await signup({ username: 'alice3' })).status).toBe(200);
    expect(findAccountByEmail(contactEmail)).toBeNull();
    expect(getBasicAuthDb().prepare('SELECT count(*) AS n FROM basic_auth_contacts WHERE unverified_email = ?').get(contactEmail)).toEqual({ n: 2 });
    const login = await fetch(`${baseUrl}/api/basic-auth/sign-in`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ username: 'ALICE', password: 'password-1234' })
    });
    expect(login.status).toBe(200);
    for (const res of [registration, login]) {
      const jar: CookieJar = new Map();
      applySetCookies(jar, getSetCookies(res));
      const { session } = await (await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: toCookieHeader(jar) } })).json();
      expect(session.user.id).toBe(findAccountByEmail('local:alice')?.id);
      expect(session.user.email).toBeUndefined();
      expect(session.claims.email).toBeUndefined();
    }
  });

  it('never uses a contact email to accept an invitation', async () => {
    const contactEmail = 'invited@example.test';
    const inviteToken = createInviteToken({
      purpose: 'signup', invite_id: 'contact', email: contactEmail,
      exp: Math.floor(Date.now() / 1000) + 600
    }, 'invite-secret');
    const res = await signup({ username: 'alice', contactEmail, inviteToken });
    expect(res.status).toBe(403);
    expect(getSetCookies(res)).toEqual([]);
    expect(findAccountByEmail('local:alice')).toBeNull();
  });

  it('refuses username signup in restricted modes', async () => {
    for (const mode of ['disabled', 'invite_only'] as const) {
      setRegistrationMode(mode);
      expect((await signup({ username: 'private' })).status).toBe(403);
    }
    expect(findAccountByEmail('local:private')).toBeNull();
  });

  it('fails closed on a broken mailer, without exposing delivery details', async () => {
    const email = 'offline@example.com';
    getMailer = async () => async () => false;
    expect((await signup({ username: 'alice' })).status).toBe(400);
    expect((await signup({ email })).status).toBe(503);
    getMailer = async () => { throw new Error('private diagnostics'); };
    const res = await signup({ username: 'alice' });
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain('private diagnostics');
    expect(getBasicAuthDb().prepare('SELECT count(*) AS n FROM basic_auth_verifications').get()).toEqual({ n: 0 });
    expect(findAccountByEmail(email)).toBeNull();
  });

  it('limits attempts and rejects expired challenges without reserving the mailbox', async () => {
    let code = '';
    getMailer = async () => async message => { code = message.code; return true; };
    const email = 'expired@example.com';
    const { challenge } = await (await signup({ email })).json();
    const wrong = code === '00000000' ? '11111111' : '00000000';
    for (let i = 0; i < 5; i++) expect((await signup({ email, challenge, code: wrong })).status).toBe(403);
    expect((await signup({ email, challenge, code })).status).toBe(403);
    const retry = await (await signup({ email })).json();
    getBasicAuthDb().prepare('UPDATE basic_auth_verifications SET expires_at = 0').run();
    expect((await signup({ email, challenge: retry.challenge, code })).status).toBe(403);
    expect(findAccountByEmail(email)).toBeNull();
  });

  it('requires mailbox proof, then creates an account and authenticates once', async () => {
    const email = 'new-user@example.com';
    let code = '';
    getMailer = async () => async message => { code = message.code; return true; };
    const first = await signup({ email: email.toUpperCase() });
    expect(getSetCookies(first)).toEqual([]);
    const pending = await first.json();
    expect(pending).toEqual({ challenge: expect.any(String), verificationRequired: true, expiresAt: expect.any(Number) });
    expect(findAccountByEmail(email)).toBeNull();
    expect((await signup({ email: 'different@example.com', code, challenge: pending.challenge })).status).toBe(403);
    const jar: CookieJar = new Map();

    const register = await fetch(`${baseUrl}/api/basic-auth/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: baseUrl
      },
      body: JSON.stringify({
        email, challenge: pending.challenge, code,
        password: 'password-1234',
        confirmPassword: 'password-1234',
        displayName: 'New User'
      })
    });

    expect(register.status).toBe(200);
    expect((await signup({ email, challenge: pending.challenge, code })).status).toBe(403);
    const issued = getSetCookies(register);
    const proofCookie = issued.find(cookie => cookie.startsWith('or3_refresh_proof='));
    expect(proofCookie).toContain('HttpOnly');
    expect(proofCookie).toContain('Path=/api');
    applySetCookies(jar, issued);

    const sessionResponse = await fetch(`${baseUrl}/api/auth/session`, {
      headers: {
        cookie: toCookieHeader(jar)
      }
    });

    const payload = await sessionResponse.json();
    expect(payload.session?.provider).toBe('basic-auth');
    expect(payload.session?.user?.email).toBe('new-user@example.com');
  });

  it('rejects passwords beyond 72 UTF-8 bytes before creating an account', async () => {
    const password = 'é'.repeat(36) + 'x';
    const response = await fetch(`${baseUrl}/api/basic-auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({
        email: 'over-limit@example.com',
        password,
        confirmPassword: password
      })
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('Password is too long. Please shorten it.');
    expect(findAccountByEmail('over-limit@example.com')).toBeNull();
  });

  it.each([
    {
      label: 'garbage',
      email: 'garbage@example.com',
      token: 'not-a-signed-invite'
    },
    {
      label: 'expired',
      email: 'expired@example.com',
      token: createInviteToken(
        {
          workspaceId: 'ws-invite',
          email: 'expired@example.com',
          exp: Math.floor(Date.now() / 1000) - 60
        },
        'invite-secret'
      )
    }
  ])('rejects a $label invite before creating an account or session', async ({ email, token }) => {
    setRegistrationMode('invite_only');

    const response = await fetch(`${baseUrl}/api/basic-auth/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: baseUrl
      },
      body: JSON.stringify({
        email,
        password: 'password-1234',
        confirmPassword: 'password-1234',
        inviteToken: token
      })
    });

    expect(response.status).toBe(403);
    expect(findAccountByEmail(email)).toBeNull();
    expect(inviteStore.validateInvite).not.toHaveBeenCalled();
    expect(getSetCookies(response).join(';')).not.toContain('or3_access=');
    expect(getSetCookies(response).join(';')).not.toContain('or3_refresh=');
  });

  it('rejects a consumed invite before creating an account or session', async () => {
    setRegistrationMode('invite_only');
    const email = 'consumed@example.com';
    const token = createInviteToken(
      {
        workspaceId: 'ws-invite',
        email,
        exp: Math.floor(Date.now() / 1000) + 3600
      },
      'invite-secret'
    );
    inviteStore.validateInvite.mockResolvedValueOnce({
      ok: false,
      reason: 'already_used'
    });

    const response = await fetch(`${baseUrl}/api/basic-auth/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: baseUrl
      },
      body: JSON.stringify({
        email,
        password: 'password-1234',
        confirmPassword: 'password-1234',
        inviteToken: token
      })
    });

    expect(response.status).toBe(403);
    expect(inviteStore.validateInvite).toHaveBeenCalledWith({
      workspaceId: 'ws-invite',
      email,
      tokenHash: hashInviteToken(token)
    });
    expect(findAccountByEmail(email)).toBeNull();
    expect(getSetCookies(response).join(';')).not.toContain('or3_access=');
    expect(getSetCookies(response).join(';')).not.toContain('or3_refresh=');
  });

  it('rejects an invite for another normalized email before creating an account or session', async () => {
    setRegistrationMode('invite_only');
    const email = 'wrong-email@example.com';
    const token = createInviteToken(
      {
        workspaceId: 'ws-invite',
        email: 'intended@example.com',
        exp: Math.floor(Date.now() / 1000) + 3600
      },
      'invite-secret'
    );

    const response = await fetch(`${baseUrl}/api/basic-auth/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: baseUrl
      },
      body: JSON.stringify({
        email,
        password: 'password-1234',
        confirmPassword: 'password-1234',
        inviteToken: token
      })
    });

    expect(response.status).toBe(403);
    expect(inviteStore.validateInvite).not.toHaveBeenCalled();
    expect(findAccountByEmail(email)).toBeNull();
    expect(getSetCookies(response).join(';')).not.toContain('or3_access=');
    expect(getSetCookies(response).join(';')).not.toContain('or3_refresh=');
  });

  it.each(['form', 'header'] as const)('carries the validated %s team invite across registration', async (source) => {
    setRegistrationMode('invite_only');
    const email = 'INVITED@example.com';
    const token = createInviteToken(
      {
        workspaceId: 'ws-invite',
        email: 'invited@example.com',
        exp: Math.floor(Date.now() / 1000) + 3600
      },
      'invite-secret'
    );

    const headers: Record<string, string> = { 'content-type': 'application/json', origin: baseUrl };
    if (source === 'header') headers['x-or3-invite-token'] = token;
    const response = await fetch(`${baseUrl}/api/basic-auth/register`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        email,
        password: 'password-1234',
        confirmPassword: 'password-1234',
        ...(source === 'form' ? { inviteToken: token } : {})
      })
    });

    expect(response.status).toBe(200);
    expect(inviteStore.validateInvite).toHaveBeenCalledWith({
      workspaceId: 'ws-invite',
      email: 'invited@example.com',
      tokenHash: hashInviteToken(token)
    });
    expect(findAccountByEmail('invited@example.com')).not.toBeNull();
    expect(getSetCookies(response).join(';')).toContain('or3_access=');
    expect(getSetCookies(response).join(';')).toContain('or3_refresh=');
    const jar: CookieJar = new Map();
    applySetCookies(jar, getSetCookies(response));
    const decision = await validateInviteRegistration({
      event: makeInviteEvent(headers), store: inviteStore as unknown as AuthWorkspaceStore,
      mode: 'invite_only', email, inviteToken: token,
    });
    if (!decision.allowed || !decision.invite) throw new Error('The invite must still be pending after preflight');
    expect(jar.get('or3_invite_token')).toBe(decision.invite.cookieValue ?? token);
  });

  it('carries an explicit team invite header from password sign-in into the new session', async () => {
    const email = 'user@example.com';
    const token = createInviteToken({ workspaceId: 'team', email, exp: Math.floor(Date.now() / 1000) + 600 }, 'invite-secret');
    const headers = { 'content-type': 'application/json', origin: baseUrl, 'x-or3-invite-token': token };
    const response = await fetch(`${baseUrl}/api/basic-auth/sign-in`, {
      method: 'POST', headers, body: JSON.stringify({ email, password: 'password-1234' }),
    });
    expect(response.status).toBe(200);
    const jar: CookieJar = new Map();
    applySetCookies(jar, getSetCookies(response));
    const decision = await validateInviteRegistration({
      event: makeInviteEvent(headers), store: inviteStore as unknown as AuthWorkspaceStore,
      mode: 'open', email, inviteToken: token,
    });
    if (!decision.allowed || !decision.invite) throw new Error('A valid team invite is required');
    expect(jar.get('or3_invite_token')).toBe(decision.invite.cookieValue ?? token);
  });

  // Registration must reject the same effective invite as canonical session
  // resolution, before committing credentials or issuing session cookies.
  it.each(['cookie', 'header', 'query', 'referer'] as const)(
    'rejects a revoked signup invite from the %s in open mode without preclaiming the email',
    async (source) => {
      const email = 'revoked@example.test';
      const token = createInviteToken({ purpose: 'signup', invite_id: 'revoked', email, exp: Math.floor(Date.now() / 1000) + 3600 }, 'invite-secret');
      inviteStore.validateSignupInvite.mockResolvedValue({ ok: false, reason: 'revoked' });
      const headers: Record<string, string> = { 'content-type': 'application/json', origin: baseUrl };
      if (source === 'cookie') headers.cookie = `or3_invite_token=${token}`;
      if (source === 'header') headers['x-or3-invite-token'] = token;
      if (source === 'referer') headers.referer = `${baseUrl}/?invite=${token}`;
      const response = await fetch(`${baseUrl}/api/basic-auth/register${source === 'query' ? `?invite=${token}` : ''}`, {
        method: 'POST', headers,
        body: JSON.stringify({ email, password: 'password-1234', confirmPassword: 'password-1234' }),
      });
      expect(response.status).toBe(403);
      expect(findAccountByEmail(email)).toBeNull();
      expect(getSetCookies(response).join(';')).not.toMatch(/or3_(access|refresh)=/);
    }
  );

  it('rejects a cookie invite for another email before creating open-mode credentials', async () => {
    const token = createInviteToken({ purpose: 'signup', invite_id: 'wrong-email', email: 'intended@example.test', exp: Math.floor(Date.now() / 1000) + 3600 }, 'invite-secret');
    const email = 'other@example.test';
    const response = await fetch(`${baseUrl}/api/basic-auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: `or3_invite_token=${token}` },
      body: JSON.stringify({ email, password: 'password-1234', confirmPassword: 'password-1234' }),
    });
    expect(response.status).toBe(403);
    expect(findAccountByEmail(email)).toBeNull();
    expect(getSetCookies(response).join(';')).not.toMatch(/or3_(access|refresh)=/);
  });

  it('uses host account binding for a team-link cookie left for a different signup', async () => {
    const email = 'other-team-recipient@example.test';
    const token = createInviteToken({ workspaceId: 'team', email: 'intended@example.test', exp: Math.floor(Date.now() / 1000) + 600 }, 'invite-secret');
    const headers = { 'content-type': 'application/json', origin: baseUrl, cookie: `or3_invite_token=${token}` };
    const decision = await validateInviteRegistration({
      event: makeInviteEvent(headers), store: inviteStore as unknown as AuthWorkspaceStore, mode: 'open', email,
    });
    const response = await fetch(`${baseUrl}/api/basic-auth/register`, {
      method: 'POST', headers, body: JSON.stringify({ email, password: 'password-1234', confirmPassword: 'password-1234' }),
    });
    // A cleared stale cookie is ordinary open registration, never mailbox proof.
    expect(response.status).toBe(decision.allowed ? 400 : 403);
    expect(findAccountByEmail(email)).toBeNull();
    expect(getSetCookies(response).join(';')).not.toContain(`or3_invite_token=${token}`);
  });

  it.each(['open', 'invite_only'] as const)('carries a valid header invite into the session cookie in %s mode', async (mode) => {
    setRegistrationMode(mode);
    const email = 'header-invite@example.test';
    const token = createInviteToken({ purpose: 'signup', invite_id: 'header', email, exp: Math.floor(Date.now() / 1000) + 3600 }, 'invite-secret');
    const response = await fetch(`${baseUrl}/api/basic-auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, 'x-or3-invite-token': token },
      body: JSON.stringify({ email, password: 'password-1234', confirmPassword: 'password-1234' }),
    });
    expect(response.status).toBe(200);
    expect(findAccountByEmail(email)).not.toBeNull();
    expect(getSetCookies(response).join(';')).toContain(`or3_invite_token=${token}`);
  });

  it('lets an explicit valid token replace a stale invite cookie', async () => {
    const email = 'replacement@example.test';
    const token = createInviteToken({ purpose: 'signup', invite_id: 'replacement', email, exp: Math.floor(Date.now() / 1000) + 3600 }, 'invite-secret');
    const response = await fetch(`${baseUrl}/api/basic-auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: 'or3_invite_token=stale' },
      body: JSON.stringify({ email, password: 'password-1234', confirmPassword: 'password-1234', inviteToken: token }),
    });
    expect(response.status).toBe(200);
    expect(getSetCookies(response).join(';')).toContain(`or3_invite_token=${token}`);
  });

  // A stale request must neither obtain the next credential nor log out a tab
  // that already received it. Two tabs from the same session must still converge.
  it('recovers a concurrent refresh only with its matching browser cookie', async () => {
    process.env.OR3_BASIC_AUTH_ROTATION_GRACE_MS = '30000';
    const original: CookieJar = new Map();
    const signIn = await fetch(`${baseUrl}/api/basic-auth/sign-in`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ email: 'user@example.com', password: 'password-1234' }),
    });
    expect(signIn.status).toBe(200);
    applySetCookies(original, getSetCookies(signIn));
    original.delete('or3_access');

    const refresh = (jar: CookieJar) => fetch(`${baseUrl}/api/basic-auth/refresh`, {
      method: 'POST', headers: { cookie: toCookieHeader(jar), origin: baseUrl },
    });
    const rotated = await refresh(original);
    expect(rotated.status).toBe(200);
    const current = new Map(original);
    applySetCookies(current, getSetCookies(rotated));
    expect(current.get('or3_refresh')).not.toBe(original.get('or3_refresh'));

    const stale = new Map(original);
    stale.delete('or3_refresh_proof');
    const missing = await refresh(stale);
    expect(missing.status).toBe(401);
    expect(getSetCookies(missing)).toEqual([]);

    stale.set('or3_refresh_proof', current.get('or3_refresh_proof')!);
    const mismatched = await refresh(stale);
    expect(mismatched.status).toBe(401);
    expect(getSetCookies(mismatched)).toEqual([]);

    const secondTab = await refresh(original);
    expect(secondTab.status).toBe(200);
    const recovered: CookieJar = new Map();
    applySetCookies(recovered, getSetCookies(secondTab));
    expect(recovered.get('or3_refresh')).toBe(current.get('or3_refresh'));
    expect(recovered.get('or3_refresh_proof')).toBe(current.get('or3_refresh_proof'));

    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    try {
      const unproven = await refresh(stale);
      expect(unproven.status).toBe(401);
      expect(getSetCookies(unproven)).toEqual([]);
      expect((await refresh(current)).status).toBe(200);
      expect((await refresh(original)).status).toBe(401);
    } finally {
      clock.mockRestore();
    }
  });

  it('change-password revokes the current session', async () => {
    const jar: CookieJar = new Map();

    const signIn = await fetch(`${baseUrl}/api/basic-auth/sign-in`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: baseUrl
      },
      body: JSON.stringify({ email: 'user@example.com', password: 'password-1234' })
    });

    applySetCookies(jar, getSetCookies(signIn));
    const oldCookieHeader = toCookieHeader(jar);

    const changePassword = await fetch(`${baseUrl}/api/basic-auth/change-password`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: oldCookieHeader,
        origin: baseUrl
      },
      body: JSON.stringify({
        currentPassword: 'password-1234',
        newPassword: 'new-password-1234',
        confirmNewPassword: 'new-password-1234'
      })
    });

    expect(changePassword.status).toBe(200);

    const sessionAfterChange = await fetch(`${baseUrl}/api/auth/session`, {
      headers: {
        cookie: oldCookieHeader
      }
    });

    const payload = await sessionAfterChange.json();
    expect(payload.session).toBeNull();
  });

  it('rejects an over-limit replacement without revoking the current session', async () => {
    const jar: CookieJar = new Map();
    const signIn = await fetch(`${baseUrl}/api/basic-auth/sign-in`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ email: 'user@example.com', password: 'password-1234' })
    });
    expect(signIn.status).toBe(200);
    applySetCookies(jar, getSetCookies(signIn));
    const response = await fetch(`${baseUrl}/api/basic-auth/change-password`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', origin: baseUrl,
        cookie: toCookieHeader(jar)
      },
      body: JSON.stringify({
        currentPassword: 'password-1234',
        newPassword: 'a'.repeat(73),
        confirmNewPassword: 'a'.repeat(73)
      })
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('Password is too long. Please shorten it.');
    const session = await fetch(`${baseUrl}/api/auth/session`, {
      headers: { cookie: toCookieHeader(jar) }
    });
    expect((await session.json()).session?.user?.email).toBe('user@example.com');
  });
});
