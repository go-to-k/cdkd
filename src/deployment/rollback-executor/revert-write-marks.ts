/**
 * An in-place revert's record keeps the failed deploy's values until the step's save. Until then
 * every save of the rollback names the keys the revert sends as `unsettledProperties`, so a kill
 * inside the revert makes the next deploy send them again instead of trusting the record. A step
 * that ended without reaching its send drops the names: the record still says what AWS holds.
 */
import { withUnsettledProperties } from '../../state/unsettled-properties.js';
import type { ResourceState } from '../../types/state.js';
import { deepEqual } from './plan/classify.js';
import type { CompletedOperation } from './types.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

export class RevertWriteMarks {
  private readonly pending = new Map<string, Set<string>>();
  private readonly addressed = new Map<string, string>();
  private readonly sent = new Set<string>();
  private readonly withheld = new Set<string>();
  private readonly written = new Set<string>();

  /** Read before the replay changes `resources`. */
  constructor(ops: readonly CompletedOperation[], resources: Record<string, ResourceState>) {
    for (const op of ops) {
      if (op.changeType !== 'UPDATE' || op.resourceType === NESTED_STACK_TYPE) continue;
      const record = Object.hasOwn(resources, op.logicalId) ? resources[op.logicalId] : undefined;
      const previous = op.previousState;
      if (record === undefined || previous === undefined) continue;
      if (record.physicalId !== previous.physicalId) continue;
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
    }
  }

  get size(): number {
    return this.pending.size;
  }

  has(logicalId: string): boolean {
    return this.pending.has(logicalId);
  }

  /** A send is next, so the saves name the keys again; true when they had stopped to. */
  rename(logicalId: string): boolean {
    return this.withheld.delete(logicalId);
  }

  /** Never undone: a later step of the same resource cannot prove this send did nothing. */
  noteSent(logicalId: string): void {
    this.sent.add(logicalId);
  }

  /** The step sent nothing. True when a written body may still name its keys. */
  unsent(logicalId: string): boolean {
    if (!this.pending.has(logicalId) || this.sent.has(logicalId)) return false;
    this.withheld.add(logicalId);
    return this.written.delete(logicalId);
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
      if (this.withheld.has(logicalId)) continue;
      const record = Object.hasOwn(out, logicalId) ? out[logicalId] : undefined;
      // A record moved to a copy a replacing revert created names a resource holding these values.
      if (record === undefined || record.physicalId !== this.addressed.get(logicalId)) continue;
      this.written.add(logicalId);
      out[logicalId] = withUnsettledProperties(record, names);
    }
    return out;
  }
}
