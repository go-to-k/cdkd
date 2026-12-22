import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DescribeKeyCommand, type KMSClient } from '@aws-sdk/client-kms';
import { awsEndpointOverrideActive } from '../utils/aws-client-defaults.js';
import {
  isUsableNoEchoMacKey,
  NOECHO_MAC_KEY_ALIAS,
  wasNoEchoMacKeyUsed,
} from './noecho-mac-key.js';
import {
  countNoEchoMacKeyUsers,
  noEchoMacKeyDeleteCommand,
  type NoEchoMacKeyUserSource,
} from './noecho-mac-key-retire.js';

export const NOTICE_RECHECK_MS = 24 * 60 * 60 * 1000;

const CHECK_TIMEOUT_MS = 15_000;

const CACHE_FILE = 'noecho-mac-key-notice.json';

interface CachedAnswer {
  checkedAt: number;
  unusedKeyArn?: string;
  settled?: true;
}

function readCache(dir: string): Record<string, CachedAnswer> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, CACHE_FILE), 'utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, CachedAnswer>)
      : {};
  } catch {
    return {};
  }
}

function writeCache(dir: string, cache: Record<string, CachedAnswer>): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `${CACHE_FILE}.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 });
    renameSync(tmp, join(dir, CACHE_FILE));
  } catch {
    // A cache that cannot be written asks AWS again next time.
  }
}

function noticeFor(
  keyArn: string,
  bucket: string,
  prefix: string,
  region: string
): string | undefined {
  const command = noEchoMacKeyDeleteCommand(keyArn);
  if (command === undefined) return undefined;
  return (
    `The NoEcho value MAC key ${keyArn} in ${region} is billed monthly, and no stack of ` +
    `${bucket} (prefix ${prefix}) there uses it: an earlier cdkd bootstrap created it, and a ` +
    'deploy now creates one only when a resource reads a NoEcho parameter. Unless a stack of ' +
    `another state bucket or prefix uses it, delete it: ${command}`
  );
}

export interface NoEchoMacKeyCheck {
  notice?: string;
  settled: boolean;
}

const inFlight = new Map<string, Promise<NoEchoMacKeyCheck>>();

const printed = new Set<string>();

export function noEchoMacKeyCheck(args: {
  kms: Pick<KMSClient, 'send'>;
  region: string;
  bucket: string;
  prefix: string;
  source: NoEchoMacKeyUserSource;
  cacheDir: string | undefined;
  debug: (message: string) => void;
  now?: () => number;
}): Promise<NoEchoMacKeyCheck> {
  const slot = JSON.stringify([args.bucket, args.prefix, args.region]);
  let pending = inFlight.get(slot);
  if (pending === undefined) {
    pending = checkOnce(slot, args).catch(() => ({ settled: false }));
    inFlight.set(slot, pending);
  }
  return pending.then((found) => {
    if (found.notice === undefined || printed.has(found.notice)) return { settled: found.settled };
    printed.add(found.notice);
    return found;
  });
}

export function resetNoEchoMacKeyChecks(): void {
  inFlight.clear();
  printed.clear();
}

async function checkOnce(
  slot: string,
  args: Parameters<typeof noEchoMacKeyCheck>[0]
): Promise<NoEchoMacKeyCheck> {
  const { kms, region, bucket, prefix, source, cacheDir, debug } = args;
  if (awsEndpointOverrideActive()) return { settled: false };
  const now = (args.now ?? Date.now)();
  const cache = cacheDir === undefined ? {} : readCache(cacheDir);
  const cached = cache[slot];
  if (
    cached !== undefined &&
    typeof cached.checkedAt === 'number' &&
    now - cached.checkedAt >= 0 &&
    now - cached.checkedAt < NOTICE_RECHECK_MS
  ) {
    if (typeof cached.unusedKeyArn !== 'string') return { settled: cached.settled === true };
    // The cache is a file: only a plain key ARN is ever sent or rendered.
    if (noEchoMacKeyDeleteCommand(cached.unusedKeyArn) === undefined) return { settled: false };
    if (wasNoEchoMacKeyUsed(cached.unusedKeyArn)) {
      delete cache[slot];
      if (cacheDir !== undefined) writeCache(cacheDir, cache);
      return { settled: false };
    }
    const state = await keyState(kms, cached.unusedKeyArn);
    if (state === 'gone') {
      cache[slot] = { checkedAt: now, settled: true };
      if (cacheDir !== undefined) writeCache(cacheDir, cache);
      return { settled: true };
    }
    const notice =
      state === 'usable' ? noticeFor(cached.unusedKeyArn, bucket, prefix, region) : undefined;
    return { ...(notice !== undefined && { notice }), settled: false };
  }
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), CHECK_TIMEOUT_MS);
  timer.unref?.();
  let unusedKeyArn: string | undefined;
  let settled = false;
  try {
    let keyArn: string | undefined;
    try {
      const meta = (
        await kms.send(new DescribeKeyCommand({ KeyId: NOECHO_MAC_KEY_ALIAS }), {
          abortSignal: abort.signal,
        })
      ).KeyMetadata;
      if (isUsableNoEchoMacKey(meta) && typeof meta?.Arn === 'string') keyArn = meta.Arn;
      // A disabled key is still billed and may be re-enabled, so it is not settled.
      else if (meta?.KeyState === 'PendingDeletion') settled = true;
    } catch (error) {
      if (errorName(error) !== 'NotFoundException') throw error;
      settled = true;
    }
    if (keyArn !== undefined) {
      const counted = await Promise.race([
        countNoEchoMacKeyUsers(source, region, new Set([keyArn]), abort.signal),
        new Promise<never>((_resolve, reject) =>
          abort.signal.addEventListener('abort', () =>
            reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))
          )
        ),
      ]);
      // An unreadable state file may be a user, so settle nothing; still cache the answer, or a
      // role lacking access reads the whole bucket on every deploy.
      if (counted.unreadable === 0) {
        if ((counted.users.get(keyArn) ?? 0) === 0) unusedKeyArn = keyArn;
        else settled = true;
      }
    }
  } catch (error) {
    debug(`NoEcho value MAC key not checked (${errorName(error)})`);
    return { settled: false };
  } finally {
    clearTimeout(timer);
  }
  if (unusedKeyArn !== undefined && wasNoEchoMacKeyUsed(unusedKeyArn)) {
    unusedKeyArn = undefined;
    settled = true;
  }
  if (cacheDir !== undefined) {
    cache[slot] = {
      checkedAt: now,
      ...(unusedKeyArn !== undefined && { unusedKeyArn }),
      ...(settled && { settled: true }),
    };
    writeCache(cacheDir, cache);
  }
  const notice =
    unusedKeyArn === undefined ? undefined : noticeFor(unusedKeyArn, bucket, prefix, region);
  return { ...(notice !== undefined && { notice }), settled };
}

async function keyState(
  kms: Pick<KMSClient, 'send'>,
  keyArn: string
): Promise<'usable' | 'gone' | 'unknown'> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), CHECK_TIMEOUT_MS);
  timer.unref?.();
  try {
    const meta = (
      await kms.send(new DescribeKeyCommand({ KeyId: keyArn }), { abortSignal: abort.signal })
    ).KeyMetadata;
    return isUsableNoEchoMacKey(meta) ? 'usable' : 'gone';
  } catch (error) {
    return errorName(error) === 'NotFoundException' ? 'gone' : 'unknown';
  } finally {
    clearTimeout(timer);
  }
}

/** Use the error name only: AWS messages can quote account and role. */
function errorName(error: unknown): string {
  const raw = (error as { name?: unknown } | null)?.name;
  return typeof raw === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(raw) ? raw : 'Error';
}
