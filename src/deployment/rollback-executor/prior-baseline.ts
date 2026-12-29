import type { ResourceState } from '../../types/state.js';
import { journaledBaselines } from '../deploy-engine/journaled-baseline.js';
import { deepEqualJsonValue } from '../secret-redaction/redact-path/json-equality.js';
import type { RollbackExecutorContext } from './types.js';

type Bag = Record<string, unknown>;

/** A snapshot from before an earlier deploy, and the bags of the deploys after it. */
export interface PriorBaseline {
  readonly snapshot: Bag;
  /** The template the snapshot was read beside. */
  readonly declared: Bag;
  readonly later: readonly Bag[];
  /** Another route read it, which can spell the same settings otherwise. */
  readonly otherRoute: boolean;
}

/** A copy to compare with. An empty snapshot makes every setting one AWS held no value for. */
export const withPriorSnapshot = (
  record: ResourceState,
  prior: PriorBaseline | undefined
): ResourceState => ({ ...record, observedProperties: prior?.snapshot ?? {} });

/**
 * The snapshot of a record an unfinished deploy saved without one. Only an older journal segment
 * holds it.
 */
export function priorBaselineOf(
  record: ResourceState,
  op: {
    readonly logicalId: string;
    readonly properties?: Bag | undefined;
    readonly attemptedProperties?: Bag | undefined;
  },
  history: RollbackExecutorContext['ccCreateHistory']
): PriorBaseline | undefined {
  if (!Array.isArray(history?.segments) || record.observedProperties !== undefined)
    return undefined;
  const found = journaledBaselines(
    { ...history.state, resources: { [op.logicalId]: record } },
    history.segments
  ).found.get(op.logicalId);
  const snapshot = found?.record.observedProperties;
  if (!found || !snapshot) return undefined;
  // `segments` can still hold the one being undone.
  const undone = [op.properties, op.attemptedProperties].filter((bag) => bag !== undefined);
  return {
    otherRoute: found.record.provisionedBy !== record.provisionedBy,
    snapshot: Object.fromEntries(
      Object.entries(snapshot).filter(([key]) => !found.mayRepeat.includes(key))
    ),
    declared: found.record.properties ?? {},
    later: [found.record.properties ?? {}, ...found.later].filter(
      (bag) => !undone.some((own) => deepEqualJsonValue(own, bag))
    ),
  };
}
