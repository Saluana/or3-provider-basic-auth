export const BASIC_AUTH_PROVIDER_ID = 'basic-auth';

export const HOST_COOKIE_PREFIX = '__Host-';
export const ACCESS_COOKIE_NAME = `${HOST_COOKIE_PREFIX}or3_access`;
export const REFRESH_COOKIE_NAME = `${HOST_COOKIE_PREFIX}or3_refresh`;
export const REFRESH_PROOF_COOKIE_NAME = `${HOST_COOKIE_PREFIX}or3_refresh_proof`;

/** Non-production names, also cleared during the production security cutover. */
export const LEGACY_ACCESS_COOKIE_NAME = 'or3_access';
export const LEGACY_REFRESH_COOKIE_NAME = 'or3_refresh';
export const LEGACY_REFRESH_PROOF_COOKIE_NAME = 'or3_refresh_proof';

export const DEFAULT_ACCESS_TTL_SECONDS = 900;
export const DEFAULT_REFRESH_TTL_SECONDS = 60 * 60 * 24 * 30;

export const ACCESS_COOKIE_PATH = '/';
/**
 * `__Host-` cookies must use `/`. Automatic refresh is restricted to the
 * canonical session endpoint by the provider instead of relying on cookie path.
 */
export const REFRESH_COOKIE_PATH = '/';
/** Paths used by earlier builds; cleared on set/clear for migration. */
export const LEGACY_REFRESH_COOKIE_PATHS = ['/api', '/api/basic-auth'] as const;

/**
 * Concurrent refresh requests within this window reuse the successor tokens
 * instead of being treated as replay attacks (common under HMR remounts).
 */
export const REFRESH_ROTATION_GRACE_MS = 30_000;

/** One-shot sessionStorage flag: a password change signs the user out and reloads, so the sign-in screen shows the notice. */
export const PASSWORD_UPDATED_NOTICE_KEY = 'or3:basic-auth-password-updated';
