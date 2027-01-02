/**
 * A rollback over a modelled AWS where `L`'s copy listed in `supersededResources` records a
 * dependency on `T`, a resource the failed deploy created or replaced.
 */
import { vi } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  replayDeleteMarks,
  settlingAfterOp,
} from '../../../src/deployment/rollback-executor/replay-delete-marks.js';
import { segmentCleanupOptions } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { orphanReaders, replaySteps } from '../../../src/deployment/rollback-executor/plan.js';
import { newerReaderRefusal } from '../../../src/deployment/rollback-executor/newer-readers-preflight.js';
import { segmentHolds } from '../../../src/deployment/rollback-executor/segment-holds.js';
import {
  supersededAfterRollback,
  supersededResourcesOf,
} from '../../../src/deployment/superseded-resources.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type {
  ResourceState,
  StackState,
  SupersededResourceRecord,
} from '../../../src/types/state.js';
import type { ReversalFact } from '../../../src/deployment/rollback-executor/reversal-stamp.js';

export const TYPE = 'AWS::SNS::Topic';
/** A custom resource holding a NoEcho value: its delete needs that value, so no entry lists it. */
export const UNLISTABLE_TYPE = 'Custom::Unlistable';

/** How the failed deploy left `T`, the resource `L`'s listed copy reads. */
/**
 * `renamed` reverses in two steps, its new copy's delete deferred; `inline` in one, as when
 * another record holds the old id.
 */
export type TargetArm = 'create' | 'renamed' | 'inline' | 'readopt';
/**
 * How `L`'s copy came to be listed: loaded from the state (a re-run), a renamed reversal whose
 * new-copy delete fails, a re-adopt whose delete and undo save both fail, or the failed deploy
 * deferring L's old copy's delete (`deferred`), which this rollback re-adopts after T.
 */
export type ListedSource = 'loaded' | 'recorded' | 'residue' | 'deferred';
/**
 * `unheld` is a reader. Not readers: a loaded entry a record `held`s, a loaded rotated key kept
 * for its readers (`credential`, never deleted by a deploy), a recorded entry whose delete then
 * succeeds (`settled`), and an old copy the rollback takes back (`restored`).
 */
export type ListedShape = 'unheld' | 'held' | 'credential' | 'settled' | 'restored';

export const SHAPES: Record<ListedSource, readonly ListedShape[]> = {
  loaded: ['unheld', 'held', 'credential', 'settled'],
  recorded: ['unheld', 'settled'],
  residue: ['unheld', 'settled'],
  deferred: ['restored'],
};

const recreated = (id: string): string => `${id}-2`;

export function rec(physicalId: string, dependencies: string[] = []): ResourceState {
  return {
    physicalId,
    resourceType: TYPE,
    properties: { DisplayName: physicalId.replace(/-2$/, '') },
    attributes: {},
    dependencies,
    provisionedBy: 'sdk',
  };
}

function typedRec(record: ResourceState, unlistable: boolean | undefined): ResourceState {
  return unlistable === true ? { ...record, resourceType: UNLISTABLE_TYPE } : record;
}

function typed(op: CompletedOperation, unlistable: boolean | undefined): CompletedOperation {
  if (unlistable !== true) return op;
  return {
    ...op,
    resourceType: UNLISTABLE_TYPE,
    ...(op.previousState !== undefined && { previousState: typedRec(op.previousState, true) }),
  };
}

function replacementOp(logicalId: string, prefix: string, readopt: boolean): CompletedOperation {
  return {
    logicalId,
    changeType: 'UPDATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId: `${prefix}-new`,
    previousState: rec(`${prefix}-old`),
    oldResourceRetained: false,
    ...(readopt && { oldResourceMaySurvive: 'kept' as const }),
  };
}

