import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { createError, type H3Event } from 'h3';
import { getBasicAuthDb } from '../db/client';
import { getBasicAuthConfig } from './config';

export type SignupMailer = (message: {
  email: string; code: string; expiresAt: number; signal: AbortSignal;
}) => Promise<boolean>;

function unavailable() {
  return createError({ statusCode: 503, statusMessage: 'Email verification is temporarily unavailable. Try again later.' });
}

// Only trusted server middleware sets this capability. An explicit null means
// no mailer. A broken installation must never downgrade to username signup.
export async function signupMailer(event: H3Event): Promise<SignupMailer | null> {
  const resolve = event.context.or3SignupMailer as undefined | (() => Promise<SignupMailer | null>);
  if (resolve === undefined) return null;
  try {
    const mailer = await resolve();
    if (mailer === null || typeof mailer === 'function') return mailer;
  } catch { /* Do not forward provider errors or secrets. */ }
  throw unavailable();
}

function digest(...parts: string[]) {
  return createHmac('sha256', getBasicAuthConfig().jwtSecret)
    .update(JSON.stringify(['or3-signup-v1', ...parts])).digest('hex');
}

export async function sendChallenge(email: string, mailer: SignupMailer) {
  const db = getBasicAuthDb();
  const id = randomUUID();
  const code = randomInt(100_000_000).toString().padStart(8, '0');
  const now = Date.now();
  const expiresAt = now + 15 * 60_000;
  const recipient = digest(email);
  // Independent challenges let the owner complete their own request without
  // adopting anyone else's password. Store neither the password nor raw code.
  db.transaction(() => {
    db.prepare('DELETE FROM basic_auth_verifications WHERE expires_at <= ?').run(now);
    const row = db.prepare('SELECT count(*) AS n FROM basic_auth_verifications WHERE recipient = ?')
      .get(recipient) as { n: number };
    if (row.n >= 3) {
      throw createError({ statusCode: 429, statusMessage: 'Too many code requests. Try again in 15 minutes.' });
    }
    db.prepare(`INSERT INTO basic_auth_verifications (id, recipient, proof, expires_at, attempts)
      VALUES (?, ?, ?, ?, 5)`).run(id, recipient, digest(id, email, code), expiresAt);
  }).immediate();

  const signal = AbortSignal.timeout(6000);
  try {
    const delivered = await Promise.race([
      mailer({ email, code, expiresAt, signal }),
      new Promise<false>(resolve => signal.addEventListener('abort', () => resolve(false), { once: true }))
    ]);
    if (delivered === true) return { verificationRequired: true, challenge: id, expiresAt };
  } catch { /* Keep delivery details out of the response. */ }
  db.prepare('DELETE FROM basic_auth_verifications WHERE id = ?').run(id);
  throw unavailable();
}

export function consumeChallenge(email: string, id: string, code: string) {
  const db = getBasicAuthDb();
  const accepted = db.transaction(() => {
    const result = db.prepare(`DELETE FROM basic_auth_verifications
      WHERE id = ? AND proof = ? AND expires_at > ? AND attempts > 0`)
      .run(id, digest(id, email, code), Date.now());
    if (result.changes === 1) return true;
    db.prepare('UPDATE basic_auth_verifications SET attempts = attempts - 1 WHERE id = ? AND attempts > 0').run(id);
    return false;
  }).immediate();
  if (!accepted) {
    throw createError({ statusCode: 403, statusMessage: 'Invalid or expired verification code. Check the code or request another.' });
  }
}
