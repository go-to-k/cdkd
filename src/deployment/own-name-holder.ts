import { explicitNamePropertyFor } from '../provisioning/resource-name.js';
import type {
  ResourceChange,
  ResourceState,
  StackState,
  SupersededResourceRecord,
} from '../types/state.js';
import { displaySafe } from '../utils/display-safe.js';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../utils/pasteable-command.js';
import { usableRecordedName } from './secret-redaction/recorded-secrecy.js';
import { isDeepStrictEqual } from 'node:util';
import { markRefusedBeforeApplying } from './prior-attempt-scope.js';
import { hasReplayMayCollide } from './retryable-errors.js';
import { replacementCreateAdoptsName } from './replacement-name-holder.js';
import { nameKeyFor, unreadableAt, valueAt } from './replacement-name-holder/holder-probe.js';
import { SENT_NAME_REWRITTEN } from './replacement-name-holder/name-keys.js';

function rollbackCommand(stackName: string): string {
  return proseQuoted(
    pasteableCommand('cdkd rollback', [{ value: stackName, hole: 'stack' }]).command
  );
}

export function supersededNameHolderRemedy(
  entry: SupersededResourceRecord,
  stackName: string
): string {
  const rollback = rollbackCommand(stackName);
  return (
    `The holder is this stack's own old copy of ${displaySafe(entry.logicalId)}: an earlier ` +
    `deploy replaced it and has not deleted it yet, so cdkd keeps it in state to delete once a ` +
    `deploy succeeds. If that deploy failed, run ${rollback} to go back to it: the rollback re-adopts ` +
    `that copy and deletes the new one. If a rollback of it has completed, the copy is one ` +
    `it kept: deploy the template from before that deploy, which deletes it. To keep the new one, ` +
    `if no rollback has run, deploy the template that deploy asked for, or choose another name. ` +
    `Do not delete that copy by hand: it can be the resource as it was before that deploy.`
  );
}

type RecordContainerKey = {
  [K in keyof StackState]-?: NonNullable<StackState[K]> extends Record<string, ResourceState>
    ? K
    : NonNullable<StackState[K]> extends ReadonlyArray<infer E>
      ? E extends { state: ResourceState }
        ? K
        : never
      : never;
}[keyof StackState];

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
 * Order matters: an old copy in supersededResources must be found before its stale row in
 * resources.
 */
export const SEARCH_ORDER = [
  'supersededResources',
  'orphans',
  'resources',
] as const satisfies readonly RecordContainerKey[];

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
 * Name logical ids only: a physical id can spell a secret-derived name. `resources`: the records
 * the run holds, when the caller creates rather than replaces.
 */
export function ownStateRecordRemedy(
  record: OwnStateRecord,
  stackName: string,
  resources?: Readonly<Record<string, ResourceState>>
): string {
  const id = displaySafe(record.logicalId);
  if (
    record.container === 'supersededResources' &&
    resources !== undefined &&
    !Object.hasOwn(resources, record.logicalId)
  ) {
    // An older `cdkd orphan` removed the newer copy's record alone: nothing is left to roll back.
    const release = pasteableCommand('cdkd state orphan', [
      { value: stackName, hole: 'stack' },
      {
        flag: '--resource',
        value: record.logicalId,
        hole: 'logicalId',
        opts: { plainIdent: true },
      },
    ]).command;
    return (
      `The holder is this stack's own old copy of ${id}: an earlier deploy replaced it, and the ` +
      `newer copy is no longer in state. cdkd deletes the old copy once a deploy succeeds. To ` +
      `keep it, run ${proseQuoted(release)}, which leaves it in AWS` +
      // `cdkd import` cannot name a resource of a nested child.
      (stackName.includes('~')
        ? ''
        : `, then bring it back with ${proseQuoted(cdkdRemedy('cdkd import'))}`) +
      `. Otherwise choose another name.`
    );
  }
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

export interface SupersededNameMatch {
  record: OwnStateRecord;
  exact: boolean;
}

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
  const exact = named.find((row) => isDeepStrictEqual(row.state.properties, desiredProperties));
  const found = exact ?? named[0];
  if (found === undefined) return undefined;
  return {
    record: { container: 'supersededResources', ...found },
    exact: exact !== undefined,
  };
}

