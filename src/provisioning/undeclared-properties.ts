/**
 * Pre-flight rule: a resource must not declare a top-level property its type
 * does not have (issue [#7573](https://github.com/go-to-k/cdkd/issues/7573)).
 * Its nested half, a member a closed nested object does not have, lives in
 * `nested-undeclared-properties.ts` (#7944) and is refused in the same error.
 *
 * CloudFormation refuses such a template at change-set creation
 * (`Unsupported property [Tags]`), before any handler runs. cdkd accepted it:
 * a key its SDK provider handles anyway was WRITTEN (`AWS::IAM::ManagedPolicy`
 * `Tags` tagged the policy), and any other key was routed through Cloud
 * Control, which rejected it only mid-deploy, after earlier resources had
 * changed. The sibling of {@link ./top-level-required}, at the same layer: it
 * runs on every deploy, NO_CHANGE resources included, before the stack
 * writes anything.
 *
 * cfn-verdict: undeclared-property-refusal (dated in scripts/cfn-verdicts.ts, #8006)
 *
 * ## Refuse only what CloudFormation refuses
 *
 * - A key is DECLARED when the type's registry snapshot lists it
 *   (`TOP_LEVEL_PROPERTIES`, every registry type since #8099, read-only
 *   properties included: CloudFormation ignores those).
 * - An undeclared key whose value resolves to `AWS::NoValue` on this deploy
 *   (directly or through an `Fn::If`) is ABSENT, as CloudFormation resolves
 *   it before validating; any other value, intrinsics included, is present.
 * - A `Properties` block holding an intrinsic KEY (`Ref`, `Fn::*`) is
 *   skipped: it resolves as that intrinsic, its sibling keys discarded.
 * - {@link CFN_ACCEPTED_UNDECLARED} lists keys CloudFormation was measured to
 *   accept although the registry schema lacks them.
 * - A key named in `--prefer-sdk-route` that the SDK provider does not write
 *   is never refused: the flag already means "deploy, leave it unwritten"
 *   (#3713). A key the provider DOES write is refused whatever the flag says,
 *   since the flag cannot make it unwritten. The exemption is per KEY: a
 *   resource that still routes through Cloud Control (another SDK-unwired
 *   key, a sticky `cc-api` record) sends the flagged key there, which
 *   rejects it mid-deploy, as before this check.
 * - A type is checked only when CloudFormation was MEASURED to refuse an
 *   undeclared key on it ({@link isUndeclaredTopLevelEnforced}): the hand
 *   list {@link CFN_ENFORCED_UNDECLARED_TYPES} (#7573, execution-measured
 *   types included) or a CREATE change set over the whole registry
 *   (`CFN_REFUSED_UNDECLARED_TYPES`, #8099). Custom resources have no table
 *   entry and are never checked.
 *
 * ## A stale snapshot never refuses a property AWS has published
 *
 * The snapshot is refreshed daily, but an installed cdkd carries the one it
 * was released with. So the table only NOMINATES a key: before refusing,
 * {@link confirmUndeclaredProperties} reads the type's LIVE registry schema
 * (`cloudformation:DescribeType`, one call per type with a hit, none on a
 * deploy without one). A key the live schema declares passes through to the
 * routing layer as before (Cloud Control applies it); a failed read refuses
 * nothing.
 *
 * ## No new override flag, by design
 *
 * The violation is in the TEMPLATE, CloudFormation rejects it too, and the
 * cfn-verdict: undeclared-property-refusal (dated in scripts/cfn-verdicts.ts, #8006)
 * remedy (remove the key) is always available. `--prefer-sdk-route` is honored
 * only because it predates this check with the same meaning.
 */
import { hasOwnKey } from '../utils/own-keys.js';
import { safeMsg } from '../utils/display-safe.js';
import { getLogger } from '../utils/logger.js';
import { describeTypeWithThrottleRetry } from './describe-type.js';
import { getPropertyCoverage } from './property-coverage.js';
import { resolvesToNoValue } from './top-level-required.js';
import {
  CFN_REFUSED_UNDECLARED_TYPES,
  TOP_LEVEL_PROPERTIES,
} from './top-level-required.generated.js';
import {
  CFN_ACCEPTED_UNDECLARED,
  CFN_ENFORCED_UNDECLARED_TYPES,
} from './undeclared-properties-measured.js';
import {
  confirmNestedUndeclaredMembers,
  findNestedUndeclaredMembers,
  liveRegistryClosedObjects,
  registryClosedObjects,
  type LiveClosedObjects,
  type NestedUndeclaredCandidate,
} from './nested-undeclared-properties.js';

export { CFN_ACCEPTED_UNDECLARED, CFN_ENFORCED_UNDECLARED_TYPES };

/**
 * True when CloudFormation was measured to refuse an undeclared top-level key
 * on `resourceType`: listed by hand (#7573, #7949) or refused by the
 * registry-wide change-set measurement (#8099,
 * `tests/fixtures/cfn-undeclared-measured.json`).
 */
