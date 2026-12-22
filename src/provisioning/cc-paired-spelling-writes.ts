/**
 * The read model also holds deprecated twin keys; writing the current key must remove the
 * undeclared twin or the handler refuses.
 */
import type { UpdateContext } from '../types/resource/contexts.js';
import type { JsonPatchOp } from './json-patch-generator.js';

// KMSEncrypted beside DsseKms is unmeasured: EncryptionType alone carries it.
const SGW_SSE_KMS = {
  EncryptionType: (value: unknown) => value === 'SseKms' || value === 'DsseKms',
  KMSEncrypted: (value: unknown, snapshot: Readonly<Record<string, unknown>>) =>
    value === true && snapshot['EncryptionType'] !== 'DsseKms',
};

const SGW_ENCRYPTION_PAIRS = {
  EncryptionType: ['KMSEncrypted'],
  KMSEncrypted: ['EncryptionType'],
} as const;

export const CC_PAIRED_SPELLING_WRITES: ReadonlyMap<
  string,
  Readonly<Record<string, readonly string[]>>
> = new Map<string, Readonly<Record<string, readonly string[]>>>([
  ['AWS::StorageGateway::NFSFileShare', SGW_ENCRYPTION_PAIRS],
  ['AWS::StorageGateway::SMBFileShare', SGW_ENCRYPTION_PAIRS],
]);

function declared(desired: Readonly<Record<string, unknown>>, key: string): boolean {
  return Object.hasOwn(desired, key) && desired[key] !== undefined && desired[key] !== null;
}

/** A read that fails for good sends the patch as is; a read still throttled fails the update. */
export async function withPairedSpellingsCleared(
  resourceType: string,
  patch: JsonPatchOp[],
  desired: Readonly<Record<string, unknown>>,
  readLive: (purpose: string) => Promise<Readonly<Record<string, unknown>> | undefined>
): Promise<JsonPatchOp[]> {
  const row = CC_PAIRED_SPELLING_WRITES.get(resourceType);
  if (row === undefined) return patch;
  const touched = (key: string): boolean =>
    patch.some((op) => op.path === `/${key}` || op.path.startsWith(`/${key}/`));
  const candidates = Object.entries(row)
    .filter(([written]) =>
      patch.some((op) => (op.op === 'add' || op.op === 'replace') && op.path === `/${written}`)
    )
    .flatMap(([, paired]) => paired)
    .filter((key, i, all) => all.indexOf(key) === i && !declared(desired, key) && !touched(key));
  if (candidates.length === 0) return patch;
  const live = await readLive('identify the deprecated spelling of a written property');
  if (live === undefined) return patch;
  const held = candidates.filter((key) => Object.hasOwn(live, key));
  return held.length === 0
    ? patch
    : [...patch, ...held.map((key) => ({ op: 'remove' as const, path: `/${key}` }))];
}

const CC_REPLAY_COMPANIONS: ReadonlyMap<
  string,
  Readonly<
    Record<
      string,
      Readonly<
        Record<string, (value: unknown, snapshot: Readonly<Record<string, unknown>>) => boolean>
      >
    >
  >
> = new Map([
  ['AWS::StorageGateway::NFSFileShare', { KMSKey: SGW_SSE_KMS }],
  ['AWS::StorageGateway::SMBFileShare', { KMSKey: SGW_SSE_KMS }],
]);

/** A failed deploy may have reset companions: restore them from restoredObservedProperties. */
export function withReplayCompanionsRestored(
  resourceType: string,
  patch: JsonPatchOp[],
  desired: Readonly<Record<string, unknown>>,
  context: Pick<UpdateContext, 'replayingState' | 'restoredObservedProperties'> | undefined
): JsonPatchOp[] {
  const row = CC_REPLAY_COMPANIONS.get(resourceType);
  const snapshot =
    context?.replayingState === true ? context.restoredObservedProperties : undefined;
  if (row === undefined || snapshot === undefined) return patch;
  let result = patch;
  for (const [written, companions] of Object.entries(row)) {
    if (!patch.some((op) => (op.op === 'add' || op.op === 'replace') && op.path === `/${written}`))
      continue;
    const keys = Object.keys(companions);
    if (keys.some((key) => declared(desired, key))) continue;
    for (const key of keys) {
      const value = snapshot[key];
      const touched = result.some(
        (op) => (op.path === `/${key}` && op.op !== 'remove') || op.path.startsWith(`/${key}/`)
      );
      if (!touched && companions[key]!(value, snapshot))
        result = [
          ...result.filter((op) => op.path !== `/${key}`),
          { op: 'add', path: `/${key}`, value },
        ];
    }
  }
  return result;
}