export interface Scenario {
  /** The replay's moves, for a test to read what the run noted (#9435). */
  revisionMoves?: Map<string, ReadonlyMap<string, string>>;
  arm: TargetArm;
  source: ListedSource;
  shape: ListedShape;
  automatic: boolean;
  /** T is a custom resource holding a NoEcho value, so it cannot be listed (`canRecordSuperseded`). */
  unlistableTarget?: boolean;
  /** T's new copy, of an ordinary type, holds a NoEcho value: listed as state holds it. */
  noEchoTarget?: boolean;
  /** T's record depends on A, which the failed deploy also created. */
  targetReadsCreated?: boolean;
  /**
   * T's record depends on A, which the failed deploy replaced: deleting the old copy first
   * (`delete-first`), creating the new one first under another name (`renamed`), or keeping the
   * old one for a re-adopt (`readopt`).
   */
  targetReadsReplaced?: 'delete-first' | 'renamed' | 'readopt';
  /** A is a custom resource holding a NoEcho value, so it cannot be listed. */
  unlistableRead?: boolean;
  /** With `delete-first`: A's new copy reuses its old copy's id (a custom name). */
  sameIdRead?: boolean;
  /** With the `recorded` source: L's old copy reads T too, so L is reversed after T's re-create. */
  oldReadsTarget?: boolean;
  /** With the `recorded` source: L's replacement deleted its old copy first, and completed before T's. */
  readerDeleteFirst?: boolean;
  /** The replay is a nested stack's revert inside its parent's rollback. */
  nested?: boolean;
  /** A resource `C` the failed deploy created, reading T, whose delete fails. */
  failingCreatedReader?: boolean;
  /** T's replacement deleted the old copy before creating the new one. */
  deleteFirst?: boolean;
  /** With the `deferred` source: L's re-adopt cannot delete its new copy. */
  readoptFails?: boolean;
  /** With the `deferred` source: the listed row's saved properties differ from the journal's. */
  normalizedRow?: boolean;
  /**
   * With the `loaded` source: L's update kept its id `l-1`, whose listed row carries the forward
   * record, and the rollback's update moves L to another id.
   */
  movedInPlace?: boolean;
  /**
   * With `movedInPlace`: nothing is loaded, L's revert runs first, and its update leaves the id it
   * moved off to this replay's cleanup, which lists that copy until it deletes it.
   */
  queuedCleanup?: boolean;
  /**
   * With the `loaded` source: L's delete-first replacement reused id `l-1`, whose forward copy an
   * earlier run listed after re-creating L under `l-2`.
   */
  sameIdListed?: boolean;
  /** With the `deferred` source: L's replacement changed its type and kept its id. */
  typeChange?: boolean;
  /**
   * Journal segments, oldest first, each naming its ops' logical ids; an op named by none is in
   * the newest. Replayed newest first, as `cdkd rollback` does.
   */
  segments?: readonly (readonly string[])[];
  /** With `segments`: no pre-flight runs before a segment (main before #9400). */
  unsharedSegments?: boolean;
  /** With the `create` arm: T's op is one the replay skips, leaving T's record where it is. */
  targetSkip?: TargetSkip;
  /**
   * With `segments`: the oldest segment also updated T in place, so its replay puts T back on the
   * record from before it, which reads no copy of A.
   */
  olderTargetUpdate?: boolean;
  /**
   * With `segments`: the oldest segment wrote another copy of T than the record holds, which a
   * later attempt replaced: `create` (a CREATE of `t-1`), `replace` (a replacement `t-0` -> `t-1`,
   * skipped as a mismatch after A's step), or `stale` (an in-place update of `t-0`, which the
   * older replay refuses on the newer record).
   */
  olderTargetMismatch?: 'create' | 'replace' | 'stale';
  /** With `segments`: the oldest segment's replay runs with `--orphan T`. */
  orphanOlderTarget?: boolean;
  /** T's record depends on nothing, so it reads no copy of A. */
  targetReadsNothing?: boolean;
  /**
   * T reads R, not A; R, a delete-first replacement of the oldest segment, reads A. `updated`:
   * the newest segment also updated R in place.
   */
  chainReader?: 'plain' | 'updated' | 'record';
  /** With `chainReader`: R's replacement kept its old copy, so its reversal re-adopts it. */
  chainReaderRetained?: boolean;
  /**
   * With `segments`: the oldest segment also updated T in place from the record T holds now
   * (`already-done`), or from it under another DeletionPolicy (`policies`).
   */
  olderTargetSame?: 'already-done' | 'policies';
  /**
   * With `segments`: the oldest segment replaced T from a record naming `x-old`, which this run's
   * moves map onto T's current `x-moved`.
   */
  olderTargetMoved?: boolean;
  /** A nested child engine's own rollback: its remedies name the top-level stack. */
  nestedChildStack?: string;
  /** With the `loaded` source: L's listed copy depends on A too. */
  listedReadsA?: boolean;
  /** T's in-place revert fails for good: AWS refuses its update (`invalid`: as an invalid request). */
  targetRevertFails?: boolean | 'invalid';
  /** T's in-place revert (the `restored` skip, or `olderTargetUpdate`) restores a record reading nothing. */
  targetOldReadsNothing?: boolean;
  /** A's first re-create collides on its name (a create-first reversal's delete-new-first catch). */
  recreateCollides?: boolean;
  /** With `renamed`: no other revert names A, so its re-create and new-copy delete run as one step. */
  renamedOneStep?: boolean;
  /** With `renamed`: RA completed after T, so the base order puts T after A's re-create. */
  renamedReaderLast?: boolean;
  /** T's in-place revert restores a record reading A (the `lost-copy` skip reads nothing). */
  targetOldReadsA?: boolean;
  /** A's new copy is gone when its delete is sent: the delete throws an error carrying `goneForTest`. */
  newCopyGoneOnDelete?: boolean;
  /** The rollback is interrupted right after A's first re-create. */
  interruptAfterRecreate?: boolean;
  /** `T`'s new copy carries `UpdateReplacePolicy: Retain`, so its reversal keeps it. */
  retainTarget?: boolean;
  /** Another logical id of another type records `T`'s new physical id (a holder of the copy). */
  foreignTwinOfTarget?: boolean;
  /** Stamps each finished reversal on its op, as the journal does, and returns the stamps. */
  stampReversals?: boolean;
}

