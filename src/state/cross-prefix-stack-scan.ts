/**
 * Generated physical names derive only from stack name and logical id, so one stack under two
 * prefixes can share resources. The scan must never reject.
 */

import { displayIdent, displaySafe, displayStackName } from '../utils/display-safe.js';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../utils/pasteable-command.js';
import { CdkdError } from '../utils/error-handler.js';
import { recoveryCommandFlags, type LockRecoveryContext } from './lock-contention-message.js';

export interface CrossPrefixScanTarget {
  readonly prefix: string;
  listTopLevelPrefixes(): Promise<string[]>;
  recordUnderPrefix(prefix: string, stackName: string, region: string): Promise<RecordUnderPrefix>;
}

export type RecordUnderPrefix = 'absent' | 'empty' | 'holder';

export function journalCanOwnResources(journal: { segments?: unknown } | null): boolean {
  return recordCanOwnResources({ resources: {} }, journal);
}

/** Anything not shaped as cdkd writes it counts as a holder. */
export function recordCanOwnResources(
  record: { resources?: unknown; orphans?: unknown; supersededResources?: unknown },
  journal: { segments?: unknown } | null
): boolean {
  const resources = record.resources;
  if (resources === null || typeof resources !== 'object' || Array.isArray(resources)) return true;
  if (Object.keys(resources).length > 0) return true;
  const orphans = record.orphans;
  if (orphans !== undefined && (!Array.isArray(orphans) || orphans.length > 0)) return true;
  const superseded = record.supersededResources;
  if (superseded !== undefined && (!Array.isArray(superseded) || superseded.length > 0))
    return true;
  if (journal === null) return false;
  const segments = journal.segments;
  if (!Array.isArray(segments)) return true;
  return segments.some((seg: unknown) => {
    if (seg === null || typeof seg !== 'object' || Array.isArray(seg)) return true;
    const ops = (seg as { operations?: unknown }).operations;
    if (ops !== undefined && (!Array.isArray(ops) || ops.length > 0)) return true;
    const failed = (seg as { failedOperations?: unknown }).failedOperations;
    if (failed === undefined) return false;
    if (!Array.isArray(failed)) return true;
    return failed.some(
      (op: unknown) =>
        op === null ||
        typeof op !== 'object' ||
        (op as { physicalId?: unknown }).physicalId !== undefined
    );
  });
}

export type CrossPrefixScanResult =
  | { kind: 'clear'; stale?: string[] }
  | { kind: 'found'; prefixes: string[]; stale?: string[] }
  | {
      kind: 'denied';
      error: unknown;
      stage: 'list' | 'probe' | 'registry';
      stale?: string[];
    }
  | { kind: 'failed'; error: unknown; stale?: string[] }
  | { kind: 'in-progress'; prefix: string };

/** Message carries only key and error class: a parse error quotes another prefix's record body. */
export class CrossPrefixReadError extends Error {
  readonly key: string;
  override readonly cause: unknown;
  constructor(key: string, cause: unknown) {
    super(
      `reading ${displayIdent(key, { maxCodePoints: 1024 })} failed (${errorName(cause, 'an unknown error')})`
    );
    this.name = 'CrossPrefixReadError';
    this.key = key;
    this.cause = cause;
  }
}

/** Scans use their own S3 client, so this can take its whole 50-socket pool. */
export const PROBE_CONCURRENCY = 50;

function unwrapCause(error: unknown): unknown {
  return error instanceof CrossPrefixReadError ? error.cause : error;
}

export function isNotImplemented(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata
    ?.httpStatusCode;
  return name === 'NotImplemented' || status === 501;
}

