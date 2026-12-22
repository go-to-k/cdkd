import type { PropertyDrift } from '../../../analyzer/drift-calculator.js';
import type { ReadCurrentStateContext } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import {
  type UnexplainedKey,
  unexplainedKeys,
} from '../../../provisioning/sibling-owned-members/unexplained-members.js';
import {
  stripRedactedSiblingMembers,
  withoutRedactedSiblingMembers,
} from '../../../provisioning/sibling-owned-members/redacted-siblings.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { readableStateHint } from '../../../deployment/cross-stack-writers.js';

const WITHHELD = '<withheld: may be a secret of a stack whose state cannot be read>';

export interface WithheldMembers {
  /** The changes whose live value holds one, so is not the real value. */
  paths: ReadonlySet<string>;
  /** No baseline is recorded: one started now would hide what AWS lost beside the member. */
  startsBaseline: boolean;
  stacks: readonly string[];
}

const isUnder = (path: string, key: string): boolean =>
  path.startsWith(key) && /^[.[]/.test(path.slice(key.length));

function withhold(path: string, value: unknown, keys: readonly UnexplainedKey[]): unknown {
  if (value === undefined) return value;
  let out = value;
  for (const { key, isUnexplained, statements } of keys) {
    if (path === key && isUnexplained && statements !== true && Array.isArray(out)) {
      out = out.map((member: unknown) => (isUnexplained(member) ? WITHHELD : member));
    } else if (path === key || isUnder(path, key) || isUnder(key, path)) {
      return WITHHELD;
    }
  }
  return out;
}

/** While a possible writer's stack is unreadable, a member no record explains is not shown. */
export function withholdUnexplained(
  resource: ResourceState,
  bags: { baseline: Record<string, unknown>; aws: Record<string, unknown> },
  changes: PropertyDrift[],
  context: ReadCurrentStateContext | undefined,
  stacks: readonly string[]
): { changes: PropertyDrift[]; withheld?: WithheldMembers } {
  if (stacks.length === 0) return { changes };
  const { resourceType, physicalId, properties } = resource;
  const open = (bag: Record<string, unknown>): UnexplainedKey[] =>
    unexplainedKeys(resourceType, physicalId, bag, properties, context?.siblings ?? {}, {
      certain: true,
    });
  // What this app's own redacted siblings may own is already left out of the comparison.
  const compared = stripRedactedSiblingMembers(
    resourceType,
    physicalId,
    bags.baseline,
    bags.aws,
    properties,
    context
  );
  const live = open(compared.aws);
  const recorded = open(compared.baseline);
  // A baseline would store more than is compared: a record that may name this parent hides a key
  // from the comparison, and the save leaves it in.
  const storable = withoutRedactedSiblingMembers(
    resourceType,
    physicalId,
    bags.aws,
    properties,
    context?.siblings
  );
  const startsBaseline = resource.observedProperties === undefined && open(storable).length > 0;
  if (live.length === 0 && recorded.length === 0 && !startsBaseline) return { changes };
  const paths = new Set<string>();
  const shown = changes.map((change) => {
    const awsValue = withhold(change.path, change.awsValue, live);
    if (awsValue !== change.awsValue) paths.add(change.path);
    return { ...change, awsValue, stateValue: withhold(change.path, change.stateValue, recorded) };
  });
  return { changes: shown, withheld: { paths, stacks, startsBaseline } };
}

export function withheldAcceptRefusal(
  change: PropertyDrift,
  withheld: WithheldMembers | undefined
): string | undefined {
  if (withheld === undefined) return undefined;
  const holds = withheld.paths.has(change.path);
  if (!holds && !withheld.startsBaseline) return undefined;
  return safeMsg`${holds ? 'it' : 'this resource has no drift baseline yet and'} holds a member that may be a secret of another stack, and the state of ${withheld.stacks.join(', ')} could not be read. ${readableStateHint()}, then run the command again`;
}
