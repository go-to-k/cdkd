import { isCustomResourceType } from '../provisioning/custom-resource-secure-references.js';
import { isUsableIdentityValue } from './recorded-identity-attributes.js';
import { leavingSharedIds } from './same-id-holder.js';
import { endingReleaseWaits } from './dependent-release-wait.js';
import { LATTICE_TARGETS_HELD } from './retryable-errors/dependent-release.js';
import { literalUsersOfAccessKeyRecord } from '../analyzer/access-key-user-edge.js';
import type { DeleteContext } from '../provisioning/region-check.js';
import { owedDeleteContext } from '../state/unsettled-properties.js';
import { computeRetainedReferenceEdges } from '../analyzer/implicit-delete-deps.js';
import {
  type PreDeleteSnapshotClients,
  PRE_DELETE_SNAPSHOT_TYPES,
  createPreDeleteFinalSnapshot,
  replacementDeletePolicy,
} from '../provisioning/final-snapshot.js';
import { CdkdError } from '../utils/error-handler.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import { protectionRefusalWayOut } from '../provisioning/protection-refusal.js';
import { displayPhysicalId } from '../provisioning/secret-physical-id.js';
import {
  type HolderJudgement,
  incomparableHolderNote,
  isUnreadHolder,
  judgeJournaledHolder,
  notOursHolderCause,
  unreadHolderCause,
} from './journaled-holder.js';
import type { ResourceDeleteResult, ResourceProvider } from '../types/resource.js';
import type { ResourceState, StackState, SupersededResourceRecord } from '../types/state.js';
import { shouldRetainResource } from '../types/state/helpers.js';
import { reportDeleteGuards } from './delete-guard-scope.js';
import { convertDeleteBag } from './scalar-coerce.js';
import type { RecordedSecretValues } from './secret-redaction.js';
import { deleteSkipReason } from './delete-outcome.js';
import { readsNoEchoDeleteValues } from './noecho-delete-reresolution.js';
import { isCcHandlerDenial, isMarkedNonRetryable, isThrottleRefusal } from './retryable-errors.js';
import { runDeleteAttempt } from '../provisioning/providers/deletion-protection-compensation/flip-record.js';
import { samePhysicalId } from './replacement-name-holder/name-keys.js';
import { equalIdNamesDifferentResources } from './type-change-guard.js';
import { sleepWithinDeadline, throwIfDeadlineExpired } from './resource-deadline.js';
import {
  isDeleteAccepted,
  isDeleteStarted,
  isRefusedByName,
  markDeleteStarted,
} from '../provisioning/delete-started.js';
import { isWaitAbandonedError } from '../provisioning/wait-abandoned.js';
import { keepRetainedAccessKeys } from './stack-access-keys.js';
import { markNotGone } from '../provisioning/not-gone.js';
import { isMarkedNameTaken } from '../provisioning/name-taken.js';
import { oldCopyGoneCause, takenNameKeptRemedy } from './old-copy-mismatch.js';

/** Malformed (hand-edited) entries are not acted on but must stay in the state array. */
export function supersededResourcesOf(
  state: Pick<StackState, 'supersededResources'> | null | undefined
): SupersededResourceRecord[] {
  const rows: unknown = state?.supersededResources;
  if (!Array.isArray(rows)) return [];
  return rows.filter(isSupersededResourceRecord);
}

/**
 * A recorded dependency reaches every copy of a logical id; a retained reference only the exact
 * physical copy.
 */