export function isAccessDenied(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth++) {
    const name = (current as { name?: unknown }).name;
    if (name === 'AccessDenied' || name === 'Forbidden' || name === 'AllAccessDisabled')
      return true;
    const status = (current as { $metadata?: { httpStatusCode?: unknown } }).$metadata
      ?.httpStatusCode;
    if (status === 403) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Probe each segment `p` and also `p/`: `--state-prefix team-a/` keys records as
 * `team-a//<stack>/...`.
 */
export function candidatePrefixPasses(
  segments: readonly string[],
  own: string
): [string[], string[]] {
  const seen = new Set<string>([own]);
  const pass = (names: readonly string[]): string[] => {
    const out: string[] = [];
    for (const name of names) {
      if (seen.has(name)) continue;
      seen.add(name);
      out.push(name);
    }
    return out;
  };
  const first = pass(segments);
  const second = pass(segments.map((p) => `${p}/`));
  return [first, second];
}

export async function scanOtherPrefixesForStack(
  target: CrossPrefixScanTarget,
  stackName: string,
  region: string
): Promise<CrossPrefixScanResult> {
  let segments: string[];
  try {
    segments = await target.listTopLevelPrefixes();
  } catch (error) {
    return isAccessDenied(error)
      ? { kind: 'denied', error, stage: 'list' }
      : { kind: 'failed', error };
  }
  const found: string[] = [];
  const stale: string[] = [];
  let denied: unknown;
  let failed: unknown;
  const probeAll = async (candidates: readonly string[]): Promise<void> => {
    let next = 0;
    const worker = async (): Promise<void> => {
      while (found.length === 0 && next < candidates.length) {
        const prefix = candidates[next++]!;
        try {
          const held = await target.recordUnderPrefix(prefix, stackName, region);
          if (held === 'holder') found.push(prefix);
          else if (held === 'empty') stale.push(prefix);
        } catch (error) {
          if (isAccessDenied(error)) denied ??= error;
          else failed ??= error;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(PROBE_CONCURRENCY, candidates.length) }, () => worker())
    );
  };
  const [segmentsThemselves, twins] = candidatePrefixPasses(segments, target.prefix);
  await probeAll([...segmentsThemselves, ...twins]);
  const extra = stale.length > 0 ? { stale } : {};
  if (found.length > 0) return { kind: 'found', prefixes: found, ...extra };
  if (failed !== undefined) return { kind: 'failed', error: failed, ...extra };
  if (denied !== undefined) return { kind: 'denied', error: denied, stage: 'probe', ...extra };
  return { kind: 'clear', ...extra };
}

export interface SharedScanTarget extends CrossPrefixScanTarget {
  rank(stackName: string, region: string, when: 'prestart' | 'now'): void;
}

export function withSharedListing(target: CrossPrefixScanTarget): SharedScanTarget {
  let listing: Promise<string[]> | undefined;
  let inFlight = 0;
  let seq = 0;
  let prestarted = 0;
  const keyOf = (stackName: string, region: string): string => JSON.stringify([stackName, region]);
  const ranks = new Map<string, number>();
  const rankOf = (stackName: string, region: string): number =>
    ranks.get(keyOf(stackName, region)) ?? Number.MAX_SAFE_INTEGER;
  type Waiter = { key: string; rank: number; seq: number; resolve: () => void };
  const heap: Waiter[] = [];
  const before = (a: Waiter, b: Waiter): boolean =>
    a.rank < b.rank || (a.rank === b.rank && a.seq < b.seq);
  const swap = (i: number, j: number): void => {
    const t = heap[i]!;
    heap[i] = heap[j]!;
    heap[j] = t;
  };
  const siftUp = (i: number): void => {
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!before(heap[i]!, heap[parent]!)) return;
      swap(i, parent);
      i = parent;
    }
  };
  const siftDown = (i: number): void => {
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let best = i;
      if (l < heap.length && before(heap[l]!, heap[best]!)) best = l;
      if (r < heap.length && before(heap[r]!, heap[best]!)) best = r;
      if (best === i) return;
      swap(i, best);
      i = best;
    }
  };
  const popBest = (): Waiter => {
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      siftDown(0);
    }
    return top;
  };
  const admitBest = (): void => {
    while (inFlight < PROBE_CONCURRENCY && heap.length > 0) {
      inFlight++;
      popBest().resolve();
    }
  };
  const acquire = async (stackName: string, region: string): Promise<void> => {
    const rank = rankOf(stackName, region);
    if (inFlight < PROBE_CONCURRENCY && (heap.length === 0 || heap[0]!.rank >= rank)) {
      inFlight++;
      return;
    }
    const key = keyOf(stackName, region);
    await new Promise<void>((resolve) => {
      heap.push({ key, rank, seq: seq++, resolve });
      siftUp(heap.length - 1);
    });
  };
  const release = (): void => {
    inFlight--;
    admitBest();
  };
  return {
    prefix: target.prefix,
    rank: (stackName, region, when) => {
      const key = keyOf(stackName, region);
      if (when === 'prestart') {
        if (!ranks.has(key)) ranks.set(key, prestarted++);
        return;
      }
      if (ranks.get(key) === -1) return;
      ranks.set(key, -1);
      let moved = false;
      for (const w of heap) {
        if (w.key === key) {
          w.rank = -1;
          moved = true;
        }
      }
      if (moved) for (let i = (heap.length >> 1) - 1; i >= 0; i--) siftDown(i);
    },
    listTopLevelPrefixes: () => (listing ??= target.listTopLevelPrefixes()),
    recordUnderPrefix: async (prefix, stackName, region) => {
      await acquire(stackName, region);
      try {
        return await target.recordUnderPrefix(prefix, stackName, region);
      } finally {
        release();
      }
    },
  };
}

