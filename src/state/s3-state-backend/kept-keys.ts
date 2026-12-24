import type { S3StateBackend } from '../s3-state-backend.js';
import { ACCESS_KEY, keptKeysInBody, type KeyFile } from '../kept-access-keys.js';
import { heldRotationKey } from '../../deployment/credential-rotation-marks.js';
import type { StackState } from '../../types/state.js';
import type { RollbackJournal } from '../../types/rollback-journal.js';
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

const namesStartedRotation = (journal: Pick<RollbackJournal, 'segments'>): boolean =>
  journal.segments.some((s) => s.operations.some((op) => heldRotationKey(op) !== undefined));

/** The keys only `journal` names: every state save since their rotation failed. */
export async function lostKeyEntries(
  journal: Pick<RollbackJournal, 'segments'> | null | undefined,
  state: StackState
): Promise<KeptKeyEntry[]> {
  if (!journal || !namesStartedRotation(journal)) return [];
  const [{ lostRotationKeys }, { openJournalOps }] = await Promise.all([
    import('../../deployment/pending-key-holds.js'),
    import('../../deployment/unsettled-key-holds.js'),
  ]);
  const ops = openJournalOps(journal, state) as Parameters<typeof lostRotationKeys>[1];
  return lostRotationKeys(state, ops, state.parentStack !== undefined)
    .filter((op) => op.resourceType === ACCESS_KEY)
    .map((op) => ({
      logicalId: op.logicalId,
      physicalId: op.physicalId!,
      heldForCredentialReaders: true,
    }));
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
  const refuse = (kind: KeyFile): never => {
    throw new StateError(
      safeMsg`Not removing the ${kind === 'journal' ? 'rollback journal' : 'state record'} ` +
        safeMsg`of ${displayStackName(stackName)} (${region}): cdkd cannot read it to keep the ` +
        `access keys it records, so nothing was removed. Inspect it with ${cdkdRemedy('cdkd state show')}, ` +
        `repair it, or remove the stack's record and its kept keys with ${cdkdRemedy('cdkd state orphan')}.`
    );
  };
  for (const [i, file] of files.entries()) {
    const body = bodies[i] ?? null;
    const records = keptKeysInBody(body, file.kind);
    if (records === undefined && !body!.includes(ACCESS_KEY)) continue;
    if (records === undefined) return refuse(file.kind);
    for (const r of records) {
      if (out.some((e) => e.physicalId === r.keyId)) continue;
      out.push({
        logicalId: r.logicalId,
        physicalId: r.keyId,
        ...(r.kind === 'kept' && { heldForCredentialReaders: true as const }),
      });
    }
    if (file.kind !== 'journal' || body === null) continue;
    const journal = JSON.parse(body) as RollbackJournal;
    if (!namesStartedRotation(journal)) continue;
    const at = files.findIndex((f) => f.kind === 'state');
    const stateBody =
      at === -1
        ? await backend.keyBearingBody(backend.getStateKey(stackName, region))
        : (bodies[at] ?? null);
    if (stateBody === null) continue;
    let state: StackState;
    try {
      state = JSON.parse(stateBody) as StackState;
    } catch {
      return refuse('state');
    }
    out.push(...(await lostKeyEntries(journal, state)));
  }
  return out;
}
