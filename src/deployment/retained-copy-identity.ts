import type { RetainedCopyIdentity, RetainedResource } from '../state/s3-state-backend/shared.js';
import { INGRESS_SOURCE_KEYS } from '../provisioning/sg-rule-identity.js';
import { isUsableIdentityValue } from './recorded-identity-attributes.js';
import { probeFoundSameId } from './replacement-name-holder.js';
import { parseLambdaFunctionAddress } from '../utils/lambda-function-name.js';

/**
 * Per type whose equal ids can name two resources, every property `equalIdNamesDifferentResources`
 * reads (`retained-copy-identity-class-9594.test.ts` proves the projection loses none), plus a Glue
 * catalog, which an SDK id leaves out.
 */
export const COPY_IDENTITY_PATHS: Readonly<Record<string, ReadonlyArray<readonly string[]>>> = {
  'AWS::Glue::Connection': [['CatalogId'], ['ConnectionInput', 'Name']],
  'AWS::Glue::Database': [['CatalogId']],
  'AWS::Glue::Table': [['CatalogId'], ['DatabaseName']],
  'AWS::Lambda::Permission': [['FunctionName']],
  'AWS::EC2::SecurityGroupIngress': [...INGRESS_SOURCE_KEYS, 'SourceSecurityGroupName'].map((k) => [
    k,
  ]),
  'AWS::ApiGateway::Stage': [['RestApiId']],
  'AWS::ApiGatewayV2::Stage': [['ApiId']],
  'AWS::Scheduler::Schedule': [['GroupName']],
};

/** Groups of which a bag must hold one member: without its parent a copy proves nothing. */
const REQUIRED_PARENTS: Readonly<Record<string, ReadonlyArray<readonly string[]>>> = {
  'AWS::Glue::Connection': [['CatalogId'], ['ConnectionInput.Name']],
  'AWS::Glue::Table': [['DatabaseName']],
  'AWS::Lambda::Permission': [['FunctionName']],
  'AWS::EC2::SecurityGroupIngress': [[...INGRESS_SOURCE_KEYS, 'SourceSecurityGroupName']],
  'AWS::ApiGateway::Stage': [['RestApiId']],
  'AWS::ApiGatewayV2::Stage': [['ApiId']],
};

/** Spellings the comparator reads as one parent, folded so equal parents store equal values. */
const CANONICAL_PARENT: Readonly<Record<string, (value: string) => string>> = {
  'AWS::Lambda::Permission': (v) => parseLambdaFunctionAddress(v)?.name ?? v,
};
const ABSENT_PARENT: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'AWS::Scheduler::Schedule': { GroupName: 'default' },
};

/** One id names a different resource per provisioning route. */
const ROUTE_SPELLED_TYPES: ReadonlySet<string> = new Set([
  'AWS::Glue::Connection',
  'AWS::Glue::Table',
]);

/**
 * Only the parent identity, never the bag: a value that is masked or secret-derived (or not a
 * string) gives no identity, so nothing secret reaches `retained.json`.
 */
export function copyIdentity(
  resourceType: string,
  properties: unknown,
  provisionedBy: unknown
): RetainedCopyIdentity | undefined {
  const paths = COPY_IDENTITY_PATHS[resourceType];
  if (paths === undefined || !isBag(properties)) return undefined;
  const out: Record<string, unknown> = {};
  for (const path of paths) {
    let value: unknown = properties;
    for (const key of path) {
      if (value === undefined) break;
      if (!isBag(value)) return undefined;
      value = value[key];
    }
    value ??= ABSENT_PARENT[resourceType]?.[path.join('.')];
    if (value === undefined) continue;
    if (!isUsableIdentityValue(value)) return undefined;
    value = CANONICAL_PARENT[resourceType]?.(value) ?? value;
    let at = out;
    for (const key of path.slice(0, -1)) at = (at[key] ??= {}) as Record<string, unknown>;
    at[path[path.length - 1]!] = value;
  }
  const present = (path: string): boolean =>
    path.split('.').reduce<unknown>((at, key) => (isBag(at) ? at[key] : undefined), out) !==
    undefined;
  if (REQUIRED_PARENTS[resourceType]?.some((group) => !group.some(present))) return undefined;
  const layer = provisionedBy === 'cc-api' ? 'cc-api' : 'sdk';
  return {
    properties: out,
    ...(ROUTE_SPELLED_TYPES.has(resourceType) && { provisionedBy: layer }),
  };
}

/** The `retained.json` entry of one kept copy. */
export function retainedRow(
  logicalId: string,
  copy: { resourceType: string; physicalId: string; properties?: unknown; provisionedBy?: unknown },
  keptAt?: number
): RetainedResource {
  const identity = copyIdentity(copy.resourceType, copy.properties, copy.provisionedBy);
  return {
    logicalId,
    resourceType: copy.resourceType,
    physicalId: copy.physicalId,
    ...(keptAt !== undefined && { keptAt }),
    ...(identity !== undefined && { identity }),
  };
}

/**
 * The entry of a kept copy read from its state record. A record never masked by a v11+ deploy save
 * (no `noEchoLeaves`) may hold a NoEcho value in plaintext, so its entry carries no identity.
 */
export function keptRecordRow(
  logicalId: string,
  record: {
    resourceType: string;
    physicalId: string;
    properties?: unknown;
    provisionedBy?: unknown;
    noEchoLeaves?: unknown;
  }
): RetainedResource {
  return retainedRow(
    logicalId,
    Array.isArray(record.noEchoLeaves) ? record : { ...record, properties: undefined }
  );
}

export type CopyRef = Pick<RetainedResource, 'resourceType' | 'physicalId' | 'identity'>;

/**
 * Whether two entries are proven to name one copy: one type, ids `probeFoundSameId` equates and,
 * for an equal-id type, identical identities. Unproven is false, so no writer replaces or drops an
 * entry of a copy it cannot tell apart.
 */
export function sameRetainedCopy(a: CopyRef, b: CopyRef): boolean {
  if (a.resourceType !== b.resourceType) return false;
  if (!probeFoundSameId(a.resourceType, a.physicalId, b.physicalId)) return false;
  if (COPY_IDENTITY_PATHS[a.resourceType] === undefined) return true;
  if (a.identity === undefined || b.identity === undefined) return false;
  return canonical(a.identity) === canonical(b.identity);
}

function isBag(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonical(value: unknown): string {
  if (!isBag(value)) return JSON.stringify(value) ?? 'undefined';
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}
