// Username logins and mailbox identities occupy disjoint namespaces.
export const USERNAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{2,31}$/;
export const USERNAME_HELP = 'Use 3–32 letters, numbers, dots, underscores or hyphens. Start with a letter or number.';

export function loginKey(login: string): string {
  const value = login.trim().toLowerCase();
  return value.includes('@') ? value : 'local:' + value;
}

// The legacy UNIQUE email column stores the login key. Never expose a local
// key or optional contact address as an email in a JWT or host session.
export function identityEmail(key: string): string | undefined {
  return key.includes('@') ? key : undefined;
}
