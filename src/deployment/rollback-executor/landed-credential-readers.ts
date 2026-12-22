/**
 * Which failed reader updates of a rotated create-only credential may hold the new copy's value
 * in AWS (an update can land and still report failure). Equal MACs are `landed`; every doubt is
 * `unconfirmed`. Both keep the new copy. The plaintext read never outlives its MAC.
 */
import { createOnlyCredentialAttributesOf } from '../../provisioning/create-only-credential-attributes.js';
import { journaledCredentialReads, type CredentialRead } from '../credential-reads.js';
import { matchCredentialMac } from '../rotated-credential-macs.js';
import { isMaskLeaf, mentionsMask } from '../secret-redaction/recorded-secrecy.js';
import { maskAtCoordinates, valueAtCoordinate } from '../secret-redaction.js';
import { withGuardReadRetry } from '../guard-read-retry.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { isReplacementOp } from './plan/classify.js';
import type { CompletedOperation, FailedOperation, RollbackExecutorContext } from './types.js';
import { shownLogicalId } from './messages.js';
import { safeMsg } from '../../utils/display-safe.js';

export type LandedReaderVerdict = 'landed' | 'unconfirmed';

/** rotated producer logical id -> reader logical id -> verdict */
export type LandedCredentialReaders = Map<string, Map<string, LandedReaderVerdict>>;

const READ_TIMEOUT_MS = 30_000;
let rereadDelayMs = 2_000;

/** Test hook: the wait before the second read that confirms a difference. */
export function setCredentialRereadDelayMs(ms: number): void {
  rereadDelayMs = ms;
}

type LiveRead = (physicalId: string, region: string, signal: AbortSignal) => Promise<unknown>;

/** `readCurrentState` leaves a secret's value out; this read serves only the MAC compare. */
async function readSecretString(
  physicalId: string,
  region: string,
  signal: AbortSignal
): Promise<unknown> {
  const { SecretsManagerClient, GetSecretValueCommand } =
    await import('@aws-sdk/client-secrets-manager');
  const client = new SecretsManagerClient({ ...ambientClientDefaults(), region });
  try {
    const out = await client.send(
      new GetSecretValueCommand({ SecretId: physicalId, VersionStage: 'AWSCURRENT' }),
      { abortSignal: signal }
    );
    return out.SecretString;
  } finally {
    client.destroy();
  }
}

/**
 * The only (type, top-level property) pairs whose live read returns the value verbatim: anything
 * else (ciphertext, a service mask, a write-only stand-in) cannot prove a difference.
 */
const VERBATIM_READS: Readonly<Record<string, Readonly<Record<string, LiveRead | ProviderRead>>>> =
  {
    'AWS::SecretsManager::Secret': { SecretString: readSecretString },
    // A SecureString reads back as ciphertext.
    'AWS::SSM::Parameter': { Value: { verbatim: (live) => live['Type'] === 'String' } },
  };

interface ProviderRead {
  verbatim: (live: Record<string, unknown>) => boolean;
}

function verbatimRead(
  resourceType: string,
  path: readonly string[]
): LiveRead | ProviderRead | undefined {
  if (path.length !== 1 || !Object.hasOwn(VERBATIM_READS, resourceType)) return undefined;
  const reads = VERBATIM_READS[resourceType]!;
  return Object.hasOwn(reads, path[0]!) ? reads[path[0]!] : undefined;
}

