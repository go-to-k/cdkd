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
import { replacementCreateAdoptsName } from './replacement-name-holder.js';
import { SENT_NAME_REWRITTEN } from './replacement-name-holder/name-keys.js';

function rollbackCommand(stackName: string): string {
  return proseQuoted(
    pasteableCommand('cdkd rollback', [{ value: stackName, hole: 'stack' }]).command
  );
}

/** The sentence naming `entry` as this stack's own old copy, and the way back to it. */
export function supersededNameHolderRemedy(
  entry: SupersededResourceRecord,
  stackName: string
): string {
  const rollback = rollbackCommand(stackName);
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
  const { physicalId, resourceType, properties } = record as Record<string, unknown>;
  return (
    typeof physicalId === 'string' &&
    physicalId !== '' &&
    typeof resourceType === 'string' &&
    typeof properties === 'object' &&
    properties !== null &&
    !Array.isArray(properties)
  );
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
 * The containers in search order: the deploy keeps `supersededResources` live
 * (a replacement records its old copy there as it defers the delete), while
 * `resources` is the record the deploy started from, so an old copy is found
 * as one before its stale live row. Exhaustive like the readers.
 */
export const SEARCH_ORDER = [
  'supersededResources',
  'orphans',
  'resources',
] as const satisfies readonly RecordContainerKey[];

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
  for (const container of SEARCH_ORDER) {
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

/** An old copy of the replaced resource under the requested name, and how sure that is. */
export interface SupersededNameMatch {
  record: OwnStateRecord;
  /** The template re-creates the copy exactly: every recorded property equal. */
  exact: boolean;
}

/**
 * The old copy of `logicalId` in `supersededResources` of the same type whose
 * recorded name is the literal name `desiredProperties` asks for: the reverted
 * rename #8751 found. `exact` when the whole recorded bag equals the desired
 * one. A name alone can live in another namespace (a rule on another bus, a
 * name the stack prefix or case rewrites), so only an exact match is stated
 * as fact; a name-only one is advice conditioned on the holder being that
 * copy. `undefined` with no explicit name property, or a name that is not a
 * plain string on either side (masked, an unresolved intrinsic).
 */
export function supersededCopyNamed(
  host: OwnRecordsHost | null | undefined,
  logicalId: string,
  resourceType: string,
  desiredProperties: Record<string, unknown> | undefined
): SupersededNameMatch | undefined {
  const property = explicitNamePropertyFor(resourceType);
  if (host == null || property === undefined || desiredProperties === undefined) return undefined;
  const desired = usableRecordedName(desiredProperties[property]);
  if (desired === undefined) return undefined;
  const named = OWN_RECORD_READERS.supersededResources(host).filter(
    (row) =>
      row.logicalId === logicalId &&
      row.state.resourceType === resourceType &&
      usableRecordedName(row.state.properties[property]) === desired
  );
  // Several old copies can share the name (one per namespace): an exact one
  // wins over a name-only one, whatever their order.
  const exact = named.find((row) => isDeepStrictEqual(row.state.properties, desiredProperties));
  const found = exact ?? named[0];
  if (found === undefined) return undefined;
  return {
    record: { container: 'supersededResources', ...found },
    exact: exact !== undefined,
  };
}

/**
 * What a create-collision refusal says in place of "delete the resource
 * holding it if it is yours" when this stack keeps an old copy of the
 * resource under the requested name; `undefined` otherwise. AWS named no
 * holder, so the sentence says the record names it, not that it is proven,
 * and a name-only match never asserts it: either way it never advises
 * deleting the copy.
 */
export function ownNameHolderAdvice(
  host: OwnRecordsHost | null | undefined,
  stackName: string,
  logicalId: string,
  resourceType: string,
  desiredProperties: Record<string, unknown> | undefined
): string | undefined {
  const match = supersededCopyNamed(host, logicalId, resourceType, desiredProperties);
  if (match === undefined) return undefined;
  if (match.exact) {
    return (
      `This stack's state keeps an old copy of this resource under that name, so the holder is ` +
      `most likely it. ` +
      ownStateRecordRemedy(match.record, stackName)
    );
  }
  return (
    `This stack's state keeps an old copy of ${displaySafe(logicalId)} recorded under that ` +
    `name, which an earlier deploy replaced and has not deleted yet. If the holder is that ` +
    `copy, run ${rollbackCommand(stackName)} to go back to it, and do not delete it by hand: it ` +
    `is the resource as it was before that deploy. Otherwise choose a name no other resource ` +
    `holds.`
  );
}

/**
 * The replacements of `changes` that re-create exactly an old copy this
 * stack keeps under its name, as `cdkd diff` warnings: only for a type whose
 * name is exclusive and sent as written (a name-adopting create type outside
 * `SENT_NAME_REWRITTEN`), where the deploy's create cannot succeed while the
 * copy exists. A layer version, say, publishes another version under the
 * same name, and a rewritten name depends on the prefix flag.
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
    if (!replacementCreateAdoptsName(change.resourceType, 'sdk')) continue;
    if (Object.hasOwn(SENT_NAME_REWRITTEN, change.resourceType)) continue;
    const match = supersededCopyNamed(
      state,
      change.logicalId,
      change.resourceType,
      change.desiredProperties
    );
    if (match?.exact !== true) continue;
    warnings.push(
      `${displaySafe(change.logicalId)} (${displaySafe(change.resourceType)}) is replaced under a ` +
        `name an old copy of it in this stack's state holds, so cdkd deploy cannot create the ` +
        `replacement while that copy exists. ${ownStateRecordRemedy(match.record, stackName)}`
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
