/** Each service has its own name for a session past its expiration. */
const EXPIRED_NAMES: ReadonlySet<string> = new Set([
  'ExpiredToken',
  'ExpiredTokenException',
  'RequestExpired',
]);

const MAX_CAUSE_DEPTH = 10;

export function isExpiredCredentialsError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current != null; depth++) {
    const { name, Code } = current as { name?: unknown; Code?: unknown };
    if (typeof name === 'string' && EXPIRED_NAMES.has(name)) return true;
    if (typeof Code === 'string' && EXPIRED_NAMES.has(Code)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