export function supersededDeleteDependencies<T extends SupersededResourceRecord>(
  entries: readonly T[]
): Map<T, Set<T>> {
  const byId = new Map<string, number[]>();
  entries.forEach(({ logicalId }, i) => {
    const indices = byId.get(logicalId);
    if (indices) indices.push(i);
    else byId.set(logicalId, [i]);
  });
  const dependencies = new Map<T, Set<T>>();
  const records = Object.fromEntries(
    entries.map((entry, index) => {
      const deps: unknown = entry.state.dependencies;
      const targets = new Set<number>();
      if (Array.isArray(deps)) {
        for (const dep of deps) {
          if (typeof dep !== 'string' || dep === entry.logicalId) continue;
          for (const i of byId.get(dep) ?? []) targets.add(i);
        }
      }
      dependencies.set(entry, new Set([...targets].map((i) => entries[i]!)));
      return [index, { ...entry.state, dependencies: [...targets].map(String) }];
    })
  );
  for (const { before, after } of computeRetainedReferenceEdges(records)) {
    dependencies.get(entries[Number(before)]!)!.add(entries[Number(after)]!);
  }
  entries.forEach((entry, index) => {
    if (entry.state.resourceType !== 'AWS::IAM::AccessKey') return;
    for (const userIndex of literalUsersOfAccessKeyRecord(records, String(index))) {
      const user = entries[Number(userIndex)]!;
      // Recorded dependencies win: never add an edge closing a cycle through them.
      if (!reaches(dependencies, user, entry)) dependencies.get(entry)!.add(user);
    }
  });
  return dependencies;
}

function reaches<T>(dependencies: Map<T, Set<T>>, from: T, to: T): boolean {
  const seen = new Set<T>([from]);
  const pending = [from];
  while (pending.length > 0) {
    for (const next of dependencies.get(pending.pop()!) ?? []) {
      if (next === to) return true;
      if (!seen.has(next)) {
        seen.add(next);
        pending.push(next);
      }
    }
  }
  return false;
}

export function supersededDependentsFirst<T extends SupersededResourceRecord>(
  entries: readonly T[],
  dependencies = supersededDeleteDependencies(entries)
): T[] {
  const ordered: T[] = [];
  let pending = [...entries];
  while (pending.length > 0) {
    const dependedOn = new Set<T>();
    for (const entry of pending) {
      for (const dep of dependencies.get(entry)!) dependedOn.add(dep);
    }
    const wave = pending.filter((entry) => !dependedOn.has(entry));
    if (wave.length === 0) {
      ordered.push(...pending);
      break;
    }
    ordered.push(...wave);
    pending = pending.filter((entry) => !wave.includes(entry));
  }
  return ordered;
}

export function isSupersededResourceRecord(row: unknown): row is SupersededResourceRecord {
  if (typeof row !== 'object' || row === null) return false;
  const entry = row as Record<string, unknown>;
  const record = entry['state'];
  if (typeof entry['logicalId'] !== 'string') return false;
  if (typeof record !== 'object' || record === null) return false;
  const { physicalId, resourceType, properties } = record as Record<string, unknown>;
  return (
    typeof physicalId === 'string' &&
    physicalId !== '' &&
    typeof resourceType === 'string' &&
    resourceType !== '' &&
    typeof properties === 'object' &&
    properties !== null &&
    !Array.isArray(properties)
  );
}

/**
 * An id held under any type counts, since deleting it could delete a live resource. Exceptions:
 * the entry's own row under another type, and a same-type record `namesSameResource` tells apart.
 */
export function isSupersededHeld(
  entry: SupersededResourceRecord,
  resources: Record<string, ResourceState>
): boolean {
  return supersededHolderOf(entry, resources) !== undefined;
}

/** Ingress rules differing only in `sgr-` id are the same: AWS holds one rule per source. */
export function namesSameResource(a: ResourceState, b: ResourceState): boolean {
  if (a.resourceType !== b.resourceType) return false;
  if (!samePhysicalId(a.resourceType, a.physicalId, b.physicalId)) return false;
  return !equalIdNamesDifferentResources({
    resourceType: a.resourceType,
    physicalId: a.physicalId,
    oldProperties: a.properties,
    newProperties: b.properties,
    oldLayer: a.provisionedBy,
    newLayer: b.provisionedBy,
  });
}

