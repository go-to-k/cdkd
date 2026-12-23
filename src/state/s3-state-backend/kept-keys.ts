import type { S3StateBackend } from '../s3-state-backend.js';
import { ACCESS_KEY, keptKeysInBody, type KeyFile } from '../kept-access-keys.js';
import { StateError } from '../../utils/error-handler.js';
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
  files: ReadonlyArray<{ key: string; kind: KeyFile; absent?: boolean }>
): Promise<KeptKeyEntry[]> {
  const bodies = await Promise.all(
    files.map((f) => backend.keyBearingBody(f.key, f.absent === true))
  );
  const out: KeptKeyEntry[] = [];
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
      if (out.some((e) => e.physicalId === r.keyId)) continue;
      out.push({
        logicalId: r.logicalId,
        physicalId: r.keyId,
        ...(r.kind === 'kept' && { heldForCredentialReaders: true as const }),
      });
    }
  }
  return out;
}