export function isUndeclaredTopLevelEnforced(resourceType: string): boolean {
  return (
    CFN_ENFORCED_UNDECLARED_TYPES.has(resourceType) ||
    CFN_REFUSED_UNDECLARED_TYPES.has(resourceType)
  );
}

/** One resource declaring one or more properties its type lacks. */
export interface UndeclaredPropertyViolation {
  readonly logicalId: string;
  readonly resourceType: string;
  /**
   * The undeclared top-level keys, sorted, then any nested members by
   * template path (`RecordSets[0].AZAffinity`, #7944).
   */
  readonly properties: readonly string[];
}

/**
 * An object holding a `Ref` or `Fn::*` key. Matched by PRESENCE, as the
 * resolver dispatches (`findUnrecognizedProperties`): a mixed bag resolves as
 * the intrinsic and its sibling keys are discarded, so they are no properties.
 */
function isIntrinsicBag(value: object): boolean {
  return Object.keys(value).some((key) => key === 'Ref' || key.startsWith('Fn::'));
}

/**
 * The top-level keys of `templateProperties` the type's schema snapshot does
 * not declare, sorted; `[]` for an unchecked type. `declared` defaults to the
 * generated list gated by {@link isUndeclaredTopLevelEnforced}; tests pass
 * their own to reach every shape. `allowedKeys` is the `--prefer-sdk-route`
 * set (`<Type>:<Property>` tokens).
 */