export class CrossPrefixScanCache {
  readonly target: SharedScanTarget;
  private readonly scans = new Map<string, Promise<CrossPrefixScanResult>>();

  constructor(target: CrossPrefixScanTarget) {
    this.target = withSharedListing(target);
  }

  full(
    stackName: string,
    region: string,
    when: 'prestart' | 'now' = 'now'
  ): Promise<CrossPrefixScanResult> {
    this.target.rank(stackName, region, when);
    const key = JSON.stringify([stackName, region]);
    let scan = this.scans.get(key);
    if (scan === undefined) {
      scan = scanOtherPrefixesForStack(this.target, stackName, region);
      this.scans.set(key, scan);
    }
    return scan;
  }
}

export const STACK_UNDER_OTHER_PREFIX = 'STACK_UNDER_OTHER_STATE_PREFIX';

export const UNSUPPORTED_SENTENCE =
  'A stack name is unique per account and region, as in CloudFormation: deploying one stack ' +
  'name under two state prefixes is unsupported, because both deployments use the same ' +
  'cdkd-generated resource names, and a failed deploy, a destroy, or a deploy that deletes ' +
  "or replaces of either one deletes resources the other's record also names.";

export interface CrossPrefixSubject {
  stackName: string;
  region: string;
  bucket: string;
  /**
   * Carried onto printed commands so a pasted `state orphan` reaches this run's bucket, not the
   * default profile's.
   */
  recovery?: LockRecoveryContext | undefined;
}

function subjectText(s: CrossPrefixSubject): string {
  return `${displayStackName(s.stackName)} (${displayIdent(s.region)})`;
}

const LISTED_PREFIXES = 5;