// A custom resource's id is its handler's: two readable, different service tokens are two.
export function otherHandlers(
  record: ResourceState,
  copy: Pick<ResourceState, 'resourceType'> & Partial<Pick<ResourceState, 'properties'>>
): boolean {
  if (!isCustomResourceType(copy.resourceType)) return false;
  const a = record.properties?.['ServiceToken'];
  const b = copy.properties?.['ServiceToken'];
  if (!isUsableIdentityValue(a) || !isUsableIdentityValue(b)) return false;
  // One function spelled two ways (an alias or a version) is one handler.
  const fn = (token: string): string =>
    /^(arn:[^:]+:lambda:[^:]+:\d{12}:function:[^:]+)(?::[^:]+)?$/.exec(token)?.[1] ?? token;
  return fn(a) !== fn(b);
}

// Each logical id sends its own Delete, even when one handler returns a constant physical id.
export function sameListedCopy(a: SupersededResourceRecord, b: SupersededResourceRecord): boolean {
  if (!namesSameResource(a.state, b.state)) return false;
  return (
    !isCustomResourceType(a.state.resourceType) ||
    (a.logicalId === b.logicalId && !otherHandlers(a.state, b.state))
  );
}

export function sameSupersededEntry(
  a: SupersededResourceRecord,
  b: SupersededResourceRecord
): boolean {
  return a.logicalId === b.logicalId && sameListedCopy(a, b);
}

const isRecord = (record: unknown): record is ResourceState =>
  typeof record === 'object' && record !== null;

function holderEntriesOf(
  entry: SupersededResourceRecord,
  resources: Record<string, ResourceState>
): Array<[string, ResourceState]> {
  // A row kept for credential readers is never another record's copy:
  // only IAM or a destroy drops it.
  if (entry.heldForCredentialReaders !== undefined) return [];
  return Object.entries(resources).filter(
    ([logicalId, record]) =>
      isRecord(record) &&
      (record.resourceType === entry.state.resourceType
        ? namesSameResource(entry.state, record)
        : // The entry's own logical id under another type is the other copy of a type change,
          // not a holder.
          record.physicalId === entry.state.physicalId && logicalId !== entry.logicalId)
  );
}

export function supersededHolderOf(
  entry: SupersededResourceRecord,
  resources: Record<string, ResourceState>
): ResourceState | undefined {
  const holders = holderEntriesOf(entry, resources).map(([, record]) => record);
  return holders.find((record) => record.resourceType === entry.state.resourceType) ?? holders[0];
}

/**
 * The records of another type an entry waits for: its copy stays tracked until they are gone. Empty
 * when nothing holds it, or when it is given up (a same-type or a retained record holds its id).
 */
export function supersededWaitsFor(
  entry: SupersededResourceRecord,
  resources: Record<string, ResourceState>
): string[] {
  const holders = holderEntriesOf(entry, resources);
  return holders.some(
    ([, record]) =>
      record.resourceType === entry.state.resourceType ||
      shouldRetainResource(record.deletionPolicy)
  )
    ? []
    : holders.map(([logicalId]) => logicalId);
}

/** Whether the entry's copy stays listed: nothing holds its id, or it waits for the holder to go. */
export function supersededStaysListed(
  entry: SupersededResourceRecord,
  resources: Record<string, ResourceState>
): boolean {
  return (
    supersededHolderOf(entry, resources) === undefined ||
    supersededWaitsFor(entry, resources).length > 0
  );
}

export function isSupersededHeldBySameType(
  entry: SupersededResourceRecord,
  resources: Record<string, ResourceState>
): boolean {
  if (entry.heldForCredentialReaders !== undefined) return false;
  return Object.values(resources).some(
    (record) => isRecord(record) && namesSameResource(entry.state, record)
  );
}

export function supersededHeldByOtherTypeWarning(
  entry: SupersededResourceRecord,
  holderType: string
): string {
  return (
    `the superseded ${entry.state.resourceType} of ${entry.logicalId} (${displayPhysicalId(entry.state.resourceType, entry.state.physicalId)}) ` +
    `was not deleted: a ${holderType} record of this stack has the same physical id, and cdkd never ` +
    `deletes an id a record names. If the ${entry.state.resourceType} still exists, delete it by hand; ` +
    `it is no longer tracked in state.`
  );
}

