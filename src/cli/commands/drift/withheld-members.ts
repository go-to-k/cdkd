import type { PropertyDrift } from '../../../analyzer/drift-calculator.js';
import type { ReadCurrentStateContext } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import {
  type UnexplainedKey,
  unexplainedKeys,
} from '../../../provisioning/sibling-owned-members/unexplained-members.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { readableStateHint } from '../../../deployment/cross-stack-writers.js';

const WITHHELD = '<withheld: may be a secret of a stack whose state cannot be read>';

export interface WithheldMembers {
  /** The live keys holding such a member. */
  keys: readonly UnexplainedKey[];
  /** The changes whose live value holds one, so is not the real value. */
  paths: ReadonlySet<string>;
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
  bags: { state: Record<string, unknown>; aws: Record<string, unknown> },
  changes: PropertyDrift[],
  siblings: ReadCurrentStateContext['siblings'],
  stacks: readonly string[]
): { changes: PropertyDrift[]; withheld?: WithheldMembers } {
  if (stacks.length === 0) return { changes };
  const { resourceType, physicalId, properties } = resource;
  const open = (bag: Record<string, unknown>): UnexplainedKey[] =>
    unexplainedKeys(resourceType, physicalId, bag, properties, siblings ?? {});
  const live = open(bags.aws);
  const recorded = open(bags.state);
  if (live.length === 0 && recorded.length === 0) return { changes };
  const paths = new Set<string>();
  const shown = changes.map((change) => {
    const awsValue = withhold(change.path, change.awsValue, live);
    if (awsValue !== change.awsValue) paths.add(change.path);
    return { ...change, awsValue, stateValue: withhold(change.path, change.stateValue, recorded) };
  });
  return { changes: shown, withheld: { keys: live, paths, stacks } };
}

export function withheldAcceptRefusal(
  change: PropertyDrift,
  withheld: WithheldMembers | undefined
): string | undefined {
  if (withheld === undefined || !withheld.paths.has(change.path)) return undefined;
  return safeMsg`it holds a member that may be a secret of another stack, and the state of ${withheld.stacks.join(', ')} could not be read. ${readableStateHint()}, then run the command again`;
}
