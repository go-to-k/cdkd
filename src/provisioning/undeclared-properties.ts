/**
 * cfn-verdict: undeclared-property-refusal (dated in scripts/cfn-verdicts.ts, #8006)
 * cfn-verdict: undeclared-property-refusal (dated in scripts/cfn-verdicts.ts, #8006)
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

export function isUndeclaredTopLevelEnforced(resourceType: string): boolean {
  return (
    CFN_ENFORCED_UNDECLARED_TYPES.has(resourceType) ||
    CFN_REFUSED_UNDECLARED_TYPES.has(resourceType)
  );
}

export interface UndeclaredPropertyViolation {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly properties: readonly string[];
}

/** Match by key presence: a mixed bag resolves as the intrinsic and its sibling keys are discarded. */
function isIntrinsicBag(value: object): boolean {
  return Object.keys(value).some((key) => key === 'Ref' || key.startsWith('Fn::'));
}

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

export type LiveSchemaProperties = (
  resourceType: string
) => Promise<ReadonlySet<string> | undefined>;

/**
 * The snapshot can be stale: drop candidates the live schema declares, and all of a type's if the
 * schema cannot be read.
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

export const liveRegistrySchemaProperties: LiveSchemaProperties = (resourceType) =>
  registrySchemaProperties(resourceType, describeTypeWithThrottleRetry);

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

/** Never the message, which may echo request data. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export async function validateUndeclaredProperties(
  resources: Iterable<{
    logicalId: string;
    resourceType: string;
    properties: Record<string, unknown> | undefined;
  }>,
  conditions: Readonly<Record<string, boolean>> | undefined,
  allowedKeys: ReadonlySet<string>,
  liveSchemaProperties: LiveSchemaProperties = liveRegistrySchemaProperties,
  outcome = 'nothing was deployed',
  liveClosedObjects: LiveClosedObjects = liveRegistryClosedObjects
): Promise<void> {
  const candidates: UndeclaredPropertyViolation[] = [];
  const nestedCandidates: NestedUndeclaredCandidate[] = [];
  const order: string[] = [];
  for (const { logicalId, resourceType, properties } of resources) {
    order.push(logicalId);
    const found = findUndeclaredProperties(resourceType, properties, conditions, allowedKeys);
    if (found.length > 0) candidates.push({ logicalId, resourceType, properties: found });
    const nested = findNestedUndeclaredMembers(resourceType, properties, conditions);
    if (nested.length > 0) nestedCandidates.push({ logicalId, resourceType, members: nested });
  }
  if (candidates.length === 0 && nestedCandidates.length === 0) return;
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
