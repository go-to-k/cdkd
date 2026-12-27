/**
 * An in-place revert's record keeps the failed deploy's values until the step's save. Until then
 * every save of the rollback names the keys the revert sends as `unsettledProperties`, so a kill
 * inside the revert makes the next deploy send them again instead of trusting the record.
 */
import {
  unsettledPropertiesOf,
  withUnsettledProperties,
} from '../../state/unsettled-properties.js';
import type { ResourceState } from '../../types/state.js';
import {
  hiddenPropertyMoves,
  maskedSourcesOf,
} from '../secret-redaction/masked-sources/records.js';
import {
  holdsMaskLeaf,
  valueMentionsDynamicReference,
} from '../secret-redaction/recorded-secrecy.js';
import { runAgainForOwed, withSecretResends } from '../secret-resends.js';
import { hiddenMoves } from './restored-producers.js';
import { deepEqual } from './plan/classify.js';
import {
  holdsReplayValues,
  type CompletedOperation,
  type RollbackExecutorContext,
} from './types.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

const holdsSecret = (value: unknown): boolean =>
  holdsMaskLeaf(value) || valueMentionsDynamicReference(value);

export class RevertWriteMarks {
  private readonly pending = new Map<string, Set<string>>();
  private readonly sent = new Set<string>();
  /** What the last overlay marked that was not marked before. */
  private readonly marked = new Map<string, string[]>();
  /** Whether a revert puts a secret back: a nested stack may return it, or be passed it. */
  private movesSecret = false;
  private readonly nested = new Set<string>();
  private readonly addressed = new Map<string, string>();

  /**
   * Read before the replay changes `resources`. `holds`: whether the replay still has values the
   * records mask; one without them skips a row that only such a value moved.
   */
  constructor(
    ops: readonly CompletedOperation[],
    resources: Record<string, ResourceState>,
    holds: Pick<RollbackExecutorContext, 'heldValuesFor'> | 'all' = {}
  ) {
    for (const op of ops) {
      if (op.changeType !== 'UPDATE') continue;
      const record = Object.hasOwn(resources, op.logicalId) ? resources[op.logicalId] : undefined;
      const previous = op.previousState;
      if (record === undefined || previous === undefined) continue;
      if (record.physicalId !== previous.physicalId) continue;
      const now = record.properties ?? {};
      const before = previous.properties ?? {};
      const shown = [...new Set([...Object.keys(now), ...Object.keys(before)])].filter(
        (key) => !deepEqual(now[key], before[key])
      );
      const hidden = [
        ...hiddenPropertyMoves(previous, record),
        ...(holds === 'all' || holdsReplayValues(holds, op.logicalId)
          ? hiddenMoves(op, record)
          : []),
      ];
      this.movesSecret ||=
        hidden.length > 0 || shown.some((key) => holdsSecret(now[key]) || holdsSecret(before[key]));
      const names = [...shown, ...hidden];
      if (op.resourceType === NESTED_STACK_TYPE) {
        // The secret may stand further down, where this stack only sees what is returned.
        this.movesSecret ||= names.length > 0 && holdsSecret(record.attributes);
      }
      if (names.length === 0) continue;
      if (op.resourceType === NESTED_STACK_TYPE) {
        this.nested.add(op.logicalId);
        continue;
      }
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

  /** Whether a kill inside this revert leaves something that only a save before it tells. */
  needsSave(logicalId: string): boolean {
    return this.has(logicalId) || (this.movesSecret && this.nested.has(logicalId));
  }

  /** The revert is about to be sent. */
  sending(logicalId: string): void {
    this.sent.add(logicalId);
  }

  /** The revert failed or was skipped: before anything was sent, AWS holds what the record names. */
  failed(logicalId: string): void {
    if (this.sent.has(logicalId)) return;
    this.pending.delete(logicalId);
    this.nested.delete(logicalId);
  }

  /** The step rewrote the record, or left it as the revert found it. */
  done(logicalId: string): void {
    this.pending.delete(logicalId);
    this.nested.delete(logicalId);
  }

  /** The bag a save writes; `resources` itself is never changed. */
  overlay(resources: Record<string, ResourceState>): Record<string, ResourceState> {
    const rerun = this.movesSecret ? [...this.nested] : [];
    if (this.pending.size === 0 && rerun.length === 0) return resources;
    const out = { ...resources };
    for (const logicalId of rerun) {
      if (Object.hasOwn(out, logicalId)) out[logicalId] = runAgainForOwed(out[logicalId]!);
    }
    for (const [logicalId, names] of this.pending) {
      const record = Object.hasOwn(out, logicalId) ? out[logicalId] : undefined;
      // A record moved to a copy a replacing revert created names a resource holding these values.
      if (record === undefined || record.physicalId !== this.addressed.get(logicalId)) {
        this.marked.delete(logicalId);
        continue;
      }
      const earlier = unsettledPropertiesOf(record);
      this.marked.set(
        logicalId,
        [...names].filter((key) => !earlier.has(key))
      );
      out[logicalId] = withUnsettledProperties(record, names);
    }
    return out;
  }

  /**
   * Call with the state as it is saved. The next deploy may have nothing to send for a mask that no
   * record rebuilds: it reports such a mark, where it would refuse an unsettled key for good.
   */
  reported<T extends { resources: Record<string, ResourceState> }>(state: T): T {
    const resources = { ...state.resources };
    for (const logicalId of this.pending.keys()) {
      const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
      const lost = (this.marked.get(logicalId) ?? []).filter(
        (key) =>
          holdsMaskLeaf(record?.properties?.[key]) &&
          (this.nested.size > 0 || !record!.noEchoLeaves?.some((path) => path[0] === key)) &&
          !maskedSourcesOf(record!).some(({ path }) => path[0] === 'properties' && path[1] === key)
      );
      if (record === undefined || lost.length === 0) continue;
      const left = [...unsettledPropertiesOf(record)].filter((key) => !lost.includes(key));
      const { unsettledProperties: _all, ...rest } = record;
      resources[logicalId] = withSecretResends(
        left.length === 0 ? rest : { ...rest, unsettledProperties: left },
        lost.map((key) => [key, { move: 'unknown' }])
      );
    }
    return { ...state, resources };
  }
}