/** A policy recorded by its parent's id frees that id once its own record is deleted. */
export function supersededWaitsForOtherTypeNote(
  entry: SupersededResourceRecord,
  holderType: string
): string {
  return (
    `the old ${entry.state.resourceType} of ${entry.logicalId} (${displayPhysicalId(entry.state.resourceType, entry.state.physicalId)}) ` +
    `was not deleted: a ${holderType} record of this stack has the same physical id. cdkd keeps it in ` +
    `state and deletes it once that record is gone, on a later deploy or destroy.`
  );
}

export function addSuperseded(
  host: Pick<StackState, 'supersededResources'>,
  entry: SupersededResourceRecord
): void {
  const rows = Array.isArray(host.supersededResources) ? host.supersededResources : [];
  const isSame = (row: SupersededResourceRecord): boolean =>
    isSupersededResourceRecord(row) && sameListedCopy(row, entry);
  // An ordinary old copy is one to delete: it never takes the place of a hold on the same key.
  if (
    entry.heldForCredentialReaders === undefined &&
    rows.some((row) => isSame(row) && row.heldForCredentialReaders !== undefined)
  ) {
    return;
  }
  const others = rows.filter((row) => !isSame(row));
  host.supersededResources = [...others, entry];
}

/**
 * Record only if a later run can delete with the same context. A NoEcho record is listed as state
 * holds it (`***` at each NoEcho position): every save scrubs superseded entries.
 */
export function canRecordSuperseded(
  record: ResourceState,
  deleteContext: {
    noEchoDeleteValues?: unknown;
    inlinePolicyClaimed?: unknown;
  }
): boolean {
  if (deleteNeedsThisRunsNoEchoValues(record, deleteContext.noEchoDeleteValues)) return false;
  if (deleteContext.inlinePolicyClaimed !== undefined) return false;
  return !INLINE_POLICY_TYPES.has(record.resourceType);
}

export function deleteNeedsThisRunsNoEchoValues(
  record: Pick<ResourceState, 'resourceType' | 'noEchoLeaves'>,
  noEchoDeleteValues: unknown
): boolean {
  if (noEchoDeleteValues !== undefined) return true;
  return (
    readsNoEchoDeleteValues(record.resourceType) &&
    Array.isArray(record.noEchoLeaves) &&
    record.noEchoLeaves.length > 0
  );
}

/**
 * Replaced inline policies are never deferred: both attached would grant the union of their
 * permissions.
 */
export function isInlinePolicyType(resourceType: string): boolean {
  return INLINE_POLICY_TYPES.has(resourceType);
}

const INLINE_POLICY_TYPES = new Set([
  'AWS::IAM::Policy',
  'AWS::IAM::RolePolicy',
  'AWS::IAM::UserPolicy',
  'AWS::IAM::GroupPolicy',
]);

export function removeSuperseded(
  host: Pick<StackState, 'supersededResources'>,
  entry: SupersededResourceRecord
): void {
  if (!Array.isArray(host.supersededResources)) return;
  const remaining = host.supersededResources.filter((row) => row !== entry);
  if (remaining.length === 0) delete host.supersededResources;
  else host.supersededResources = remaining;
}

/**
 * Call before removing or repointing a record, or a hidden entry resurfaces and deletes whatever
 * took the name.
 */
export function dropHeldSuperseded(
  host: Pick<StackState, 'supersededResources'>,
  resources: Record<string, ResourceState>
): void {
  for (const entry of supersededResourcesOf(host)) {
    // A key kept for readers goes only when IAM reports it gone or its stack is destroyed.
    if (entry.heldForCredentialReaders !== undefined) continue;
    if (isSupersededHeldBySameType(entry, resources)) removeSuperseded(host, entry);
  }
}

