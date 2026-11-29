/**
 * go-to-k/cdkd#7270: the notice a deploy prints while the region holds a NoEcho
 * value MAC key no stack of the state bucket uses — typically one an older
 * `cdkd bootstrap` created for an account that never used a `NoEcho`
 * parameter, billed monthly. Printed on every deploy until the key is deleted
 * or a stack uses it. A region whose check found nothing to name (no key, or a
 * used one) is marked on its bootstrap marker (`noEchoMacKeyChecked`) and never
 * asked again, so once the key is gone a deploy makes no call for it. Until
 * then the full check (the key, then a count of the bucket's states) runs at
 * most once a day per state bucket, prefix and region, its answer kept in the
 * user's cache home, and a deploy about to print the notice first confirms the
 * key still exists (one DescribeKey). Never throws, never deletes.
 */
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

/** How long a checked answer stands before AWS is asked again. */
export const NOTICE_RECHECK_MS = 24 * 60 * 60 * 1000;

/** How long the check may take before the deploy ends without it. */
const CHECK_TIMEOUT_MS = 15_000;

const CACHE_FILE = 'noecho-mac-key-notice.json';

/** One checked answer: an unused key (named), nothing to say, and whether that is final. */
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
    // Write-then-rename, so a concurrent deploy never reads half a file.
    const tmp = join(dir, `${CACHE_FILE}.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 });
    renameSync(tmp, join(dir, CACHE_FILE));
  } catch {
    // A cache that cannot be written asks AWS again next time.
  }
}

/** The sentence for an unused key, or `undefined` when it cannot be rendered. */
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

/** What a check found: the notice to print, and whether the stack may stop asking. */
export interface NoEchoMacKeyCheck {
  notice?: string;
  /**
   * The region has no unused key to name (none, or one a stack uses): its
   * bootstrap marker is marked and later deploys ask nothing. A key a stack
   * stops using later is named by the destroy that removes its last user.
   */
  settled: boolean;
}

/** One check per state bucket, prefix and region per process (`deploy --all`). */
const inFlight = new Map<string, Promise<NoEchoMacKeyCheck>>();

/** Each notice once per process: the stacks of a run share their region's. */
const printed = new Set<string>();

/**
 * The check for `region`. `cacheDir` `undefined` (no home) asks AWS every
 * time; a failed or timed-out check says nothing, caches nothing and is not
 * settled. Never throws.
 */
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

/** Test seam: forget the process's checks and printed notices. */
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
    // A key this run made MACs with is in use: drop the answer, check afresh next time.
    if (wasNoEchoMacKeyUsed(cached.unusedKeyArn)) {
      delete cache[slot];
      if (cacheDir !== undefined) writeCache(cacheDir, cache);
      return { settled: false };
    }
    // Only a deploy that would print the notice pays one DescribeKey, so a key
    // deleted since the check stops it at once. A failed read says nothing
    // and keeps the answer: only a key KMS reports gone is recorded so.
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
      // An alias on a key pending deletion: nothing billed to name. A disabled
      // key is still billed and may be enabled again: not settled.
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
      // An unreadable state file may be a user: say nothing, settle nothing.
      // The answer is cached all the same, or a role that cannot read the
      // other stacks' states would read the whole bucket on every deploy.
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
  // A key this run made MACs with is in use whatever the count read.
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

/**
 * What KMS says of `keyArn`: `usable`, `gone` (not found, pending deletion, or
 * no longer a usable MAC key), or `unknown` (the read failed: say nothing).
 */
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

/** An AWS error's `name`, never its message (which can quote account and role). */
function errorName(error: unknown): string {
  const raw = (error as { name?: unknown } | null)?.name;
  return typeof raw === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(raw) ? raw : 'Error';
}
