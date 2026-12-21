/**
 * go-to-k/cdkd#8801: a value Cloud Control's read model holds under a second,
 * deprecated top-level key that it reports under its own name. A Cloud
 * Control update applies its patch to the READ model, so a patch writing the
 * current key leaves the deprecated key's old value beside the new one, and
 * the handler sends both. CloudFormation hands the handler the template's
 * model, which holds no such copy. So a patch writing (`add` / `replace`) the
 * current key also removes each paired key the template does not declare and
 * the read model holds.
 *
 * Measured (us-east-1, Cloud Control A/B against CloudFormation): turning a
 * Storage Gateway file share from SSE-S3 to SSE-KMS (`EncryptionType: SseKms`
 * plus `KMSKey`) was refused through Cloud Control ("EncryptionType is set to
 * SseKms or DsseKms but KMSEncrypted is set to false") and completed under
 * CloudFormation; with `remove /KMSEncrypted` in the same patch it completed
 * and AWS reads SseKms / true. The opposite direction (`KMSEncrypted: true`
 * plus `KMSKey` over a read model holding `EncryptionType: SseS3`) was
 * refused the same way and completed under CloudFormation and with
 * `remove /EncryptionType`.
 *
 * The removal of a key in such a pair is `removeReadBack` in
 * `CC_TOP_LEVEL_REMOVALS` (`cc-eni-allocation-removals.ts`); this table is its
 * twin for a write. A rollback that writes `KMSKey` back over the reset share
 * also restores its companions (`withReplayCompanionsRestored`).
 */
import type { UpdateContext } from '../types/resource/contexts.js';
import type { JsonPatchOp } from './json-patch-generator.js';

// KMSEncrypted beside DsseKms is an unmeasured pair: EncryptionType alone
// carries it (the paired write then drops the read model's KMSEncrypted).
const SGW_SSE_KMS = {
  EncryptionType: (value: unknown) => value === 'SseKms' || value === 'DsseKms',
  KMSEncrypted: (value: unknown, snapshot: Readonly<Record<string, unknown>>) =>
    value === true && snapshot['EncryptionType'] !== 'DsseKms',
};

const SGW_ENCRYPTION_PAIRS = {
  EncryptionType: ['KMSEncrypted'],
  KMSEncrypted: ['EncryptionType'],
} as const;

/** Per type: written top-level key -> paired keys the read model still holds. */
export const CC_PAIRED_SPELLING_WRITES: ReadonlyMap<
  string,
  Readonly<Record<string, readonly string[]>>
> = new Map<string, Readonly<Record<string, readonly string[]>>>([
  ['AWS::StorageGateway::NFSFileShare', SGW_ENCRYPTION_PAIRS],
  ['AWS::StorageGateway::SMBFileShare', SGW_ENCRYPTION_PAIRS],
]);

/** Whether the template declares `key` (Cloud Control strips nulls). */
function declared(desired: Readonly<Record<string, unknown>>, key: string): boolean {
  return Object.hasOwn(desired, key) && desired[key] !== undefined && desired[key] !== null;
}

/**
 * `patch` plus a `remove` of each paired key of a written key that `desired`
 * (the template's properties) does not declare, no op touches, and the live
 * read holds. Reads only when such a key exists. A read that fails for good
 * (`readRequired` without `requireModel`) sends the patch as is, and AWS's
 * refusal names the conflict; a read still throttled fails the update.
 */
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

/**
 * Per type: a written key that needs one of the given keys beside it, with
 * the values that satisfy it. A Storage Gateway file share's `KMSKey` needs
 * SSE-KMS (`EncryptionType: SseKms | DsseKms`, or `KMSEncrypted: true`).
 */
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

/**
 * A rollback replay (`context.replayingState`) that writes such a key back
 * while the restored template declares none of its companions: the failed
 * deploy may have reset them (removing `KMSKey` resets a share to SSE-S3), and
 * a record made before that reset held `KMSKey` alone while AWS held SSE-KMS.
 * Put each companion back from `restoredObservedProperties` (what AWS held
 * after the restored record's own write), when it is a valid value; without
 * one the patch goes as is and AWS's refusal names the conflict.
 */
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
      // The failed deploy's own spelling (`EncryptionType: SseS3`) comes back
      // as a `remove`: the snapshot's value takes its place.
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
