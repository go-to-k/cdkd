/**
 * An in-place revert's record keeps the failed deploy's values until the step's save. Until then
 * every save of the rollback names the keys the revert sends as `unsettledProperties`, so a kill
 * inside the revert makes the next deploy send them again instead of trusting the record.
 */
import { withUnsettledProperties } from '../../state/unsettled-properties.js';
import type { ResourceState } from '../../types/state.js';
import { deepEqual } from './plan/classify.js';
import type { CompletedOperation } from './types.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

export class RevertWriteMarks {
  private readonly pending = new Map<string, Set<string>>();
  private readonly sent = new Set<string>();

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
    }
  }

  get size(): number {
    return this.pending.size;
  }

  has(logicalId: string): boolean {
    return this.pending.has(logicalId);
  }

  /** The revert of `names` is about to be sent; whether one of them was not marked yet. */
  sending(logicalId: string, names: readonly string[]): boolean {
    this.sent.add(logicalId);
    const held = this.pending.get(logicalId) ?? new Set<string>();
    const before = held.size;
    for (const name of names) held.add(name);
    if (held.size === before) return false;
    this.pending.set(logicalId, held);
    return true;
  }

  /** The revert failed: before anything was sent, AWS still holds what the record names. */
  failed(logicalId: string): void {
    if (!this.sent.has(logicalId)) this.pending.delete(logicalId);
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
      if (record !== undefined) out[logicalId] = withUnsettledProperties(record, names);
    }
    return out;
  }
}
