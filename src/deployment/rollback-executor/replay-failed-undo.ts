import { safeMsg } from '../../utils/display-safe.js';
import type { ResourceState } from '../../types/state.js';
import { unsettledPropertiesOf } from '../../state/unsettled-properties.js';
import { deepEqual } from './plan/classify.js';
import { safe } from './messages.js';
import type { OpMasker } from './names.js';
import { type FailedOperation } from './types.js';

type Bag = Readonly<Record<string, unknown>>;
interface UnsettledNames {
  names: ReadonlySet<string>;
  items: ReadonlyMap<string, ReadonlySet<string>>;
}

export const unsettledOf = (
  sent: UnsettledNames
): {
  unsettledProperties?: ReadonlySet<string>;
  unsettledItems?: ReadonlyMap<string, ReadonlySet<string>>;
} =>
  sent.names.size === 0
    ? {}
    : {
        unsettledProperties: sent.names,
        ...(sent.items.size > 0 && { unsettledItems: sent.items }),
      };

/** The keys undone from what the failed update sent rather than from a read. */
export function keysUndoneAsSent(
  op: FailedOperation,
  readInstead: UnsettledNames | undefined,
  sent: Bag = {},
  restored: Bag = {}
): ReadonlySet<string> {
  if (op.acceptedWrite !== true && readInstead === undefined) return new Set();
  return new Set(
    [...Object.keys(sent), ...Object.keys(restored)].filter(
      (key) => readInstead?.names.has(key) !== true && !deepEqual(sent[key], restored[key])
    )
  );
}

export function revertStartLine(
  op: FailedOperation,
  own: { names: ReadonlySet<string>; lateSuccess?: boolean } | undefined,
  asSent: boolean
): string {
  const row = `${safe(op.logicalId)} (${safe(op.resourceType)})`;
  const back = 'to its pre-deploy properties';
  if (asSent) {
    return `  Rollback: reverting the failed UPDATE of ${row}, which AWS had accepted in part or in full, ${back}`;
  }
  if (own === undefined) {
    return `  Rollback: force-reverting failed UPDATE of ${row} ${back} (--revert-failed; remote state is unknown)`;
  }
  if (own.lateSuccess) {
    return `  Rollback: reverting the failed UPDATE of ${row}, whose call completed after the deploy gave up on it, ${back}`;
  }
  return `  Rollback: reverting what the failed UPDATE of ${row} left unsettled (${[...own.names].map((name) => safe(name)).join(', ')}) ${back}`;
}

export function leftUnsettledLine(op: FailedOperation, keys: readonly string[]): string {
  const [was, it] = keys.length === 1 ? ['was', 'it'] : ['were', 'them'];
  return safeMsg`  Rollback: ${safe(op.logicalId)} (${safe(op.resourceType)}): ${keys.map((key) => safe(key)).join(', ')} ${was} left unsettled by an earlier failed deploy, so this revert leaves ${it} as AWS holds ${it}; the next deploy converges ${it}.`;
}

export const excludedAsEarlier = (
  prev: ResourceState,
  asSent: UnsettledNames | undefined,
  lateSuccess: boolean
): string[] =>
  lateSuccess || asSent !== undefined
    ? [...unsettledPropertiesOf(prev)].filter((name) => !asSent?.names.has(name))
    : [];

/** Masks every name the revert's two sides, resolved, can spell. */
export function nameBothSides(
  masker: OpMasker,
  op: FailedOperation,
  sides: ReadonlyArray<readonly [properties: unknown, physicalIds: readonly unknown[]]>
): void {
  const { resourceType, logicalId } = op;
  for (const [properties, physicalIds] of sides) {
    masker.addNamed({ resourceType, properties, logicalId, physicalIds });
  }
}
