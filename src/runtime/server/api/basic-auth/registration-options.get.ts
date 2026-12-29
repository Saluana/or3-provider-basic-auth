import { defineEventHandler } from 'h3';
import { useRuntimeConfig } from '#imports';
import { resolveRegistrationMode } from '~~/server/auth/registration';
import { signupMailer } from '../../lib/signup-verification';
import { assertBasicAuthReady, noStore } from './_helpers';

export default defineEventHandler(async event => {
  assertBasicAuthReady(event);
  noStore(event);
  const mode = resolveRegistrationMode(useRuntimeConfig());
  return { username: mode === 'open' && (await signupMailer(event)) === null };
});
