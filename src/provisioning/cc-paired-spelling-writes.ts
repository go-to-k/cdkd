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
 * and AWS reads SseKms / true. The opposite direction (writing
 * `KMSEncrypted` beside a held `EncryptionType`) is unmeasured, so absent.
 *
 * The removal of a key in such a pair is `removeReadBack` in
 * `CC_TOP_LEVEL_REMOVALS` (`cc-eni-allocation-removals.ts`); this table is its
 * twin for a write.
 */
import type { JsonPatchOp } from './json-patch-generator.js';

/** Per type: written top-level key -> paired keys the read model still holds. */
export const CC_PAIRED_SPELLING_WRITES: ReadonlyMap<
  string,
  Readonly<Record<string, readonly string[]>>
> = new Map<string, Readonly<Record<string, readonly string[]>>>([
  ['AWS::StorageGateway::NFSFileShare', { EncryptionType: ['KMSEncrypted'] }],
  ['AWS::StorageGateway::SMBFileShare', { EncryptionType: ['KMSEncrypted'] }],
]);

/** Whether the template declares `key` (Cloud Control strips nulls). */
function declared(desired: Readonly<Record<string, unknown>>, key: string): boolean {
  return Object.hasOwn(desired, key) && desired[key] !== undefined && desired[key] !== null;
}

/**
 * `patch` plus a `remove` of each paired key of a written key that `desired`
 * (the template's properties) does not declare, no op touches, and the live
 * read holds. Reads only when such a key exists; an empty read sends the
 * patch as is, and AWS's refusal names the conflict.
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