/**
 * Drops the entries of logical ids the user takes out of the stack, or the next deploy deletes those
 * copies. A key kept for readers stays: its entry alone protects it, and no deploy deletes it.
 */
export function releaseSuperseded(
  host: Pick<StackState, 'supersededResources'>,
  logicalIds: ReadonlySet<string>
): SupersededResourceRecord[] {
  const released = supersededResourcesOf(host).filter(
    (entry) => logicalIds.has(entry.logicalId) && entry.heldForCredentialReaders === undefined
  );
  for (const entry of released) removeSuperseded(host, entry);
  return released;
}

/** Also an id whose own record is gone while an old copy still waits for its delete. */
export function orphanableIds(
  state: Pick<StackState, 'resources' | 'supersededResources'>
): Set<string> {
  return new Set([
    ...Object.keys(state.resources),
    ...supersededResourcesOf(state)
      .filter((entry) => entry.heldForCredentialReaders === undefined)
      .map((entry) => entry.logicalId),
  ]);
}

export function recordsToReplay(
  state: Pick<StackState, 'resources' | 'supersededResources'>
): Record<string, ResourceState> {
  dropHeldSuperseded(state, state.resources);
  return { ...state.resources };
}

/**
 * Mutates base and pending. A save must drop the old field (`withoutSuperseded`), or an empty
 * result keeps it.
 */
export function supersededAfterRollback(
  base: Pick<StackState, 'supersededResources'>,
  pending: Pick<StackState, 'supersededResources'>,
  resources: Record<string, ResourceState>
): Pick<StackState, 'supersededResources'> {
  dropHeldSuperseded(base, resources);
  dropHeldSuperseded(pending, resources);
  const added = Array.isArray(pending.supersededResources) ? pending.supersededResources : [];
  const own = ownNotPending(base, added);
  const all = [...own, ...added];
  return all.length > 0 ? { supersededResources: all } : {};
}

function ownNotPending(
  base: Pick<StackState, 'supersededResources'>,
  added: readonly SupersededResourceRecord[]
): SupersededResourceRecord[] {
  const own = Array.isArray(base.supersededResources) ? base.supersededResources : [];
  return own.filter((entry) => !added.some((a) => sameListedCopy(a, entry)));
}

export type SupersededKeptFailure =
  | { readonly error: unknown; readonly resourceType: string; readonly physicalId: string }
  | 'not-sent';

/**
 * No closing period. Never render physicalId: scripts/check-secret-physical-id-log.ts relies on
 * that.
 */
export function supersededKeptRemedy(failure: SupersededKeptFailure): string {
  if (failure !== 'not-sent' && isMarkedNameTaken(failure.error)) return takenNameKeptRemedy();
  const way =
    failure === 'not-sent'
      ? undefined
      : protectionRefusalWayOut(failure.error, failure.resourceType, failure.physicalId);
  if (way === 'flag') {
    return (
      'cdkd keeps it in state: once its deletion protection is turned off, the next ' +
      '`cdkd deploy` of this stack retries the delete; ' +
      `${proseQuoted(cdkdRemedy('cdkd destroy', '--remove-protection'), '`')} turns the protection off and deletes it`
    );
  }
  if (way === 'manual') {
    return (
      'cdkd keeps it in state: once its deletion protection is turned off, the next ' +
      '`cdkd deploy` of this stack retries the delete, and `cdkd destroy` deletes it'
    );
  }
  return (
    'cdkd keeps it in state: the next `cdkd deploy` of this stack retries the delete, and ' +
    '`cdkd destroy` deletes it'
  );
}

export function withoutSuperseded<T extends Pick<StackState, 'supersededResources'>>(
  state: T
): Omit<T, 'supersededResources'> {
  const { supersededResources: _dropped, ...rest } = state;
  return rest;
}

