/**
 * An in-place revert's record keeps the failed deploy's values until the step's save. While the
 * segment replays, every save names the keys its reverts send as `unsettledProperties`, so a kill
 * inside a revert makes the next deploy send them again instead of trusting the record. Once the
 * replay has returned nothing is in flight: `settle` puts the names of what was sent and not
 * finished on the record itself, which later segments and saves carry, and drops the rest.
 */
import { VARIANT_MUTABLE_SUBPROPS } from '../../provisioning/providers/fsx-filesystem/shared.js';
import { fsxRouteContext, routeKey } from '../../provisioning/fsx-route-tables.js';
import { withUnsettledItems, withUnsettledProperties } from '../../state/unsettled-properties.js';
import type { ResourceState } from '../../types/state.js';
import { deepEqual, isReplacementOp, oldAndNewCopyDiffer } from './plan/classify.js';
import type { CompletedOperation } from './types.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

export class RevertWriteMarks {
  private readonly pending = new Map<string, Set<string>>();
  private readonly addressed = new Map<string, string>();
  private readonly routes = new Map<string, ReadonlyMap<string, readonly string[]>>();
  private readonly sent = new Set<string>();
  private readonly written = new Set<string>();
  private readonly admitted = new Set<string>();
  private readonly carried: (logicalId: string, physicalId: string) => boolean;

  /** Read before the replay changes `resources`. */
  /**
   * `carried`: whether a copy only an earlier run re-created is at the id, which may be another
   * owner's until the revert's identity read passes (#9445).
   */
  constructor(
    ops: readonly CompletedOperation[],
    resources: Record<string, ResourceState>,
    carried: (logicalId: string, physicalId: string) => boolean = () => false,
    /** Whether a re-create, of this run or an earlier one, made the copy at the id. */
    recreated: (logicalId: string, physicalId: string) => boolean = carried
  ) {
    this.carried = carried;
    for (const op of ops) {
      if (op.changeType !== 'UPDATE' || op.resourceType === NESTED_STACK_TYPE) continue;
      const record = Object.hasOwn(resources, op.logicalId) ? resources[op.logicalId] : undefined;
      const previous = op.previousState;
      if (record === undefined || previous === undefined) continue;
      // An in-place revert writes to the record's id, even one a re-create moved it to (#9435,
      // #9445), never to a copy it does not own (a stale update); a replacing one writes nowhere
      // under a differing id, and no reversal writes the old copy's values to a new one under the id.
      const moved = record.physicalId !== previous.physicalId;
      const twoCopies =
        moved || record.resourceType !== previous.resourceType || oldAndNewCopyDiffer(op);
      if (isReplacementOp(op) ? twoCopies : moved && !recreated(op.logicalId, record.physicalId)) {
        continue;
      }
      const now = record.properties ?? {};
      const before = previous.properties ?? {};
      const names = [...new Set([...Object.keys(now), ...Object.keys(before)])].filter(
        (key) => !deepEqual(now[key], before[key])
      );
      if (names.length === 0) continue;
      const held = this.pending.get(op.logicalId) ?? new Set<string>();
      for (const name of names) held.add(name);
      this.pending.set(op.logicalId, held);
      this.addressed.set(op.logicalId, record.physicalId);
      if (
        op.resourceType === 'AWS::FSx::FileSystem' &&
        op.provisionedBy !== 'cc-api' &&
        previous.resourceType === op.resourceType &&
        record.resourceType === op.resourceType &&
        previous.provisionedBy !== 'cc-api' &&
        record.provisionedBy !== 'cc-api' &&
        !twoCopies &&
        !op.wasReplaced &&
        !isReplacementOp(op)
      ) {
        const key = routeKey(before);
        if (key && names.includes(key) && routeKey(now) === key) {
          const ids = fsxRouteContext(previous)?.managed;
          const marks = new Map<string, readonly string[]>();
          if (ids?.length) marks.set(key + '.RouteTableIds', ids);
          const target = before[key] as Record<string, unknown>;
          const from = now[key] as Record<string, unknown>;
          if (String(target['DeploymentType']).startsWith('MULTI_AZ_')) {
            const members = [...(VARIANT_MUTABLE_SUBPROPS[key] ?? [])].filter(
              (member) =>
                member !== 'RouteTableIds' &&
                member !== 'FsxAdminPassword' &&
                target[member] !== undefined &&
                !deepEqual(target[member], from[member])
            );
            if (members.length) marks.set(key + '.UpdateMembers', members);
          }
          if (marks.size) this.routes.set(op.logicalId, marks);
        }
      }
    }
  }

  get size(): number {
    return this.pending.size;
  }

  has(logicalId: string): boolean {
    return this.pending.has(logicalId);
  }

  noteSent(logicalId: string): void {
    this.sent.add(logicalId);
  }

  /** Nothing of the revert was sent after all: its keys are no longer unsettled. */
  withdraw(logicalId: string): void {
    this.sent.delete(logicalId);
    this.pending.delete(logicalId);
    this.admitted.delete(logicalId);
  }

  /**
   * The revert passed its identity read, if it needs one: its keys join the overlay. True when that
   * changed what a save writes (a re-created copy or the routes this revert may restore).
   */
  admit(logicalId: string): boolean {
    if (this.admitted.has(logicalId)) return false;
    this.admitted.add(logicalId);
    const id = this.addressed.get(logicalId);
    return this.routes.has(logicalId) || (id !== undefined && this.carried(logicalId, id));
  }

  /** The save after `admit` failed: a second try must save again. */
  unadmit(logicalId: string): void {
    this.admitted.delete(logicalId);
  }

  /** Only after the replay returned. True when the bodies on disk do not say so yet. */
  settle(resources: Record<string, ResourceState>): boolean {
    const written = new Set(this.written);
    const marked = this.overlay(resources);
    let unsaved = false;
    for (const logicalId of this.pending.keys()) {
      const record = marked[logicalId];
      if (record === undefined || record === resources[logicalId]) continue;
      const sent = this.sent.has(logicalId);
      if (sent) resources[logicalId] = record;
      if (sent !== written.has(logicalId)) unsaved = true;
    }
    this.pending.clear();
    return unsaved;
  }

  /** The step rewrote the record, or left it as the revert found it. */
  done(logicalId: string): void {
    this.pending.delete(logicalId);
  }

  /** The bag a save writes; `resources` itself is never changed. */
  overlay(resources: Record<string, ResourceState>): Record<string, ResourceState> {
    if (this.pending.size === 0) return resources;
    const out = { ...resources };
    for (const [logicalId, names] of this.pending) {
      const record = Object.hasOwn(out, logicalId) ? out[logicalId] : undefined;
      // A record moved to a copy a replacing revert created names a resource holding these values.
      if (record === undefined || record.physicalId !== this.addressed.get(logicalId)) continue;
      if (!this.admitted.has(logicalId) && this.carried(logicalId, record.physicalId)) continue;
      this.written.add(logicalId);
      const marked = withUnsettledProperties(record, names);
      const routes = this.admitted.has(logicalId) && this.routes.get(logicalId);
      out[logicalId] = routes ? withUnsettledItems(marked, routes) : marked;
    }
    return out;
  }
}