async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = new AbortController();
  try {
    return await Promise.race([
      work(done.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('read timed out')), READ_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    done.abort();
  }
}

/** The reader's live value at `path`; `undefined` for anything but a plain non-mask string. */
async function readLiveLeaf(
  reader: FailedOperation,
  physicalId: string,
  path: readonly string[],
  read: LiveRead | ProviderRead,
  ctx: RollbackExecutorContext
): Promise<string | undefined> {
  let value: unknown;
  try {
    if (typeof read === 'function') {
      value = await withTimeout((signal) => read(physicalId, ctx.region, signal));
    } else {
      const { provider } = ctx.providerRegistry.getProviderFor({
        resourceType: reader.resourceType,
        provisionedBy: reader.provisionedBy ?? reader.previousState?.provisionedBy,
      });
      const readCurrentState = provider.readCurrentState?.bind(provider);
      if (readCurrentState === undefined) return undefined;
      // Handed masked at the read position, so an echoing provider cannot hand back a value.
      const handed = maskAtCoordinates(reader.previousState?.properties ?? {}, [[...path]]);
      const live = await withTimeout((signal) =>
        withGuardReadRetry(
          () => readCurrentState(physicalId, reader.logicalId, reader.resourceType, handed),
          reader.logicalId,
          { signal, silent: true }
        )
      );
      if (live === null || typeof live !== 'object' || !read.verbatim(live)) return undefined;
      value = valueAtCoordinate(live, [...path]);
    }
  } catch {
    return undefined;
  }
  return typeof value === 'string' && value !== '' && !isMaskLeaf(value) && !mentionsMask(value)
    ? value
    : undefined;
}

async function verdictOf(
  reader: FailedOperation,
  read: CredentialRead | undefined,
  key: CompletedOperation,
  ctx: RollbackExecutorContext,
  unsettled: boolean
): Promise<LandedReaderVerdict | undefined> {
  const physicalId = reader.physicalId ?? reader.previousState?.physicalId;
  const live = read?.path === undefined ? undefined : verbatimRead(reader.resourceType, read.path);
  if (
    unsettled ||
    read?.path === undefined ||
    live === undefined ||
    typeof physicalId !== 'string' ||
    physicalId === '' ||
    typeof key.physicalId !== 'string'
  ) {
    return 'unconfirmed';
  }
  const keyId = { ...key, physicalId: key.physicalId };
  const match = async (): Promise<'equal' | 'differs' | 'unknown'> => {
    const value = await readLiveLeaf(reader, physicalId, read.path!, live, ctx);
    if (value === undefined) return 'unknown';
    return matchCredentialMac(keyId, read.attribute, value, { logger: ctx.logger }).catch(
      () => 'unknown' as const
    );
  };
  let result = await match();
  // A read right after a failed write may still be stale: a difference must hold twice.
  if (result === 'differs') {
    await new Promise((resolve) => setTimeout(resolve, rereadDelayMs));
    result = await match();
  }
  return result === 'equal' ? 'landed' : result === 'unknown' ? 'unconfirmed' : undefined;
}

function rotatedOps(operations: readonly CompletedOperation[]): CompletedOperation[] {
  return operations.filter(
    (op) =>
      isReplacementOp(op) &&
      createOnlyCredentialAttributesOf(op.resourceType).length > 0 &&
      typeof op.physicalId === 'string'
  );
}

/** A failed UPDATE that sent something; one journaled without its attempted bag was refused. */
function sentUpdate(op: FailedOperation): boolean {
  return op.changeType === 'UPDATE' && op.attemptedProperties !== undefined;
}

/** The reads of `key` by `reader`; an older journal without positions counts one unknown read. */
function readsOf(
  reader: FailedOperation,
  key: CompletedOperation
): Array<CredentialRead | undefined> {
  if (key.logicalId === reader.logicalId) return [];
  const reads = journaledCredentialReads(reader);
  return reads === undefined ? [undefined] : reads.filter((r) => r.producer === key.logicalId);
}

/**
 * Whether `op` reads a rotated credential among `operations`: its journal entry must outlive its
 * own replay until the rotation's step has run.
 */
export function readsRotatedCredential(
  op: FailedOperation,
  operations: readonly CompletedOperation[]
): boolean {
  return sentUpdate(op) && rotatedOps(operations).some((key) => readsOf(op, key).length > 0);
}

/**
 * The failed readers of each rotated credential among `operations` that may hold its new copy.
 * Makes no AWS call unless a failed UPDATE that sent something reads one.
 */
export async function landedCredentialReaders(
  operations: readonly CompletedOperation[],
  failedOperations: readonly FailedOperation[] | undefined,
  ctx: RollbackExecutorContext,
  failedUpdateUnsettled: (logicalId: string) => boolean = () => false
): Promise<LandedCredentialReaders> {
  const verdicts: LandedCredentialReaders = new Map();
  const note = (keyId: string, readerId: string, verdict: LandedReaderVerdict): void => {
    const forKey = verdicts.get(keyId) ?? new Map<string, LandedReaderVerdict>();
    if (forKey.get(readerId) !== 'unconfirmed') forKey.set(readerId, verdict);
    verdicts.set(keyId, forKey);
  };
  const rotated = rotatedOps(operations);
  if (rotated.length === 0) return verdicts;
  // A parent stack's reader of this child's Output is outside this replay: it cannot be read.
  if (ctx.nestedChildRevert === true) {
    for (const key of rotated) {
      for (const name of key.newCredentialOutputReads ?? [])
        note(key.logicalId, `Outputs.${name}`, 'unconfirmed');
    }
  }
  const checks: Array<Promise<void>> = [];
  for (const reader of failedOperations ?? []) {
    if (!sentUpdate(reader)) continue;
    const unsettled = failedUpdateUnsettled(reader.logicalId);
    for (const key of rotated) {
      for (const read of readsOf(reader, key)) {
        checks.push(
          verdictOf(reader, read, key, ctx, unsettled).then((verdict) => {
            if (verdict !== undefined) note(key.logicalId, reader.logicalId, verdict);
            else {
              ctx.logger.info(
                safeMsg`  Rollback: ${shownLogicalId(reader.logicalId)} does not hold the new credential of ${shownLogicalId(key.logicalId)} (checked against its keyed MAC)`
              );
            }
          })
        );
      }
    }
  }
  await Promise.all(checks);
  return verdicts;
}
