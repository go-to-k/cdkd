/**
 * A record can hold pre-modify RDS attributes. The heal serves AWS's read, never the property: AWS
 * may legitimately differ from it.
 */
import { createHash } from 'node:crypto';
import type { ResourceState } from '../../types/state.js';

interface StaleShapeCheck {
  readonly holds: (
    properties: Readonly<Record<string, unknown>>,
    attributes: Readonly<Record<string, unknown>>
  ) => boolean;
  readonly attributes: readonly string[];
  /**
   * Set only if a completed read omitting the attribute proves it stale; elsewhere absence proves
   * nothing (an instance mid-rename reports no endpoint).
   */
  readonly absenceIsStale?: true;
}

interface StaleShapeType {
  /** Must list every key the checks read: these are the fingerprint's inputs. */
  readonly propertyInputs: readonly string[];
  readonly attributeInputs: readonly string[];
  readonly checks: readonly StaleShapeCheck[];
}

function scalarText(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value !== '') return value;
  return undefined;
}

function isOffOrAbsent(value: unknown): boolean {
  return value === undefined || value === false || value === 'false';
}

/**
 * An Aurora member's port and Multi-AZ are the cluster's, so they legitimately differ from the
 * instance's properties.
 */
function isClusterMember(properties: Readonly<Record<string, unknown>>): boolean {
  return scalarText(properties['DBClusterIdentifier']) !== undefined;
}

function differs(property: unknown, attribute: unknown, caseInsensitive = false): boolean {
  const want = scalarText(property);
  const have = scalarText(attribute);
  if (want === undefined || have === undefined) return false;
  return caseInsensitive ? want.toLowerCase() !== have.toLowerCase() : want !== have;
}

const STALE_SHAPE_TYPES: Readonly<Record<string, StaleShapeType>> = {
  'AWS::RDS::DBInstance': {
    propertyInputs: ['Port', 'CACertificateIdentifier', 'MultiAZ', 'DBClusterIdentifier'],
    attributeInputs: [
      'Endpoint.Port',
      'CertificateDetails.CAIdentifier',
      'SecondaryAvailabilityZone',
    ],
    checks: [
      {
        holds: (p, a) => !isClusterMember(p) && differs(p['Port'], a['Endpoint.Port']),
        attributes: ['Endpoint.Port', 'Endpoint', 'ListenerEndpoint.Port', 'ListenerEndpoint'],
      },
      {
        // RDS reports the identifier in lower case.
        holds: (p, a) =>
          differs(p['CACertificateIdentifier'], a['CertificateDetails.CAIdentifier'], true),
        attributes: [
          'CertificateDetails.CAIdentifier',
          'CertificateDetails.ValidTill',
          'CertificateDetails',
        ],
      },
      {
        holds: (p, a) =>
          !isClusterMember(p) &&
          isOffOrAbsent(p['MultiAZ']) &&
          scalarText(a['SecondaryAvailabilityZone']) !== undefined,
        attributes: ['SecondaryAvailabilityZone'],
        absenceIsStale: true,
      },
    ],
  },
};

/** `SECRET_MASK` is spelled here to avoid a redaction import cycle. */
const MASK = '***';
/**
 * Never compare `{{resolve:...}}`: two spellings of one secret would read as stale and expose the
 * healed plaintext.
 */
const DYNAMIC_REFERENCE = '{{resolve:';

function bagOf(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function inputsOf(
  shape: StaleShapeType,
  properties: Readonly<Record<string, unknown>>,
  attributes: Readonly<Record<string, unknown>>
): unknown[] | undefined {
  const values = [
    ...shape.propertyInputs.map((key) =>
      Object.hasOwn(properties, key) ? properties[key] : undefined
    ),
    ...shape.attributeInputs.map((key) =>
      Object.hasOwn(attributes, key) ? attributes[key] : undefined
    ),
  ];
  const usable = values.every(
    (value) =>
      value === undefined ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value)) ||
      (typeof value === 'string' && !value.includes(MASK) && !value.includes(DYNAMIC_REFERENCE))
  );
  return usable ? values : undefined;
}

export function staleShapeAttributeNames(record: ResourceState): ReadonlySet<string> {
  return namesOf(record, () => true);
}

function namesOf(record: ResourceState, keep: (check: StaleShapeCheck) => boolean): Set<string> {
  const resourceType = record.resourceType as unknown;
  if (typeof resourceType !== 'string' || !Object.hasOwn(STALE_SHAPE_TYPES, resourceType)) {
    return new Set();
  }
  const shape = STALE_SHAPE_TYPES[resourceType]!;
  const properties = bagOf(record.properties);
  const attributes = bagOf(record.attributes);
  if (inputsOf(shape, properties, attributes) === undefined) return new Set();
  const names = new Set<string>();
  for (const check of shape.checks) {
    if (keep(check) && check.holds(properties, attributes)) {
      for (const name of check.attributes) names.add(name);
    }
  }
  return names;
}

export function staleShapeInputs(record: ResourceState): unknown[] | undefined {
  const resourceType = record.resourceType as unknown;
  if (typeof resourceType !== 'string' || !Object.hasOwn(STALE_SHAPE_TYPES, resourceType)) {
    return undefined;
  }
  return inputsOf(
    STALE_SHAPE_TYPES[resourceType]!,
    bagOf(record.properties),
    bagOf(record.attributes)
  );
}

/** Hash only non-secret scalars: the stamp is persisted. */
export function staleShapeFingerprint(record: ResourceState): string | undefined {
  const inputs = staleShapeInputs(record);
  if (inputs === undefined) return undefined;
  return createHash('sha256')
    .update(JSON.stringify([record.resourceType, inputs.map((v) => (v === undefined ? null : v))]))
    .digest('hex');
}

export function withoutLapsedStaleShapeStamp<T extends ResourceState>(record: T): T {
  if (record.attributesReadAfterApply === undefined || isStaleShapeStamped(record)) return record;
  const { attributesReadAfterApply: _lapsed, ...rest } = record;
  return rest as T;
}

export function isStaleShapeStamped(record: ResourceState): boolean {
  const stamp = record.attributesReadAfterApply as unknown;
  return typeof stamp === 'string' && stamp === staleShapeFingerprint(record);
}

export function needsStaleShapeRead(record: ResourceState, attributeName: string): boolean {
  return staleShapeAttributeNames(record).has(attributeName) && !isStaleShapeStamped(record);
}

export function staleShapeReplaceableKeys(record: ResourceState): ReadonlySet<string> {
  if (isStaleShapeStamped(record)) return new Set();
  const attributes = bagOf(record.attributes);
  return new Set(
    [...staleShapeAttributeNames(record)].filter((key) => Object.hasOwn(attributes, key))
  );
}

export function staleShapeAbsenceIsStale(record: ResourceState, attributeName: string): boolean {
  return (
    !isStaleShapeStamped(record) &&
    namesOf(record, (check) => check.absenceIsStale === true).has(attributeName)
  );
}
