/**
 * go-to-k/cdkd#8751: a replacement asking for a name a record of this stack's
 * OWN state holds, named as the stack's own with the remedy that fits it,
 * never as "another resource" to delete. The case that found it: a
 * `--no-rollback` deploy renamed a resource and failed, keeping the old copy in
 * `supersededResources`, and reverting the rename in the template asked for the
 * old copy's name. That copy is the pre-deploy resource; `cdkd rollback`
 * re-adopts it. go-to-k/cdkd#5143 had named only a rollback-retained copy.
 *
 * Every container of the state record that holds resource records is read
 * ({@link OWN_RECORD_READERS}, exhaustive by type). Reads state only, no AWS
 * call.
 */
import { explicitNamePropertyFor } from '../provisioning/resource-name.js';
import type {
  ResourceChange,
  ResourceState,
  StackState,
  SupersededResourceRecord,
} from '../types/state.js';
import { displaySafe } from '../utils/display-safe.js';
import { pasteableCommand, proseQuoted } from '../utils/pasteable-command.js';
import { usableRecordedName } from './secret-redaction/recorded-secrecy.js';
import { isDeepStrictEqual } from 'node:util';
import { markRefusedBeforeApplying } from './prior-attempt-scope.js';
import { hasReplayMayCollide } from './retryable-errors.js';

/** The sentence naming `entry` as this stack's own old copy, and the way back to it. */
export function supersededNameHolderRemedy(
  entry: SupersededResourceRecord,
  stackName: string
): string {
  const rollback = proseQuoted(
    pasteableCommand('cdkd rollback', [{ value: stackName, hole: 'stack' }]).command
  );
  return (
    `The holder is this stack's own old copy of ${displaySafe(entry.logicalId)}: an earlier ` +
    `deploy replaced it and has not deleted it yet, so cdkd keeps it in state to delete once a ` +
    `deploy succeeds. If that deploy failed, run ${rollback} to go back to it: the rollback re-adopts ` +
    `that copy and deletes the new one. To keep the new one, deploy the template that deploy asked ` +
    `for, or choose another name. Do not delete that copy by hand: it is the resource as it was ` +
    `before that deploy.`
  );
}

/**
 * Every container of a stack's state that holds resource records, by key.
 * The mapped type makes a new such container a compile error here until it
 * gets a reader: the name-holder refusal names a holder found in any of them
 * as this stack's own (go-to-k/cdkd#8751, after #5143 named only a
 * rollback-retained copy).
 */
type RecordContainerKey = {
  [K in keyof StackState]-?: NonNullable<StackState[K]> extends Record<string, ResourceState>
    ? K
    : NonNullable<StackState[K]> extends ReadonlyArray<infer E>
      ? E extends { state: ResourceState }
        ? K
        : never
      : never;
}[keyof StackState];

/** One record of this stack's state, with the container it was found in. */
export interface OwnStateRecord {
  container: RecordContainerKey;
  logicalId: string;
  state: ResourceState;
}

type OwnRecordsHost = Partial<Pick<StackState, RecordContainerKey>>;

function wellFormed(record: unknown): record is ResourceState {
  if (typeof record !== 'object' || record === null) return false;
  const { physicalId, resourceType } = record as Record<string, unknown>;
  return typeof physicalId === 'string' && physicalId !== '' && typeof resourceType === 'string';
}

function listEntries(rows: unknown): Array<{ logicalId: string; state: ResourceState }> {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row: unknown) => {
    if (typeof row !== 'object' || row === null) return [];
    const { logicalId, state } = row as Record<string, unknown>;
    return typeof logicalId === 'string' && wellFormed(state) ? [{ logicalId, state }] : [];
  });
}

/** The reader of each {@link RecordContainerKey}; exhaustive by its type. */
export const OWN_RECORD_READERS: {
  readonly [K in RecordContainerKey]: (
    host: OwnRecordsHost
  ) => Array<{ logicalId: string; state: ResourceState }>;
} = {
  resources: (host) =>
    Object.entries(host.resources ?? {}).flatMap(([logicalId, state]) =>
      wellFormed(state) ? [{ logicalId, state }] : []
    ),
  supersededResources: (host) => listEntries(host.supersededResources),
  orphans: (host) => listEntries(host.orphans),
};

/**
 * The record of this stack's state, in any container, of `resourceType`
 * whose physical id `sameId` accepts. `undefined` when none: the holder is
 * not this stack's, as far as its state records.
 */
export function ownStateRecordHolding(
  host: OwnRecordsHost | null | undefined,
  resourceType: string,
  sameId: (physicalId: string) => boolean
): OwnStateRecord | undefined {
  if (host == null) return undefined;
  for (const container of Object.keys(OWN_RECORD_READERS) as RecordContainerKey[]) {
    const found = OWN_RECORD_READERS[container](host).find(
      ({ state }) => state.resourceType === resourceType && sameId(state.physicalId)
    );
    if (found !== undefined) return { container, ...found };
  }
  return undefined;
}

