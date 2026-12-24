import type { ResourceState, StackState, SupersededResourceRecord } from '../types/state.js';
import { credentialHoldFor, mergeHolds } from './rollback-executor/credential-hold.js';
import {
  adoptStartedReaders,
  isCredentialRotation,
  startedCredentialReaders,
} from './credential-rotation-marks.js';
import { isHeldRow, unsavedHoldKeyIds } from './held-current-keys.js';
import type { CompletedOperation } from './rollback-executor/types.js';

type Rows = readonly SupersededResourceRecord[] | undefined;

const rowsOf = (state: Pick<StackState, 'supersededResources'>): SupersededResourceRecord[] =>
  Array.isArray(state.supersededResources) ? state.supersededResources : [];

const names = (record: ResourceState | null | undefined, op: CompletedOperation): boolean =>
  record?.physicalId === op.physicalId && record?.resourceType === op.resourceType;

/**
 * The hold rows a rollback of `ops` saves before its first step, one per rotated key a started
 * reader may hold that is a row's current record, or an old copy a later rotation left to delete
 * (`copies`). A state recording a key both ways says a rollback began and its result was never
 * saved.
 */
export function pendingHoldRows(
  ops: readonly CompletedOperation[],
  resources: Record<string, ResourceState>,
  outputsPublished = false,
  copies: Rows = [],
  rotations: readonly CompletedOperation[] = ops
): SupersededResourceRecord[] {
  const rows: SupersededResourceRecord[] = [];
  for (const op of rotations) {
    const readers = startedCredentialReaders(op, outputsPublished);
    if (readers.length === 0 || rows.some((row) => names(row.state, op))) continue;
    const record = Object.hasOwn(resources, op.logicalId) ? resources[op.logicalId] : undefined;
    const copy = names(record, op)
      ? { logicalId: op.logicalId, supersededAt: Date.now(), state: record! }
      : copies!.find((row) => !isHeldRow(row) && names(row?.state, op));
    if (copy === undefined) continue;
    rows.push({ ...copy, heldForCredentialReaders: credentialHoldFor(readers, ops, resources)! });
  }
  return rows;
}

/** `state` with `rows` added, each in place of an ordinary old copy; a held row stands. */
export function withPendingHolds<T extends Pick<StackState, 'supersededResources'>>(
  state: T,
  rows: Rows
): T {
  const own = rowsOf(state);
  const held = new Set(own.filter(isHeldRow).map((row) => row.state?.physicalId));
  const added = rows!.filter((row) => !held.has(row.state.physicalId));
  if (added.length === 0) return state;
  const taken = new Set(added.map((row) => row.state.physicalId));
  return {
    ...state,
    supersededResources: [...own.filter((row) => !taken.has(row?.state?.physicalId)), ...added],
  };
}

/** The holds one rollback of a loaded state saves ahead of its steps, and what it lets go of. */
export class RollbackKeyHolds {
  private readonly state: Pick<StackState, 'resources' | 'supersededResources'>;
  private readonly ops: readonly CompletedOperation[];
  private readonly outputsPublished: boolean;
  private readonly rotations: CompletedOperation[];
  private readonly inherited = new Map<string, SupersededResourceRecord>();
  private readonly lost: boolean;
  private outcome: 'replaying' | 'stopped' | 'finished' = 'replaying';

  /** Takes an earlier rollback's unsaved holds out of `state`, and adds a lost rotation's. */
  constructor(
    state: Pick<StackState, 'resources' | 'supersededResources'>,
    ops: readonly CompletedOperation[],
    outputsPublished: boolean
  ) {
    this.state = state;
    this.ops = ops;
    this.outputsPublished = outputsPublished;
    this.rotations = ops.filter(isCredentialRotation);
    this.takeInherited();
    const lost = lostRotationRows(state, ops, outputsPublished);
    this.lost = lost.length > 0;
    if (this.lost) state.supersededResources = [...rowsOf(state), ...lost];
  }

  /** Whether this rollback keeps any key, so an unsaved result fails it. */
  get keepsKeys(): boolean {
    return (
      this.lost ||
      this.rotations.some((op) => startedCredentialReaders(op, this.outputsPublished).length > 0)
    );
  }

  /** The keys no settled record holds yet. */
  pending(resources: Record<string, ResourceState>): SupersededResourceRecord[] {
    if (this.rotations.length === 0) return [];
    return pendingHoldRows(
      this.ops,
      resources,
      this.outputsPublished,
      rowsOf(this.state),
      this.rotations
    ).map((row) => {
      const earlier = this.inherited.get(row.state.physicalId)?.heldForCredentialReaders;
      return {
        ...row,
        heldForCredentialReaders: mergeHolds(earlier, row.heldForCredentialReaders!),
      };
    });
  }

