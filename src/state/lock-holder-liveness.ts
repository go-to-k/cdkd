import { hostname } from 'node:os';

export type LockHolderLiveness =
  | { state: 'running'; pid: number }
  | { state: 'gone'; pid: number }
  | { state: 'unknown' };

const UNKNOWN: LockHolderLiveness = { state: 'unknown' };

function localHostname(): string | undefined {
  try {
    return hostname();
  } catch {
    return undefined;
  }
}

/**
 * Whether the process a lock owner names (`LockManager.getDefaultOwner`: `user@host:pid`) still
 * runs. Only a holder on this host can be checked; `gone` is evidence for the reader, never grounds
 * to release a lock: two containers can share a hostname with separate pid namespaces.
 */
export function lockHolderLiveness(owner: unknown): LockHolderLiveness {
  if (typeof owner !== 'string') return UNKNOWN;
  const colon = owner.lastIndexOf(':');
  const at = owner.lastIndexOf('@', colon);
  if (colon === -1 || at === -1) return UNKNOWN;
  const pidText = owner.slice(colon + 1);
  if (!/^[1-9]\d{0,9}$/.test(pidText)) return UNKNOWN;
  const pid = Number(pidText);
  const host = localHostname();
  if (pid > 2 ** 31 - 1 || host === undefined || owner.slice(at + 1, colon) !== host) {
    return UNKNOWN;
  }
  try {
    process.kill(pid, 0);
    return { state: 'running', pid };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'ESRCH') return { state: 'gone', pid };
    if (code === 'EPERM') return { state: 'running', pid };
    return UNKNOWN;
  }
}
