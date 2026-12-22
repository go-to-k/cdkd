import { isDeepStrictEqual } from 'node:util';
import { markNotGone } from '../../not-gone.js';
import { dynamicReferenceTokens, SECRET_MASK } from '../../../deployment/secret-redaction.js';

/** Default SOA TTL is per kind: public 60, private 15. */
export const PUBLIC_DNS_NAMESPACE_DEFAULT_SOA_TTL = 60;
export const PRIVATE_DNS_NAMESPACE_DEFAULT_SOA_TTL = 15;

export const CREATE_SERVICE_NAMESPACE_LAG_MAX_RETRIES = 9;
export const CREATE_SERVICE_NAMESPACE_LAG_INITIAL_DELAY_MS = 500;
export const CREATE_SERVICE_NAMESPACE_LAG_MAX_DELAY_MS = 4_000;
export const CREATE_SERVICE_NAMESPACE_LAG_BACKOFF_SECONDS =
  Array.from({ length: CREATE_SERVICE_NAMESPACE_LAG_MAX_RETRIES }, (_, i) =>
    Math.min(
      CREATE_SERVICE_NAMESPACE_LAG_INITIAL_DELAY_MS * 2 ** i,
      CREATE_SERVICE_NAMESPACE_LAG_MAX_DELAY_MS
    )
  ).reduce((a, b) => a + b, 0) / 1000;

export const NAMESPACE_TYPES = [
  'AWS::ServiceDiscovery::PrivateDnsNamespace',
  'AWS::ServiceDiscovery::HttpNamespace',
  'AWS::ServiceDiscovery::PublicDnsNamespace',
] as const;

export const NAMESPACE_KIND_BY_TYPE: ReadonlyMap<string, string> = new Map([
  ['AWS::ServiceDiscovery::PrivateDnsNamespace', 'DNS_PRIVATE'],
  ['AWS::ServiceDiscovery::PublicDnsNamespace', 'DNS_PUBLIC'],
  ['AWS::ServiceDiscovery::HttpNamespace', 'HTTP'],
]);

/** A redacted leaf ({{resolve:}} or ***) cannot be compared, so it counts as changed. */
export function sameAsRecorded(desired: unknown, recorded: unknown): boolean {
  if (typeof recorded === 'string' && isRecordedStandIn(recorded)) return false;
  if (Array.isArray(desired) && Array.isArray(recorded)) {
    return (
      desired.length === recorded.length &&
      desired.every((item, i) => sameAsRecorded(item, recorded[i]))
    );
  }
  if (
    desired !== null &&
    recorded !== null &&
    typeof desired === 'object' &&
    typeof recorded === 'object' &&
    !Array.isArray(desired) &&
    !Array.isArray(recorded)
  ) {
    const d = desired as Record<string, unknown>;
    const r = recorded as Record<string, unknown>;
    const keys = new Set([...Object.keys(d), ...Object.keys(r)]);
    return [...keys].every(
      (key) => Object.hasOwn(d, key) === Object.hasOwn(r, key) && sameAsRecorded(d[key], r[key])
    );
  }
  return isDeepStrictEqual(desired, recorded);
}

/**
 * UpdateService's DnsConfigChange carries only DnsRecords; CloudFormation also ignores
 * NamespaceId/RoutingPolicy changes, so warn.
 */
export function unappliedDnsConfigMembers(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  changedProperties: ReadonlySet<string> | undefined
): string[] {
  if (changedProperties !== undefined && !changedProperties.has('DnsConfig')) return [];
  const desired = properties['DnsConfig'];
  const previous = previousProperties['DnsConfig'];
  if (!isPlainObject(desired) || !isPlainObject(previous)) return [];
  return ['NamespaceId', 'RoutingPolicy'].filter(
    (member) => !sameAsRecorded(desired[member], previous[member])
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRecordedStandIn(value: string): boolean {
  return dynamicReferenceTokens(value).length > 0 || value.includes(SECRET_MASK);
}

export const NAMESPACE_ID_PATTERN = /^ns-[a-z0-9]{16}$/;
export const SERVICE_ID_PATTERN = /^srv-[a-z0-9]{16}$/;

/**
 * Delete classifiers read `NotFound` in a message as already deleted; a wrap naming a NotFound
 * class for another object must be marked not gone.
 */
export function markNotGoneOnNotFoundClass<E extends Error>(error: unknown, wrapped: E): E {
  return error instanceof Error && error.name.includes('NotFound') ? markNotGone(wrapped) : wrapped;
}