/**
 * What the name-holder refusal says of a holder this stack's state records.
 * It names logical ids only: a physical id can spell a secret-derived name
 * the surrounding message masks and this sentence would not.
 */
export function ownStateRecordRemedy(record: OwnStateRecord, stackName: string): string {
  const id = displaySafe(record.logicalId);
  switch (record.container) {
    case 'supersededResources':
      return supersededNameHolderRemedy(
        { logicalId: record.logicalId, supersededAt: 0, state: record.state },
        stackName
      );
    case 'resources':
      return (
        `The holder is ${id} of this same stack. One deploy cannot move a name from one ` +
        `resource to another: rename ${id} in an earlier deploy, or choose another name. Do not ` +
        `delete it by hand: this stack manages it.`
      );
    case 'orphans':
      return (
        `This stack's state keeps an orphan record of ${id} under that id: a rollback left that ` +
        `resource in place, deliberately under DeletionPolicy: Retain or because its delete ` +
        `failed. If the holder is still that resource and you no longer need it, delete it and ` +
        `re-run; otherwise choose another name.`
      );
  }
}

/**
 * The old copy of `logicalId` in `supersededResources` that the template asks
 * to re-create exactly: same type, and recorded properties equal to
 * `desiredProperties` (the name among them). That is the reverted rename
 * #8751 found, where the create cannot take the name while the copy exists. A
 * name alone is not enough: the same name can live in another namespace (a
 * rule on another bus, a new layer version, a name the stack prefix or case
 * rewrites), so anything short of the whole bag answers `undefined`, as does
 * an unresolved intrinsic on the desired side.
 */
export function supersededCopyRecreated(
  host: OwnRecordsHost | null | undefined,
  logicalId: string,
  resourceType: string,
  desiredProperties: Record<string, unknown> | undefined
): OwnStateRecord | undefined {
  const property = explicitNamePropertyFor(resourceType);
  if (host == null || property === undefined || desiredProperties === undefined) return undefined;
  if (usableRecordedName(desiredProperties[property]) === undefined) return undefined;
  const found = OWN_RECORD_READERS.supersededResources(host).find(
    (row) =>
      row.logicalId === logicalId &&
      row.state.resourceType === resourceType &&
      isDeepStrictEqual(row.state.properties, desiredProperties)
  );
  return found === undefined ? undefined : { container: 'supersededResources', ...found };
}

/**
 * What a create-collision refusal says in place of "delete the resource
 * holding it if it is yours" when this stack's state records a resource under
 * the requested name; `undefined` otherwise. AWS named no holder, so the
 * sentence says the record names it, not that it is proven.
 */
export function ownNameHolderAdvice(
  host: OwnRecordsHost | null | undefined,
  stackName: string,
  logicalId: string,
  resourceType: string,
  desiredProperties: Record<string, unknown> | undefined
): string | undefined {
  const record = supersededCopyRecreated(host, logicalId, resourceType, desiredProperties);
  if (record === undefined) return undefined;
  return (
    `This stack's state keeps an old copy of this resource under that name, so the holder is ` +
    `most likely it. ` +
    ownStateRecordRemedy(record, stackName)
  );
}

/**
 * The replacements of `changes` asking for a name a record of this stack's
 * state holds, as `cdkd diff` warnings. A replacement is a change carrying a
 * replacing property.
 */
export function ownNameHolderWarnings(
  stackName: string,
  changes: Iterable<ResourceChange>,
  state: OwnRecordsHost | null | undefined
): string[] {
  const warnings: string[] = [];
  for (const change of changes) {
    if (change.changeType !== 'UPDATE') continue;
    if (!(change.propertyChanges ?? []).some((pc) => pc.requiresReplacement)) continue;
    const record = supersededCopyRecreated(
      state,
      change.logicalId,
      change.resourceType,
      change.desiredProperties
    );
    if (record === undefined) continue;
    warnings.push(
      `${displaySafe(change.logicalId)} (${displaySafe(change.resourceType)}) is replaced under a ` +
        `name an old copy of it in this stack's state holds, so cdkd deploy cannot create the ` +
        `replacement while that copy exists. ${ownStateRecordRemedy(record, stackName)}`
    );
  }
  return warnings;
}

/**
 * `refusal`, marked refused-before-applying (go-to-k/cdkd#8751) when the
 * create collision `cause` is AWS refusing a taken name on this call, so the
 * rollback journals no attempted update for `--revert-failed`. A collision
 * stamped replay-may-collide (an earlier attempt may have created the
 * resource) proves nothing was applied no longer, so it stays unmarked.
 */
export function refusedBeforeApplyingUnlessReplayed<E extends Error>(
  cause: unknown,
  refusal: E
): E {
  return hasReplayMayCollide(cause) ? refusal : markRefusedBeforeApplying(refusal);
}
