const NEVER_CONNECTED_SOCKET_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
]);

export function errorCode(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code;
}

export function isConnectTimeout(error: unknown): boolean {
  const e = error as { name?: unknown; code?: unknown; message?: unknown } | null;
  return (
    e?.name === 'TimeoutError' &&
    e.code === undefined &&
    typeof e.message === 'string' &&
    e.message.includes('did not establish a connection')
  );
}

/** Whether the send this error describes reached no AWS endpoint. */
export function neverReachedAws(error: unknown): boolean {
  if (isConnectTimeout(error)) return true;
  const code = errorCode(error);
  if (typeof code === 'string' && NEVER_CONNECTED_SOCKET_CODES.has(code)) return true;
  return (error as { name?: unknown } | null)?.name === 'CredentialsProviderError';
}
