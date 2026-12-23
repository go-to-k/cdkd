/** No removal shape follows from the schema; each must be measured. */
import { isDeepStrictEqual } from 'node:util';
import { READ_ONLY_PATHS_SNAPSHOT } from './read-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from './write-only-snapshot.generated.js';
import { removedObjectEntries } from './cc-nested-create-only-patch.js';
import { NAT_GATEWAY_ATTACHMENT_TYPES } from './cc-nat-gateway-removals.js';
import { dropDeclaredReadOnlyPaths } from './cc-declared-read-only-paths.js';
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';
import type { ResourceState } from '../types/state.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readOnlyMembersUnder(resourceType: string, property: string): string[][] {
  const paths = Object.hasOwn(Object.prototype, resourceType)
    ? undefined
    : READ_ONLY_PATHS_SNAPSHOT.get(resourceType);
  if (paths === undefined) return [];
  if (paths.some((path) => path.length === 1 && path[0] === property)) return [];
  return paths
    .filter((path) => path.length > 1 && path[0] === property && !path.includes('*'))
    .map((path) => path.slice(1));
}

function dottedReadOnlyPaths(resourceType: string): string[] {
  if (Object.hasOwn(Object.prototype, resourceType)) return [];
  return (READ_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? []).map((path) => path.join('.'));
}

function writablePart(resourceType: string, property: string, value: unknown): unknown {
  const bag: Record<string, unknown> = { [property]: value };
  dropDeclaredReadOnlyPaths([bag], dottedReadOnlyPaths(resourceType));
  return bag[property];
}

export function holdsOnlyReadOnlyMembers(
  resourceType: string,
  property: string,
  value: unknown
): boolean {
  return value != null && writablePart(resourceType, property, value) === undefined;
}

function valueAt(root: unknown, path: readonly string[]): unknown {
  let node = root;
  for (const segment of path) {
    if (!isPlainObject(node) || !Object.hasOwn(node, segment)) return undefined;
    node = node[segment];
  }
  return node;
}

export function readOnlyRemovalMayNeedProof(resourceType: string, property: string): boolean {
  if (readOnlyMembersUnder(resourceType, property).length === 0) return false;
  if (Object.hasOwn(removedObjectEntries(resourceType), property)) return false;
  return !WRITE_ONLY_PATHS_SNAPSHOT.get(resourceType)?.some((path) => path[0] === property);
}

export function readOnlyRemovalNeedsProof(
  resourceType: string,
  property: string,
  recorded: unknown
): boolean {
  if (!readOnlyRemovalMayNeedProof(resourceType, property)) return false;
  return writablePart(resourceType, property, recorded) !== undefined;
}

export function provenReadOnlyRemovalRefusal(
  resourceType: string,
  property: string,
  record: Pick<ResourceState, 'observedProperties' | 'properties'>
): CcRemovalMeasurement | undefined {
  return readOnlyRemovalRefusalOn(
    resourceType,
    property,
    record.properties?.[property],
    record.observedProperties
  );
}

/** AWS's read-back passed here must never be written into a record's `observedProperties`. */
export function readOnlyRemovalRefusalOn(
  resourceType: string,
  property: string,
  recorded: unknown,
  observed: Record<string, unknown> | undefined
): CcRemovalMeasurement | undefined {
  if (!readOnlyRemovalNeedsProof(resourceType, property, recorded)) return undefined;
  if (observed === undefined || !Object.hasOwn(observed, property)) return undefined;
  const member = readOnlyMembersUnder(resourceType, property).find((path) => {
    const value = valueAt(observed[property], path);
    return value !== undefined && value !== null;
  });
  if (member === undefined) return undefined;
  const memberName = [property, ...member].join('.');
  return {
    verdict: 'refuse-cc-cannot',
    measuredOn: '2026-12-21',
    evidence: '#8797',
    onlyViaCloudControl: true,
    cause:
      `Cloud Control would also remove the read-only ${memberName} AWS holds, which it refuses, ` +
      `and cdkd has not measured what CloudFormation does with this removal`,
    nextStep:
      `keep ${property} in the template, or report the removal at ` +
      `https://github.com/go-to-k/cdkd/issues so it can be measured`,
  };
}

/** What AWS shows for a removed property that has a default its schema does not name. */
const REMOVED_VALUES: ReadonlyMap<string, Readonly<Record<string, string>>> = new Map([
  ['AWS::Assurance::Environment', { EnvironmentScope: 'SINGLE_ACCOUNT' }],
  ['AWS::Cognito::UserPool', { MfaConfiguration: 'OFF' }],
  ...NAT_GATEWAY_ATTACHMENT_TYPES.map((type): [string, Record<string, string>] => [
    type,
    { NatGatewaySupport: 'DISABLED' },
  ]),
]);

/** A read may omit an empty member, so empty members count as absent on both sides. */
export function showsMeasuredRemovedShape(
  resourceType: string,
  name: string,
  live: unknown
): boolean {
  const values = REMOVED_VALUES.get(resourceType);
  if (values !== undefined && Object.hasOwn(values, name)) return live === values[name];
  const entries = removedObjectEntries(resourceType);
  if (!Object.hasOwn(entries, name) || !isPlainObject(live)) return false;
  return isDeepStrictEqual(
    withoutEmptyMembers(writablePart(resourceType, name, live) ?? {}),
    withoutEmptyMembers(entries[name])
  );
}

function withoutEmptyMembers(value: unknown): unknown {
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(value)) {
    const kept = withoutEmptyMembers(member);
    const empty =
      kept === null ||
      kept === undefined ||
      (Array.isArray(kept) && kept.length === 0) ||
      (isPlainObject(kept) && Object.keys(kept).length === 0);
    if (!empty) out[key] = kept;
  }
  return out;
}

export function uncheckedReadOnlyRemoval(property: string): CcRemovalMeasurement {
  return {
    verdict: 'refuse-cc-cannot',
    measuredOn: '2026-12-21',
    evidence: '#8797',
    onlyViaCloudControl: true,
    cause:
      `${property} may hold read-only members, whose removal Cloud Control refuses, and cdkd ` +
      `does not read a secret value back to check`,
    nextStep: `keep ${property} in the template`,
  };
}