export type SupersededDeleteOutcome =
  | { kind: 'deleted' }
  | { kind: 'gone' }
  | { kind: 'notOurs'; cause: string }
  | { kind: 'notDeleted'; reason: string }
  | {
      kind: 'failed';
      error: unknown;
      replacement?: SupersededResourceRecord;
    };

export async function deleteSupersededEntry(
  entry: SupersededResourceRecord,
  input: {
    provider: ResourceProvider;
    region: string;
    removeProtection?: boolean;
    maskSecrets: (text: string) => string;
    secretCorpora: ReadonlyArray<RecordedSecretValues | undefined>;
    maskStackSecretNames?: (text: string) => string;
    stackDestroy?: boolean;
    stop: () => boolean;
    once?: boolean;
    preDeleteSnapshot?: {
      clients: PreDeleteSnapshotClients;
      logger: { info(message: string): void; debug(message: string): void };
    };
    /** Runs the delete, all its re-sends included, under its per-resource deadline. */
    withDeadline: <T>(context: DeleteContext, send: () => Promise<T>) => Promise<T>;
    /** Must be the provider of the entry's type: a routed Cloud Control provider reads no holder. */
    holderProvider?: () => Pick<ResourceProvider, 'replacedSurvivorIdentity'>;
    warn?: (message: string) => void;
  }
): Promise<SupersededDeleteOutcome> {
  const record = entry.state;
  if (typeof entry.updateReplacePolicy === 'object') {
    await keepRetainedAccessKeys(record.resourceType, entry.logicalId, record.physicalId);
    return {
      kind: 'notDeleted',
      reason:
        'an older cdkd recorded its UpdateReplacePolicy without resolving it, so cdkd cannot ' +
        'tell whether to delete it',
    };
  }
  let judge: (() => Promise<HolderJudgement>) | undefined;
  // Must run before anything is sent, the snapshot included.
  if (Object.prototype.hasOwnProperty.call(entry, 'identity')) {
    const journaled: unknown = entry.identity;
    const { holderProvider } = input;
    if (typeof journaled === 'string' && journaled !== '' && holderProvider !== undefined) {
      judge = () =>
        judgeJournaledHolder({
          provider: holderProvider,
          resourceType: record.resourceType,
          physicalId: record.physicalId,
          region: input.region,
          journaled,
          interrupted: input.stop,
        });
    }
    const judged: HolderJudgement =
      typeof journaled !== 'string' || journaled === ''
        ? { incomparable: 'the recorded generation is malformed' }
        : judge === undefined
          ? { incomparable: 'cdkd reads no holder for this resource type' }
          : await judge();
    if (judged === 'gone') return { kind: 'gone' };
    if (isUnreadHolder(judged)) {
      return {
        kind: 'failed',
        // No final period: callers append ". <remedy>".
        error: new CdkdError(
          `No delete was sent: ${unreadHolderCause(judged)}`,
          'SUPERSEDED_HOLDER_UNREAD'
        ),
      };
    }
    if (typeof judged === 'object' && 'incomparable' in judged) {
      input.warn?.(incomparableHolderNote(judged.incomparable));
    } else if (judged !== 'ours') {
      return { kind: 'notOurs', cause: notOursHolderCause(record.resourceType, judged.notOurs) };
    }
  }
  const owesSnapshot =
    entry.skipFinalSnapshot !== true &&
    entry.finalSnapshotIdentifier !== undefined &&
    PRE_DELETE_SNAPSHOT_TYPES.has(record.resourceType);
  if (owesSnapshot) {
    if (input.preDeleteSnapshot === undefined) {
      return {
        kind: 'failed',
        error: new CdkdError(
          `The final snapshot of ${entry.logicalId}'s superseded ${record.resourceType} ` +
            `could not be taken here. The resource was NOT deleted.`,
          'FINAL_SNAPSHOT_FAILED'
        ),
      };
    }
    if (input.stop()) {
      return {
        kind: 'failed',
        error: new CdkdError(
          `The run was interrupted before the final snapshot of ${entry.logicalId}'s ` +
            `superseded ${record.resourceType}. The resource was NOT deleted.`,
          'FINAL_SNAPSHOT_FAILED'
        ),
      };
    }
    try {
      await createPreDeleteFinalSnapshot(
        record.resourceType,
        record.physicalId,
        entry.logicalId,
        input.preDeleteSnapshot.clients,
        input.preDeleteSnapshot.logger,
        {
          refuseUnsnapshottableState: true,
          reuseStartedAtOrAfter: Number.isFinite(entry.supersededAt)
            ? entry.supersededAt
            : Date.now(),
          stop: input.stop,
          recorded: {
            supersededCopy: true,
            ...(input.stackDestroy === true && { stackDestroy: true }),
            recordedAttributes: record.attributes,
          },
        }
      );
    } catch (error) {
      return { kind: 'failed', error };
    }
  }
  const { finalSnapshotIdentifier: _taken, ...snapshotTaken } = entry;
  const failed = (error: unknown): SupersededDeleteOutcome =>
    owesSnapshot
      ? { kind: 'failed', error, replacement: snapshotTaken }
      : { kind: 'failed', error };
  let result: void | ResourceDeleteResult;
  try {
    const deleteProperties = await convertDeleteBag(
      record.resourceType,
      record.properties,
      input.secretCorpora,
      record
    );
    const deletionContext: DeleteContext = {
      // On pre-delete-snapshot types the identifier only marks an owed snapshot; Cloud Control
      // delete refuses it.
      ...(entry.finalSnapshotIdentifier !== undefined &&
        !PRE_DELETE_SNAPSHOT_TYPES.has(record.resourceType) && {
          finalSnapshotIdentifier: entry.finalSnapshotIdentifier,
        }),
      deletionPolicy: replacementDeletePolicy(entry.updateReplacePolicy),
      ...(entry.skipFinalSnapshot === true && { skipFinalSnapshot: true }),
      ...(input.removeProtection === true && { removeProtection: true }),
    };
    const send = (): Promise<void | ResourceDeleteResult> =>
      leavingSharedIds(input.provider, record).delete(
        entry.logicalId,
        record.physicalId,
        record.resourceType,
        deleteProperties,
        {
          expectedRegion: input.region,
          ...(entry.forceDataDelete === true && { forceDataDelete: true }),
          ...deletionContext,
          ...(input.stackDestroy === true && { stackDestroy: true }),
          supersededCopy: true,
          recordedAttributes: record.attributes,
          recordedCreateOnlyDrops: record.acceptedCreateOnlyDrops,
          recordedNoEchoLeaves: record.noEchoLeaves,
          recordedTypedPayloadLeaves: record.typedPayloadLeaves,
          recordedCustomResourceStackId: record.customResourceStackId,
          ...owedDeleteContext(record),
          maskSecrets: input.maskSecrets,
          ...(input.maskStackSecretNames !== undefined && {
            maskStackSecretNames: input.maskStackSecretNames,
          }),
        }
      );
    // With removeProtection every attempt is final: a failure wrongly expected to be re-sent would
    // end the delete with the protection left off.
    const attempt = input.removeProtection === true ? () => runDeleteAttempt(true, send) : send;
    result = await input.withDeadline(deletionContext, () =>
      input.once === true
        ? endingReleaseWaits(input.stop, attempt, stillOursBy(judge))
        : retryWhileInUse(attempt, input.stop, judge)
    );
  } catch (error) {
    const cause = oldCopyGoneCause(error, record.resourceType);
    return cause === undefined ? failed(error) : { kind: 'notOurs', cause };
  }
  reportDeleteGuards(result, {
    physicalId: record.physicalId,
    resourceType: record.resourceType,
    provisionedBy: record.provisionedBy,
  });
  const reason = deleteSkipReason(result);
  return reason === undefined ? { kind: 'deleted' } : { kind: 'notDeleted', reason };
}

