/**
 * Which FAILED reader updates of a rotated create-only credential (an access
 * key's `SecretAccessKey`) may already hold the new copy's value in AWS. A
 * failed update can still have landed (a timeout after AWS applied it), and
 * deleting the new copy then leaves that reader on a deleted credential.
 *
 * A bare read is settled by MACing the reader's live value against the MAC
 * the deploy took of the new credential (`rotated-credential-macs.ts`): equal
 * is `landed`. Every doubt (no position, no MAC, an unreadable value, any
 * AWS or KMS failure) is `unconfirmed`. Both keep the new copy; only a
 * proven difference lets the rollback delete it. The plaintext read lives
 * only until its MAC is taken: never logged, recorded or put in an error.
 */
import { createOnlyCredentialAttributesOf } from '../../provisioning/create-only-credential-attributes.js';
import { journaledCredentialReads, type CredentialRead } from '../credential-reads.js';
import { matchCredentialMac } from '../rotated-credential-macs.js';
import { holdsMaskLeaf } from '../secret-redaction/recorded-secrecy.js';
import { maskAtCoordinates, valueAtCoordinate } from '../secret-redaction.js';
import { withGuardReadRetry } from '../guard-read-retry.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { isReplacementOp } from './plan/classify.js';
import type { CompletedOperation, FailedOperation, RollbackExecutorContext } from './types.js';

export type LandedReaderVerdict = 'landed' | 'unconfirmed';

/** rotated producer logical id -> reader logical id -> verdict */
export type LandedCredentialReaders = Map<string, Map<string, LandedReaderVerdict>>;

const READ_TIMEOUT_MS = 30_000;

type LiveRead = (physicalId: string, region: string) => Promise<unknown>;

/**
 * Reads a provider's `readCurrentState` deliberately leaves out. Only this
 * module calls them, and only for a failed reader of a rotated credential.
 */
const DIRECT_READS: Readonly<Record<string, Readonly<Record<string, LiveRead>>>> = {
  'AWS::SecretsManager::Secret': {
    SecretString: async (physicalId, region) => {
      const { SecretsManagerClient, GetSecretValueCommand } =
        await import('@aws-sdk/client-secrets-manager');
      const client = new SecretsManagerClient({ ...ambientClientDefaults(), region });
      try {
        const out = await client.send(
          new GetSecretValueCommand({ SecretId: physicalId, VersionStage: 'AWSCURRENT' })
        );
        return out.SecretString;
      } finally {
        client.destroy();
      }
    },
  },
};

function stringDependencies(record: { dependencies?: unknown } | undefined): string[] {
  return Array.isArray(record?.dependencies)
    ? record.dependencies.filter((id): id is string => typeof id === 'string')
    : [];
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

/** The reader's live value at `path`; `undefined` for anything but a plain credential string. */
async function readLiveLeaf(
  reader: FailedOperation,
  physicalId: string,
  path: readonly (string | number)[],
  ctx: RollbackExecutorContext
): Promise<string | undefined> {
  const direct =
    path.length === 1 && Object.hasOwn(DIRECT_READS, reader.resourceType)
      ? DIRECT_READS[reader.resourceType]![String(path[0])]
      : undefined;
  let value: unknown;
  try {
    if (direct !== undefined) {
      value = await withTimeout(() => direct(physicalId, ctx.region));
    } else {
      const { provider } = ctx.providerRegistry.getProviderFor({
        resourceType: reader.resourceType,
        provisionedBy: reader.provisionedBy ?? reader.previousState?.provisionedBy,
      });
      const readCurrentState = provider.readCurrentState?.bind(provider);
      if (readCurrentState === undefined) return undefined;
      // Handed masked at the read position, so an echoing provider cannot hand back a value.
      const handed = maskAtCoordinates(reader.previousState?.properties ?? {}, [[...path]]);
      const read = await withTimeout((signal) =>
        withGuardReadRetry(
          () => readCurrentState(physicalId, reader.logicalId, reader.resourceType, handed),
          reader.logicalId,
          { signal, silent: true }
        )
      );
      if (read === null || typeof read !== 'object') return undefined;
      value = valueAtCoordinate(read, [...path]);
    }
  } catch {
    return undefined;
  }
  return typeof value === 'string' && value !== '' && !holdsMaskLeaf(value) ? value : undefined;
}

async function verdictOf(
  reader: FailedOperation,
  read: CredentialRead | undefined,
  key: CompletedOperation,
  stackName: string,
  ctx: RollbackExecutorContext
): Promise<LandedReaderVerdict | undefined> {
  const physicalId = reader.physicalId ?? reader.previousState?.physicalId;
  if (read?.path === undefined || typeof physicalId !== 'string' || physicalId === '') {
    return 'unconfirmed';
  }
  const macs = key.newCredentialMacs as unknown;
  const recorded =
    macs !== null && typeof macs === 'object' && Object.hasOwn(macs, read.attribute)
      ? (macs as Record<string, unknown>)[read.attribute]
      : undefined;
  if (recorded === undefined || typeof key.physicalId !== 'string') return 'unconfirmed';
  const live = await readLiveLeaf(reader, physicalId, read.path, ctx);
  if (live === undefined) return 'unconfirmed';
  const match = await matchCredentialMac(
    recorded,
    live,
    { logicalId: key.logicalId, physicalId: key.physicalId, attribute: read.attribute },
    { stackName, region: ctx.region, logger: ctx.logger }
  ).catch(() => 'unknown' as const);
  return match === 'equal' ? 'landed' : match === 'unknown' ? 'unconfirmed' : undefined;
}

/**
 * The failed readers of each rotated credential among `operations` that may hold its new copy.
 * Makes no AWS call unless a failed UPDATE that sent something reads one.
 */
export async function landedCredentialReaders(
  operations: readonly CompletedOperation[],
  failedOperations: readonly FailedOperation[] | undefined,
  stackName: string,
  ctx: RollbackExecutorContext
): Promise<LandedCredentialReaders> {
  const verdicts: LandedCredentialReaders = new Map();
  const rotated = operations.filter(
    (op) =>
      isReplacementOp(op) &&
      createOnlyCredentialAttributesOf(op.resourceType).length > 0 &&
      typeof op.physicalId === 'string'
  );
  if (rotated.length === 0 || failedOperations === undefined) return verdicts;
  const checks: Array<Promise<void>> = [];
  for (const reader of failedOperations) {
    // A failed op journaled without its attempted bag was refused before anything was sent.
    if (reader.changeType !== 'UPDATE' || reader.attemptedProperties === undefined) continue;
    const reads = journaledCredentialReads(reader);
    for (const key of rotated) {
      if (key.logicalId === reader.logicalId) continue;
      // Unknown positions (an older binary's journal) count every read of a dependency.
      const own: Array<CredentialRead | undefined> =
        reads !== undefined
          ? reads.filter((r) => r.producer === key.logicalId)
          : stringDependencies(reader.previousState).includes(key.logicalId)
            ? [undefined]
            : [];
      for (const read of own) {
        checks.push(
          verdictOf(reader, read, key, stackName, ctx).then((verdict) => {
            if (verdict === undefined) return;
            const forKey = verdicts.get(key.logicalId) ?? new Map<string, LandedReaderVerdict>();
            if (forKey.get(reader.logicalId) !== 'unconfirmed')
              forKey.set(reader.logicalId, verdict);
            verdicts.set(key.logicalId, forKey);
          })
        );
      }
    }
  }
  await Promise.all(checks);
  return verdicts;
}