/**
 * The controls: `gone` leaves T no record, `mismatch` a record a later attempt replaced, and
 * `restored` (not in `TARGET_SKIPS`) reverts T cleanly onto a record that still depends on A. The others leave T's record on the failed
 * deploy's copy: a CREATE with no journaled id, an UPDATE with no previous state, an in-place
 * revert or a reversal with no previous properties, a record with no usable id, and a revert AWS
 * refuses for good because its previous record names a copy of A lost before this deploy.
 */
export type TargetSkip =
  | 'create-no-id'
  | 'no-previous-state'
  | 'absent-baseline'
  | 'replacement-absent-baseline'
  | 'unaddressable'
  | 'lost-copy'
  | 'gone'
  | 'mismatch'
  | 'restored';

export const TARGET_SKIPS: readonly TargetSkip[] = [
  'create-no-id',
  'no-previous-state',
  'absent-baseline',
  'replacement-absent-baseline',
  'unaddressable',
  'lost-copy',
  'gone',
  'mismatch',
];

const LOST_A = 'a-lost-0000000001';

function skippedTarget(skip: TargetSkip): CompletedOperation {
  const update = (previousState?: ResourceState): CompletedOperation => ({
    logicalId: 'T',
    changeType: 'UPDATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId: T_NEW,
    ...(previousState && { previousState }),
  });
  switch (skip) {
    case 'create-no-id':
      return { logicalId: 'T', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk' };
    case 'no-previous-state':
      return update();
    case 'absent-baseline':
      return update({ ...rec(T_NEW), properties: undefined as never });
    case 'replacement-absent-baseline':
      return update({ ...rec('t-old'), properties: undefined as never });
    case 'restored':
      return update({ ...rec(T_NEW, ['A']), properties: { DisplayName: 't-before' } });
    case 'mismatch':
      return { logicalId: 'T', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: T_NEW };
    case 'lost-copy':
      return update({ ...rec(T_NEW), properties: { DisplayName: 't-before', Topic: LOST_A } });
    case 'unaddressable':
    case 'gone':
      return update({ ...rec(T_NEW), properties: { DisplayName: 't-before' } });
  }
}

export const T_NEW = 't-new';
export const L_NEW = 'l-new';

export async function runScenario(sc: Scenario) {
  const live = new Set<string>([T_NEW]);
  const state: Record<string, ResourceState> = {};
  const ops: CompletedOperation[] = [];
  const baseRows: SupersededResourceRecord[] = [];

  if (sc.arm === 'create') {
    ops.push({
      logicalId: 'T',
      changeType: 'CREATE',
      resourceType: TYPE,
      provisionedBy: 'sdk',
      physicalId: T_NEW,
    });
  } else {
    ops.push(
      typed(
        {
          ...replacementOp('T', 't', sc.arm === 'readopt'),
          ...(sc.deleteFirst === true && { oldDeletedBeforeCreate: true }),
        },
        sc.unlistableTarget
      )
    );
    if (sc.arm === 'readopt') live.add('t-old');
    if (sc.arm === 'inline') state['Twin'] = typedRec(rec('t-old'), sc.unlistableTarget);
    if (sc.arm === 'renamed') {
      // A revert naming T sits between its re-create and its new copy's delete, so they stay apart.
      ops.push({
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'r-1',
        previousState: { ...rec('r-1', ['T']), properties: { DisplayName: 'r-before' } },
      });
      state['R'] = rec('r-1', ['T']);
      live.add('r-1');
    }
  }
  const readsA = sc.targetReadsCreated === true || sc.targetReadsReplaced !== undefined;
  state['T'] = {
    ...typedRec(rec(T_NEW, readsA ? ['A'] : []), sc.unlistableTarget),
    ...((sc.unlistableTarget === true || sc.noEchoTarget === true) && {
      noEchoLeaves: [['DisplayName']],
    }),
  };
  const failFor = new Set<string>();
  if (sc.targetReadsReplaced !== undefined) {
    const how = sc.targetReadsReplaced;
    const sameId = how === 'delete-first' && sc.sameIdRead === true;
    ops.unshift(
      typed(
        {
          ...replacementOp('A', 'a', how === 'readopt'),
          ...(how === 'delete-first' && { oldDeletedBeforeCreate: true }),
          ...(sameId && {
            physicalId: 'a-new',
            properties: { DisplayName: 'a-new' },
            previousState: { ...rec('a-new'), properties: { DisplayName: 'a-before' } },
          }),
        },
        sc.unlistableRead
      )
    );
    state['A'] = {
      ...typedRec(rec('a-new'), sc.unlistableRead),
      ...(sc.unlistableRead === true && { noEchoLeaves: [['DisplayName']] }),
    };
    live.add('a-new');
    if (how !== 'delete-first') live.add('a-old');
    if (how === 'renamed' && sc.renamedOneStep !== true) {
      // A revert naming A keeps its re-create apart from its new copy's delete.
      const ra: CompletedOperation = {
        logicalId: 'RA',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'ra-1',
        previousState: { ...rec('ra-1', ['A']), properties: { DisplayName: 'ra-before' } },
      };
      if (sc.renamedReaderLast === true) ops.push(ra);
      else ops.unshift(ra);
      state['RA'] = rec('ra-1', ['A']);
      live.add('ra-1');
    }
  }
  if (sc.failingCreatedReader === true) {
    ops.push({
      logicalId: 'C',
      changeType: 'CREATE',
      resourceType: TYPE,
      provisionedBy: 'sdk',
      physicalId: 'c-1',
    });
    state['C'] = rec('c-1', ['T']);
    live.add('c-1');
    failFor.add('c-1');
  }
  if (sc.targetReadsCreated === true) {
    ops.unshift({
      logicalId: 'A',
      changeType: 'CREATE',
      resourceType: TYPE,
      provisionedBy: 'sdk',
      physicalId: 'a-1',
    });
    state['A'] = rec('a-1');
    live.add('a-1');
  }

  let undoSaveFails = false;
  let failNextSave = false;
  if (sc.source === 'loaded' && sc.sameIdListed === true) {
    ops.unshift({
      logicalId: 'L',
      changeType: 'UPDATE',
      resourceType: TYPE,
      provisionedBy: 'sdk',
      physicalId: 'l-1',
      previousState: rec('l-1'),
      oldDeletedBeforeCreate: true,
    });
    state['L'] = rec('l-2');
    baseRows.push({ logicalId: 'L', supersededAt: 1, state: rec('l-1', ['T']) });
    live.add('l-1').add('l-2');
  } else if (sc.source === 'loaded' && sc.movedInPlace === true) {
    const moved: CompletedOperation = {
      logicalId: 'L',
      changeType: 'UPDATE',
      resourceType: TYPE,
      provisionedBy: 'sdk',
      physicalId: 'l-1',
      previousState: { ...rec('l-1'), properties: { DisplayName: 'l-before' } },
    };
    if (sc.queuedCleanup === true) ops.push(moved);
    else ops.unshift(moved);
    state['L'] = rec('l-1', ['T']);
    if (sc.queuedCleanup !== true) {
      baseRows.push({ logicalId: 'L', supersededAt: 1, state: rec('l-1', ['T']) });
    }
    live.add('l-1');
  } else if (sc.source === 'loaded') {
    // A re-run after a first run kept L's new copy listed, its record back on the old copy.
    const listedId = sc.shape === 'held' ? 'l-old' : L_NEW;
    baseRows.push({
      logicalId: 'L',
      supersededAt: 1,
      state: rec(listedId, sc.listedReadsA === true ? ['T', 'A'] : ['T']),
      ...(sc.shape === 'credential' && { heldForCredentialReaders: { holders: [] } }),
    });
    state['L'] = rec('l-old');
    live.add('l-old');
    if (sc.shape !== 'settled') live.add(listedId);
    if (sc.shape === 'settled') baseRows.pop();
  } else if (sc.source === 'deferred') {
    // L completed first, its new record no longer naming T; its old copy, which did, is listed.
    ops.unshift({ ...replacementOp('L', 'l', true), previousState: rec('l-old', ['T']) });
    baseRows.push({ logicalId: 'L', supersededAt: 1, state: rec('l-old', ['T']) });
    state['L'] = rec(L_NEW);
    live.add(L_NEW).add('l-old');
    if (sc.readoptFails === true) failFor.add(L_NEW);
    if (sc.normalizedRow === true) baseRows[0]!.state.properties = { DisplayName: 'l-old-saved' };
    if (sc.typeChange === true) {
      const OTHER = 'AWS::SQS::Queue';
      ops[0] = { ...ops[0]!, resourceType: OTHER, physicalId: 'l-old' };
      state['L'] = { ...rec('l-old'), resourceType: OTHER };
      live.delete(L_NEW);
    }
  } else {
    const readerOp: CompletedOperation = {
      ...replacementOp('L', 'l', sc.source === 'residue'),
      ...(sc.oldReadsTarget === true && { previousState: rec('l-old', ['T']) }),
      ...(sc.readerDeleteFirst === true && { oldDeletedBeforeCreate: true }),
    };
    // Completed before T, so the rollback's base order reaches it after T.
    if (sc.readerDeleteFirst === true) ops.unshift(readerOp);
    else ops.push(readerOp);
    state['L'] = rec(L_NEW, ['T']);
    live.add(L_NEW);
    if (sc.source === 'residue') live.add('l-old');
    if (sc.shape !== 'settled') failFor.add(L_NEW);
    // The re-point save lands; the undo save after the failed delete does not.
    undoSaveFails = sc.source === 'residue';
  }

  if (sc.targetReadsNothing === true) state['T'] = { ...state['T']!, dependencies: [] };
  if (sc.foreignTwinOfTarget === true) state['X'] = { ...rec(T_NEW), resourceType: 'AWS::SQS::Queue' };
  if (sc.retainTarget === true) state['T'] = { ...state['T']!, updateReplacePolicy: 'Retain' };
  const newestExtra: CompletedOperation[] = [];
  if (sc.chainReader !== undefined) {
    state['T'] = { ...state['T']!, dependencies: ['R'] };
    state['R'] = rec('r-new', ['A']);
    live.add('r-new');
  }
  if (sc.chainReader !== undefined && sc.chainReader !== 'record') {
    ops.unshift({
      ...replacementOp('R', 'r', false),
      previousState: rec('r-old', ['A']),
      ...(sc.chainReaderRetained === true
        ? { oldResourceRetained: true, oldResourceMaySurvive: 'kept' as const }
        : { oldDeletedBeforeCreate: true }),
    });
    if (sc.chainReaderRetained === true) live.add('r-old');
    if (sc.chainReader === 'updated') {
      newestExtra.push({
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'r-new',
        previousState: { ...rec('r-new', ['A']), properties: { DisplayName: 'r-before' } },
      });
    }
  }
  if (sc.targetSkip !== undefined) {
    const at = ops.findIndex((op) => op.logicalId === 'T');
    ops[at] = skippedTarget(sc.targetSkip);
    if (sc.targetOldReadsNothing === true && ops[at]!.previousState !== undefined) {
      ops[at] = { ...ops[at]!, previousState: { ...ops[at]!.previousState!, dependencies: [] } };
    }
    if (sc.targetOldReadsA === true && ops[at]!.previousState !== undefined) {
      ops[at] = { ...ops[at]!, previousState: { ...ops[at]!.previousState!, dependencies: ['A'] } };
    }
    if (sc.targetSkip === 'unaddressable') state['T'] = { ...state['T']!, physicalId: '' };
    if (sc.targetSkip === 'gone') delete state['T'];
    if (sc.targetSkip === 'lost-copy') {
      state['T'] = { ...state['T']!, properties: { DisplayName: T_NEW, Topic: 'a-new' } };
    }
    if (sc.targetSkip === 'mismatch') state['T'] = { ...state['T']!, physicalId: 't-later' };
  }
  const host: Pick<StackState, 'destroyUnsettled'> = {};
  const base: Pick<StackState, 'supersededResources'> =
    baseRows.length === 0 ? {} : { supersededResources: [...baseRows] };
  const pending: Pick<StackState, 'supersededResources'> = {};
  const saved = { body: {} as Pick<StackState, 'resources' | 'supersededResources'> };
  const save = (): void => {
    saved.body = structuredClone({
      resources: state,
      ...supersededAfterRollback(base, pending, state),
    });
  };
  const marks = replayDeleteMarks(
    host,
    async (onStart) => {
      onStart();
      if (failNextSave) {
        failNextSave = false;
        throw new Error('SlowDown: the state was not saved');
      }
      save();
    },
    'S'
  );
  const deleted: string[] = [];
  let collide = sc.recreateCollides === true;
  const provider = {
    create: vi.fn(async (logicalId: string) => {
      if (collide && logicalId === 'A') {
        collide = false;
        throw new ProvisioningError(
          'Failed to create A: Topic already exists',
          TYPE,
          'A',
          undefined,
          Object.assign(new Error('Topic already exists'), {
            name: 'ResourceAlreadyExistsException',
            $metadata: { httpStatusCode: 400 },
          })
        );
      }
      const id = recreated(`${logicalId.toLowerCase()}-old`);
      live.add(id);
      return { physicalId: id, attributes: { test: `incarnation-${id}` } };
    }),
    delete: vi.fn(async (logicalId: string, physicalId: string) => {
      if (sc.newCopyGoneOnDelete === true && physicalId === 'a-new') {
        live.delete(physicalId);
        throw markNonRetryable(Object.assign(new Error('the copy is gone'), { goneForTest: true }));
      }
      if (failFor.has(physicalId)) {
        failNextSave = undoSaveFails;
        throw markNonRetryable(
          new ProvisioningError('InternalFailure: the delete failed', TYPE, logicalId, physicalId)
        );
      }
      deleted.push(physicalId);
      live.delete(physicalId);
    }),
    update: vi.fn(async (logicalId: string, physicalId: string) => {
      if (sc.targetRevertFails === 'invalid' && logicalId === 'T') {
        throw new ProvisioningError(
          'Failed to update T',
          TYPE,
          'T',
          physicalId,
          Object.assign(new Error('Invalid request: the update failed'), {
            name: 'InvalidRequestException',
          })
        );
      }
      if (sc.targetRevertFails === true && logicalId === 'T') {
        throw markNonRetryable(
          new ProvisioningError('ValidationError: the update failed', TYPE, 'T', physicalId)
        );
      }
      if (sc.targetSkip === 'lost-copy' && logicalId === 'T') {
        throw new ProvisioningError(
          'Failed to update T',
          TYPE,
          'T',
          physicalId,
          Object.assign(new Error(`Invalid request: the referenced topic ${LOST_A} was not found`), {
            name: 'InvalidRequestException',
          })
        );
      }
      return physicalId === 'l-1'
        ? {
            physicalId: 'l-moved',
            wasReplaced: true,
            ...(sc.queuedCleanup === true && { oldPhysicalIdLeftForCleanup: true }),
          }
        : { physicalId, wasReplaced: false };
    }),
    readCurrentState: vi.fn(async (physicalId: string) =>
      live.has(physicalId) ? { DisplayName: physicalId.replace(/-2$/, '') } : RESOURCE_NOT_FOUND
    ),
  };
  const logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: vi.fn(),
    error: () => undefined,
    setLevel: () => undefined,
    child: () => logger,
  };
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger: logger as unknown as RollbackExecutorContext['logger'],
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      getProvider: () => provider,
      getCloudControlProvider: () => provider,
    } as unknown as RollbackExecutorContext['providerRegistry'],
    deleteMarks: marks,
    ...(sc.nested === true && { nestedChildRevert: true }),
    ...(sc.nestedChildStack !== undefined && { nestedChildStack: sc.nestedChildStack }),
    ...(!sc.automatic && { supersededResources: supersededResourcesOf(base) }),
  };
  const cleanup = segmentCleanupOptions(sc.automatic, pending, base);
  const steps = replaySteps(ops, structuredClone(state)).map(
    (step) => `${step.op.logicalId}:${step.part}`
  );
  const parts = steps.filter((s) => s.startsWith('T:')).map((s) => s.slice(2));
  const stamps: Array<[string, ReversalFact]> = [];
  const moves: Map<string, ReadonlyMap<string, string>> = sc.revisionMoves ?? new Map();
  const replayOps = (
    segmentOps: CompletedOperation[],
    orphanLogicalIds?: Set<string>,
    heldForNewer?: ReadonlySet<string>
  ) =>
    replayRollback(segmentOps, state, 'S', ctx, {
      ...(heldForNewer !== undefined && { heldForNewer }),
      // A multi-segment scenario keeps each segment's replay on moves of its own.
      ...((sc.revisionMoves !== undefined || sc.segments === undefined) && { revisionMoves: moves as never }),
      ...(sc.stampReversals === true && {
        recordReversal: async (op: CompletedOperation, fact: ReversalFact | undefined) => {
          stamps.push([op.logicalId, fact!]);
          op.reversal = fact;
          return true;
        },
      }),
      afterOp: settlingAfterOp(marks, save),
      ...(sc.interruptAfterRecreate === true && {
        isInterrupted: () => provider.create.mock.calls.some((c) => c[0] === 'A'),
      }),
      ...cleanup,
      ...(orphanLogicalIds && { orphanLogicalIds }),
    });
  /** Per segment reached, newest first: the ids newer segments' deploys wrote. */
  const newerSeen: string[][] = [];
  let refusal: Error | undefined;
  let held: ReturnType<typeof segmentHolds> | undefined;
  let result: Awaited<ReturnType<typeof replayRollback>>;
  if (sc.segments === undefined) {
    result = await replayOps(ops);
  } else {
    const named = new Set(sc.segments.flat());
    const bySegment = sc.segments.map((ids) => ops.filter((op) => ids.includes(op.logicalId)));
    bySegment[bySegment.length - 1]!.push(...ops.filter((op) => !named.has(op.logicalId)));
    bySegment[bySegment.length - 1]!.push(...newestExtra);
    if (sc.olderTargetUpdate === true) {
      bySegment[0]!.push({
        logicalId: 'T',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: T_NEW,
        previousState: {
          ...rec(T_NEW, sc.targetOldReadsNothing === true ? [] : ['A']),
          properties: { DisplayName: 't-older' },
        },
      });
    }
    if (sc.olderTargetSame !== undefined) {
      bySegment[0]!.push({
        logicalId: 'T',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: T_NEW,
        previousState: {
          ...structuredClone(state['T']!),
          ...(sc.olderTargetSame === 'policies' && { deletionPolicy: 'Retain' as const }),
        },
      });
    }
    if (sc.olderTargetMoved === true) {
      state['X'] = rec('x-moved');
      state['T'] = {
        ...state['T']!,
        properties: { DisplayName: T_NEW, Ref: 'x-moved' },
        dependencies: ['A', 'X'],
      };
      bySegment[0]!.push({
        logicalId: 'T',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 't-1',
        previousState: {
          ...rec('t-0', ['A', 'X']),
          properties: { DisplayName: T_NEW, Ref: 'x-old' },
        },
        oldResourceRetained: false,
      });
    }
    if (sc.olderTargetMismatch === 'create') {
      bySegment[0]!.push({
        logicalId: 'T',
        changeType: 'CREATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 't-1',
      });
    }
    if (sc.olderTargetMismatch === 'replace' || sc.olderTargetMismatch === 'stale') {
      const replace = sc.olderTargetMismatch === 'replace';
      bySegment[0]!.push({
        logicalId: 'T',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: replace ? 't-1' : 't-0',
        previousState: rec('t-0', ['A']),
        ...(replace && { oldResourceRetained: false }),
      });
    }
    const total = { failures: 0, warnings: 0, skipped: 0 };
    let last: Awaited<ReturnType<typeof replayRollback>> | undefined;
    // Each pop carries the popped segment's op ids onto the next older one (`supersededLogicalIds`),
    // so a re-run reads the same set the first run accumulated.
    const superseded: Set<string>[] = bySegment.map(() => new Set<string>());
    for (let i = bySegment.length - 1; i >= 0; i--) {
      const newerIds = new Set(superseded[i]);
      newerSeen.push([...newerIds].sort());
      const orphans = i === 0 && sc.orphanOlderTarget === true ? new Set(['T']) : undefined;
      // As `cdkd rollback` does before each segment: what a newer record reads is held, the rest
      // runs, and the segment stays with every older one; a nested child refuses it whole.
      const holds =
        sc.unsharedSegments === true
          ? undefined
          : segmentHolds({
              operations: bySegment[i]!,
              failedOperations: [],
              stateResources: state,
              newerIds,
              orphanLogicalIds: orphans ?? new Set(),
              moves: sc.revisionMoves ?? new Map(),
              orphanedReaders: orphanReaders(
                bySegment.map((operations) => ({ operations })),
                state,
                orphans ?? new Set()
              ),
              laterFailed: [],
            });
      if (holds !== undefined && holds.hits.length > 0 && sc.nested === true) {
        refusal = newerReaderRefusal(holds.hits[0]!, 'S', true);
        total.failures++;
        break;
      }
      if (holds !== undefined && holds.held.size > 0) held = holds;
      last = await replayOps(bySegment[i]!, orphans, held?.held);
      total.failures += last.failures;
      total.warnings += last.warnings;
      total.skipped += last.skipped;
      if (held !== undefined) break;
      if (i > 0) {
        for (const id of newerIds) superseded[i - 1]!.add(id);
        for (const op of bySegment[i]!) superseded[i - 1]!.add(op.logicalId);
      }
    }
    result = {
      ...(last ?? { interrupted: false, orphaned: [], rolledBackCreates: [] }),
      ...total,
    } as Awaited<ReturnType<typeof replayRollback>>;
  }
  save();
  const warnings = logger.warn.mock.calls.map((c) => String(c[0]));
  return {
    result,
    deleted,
    live,
    state,
    saved: saved.body,
    warnings,
    parts,
    steps,
    newerSeen,
    refusal,
    /** The segment the run finished with ops held, after which no older one ran. */
    held,
    ops,
    stamps,
    /** The run's revision moves, whose re-created copies a journal driver saves for a re-run. */
    moves,
    /** The physical ids every delete call named, landed or not. */
    deleteSent: provider.delete.mock.calls.map((c) => String(c[1])),
    /** The logical ids every create, delete and update call named. */
    touched: [
      ...provider.create.mock.calls,
      ...provider.delete.mock.calls,
      ...provider.update.mock.calls,
    ].map((c) => String(c[0])),
  };
}

/** Whether `T`'s copy the failed deploy made is still live and named by the saved state. */
export function targetKept(run: Awaited<ReturnType<typeof runScenario>>): boolean {
  const named = new Set([
    ...Object.values(run.saved.resources).map((r) => r.physicalId),
    ...supersededResourcesOf(run.saved).map((e) => e.state.physicalId),
  ]);
  return run.live.has(T_NEW) && named.has(T_NEW);
}