/** The first path present is the name: past an unreadable one, a later path names something else. */
function readableName(
  resourceType: string,
  bag: Record<string, unknown> | undefined
): string | undefined {
  for (const path of nameKeyFor(resourceType)?.name ?? []) {
    const value = valueAt(bag, path);
    if (value === undefined && !unreadableAt(bag, path)) continue;
    // Some providers send `_` as `-`, and some services fold case.
    return usableRecordedName(value)
      ?.toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
  }
  return undefined;
}

function underAnotherParent(
  resourceType: string,
  recorded: Record<string, unknown>,
  desired: Record<string, unknown> | undefined
): boolean {
  return (nameKeyFor(resourceType)?.scope ?? []).some((path) => {
    const held = usableRecordedName(valueAt(recorded, path))?.toLowerCase();
    const asked = usableRecordedName(valueAt(desired, path))?.toLowerCase();
    if (held === undefined || asked === undefined) return false;
    // A parent can be written as its ARN or as its name.
    return held !== asked && held.startsWith('arn:') === asked.startsWith('arn:');
  });
}

/** Only an exact match is proof; never advise deleting the copy. */
export function ownNameHolderAdvice(
  host: OwnRecordsHost | null | undefined,
  stackName: string,
  logicalId: string,
  resourceType: string,
  desiredProperties: Record<string, unknown> | undefined,
  resources?: Readonly<Record<string, ResourceState>>
): string | undefined {
  const match = supersededCopyNamed(host, logicalId, resourceType, desiredProperties);
  if (match?.exact === true) {
    return (
      `This stack's state keeps an old copy of this resource under that name, so the holder is ` +
      `most likely it. ` +
      ownStateRecordRemedy(match.record, stackName, resources)
    );
  }
  const asked = readableName(resourceType, desiredProperties);
  const sameName =
    match !== undefined &&
    !underAnotherParent(resourceType, match.record.state.properties, desiredProperties);
  const mayHold =
    sameName ||
    OWN_RECORD_READERS.supersededResources(host ?? {}).some((row) => {
      // The old copy can have another type, whose name sits under another property.
      if (row.logicalId !== logicalId) return false;
      const { resourceType: heldType, properties } = row.state;
      if (
        heldType === resourceType &&
        underAnotherParent(heldType, properties, desiredProperties)
      ) {
        return false;
      }
      const held = readableName(heldType, properties);
      if (held === undefined || asked === undefined || held === asked) return true;
      // A legacy flag prefixes these names with the stack's, so either record can lack the prefix;
      // a name over the length limit is shortened to end in an 8-digit hash.
      return (
        Object.hasOwn(SENT_NAME_REWRITTEN, resourceType) &&
        (held.endsWith(`-${asked}`) ||
          asked.endsWith(`-${held}`) ||
          /-[0-9a-f]{8}$/.test(held) ||
          /-[0-9a-f]{8}$/.test(asked))
      );
    });
  if (!mayHold) return undefined;
  return (
    `This stack's state keeps an old copy of ${displaySafe(logicalId)}` +
    `${sameName ? ' recorded under that name' : ''}, which an earlier deploy replaced ` +
    `and has not deleted yet. If the holder is that copy, do not delete it by hand: it can be the ` +
    `resource as it was before that deploy. If that deploy failed, run ` +
    `${rollbackCommand(stackName)} to go back to it; if a rollback of it has completed and kept the copy, ` +
    `deploy the template from before that deploy, which deletes it. Otherwise choose a name no other resource ` +
    `holds.`
  );
}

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

export function refusedBeforeApplyingUnlessReplayed<E extends Error>(
  cause: unknown,
  refusal: E
): E {
  return hasReplayMayCollide(cause) ? refusal : markRefusedBeforeApplying(refusal);
}