function prefixesText(prefixes: readonly string[]): string {
  const shown = prefixes
    .slice(0, LISTED_PREFIXES)
    .map((p) => displayIdent(p, { listMember: true }))
    .join(', ');
  const more = prefixes.length - LISTED_PREFIXES;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

export function stateCommand(
  verb: 'destroy' | 'orphan',
  s: CrossPrefixSubject,
  prefix: string
): string {
  const account = recoveryCommandFlags({
    profile: s.recovery?.profile,
    stateBucket: s.recovery?.stateBucket ?? s.bucket,
  });
  return pasteableCommand(
    `cdkd state ${verb}`,
    [
      { value: s.stackName, hole: 'stack' },
      { flag: '--stack-region', value: s.region, hole: 'region' },
      { flag: '--state-prefix', value: prefix, hole: 'prefix' },
    ],
    account.flags
  ).command;
}

function releaseRemedy(
  s: CrossPrefixSubject,
  prefixes: readonly string[],
  destroyToo: boolean
): string {
  const first = prefixes[0]!;
  if (prefixes.length === 1 && destroyToo) {
    return (
      `\`${stateCommand('destroy', s, first)}\` deletes its resources and its record, ` +
      `\`${stateCommand('orphan', s, first)}\` drops only its record.`
    );
  }
  if (prefixes.length === 1) {
    return (
      `drop the other record with ${proseQuoted(cdkdRemedy('cdkd state orphan'), '`')} (it removes only the record, never a ` +
      `resource): \`${stateCommand('orphan', s, first)}\`.`
    );
  }
  return (
    `release each other record with ${proseQuoted(cdkdRemedy('cdkd state orphan'), '`')} (it removes only the record, never ` +
    `a resource; a destroy under one of them is refused while another still records the ` +
    `stack, and the check stops at the first ones it finds, so re-run it until none is ` +
    `named), e.g. \`${stateCommand('orphan', s, first)}\`, then the same with each other prefix.`
  );
}

export type CrossPrefixAction =
  | 'deploy'
  | 'destroy'
  | 'rollback'
  | 'deploy-destructive'
  | 'deploy-late-replace';
const VERB: Record<CrossPrefixAction, string> = {
  deploy: 'deploy',
  destroy: 'destroy',
  rollback: 'roll back',
  'deploy-destructive': 'deploy',
  'deploy-late-replace': 'replace a resource of',
};
const NOTHING: Record<CrossPrefixAction, string> = {
  deploy: 'No resource of this stack was created.',
  destroy: 'Nothing was deleted.',
  rollback: 'Nothing was reverted or deleted.',
  'deploy-destructive': 'No resource of this stack was changed.',
  'deploy-late-replace':
    'That resource is kept, so the new value is not applied; the rest of the deploy goes on.',
};

export function deployUnderOtherPrefixMessage(
  s: CrossPrefixSubject,
  prefixes: readonly string[]
): string {
  return (
    `Refusing to deploy stack ${subjectText(s)}: it is already recorded under another state ` +
    `prefix of bucket ${displayIdent(s.bucket)} (${prefixesText(prefixes)}). ` +
    `${UNSUPPORTED_SENTENCE} ${NOTHING.deploy} Either deploy it under that prefix ` +
    `(pass the same --state-prefix it was deployed with), give this stack another name, or, if ` +
    `the other deployment is no longer wanted, ${prefixes.length === 1 ? 'remove it first: ' : ''}` +
    releaseRemedy(s, prefixes, true)
  );
}

export function destroyUnderOtherPrefixMessage(
  s: CrossPrefixSubject,
  prefixes: readonly string[],
  action: 'destroy' | 'rollback' = 'destroy'
): string {
  return (
    `Refusing to ${VERB[action]} stack ${subjectText(s)}: it is also recorded under another ` +
    `state prefix of bucket ${displayIdent(s.bucket)} (${prefixesText(prefixes)}). ` +
    `${UNSUPPORTED_SENTENCE} ${NOTHING[action]} Keep one record per stack name and region: ` +
    `once you have confirmed which record describes the deployment you want to keep, ` +
    `${releaseRemedy(s, prefixes, false)} Then re-run.`
  );
}

export function destructiveDeployUnderOtherPrefixMessage(
  s: CrossPrefixSubject,
  prefixes: readonly string[],
  action: 'deploy-destructive' | 'deploy-late-replace' = 'deploy-destructive'
): string {
  const what =
    action === 'deploy-late-replace'
      ? `Refusing to replace a resource of stack ${subjectText(s)} (a replacement this deploy ` +
        `found only on reading the resource back)`
      : `Refusing to deploy stack ${subjectText(s)}: this deploy deletes or replaces resources`;
  return (
    `${what}, and ` +
    `the stack is also recorded under another state prefix of bucket ${displayIdent(s.bucket)} ` +
    `(${prefixesText(prefixes)}). ${UNSUPPORTED_SENTENCE} ${NOTHING[action]} ` +
    `Keep one record per stack name and region: once you have confirmed which record describes ` +
    `the deployment you want to keep, ${releaseRemedy(s, prefixes, false)} Then re-run.`
  );
}

export function staleRecordNotice(s: CrossPrefixSubject, prefixes: readonly string[]): string {
  return (
    `Note: bucket ${displayIdent(s.bucket)} also holds a record of stack ${subjectText(s)} ` +
    `under another state prefix (${prefixesText(prefixes)}) that owns no resource -- the ` +
    `leftover of a failed first deploy. It does not block this command; remove it with ` +
    `\`${stateCommand('orphan', s, prefixes[0]!)}\`` +
    `${prefixes.length > 1 ? ', and the same with each other prefix' : ''}.`
  );
}

function errorName(error: unknown, fallback: string): string {
  const subject = error instanceof CrossPrefixReadError ? error.cause : error;
  return subject !== null &&
    typeof subject === 'object' &&
    typeof (subject as { name?: unknown }).name === 'string'
    ? displaySafe((subject as { name: string }).name, { asciiOnly: true })
    : fallback;
}

function failedKeyText(error: unknown): string {
  return error instanceof CrossPrefixReadError
    ? ` reading s3 object ${displayIdent(error.key, { maxCodePoints: 1024 })}`
    : '';
}

/** Must not contain any refusal's needle text. */
export function crossPrefixDeniedWarning(
  s: CrossPrefixSubject,
  error: unknown,
  stage: 'list' | 'probe' | 'registry' = 'probe'
): string {
  if (stage === 'registry' && isNotImplemented(unwrapCause(error))) {
    return (
      `Could not use the stack registry for stack ${subjectText(s)}: the state bucket's endpoint ` +
      `does not implement a conditional write${failedKeyText(error)} (${errorName(error, 'NotImplemented')}), ` +
      `so the bucket's other state prefixes were scanned instead, which is slower. Continuing.`
    );
  }
  if (stage === 'registry') {
    return (
      `Could not use the stack registry for stack ${subjectText(s)}: S3 refused` +
      `${failedKeyText(error)} (${errorName(error, 'AccessDenied')}), so the bucket's other ` +
      `state prefixes were scanned instead, which is slower. Grant s3:GetObject, s3:PutObject ` +
      `and s3:DeleteObject on ${displayIdent(s.bucket)}/_cdkd-registry/* to use it. Continuing.`
    );
  }
  const what =
    stage === 'list'
      ? `S3 refused to list bucket ${displayIdent(s.bucket)}`
      : `S3 refused a read under another state prefix of bucket ${displayIdent(s.bucket)}`;
  return (
    `Could not check the other state prefixes for stack ${subjectText(s)}: ${what} ` +
    `(${errorName(error, 'AccessDenied')}). Continuing. Deploying one stack name under two ` +
    `state prefixes in one account and region is unsupported.`
  );
}

export function inProgressUnderOtherPrefixMessage(
  s: CrossPrefixSubject,
  action: CrossPrefixAction,
  prefix: string
): string {
  const account = recoveryCommandFlags({
    profile: s.recovery?.profile,
    stateBucket: s.recovery?.stateBucket ?? s.bucket,
  });
  const unlock = pasteableCommand(
    'cdkd force-unlock',
    [
      { value: s.stackName, hole: 'stack' },
      { flag: '--stack-region', value: s.region, hole: 'region' },
      { flag: '--state-prefix', value: prefix, hole: 'prefix' },
    ],
    account.flags
  ).command;
  return (
    `Refusing to ${VERB[action]} stack ${subjectText(s)}: bucket ${displayIdent(s.bucket)} ` +
    `assigns it to state prefix ${displayIdent(prefix)}, which records nothing for it yet but ` +
    `holds its lock, so a deploy there may be in progress. ${UNSUPPORTED_SENTENCE} ` +
    `${NOTHING[action]} Re-run once that deploy has finished; if none is running, remove its ` +
    `lock with \`${unlock}\` and re-run.`
  );
}

export function crossPrefixFailedMessage(
  s: CrossPrefixSubject,
  action: CrossPrefixAction,
  error: unknown
): string {
  return (
    `Refusing to ${VERB[action]} stack ${subjectText(s)}: cdkd could not check whether the ` +
    `bucket ${displayIdent(s.bucket)} records it under another state prefix ` +
    `(${errorName(error, 'an unknown error')}${failedKeyText(error)}). ${UNSUPPORTED_SENTENCE} ` +
    `${NOTHING[action]} Re-run once the check can succeed.`
  );
}

export function applyCrossPrefixScan(
  result: CrossPrefixScanResult,
  s: CrossPrefixSubject,
  action: CrossPrefixAction,
  warn: (message: string) => void,
  info?: (message: string) => void
): void {
  if (result.kind !== 'in-progress' && result.stale !== undefined && result.stale.length > 0) {
    info?.(staleRecordNotice(s, result.stale));
  }
  switch (result.kind) {
    case 'clear':
      return;
    case 'denied':
      // Warn on every run at the default level, whichever stage S3 refused.
      warn(crossPrefixDeniedWarning(s, result.error, result.stage));
      return;
    case 'found': {
      const message =
        action === 'deploy'
          ? deployUnderOtherPrefixMessage(s, result.prefixes)
          : action === 'deploy-destructive' || action === 'deploy-late-replace'
            ? destructiveDeployUnderOtherPrefixMessage(s, result.prefixes, action)
            : destroyUnderOtherPrefixMessage(s, result.prefixes, action);
      throw new CdkdError(message, STACK_UNDER_OTHER_PREFIX);
    }
    case 'failed':
      // No `cause`: a parse error's message quotes another prefix's record.
      throw new CdkdError(
        crossPrefixFailedMessage(s, action, result.error),
        STACK_UNDER_OTHER_PREFIX
      );
    case 'in-progress':
      throw new CdkdError(
        inProgressUnderOtherPrefixMessage(s, action, result.prefix),
        STACK_UNDER_OTHER_PREFIX
      );
  }
}
