import { isDeepStrictEqual } from 'node:util';
import type { JsonPatchOp } from './json-patch-generator.js';

const LISTENER_RULE_TYPE = 'AWS::ElasticLoadBalancingV2::ListenerRule';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sortedStrings(value: unknown): unknown {
  return Array.isArray(value) && value.every((v) => typeof v === 'string')
    ? [...(value as string[])].sort()
    : value;
}

/**
 * The `*Config` member of a listener-rule condition whose `member` the
 * condition's legacy top-level `member` (`Values` by default) echoes: AWS
 * reads a condition back in both spellings, the top-level one empty or
 * holding the config's in any order. `undefined` when the condition holds no
 * such pair (no top-level `member`, no `*Config` object, or a value that
 * differs from every config's). The ONE predicate of the patch below and of
 * the drift comparator's spelling fold
 * (`drift-listener-rule-condition-echo.ts`, go-to-k/cdkd#8827).
 */
export function echoedConditionConfig(condition: unknown, member = 'Values'): string | undefined {
  if (!isPlainObject(condition) || !Object.prototype.hasOwnProperty.call(condition, member)) {
    return undefined;
  }
  const values = condition[member];
  const isEmpty = Array.isArray(values) && values.length === 0;
  return Object.entries(condition).find(
    ([key, value]) =>
      key.endsWith('Config') &&
      isPlainObject(value) &&
      (isEmpty || isDeepStrictEqual(sortedStrings(value[member]), sortedStrings(values)))
  )?.[0];
}

/**
 * One condition without its legacy top-level `Values` when a `*Config`
 * member sits beside it and the `Values` is empty or holds the config's
 * `Values` in any order (the read-back echo). Anything else, including a
 * `Values` that differs from the config's, is returned as is.
 */
function withoutEchoedValues(condition: unknown): unknown {
  // The second test only narrows the type: a non-object has no echo.
  if (echoedConditionConfig(condition) === undefined || !isPlainObject(condition)) {
    return condition;
  }
  const { Values: _echo, ...rest } = condition;
  return rest;
}

/**
 * The conditions as `ModifyRule` takes them: each read-back echo of a
 * `*Config` member's `Values` dropped (`withoutEchoedValues`). Shared with the
 * emulator's SDK provider (go-to-k/cdkd#8391), whose `drift --revert` desired
 * bag is the same read-back.
 */
export function conditionsToSend(value: unknown): unknown {
  return Array.isArray(value) ? value.map(withoutEchoedValues) : value;
}

/**
 * Extend a Cloud Control update patch for
 * `AWS::ElasticLoadBalancingV2::ListenerRule` so the conditions reach
 * `ModifyRule` in one spelling (go-to-k/cdkd#6663).
 *
 * Cloud Control applies the patch on top of the model its read handler
 * returns, and that model carries each `path-pattern` / `host-header`
 * condition twice: the legacy `Values` and the `PathPatternConfig` /
 * `HostHeaderConfig` CDK synthesizes. `ModifyRule` refuses both together
 * ("You cannot provide both Values and 'PathPatternConfig'"), so a patch that
 * changes only `Actions` or `Priority` failed although the template did not
 * change the conditions. CloudFormation sends the template's model.
 *
 * A non-empty patch with no op on `/Conditions` gets `add /Conditions` (which
 * replaces the member, RFC 6902) with the desired list; an existing `add` /
 * `replace` there keeps its op. Either value has each condition's top-level
 * `Values` dropped where a `*Config` member holds the same `Values`: a
 * template never declares both (AWS refuses them), and `cdkd drift --revert`'s
 * desired bag is the read-back snapshot, which always does. No AWS call is
 * added.
 *
 * Every other type, an empty patch, or a desired bag without a `Conditions`
 * list returns the same array.
 */
export function withListenerRuleConditionOps(
  resourceType: string,
  patch: JsonPatchOp[],
  desired: Record<string, unknown>
): JsonPatchOp[] {
  if (resourceType !== LISTENER_RULE_TYPE || patch.length === 0) return patch;
  const existing = patch.findIndex((op) => op.path === '/Conditions');
  if (existing !== -1) {
    const op = patch[existing]!;
    if (op.op !== 'add' && op.op !== 'replace') return patch;
    return patch.map((o, i) => (i === existing ? { ...o, value: conditionsToSend(o.value) } : o));
  }
  if (!Array.isArray(desired['Conditions'])) return patch;
  return [
    ...patch,
    { op: 'add', path: '/Conditions', value: conditionsToSend(desired['Conditions']) },
  ];
}