export const supersededInUseRetry = { attempts: 6, delayMs: 10_000 };

const IN_USE_ERROR_NAMES = new Set([
  'ResourceInUseException',
  'ResourceInUse',
  'DependencyViolation',
]);

/** Match the message too: a Lambda ConflictException alone can also mean "not Active yet". */
const IN_USE_CONFLICT = /\bare using it\b/;

export function isInUseRefusal(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current !== undefined && depth < 8; depth++) {
    if (typeof current !== 'object' || current === null) return false;
    const { name, message } = current as { name?: unknown; message?: unknown };
    if (typeof name === 'string' && IN_USE_ERROR_NAMES.has(name)) return true;
    if (typeof message === 'string' && LATTICE_TARGETS_HELD.test(message)) return true;
    if (
      name === 'ConflictException' &&
      typeof message === 'string' &&
      IN_USE_CONFLICT.test(message)
    ) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** For hint wording only, never retrying: a bare ConflictException is not proof of "in use". */
export function isInUseOrConflictRefusal(error: unknown): boolean {
  if (isInUseRefusal(error)) return true;
  for (let current: unknown = error, depth = 0; current !== undefined && depth < 8; depth++) {
    if (typeof current !== 'object' || current === null) return false;
    if ((current as { name?: unknown }).name === 'ConflictException') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Not once AWS accepted the delete: what it throttled is a read after it. A named refusal can
 * quote a throttle's words.
 */
function isThrottledDelete(error: unknown): boolean {
  return (
    isThrottleRefusal(error) &&
    !isWaitAbandonedError(error) &&
    !isDeleteAccepted(error) &&
    !isRefusedByName(error) &&
    !isCcHandlerDenial(error)
  );
}

function stillOursBy(
  judgeHolder: (() => Promise<HolderJudgement>) | undefined
): (() => Promise<boolean>) | undefined {
  if (judgeHolder === undefined) return undefined;
  return async () => {
    const judged = await judgeHolder();
    return judged === 'ours' || (typeof judged === 'object' && 'incomparable' in judged);
  };
}

/**
 * Re-sends a delete refused as in use or throttled: no later step of the run sends it again.
 * `judgeHolder` runs before each re-send: the name can have been taken again during the wait.
 */
export async function retryWhileInUse<T>(
  send: () => Promise<T>,
  stop: () => boolean,
  judgeHolder?: () => Promise<HolderJudgement>
): Promise<T> {
  let lastRefusal: unknown;
  let started = false;
  const resends = (error: unknown): boolean => isInUseRefusal(error) || isThrottledDelete(error);
  const stillOurs = stillOursBy(judgeHolder);
  for (let attempt = 1; ; attempt++) {
    throwIfDeadlineExpired(lastRefusal);
    try {
      return await endingReleaseWaits(stop, send, stillOurs, resends);
    } catch (error) {
      // Read before the mark of an earlier attempt is carried onto this error.
      const retried = resends(error);
      // An earlier attempt may have stripped the resource: a clean refusal now does not undo that.
      if (started) markDeleteStarted(error);
      started ||= isDeleteStarted(error) || !isRefusedByName(error);
      if (
        attempt >= supersededInUseRetry.attempts ||
        stop() ||
        !retried ||
        isMarkedNonRetryable(error)
      ) {
        throw error;
      }
      lastRefusal = error;
      // markNotGone: stopping on this refusal does not show the copy is gone.
      if (!(await sleepWithinDeadline(supersededInUseRetry.delayMs))) throw markNotGone(error);
      if (stop()) throw error;
      if (stillOurs !== undefined) {
        if (!(await stillOurs())) throw markNotGone(error);
        if (stop()) throw error;
      }
    }
  }
}

/** An unreadable field counts as holding: a record that could own a resource is never empty. */
export function holdsSupersededResources(record: { supersededResources?: unknown }): boolean {
  const rows = record.supersededResources;
  return rows !== undefined && (!Array.isArray(rows) || rows.length > 0);
}