export function findUndeclaredProperties(
  resourceType: string,
  templateProperties: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined,
  allowedKeys: ReadonlySet<string> = new Set(),
  declared: readonly string[] | undefined = isUndeclaredTopLevelEnforced(resourceType)
    ? TOP_LEVEL_PROPERTIES.get(resourceType)
    : undefined
): string[] {
  if (!declared || declared.length === 0) return [];
  if (
    typeof templateProperties !== 'object' ||
    templateProperties === null ||
    Array.isArray(templateProperties) ||
    isIntrinsicBag(templateProperties)
  ) {
    return [];
  }
  const bag = templateProperties as Record<string, unknown>;
  const accepted = CFN_ACCEPTED_UNDECLARED.get(resourceType);
  const handled = getPropertyCoverage(resourceType)?.handled;
  return Object.keys(bag)
    .filter((key) => !declared.includes(key) && !accepted?.has(key))
    .filter((key) => !resolvesToNoValue(bag[key], conditions))
    .filter((key) => handled?.has(key) === true || !allowedKeys.has(`${resourceType}:${key}`))
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Reads the top-level property names of a type's LIVE registry schema, or
 * `undefined` when it cannot (no permission, an emulator, a throttle that
 * outlasted the retries, an unparsable body).
 */
export type LiveSchemaProperties = (
  resourceType: string
) => Promise<ReadonlySet<string> | undefined>;

/**
 * Keep only the candidates the live registry schema also lacks. A type whose
 * schema cannot be read keeps none: a stale snapshot must not refuse a
 * property AWS published after it, and a doubt passes through to the routing
 * layer exactly as before this check existed.
 */
export async function confirmUndeclaredProperties(
  candidates: readonly UndeclaredPropertyViolation[],
  liveSchemaProperties: LiveSchemaProperties
): Promise<UndeclaredPropertyViolation[]> {
  const types = [...new Set(candidates.map((c) => c.resourceType))];
  const live = new Map(
    await Promise.all(types.map(async (type) => [type, await liveSchemaProperties(type)] as const))
  );
  const confirmed: UndeclaredPropertyViolation[] = [];
  for (const candidate of candidates) {
    const liveProps = live.get(candidate.resourceType);
    if (liveProps === undefined) continue;
    const properties = candidate.properties.filter((p) => !liveProps.has(p));
    if (properties.length > 0) confirmed.push({ ...candidate, properties });
  }
  return confirmed;
}

/** The top-level `properties` keys of a `DescribeType` `Schema` body, or `undefined`. */
export function parseSchemaPropertyNames(
  schema: string | undefined
): ReadonlySet<string> | undefined {
  if (typeof schema !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(schema);
    if (typeof parsed !== 'object' || parsed === null || !hasOwnKey(parsed, 'properties')) {
      return undefined;
    }
    const props = (parsed as { properties: unknown }).properties;
    if (typeof props !== 'object' || props === null || Array.isArray(props)) return undefined;
    return new Set(Object.keys(props));
  } catch {
    return undefined;
  }
}

/**
 * The default {@link LiveSchemaProperties}: `DescribeType` through the shared
 * throttle-aware limiter. Every failure is a doubt, logged at debug.
 */
export const liveRegistrySchemaProperties: LiveSchemaProperties = (resourceType) =>
  registrySchemaProperties(resourceType, describeTypeWithThrottleRetry);

/** {@link liveRegistrySchemaProperties} reading through `describe`. */
export async function registrySchemaProperties(
  resourceType: string,
  describe: (resourceType: string) => Promise<{ Schema?: string | undefined }>
): Promise<ReadonlySet<string> | undefined> {
  try {
    const out = await describe(resourceType);
    const names = parseSchemaPropertyNames(out.Schema);
    if (names === undefined) {
      getLogger().debug(
        safeMsg`No readable registry schema for ${resourceType}; not refusing its keys`
      );
    }
    return names;
  } catch (error) {
    getLogger().debug(
      safeMsg`DescribeType ${resourceType} failed (${errorName(error)}); not refusing its keys`
    );
    return undefined;
  }
}

/** An error's `name`, never its message (which may echo request data). */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * Refuse, before this stack writes anything, every resource declaring a
 * top-level property its type does not have (see the module header), or a
 * nested member its closed schema object does not have
 * (`nested-undeclared-properties.ts`, #7944). One error for all of them, like
 * the other pre-flight checks. A nested child is checked when its own deploy
 * starts, after its parent's earlier rows.
 */
export async function validateUndeclaredProperties(
  resources: Iterable<{
    logicalId: string;
    resourceType: string;
    properties: Record<string, unknown> | undefined;
  }>,
  conditions: Readonly<Record<string, boolean>> | undefined,
  allowedKeys: ReadonlySet<string>,
  liveSchemaProperties: LiveSchemaProperties = liveRegistrySchemaProperties,
  /** What the refusal left undone; `cdkd import` names its state write (#7590). */
  outcome = 'nothing was deployed',
  liveClosedObjects: LiveClosedObjects = liveRegistryClosedObjects
): Promise<void> {
  const candidates: UndeclaredPropertyViolation[] = [];
  const nestedCandidates: NestedUndeclaredCandidate[] = [];
  /** Template order, so the error lists resources as the template does. */
  const order: string[] = [];
  for (const { logicalId, resourceType, properties } of resources) {
    order.push(logicalId);
    const found = findUndeclaredProperties(resourceType, properties, conditions, allowedKeys);
    if (found.length > 0) candidates.push({ logicalId, resourceType, properties: found });
    const nested = findNestedUndeclaredMembers(resourceType, properties, conditions);
    if (nested.length > 0) nestedCandidates.push({ logicalId, resourceType, members: nested });
  }
  if (candidates.length === 0 && nestedCandidates.length === 0) return;
  // A type with both a top-level and a nested hit is described ONCE: the
  // default readers share one in-flight `DescribeType` per type.
  const described = new Map<string, Promise<{ Schema?: string | undefined }>>();
  const describeOnce = (type: string) => {
    let read = described.get(type);
    if (read === undefined) {
      read = describeTypeWithThrottleRetry(type);
      described.set(type, read);
    }
    return read;
  };
  const readTop: LiveSchemaProperties =
    liveSchemaProperties === liveRegistrySchemaProperties
      ? (type) => registrySchemaProperties(type, describeOnce)
      : liveSchemaProperties;
  const readNested: LiveClosedObjects =
    liveClosedObjects === liveRegistryClosedObjects
      ? (type) => registryClosedObjects(type, describeOnce)
      : liveClosedObjects;
  const [confirmed, confirmedNested] = await Promise.all([
    candidates.length > 0 ? confirmUndeclaredProperties(candidates, readTop) : [],
    nestedCandidates.length > 0 ? confirmNestedUndeclaredMembers(nestedCandidates, readNested) : [],
  ]);
  const violations = mergeViolations(confirmed, confirmedNested).sort(
    (a, b) => order.indexOf(a.logicalId) - order.indexOf(b.logicalId)
  );
  if (violations.length > 0) throw new Error(buildUndeclaredPropertiesMessage(violations, outcome));
}

/**
 * One violation per resource: its top-level keys first, then its nested
 * members by template path (`RecordSets[0].AZAffinity`).
 */
function mergeViolations(
  topLevel: readonly UndeclaredPropertyViolation[],
  nested: readonly NestedUndeclaredCandidate[]
): UndeclaredPropertyViolation[] {
  const byId = new Map<string, UndeclaredPropertyViolation>();
  for (const v of topLevel) byId.set(v.logicalId, v);
  for (const n of nested) {
    const paths = n.members.map((m) => m.display);
    const prior = byId.get(n.logicalId);
    byId.set(n.logicalId, {
      logicalId: n.logicalId,
      resourceType: n.resourceType,
      properties: [...(prior?.properties ?? []), ...paths],
    });
  }
  return [...byId.values()];
}

/** The aggregated refusal for every confirmed violation. */
export function buildUndeclaredPropertiesMessage(
  violations: readonly UndeclaredPropertyViolation[],
  outcome = 'nothing was deployed'
): string {
  const lines = violations.map(
    (v) =>
      `  - ${v.logicalId} (${v.resourceType}): ${v.properties.length === 1 ? 'property' : 'properties'} ` +
      v.properties.join(', ')
  );
  // cfn-verdict: undeclared-property-refusal (dated in scripts/cfn-verdicts.ts, #8006)
  return (
    `The following resources declare a property their type does not have:\n` +
    lines.join('\n') +
    `\n\nCloudFormation refuses the same template (when it creates the change set, or ` +
    `when it creates or updates the resource), so ` +
    `${outcome}. Neither cdkd's CloudFormation schema snapshot (refreshed daily) nor the ` +
    `type's live CloudFormation registry schema lists these properties. Remove them from ` +
    `the template.`
  );
}
