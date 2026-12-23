import type { S3StateBackend } from '../s3-state-backend.js';
import { ACCESS_KEY, keptKeysInBody, keyRecordsInFile, type KeyFile } from '../kept-access-keys.js';
import { StateError } from '../../utils/error-handler.js';
import { accessKeysDeletedHere } from '../../deployment/stack-access-keys.js';
import { displayStackName, safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy } from '../../utils/pasteable-command.js';

export interface KeptKeyEntry {
  logicalId: string;
  physicalId: string;
  heldForCredentialReaders?: true;
}

/**
 * Writes `entries` to this stack's `retained.json` (appending) before a record of them goes;
 * throws when it cannot, so the caller removes nothing.
 */
export async function keepKeyEntries(
  backend: S3StateBackend,
  stackName: string,
  region: string,
  entries: readonly KeptKeyEntry[]
): Promise<void> {
  if (entries.length === 0) return;
  // Loaded here: the deployment layer imports this backend.
  const [{ keptAccessKeyWriter }, { noteKeptAccessKeys }] = await Promise.all([
    import('../../deployment/retained-readoption.js'),
    import('../../deployment/stack-access-keys.js'),
  ]);
  noteKeptAccessKeys(entries.map((e) => e.physicalId));
  const write = keptAccessKeyWriter(backend, stackName, region);
  for (const entry of entries) await write({ ...entry, resourceType: ACCESS_KEY });
}

/**
 * The kept access keys of the stack's files a removal drops: none where the last body this process
 * saw named no access key, else read afresh. Refuses only a body that names the type unreadably.
 */
export async function keptKeysOfFiles(
  backend: S3StateBackend,
  stackName: string,
  region: string,
  files: ReadonlyArray<{ key: string; kind: KeyFile }>
): Promise<KeptKeyEntry[]> {
  const bodies = await Promise.all(files.map((f) => backend.keyBearingBody(f.key)));
  const out: KeptKeyEntry[] = [];
  const journalHolds = new Set<string>();
  const otherFiles = new Set<string>();
  for (const [i, file] of files.entries()) {
    const body = bodies[i] ?? null;
    const records = keptKeysInBody(body, file.kind);
    if (records === undefined && !body!.includes(ACCESS_KEY)) continue;
    if (records === undefined) {
      throw new StateError(
        safeMsg`Not removing the ${file.kind === 'journal' ? 'rollback journal' : 'state record'} ` +
          safeMsg`of ${displayStackName(stackName)} (${region}): cdkd cannot read it to keep the ` +
          `access keys it records, so nothing was removed. Inspect it with ${cdkdRemedy('cdkd state show')}, ` +
          `repair it, or remove the stack's record and its kept keys with ${cdkdRemedy('cdkd state orphan')}.`
      );
    }
    for (const r of records) {
      if (file.kind === 'journal' && r.kind === 'kept') journalHolds.add(r.keyId);
      if (file.kind !== 'journal') otherFiles.add(r.keyId);
      if (out.some((e) => e.physicalId === r.keyId)) continue;
      out.push({
        logicalId: r.logicalId,
        physicalId: r.keyId,
        ...(r.kind === 'kept' && { heldForCredentialReaders: true as const }),
      });
    }
  }
  const journalOnly = [...journalHolds].filter((id) => !otherFiles.has(id));
  if (journalOnly.length === 0) return out;
  const at = files.findIndex((f) => f.kind === 'state');
  const settled = await settledKeys(
    backend,
    stackName,
    region,
    at < 0 ? undefined : (bodies[at] ?? null)
  );
  return out.filter((e) => !(journalOnly.includes(e.physicalId) && settled.has(e.physicalId)));
}

/**
 * Drops the held rotations `entries` names that already have a record: the stack's state records
 * the key (not as a replaced copy, which a deploy deletes), or this operation deleted it.
 */
export async function withoutSettledHolds(
  backend: S3StateBackend,
  stackName: string,
  region: string,
  entries: readonly KeptKeyEntry[]
): Promise<KeptKeyEntry[]> {
  if (!entries.some((e) => e.heldForCredentialReaders === true)) return [...entries];
  const settled = await settledKeys(backend, stackName, region, undefined);
  return entries.filter((e) => e.heldForCredentialReaders !== true || !settled.has(e.physicalId));
}

async function settledKeys(
  backend: S3StateBackend,
  stackName: string,
  region: string,
  stateBody: string | null | undefined
): Promise<Set<string>> {
  const settled = new Set(accessKeysDeletedHere());
  const body =
    stateBody !== undefined
      ? stateBody
      : await backend.keyBearingBody(backend.getStateKey(stackName, region));
  if (body === null) return settled;
  let file: unknown;
  try {
    file = JSON.parse(body);
  } catch {
    return settled;
  }
  for (const r of keyRecordsInFile(file, 'state') ?? []) {
    if (r.kind !== 'replaced') settled.add(r.keyId);
  }
  return settled;
}