  /** Whether a save must land before the first step. */
  mustSaveAhead(resources: Record<string, ResourceState>): boolean {
    return this.lost || this.pending(resources).length > 0;
  }

  /**
   * The replay ended: a key still in use is the stack's again, unless an earlier run left it
   * unsaved and a step did not run, since AWS may then be ahead of the state. A key a later
   * rotation replaced stays held once that rotation is reverted past it.
   */
  end(finished: boolean): void {
    this.outcome = finished ? 'finished' : 'stopped';
  }

  /** `next` as this moment's save must record it. */
  apply<T extends Pick<StackState, 'supersededResources'>>(
    next: T,
    resources: Record<string, ResourceState>
  ): T {
    const rows = this.pending(resources);
    if (this.outcome === 'replaying' || rows.length === 0) return withPendingHolds(next, rows);
    const current = new Set(Object.values(resources).map((r) => r?.physicalId));
    const inUse = (id: string): boolean =>
      current.has(id) ||
      this.rotations.some(
        (op) => op.previousState?.physicalId === id && current.has(op.physicalId!)
      );
    return withPendingHolds(
      next,
      rows.filter(({ state: { physicalId: id } }) =>
        inUse(id) ? this.outcome === 'stopped' && this.inherited.has(id) : true
      )
    );
  }

  private takeInherited(): void {
    if (!rowsOf(this.state).some(isHeldRow)) return;
    const unsaved = unsavedHoldKeyIds(this.state, this.rotations);
    if (unsaved.size === 0) return;
    const current = new Set(Object.values(this.state.resources).map((r) => r?.physicalId));
    const left: SupersededResourceRecord[] = [];
    for (const row of rowsOf(this.state)) {
      const id = isHeldRow(row) ? row.state?.physicalId : undefined;
      if (id === undefined || !unsaved.has(id)) {
        left.push(row);
        continue;
      }
      this.inherited.set(id, row);
      for (const op of this.rotations) {
        if (op.physicalId === id) {
          adoptStartedReaders(op, this.outputsPublished, row.heldForCredentialReaders?.holders);
        }
      }
      const { heldForCredentialReaders: _held, ...copy } = row;
      if (!current.has(id)) left.push(copy);
    }
    if (left.length === 0) delete this.state.supersededResources;
    else this.state.supersededResources = left;
  }
}

/**
 * The started rotations whose new key `state` never recorded: every save since the rotation
 * failed, so it still names the old copy and the journal alone names the key.
 */
export function lostRotationKeys(
  state: Pick<StackState, 'resources' | 'supersededResources' | 'orphans'>,
  ops: readonly CompletedOperation[],
  outputsPublished: boolean
): CompletedOperation[] {
  const rotations = ops.filter((op) => startedCredentialReaders(op, outputsPublished).length > 0);
  if (rotations.length === 0) return [];
  const recorded = new Set<unknown>([
    ...Object.values(state.resources ?? {}).map((r) => r?.physicalId),
    ...rowsOf(state).map((row) => row?.state?.physicalId),
    ...(Array.isArray(state.orphans) ? state.orphans : []).map((o) => o?.state?.physicalId),
  ]);
  return rotations.filter(
    (op, i) =>
      !recorded.has(op.physicalId) &&
      Object.hasOwn(state.resources ?? {}, op.logicalId) &&
      state.resources[op.logicalId]?.physicalId === op.previousState?.physicalId &&
      rotations.findIndex((o) => o.physicalId === op.physicalId) === i
  );
}

/** The held rows that record `lostRotationKeys`. */
export function lostRotationRows(
  state: Pick<StackState, 'resources' | 'supersededResources' | 'orphans'>,
  ops: readonly CompletedOperation[],
  outputsPublished: boolean
): SupersededResourceRecord[] {
  return lostRotationKeys(state, ops, outputsPublished).map((op) => {
    const record: ResourceState = {
      physicalId: op.physicalId!,
      resourceType: op.resourceType,
      properties: op.properties ?? {},
      ...(op.provisionedBy !== undefined && { provisionedBy: op.provisionedBy }),
    };
    return {
      logicalId: op.logicalId,
      supersededAt: Date.now(),
      state: record,
      heldForCredentialReaders: credentialHoldFor(
        startedCredentialReaders(op, outputsPublished),
        ops,
        state.resources
      )!,
    };
  });
}
