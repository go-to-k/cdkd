import { isDeepStrictEqual } from 'node:util';
import { type PropertyCoverage, PROPERTY_COVERAGE_BY_TYPE } from './property-coverage.generated.js';
import { hasNoCloudControlHandlers } from './unsupported-types.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from './create-only-snapshot.generated.js';
import { sameRegion } from '../utils/aws-partition.js';
import { ambientRegion } from '../utils/stack-aws-scope.js';
import {
  findSdkUnmodelledNestedProperties,
  withoutSdkUnmodelledNestedMembers,
} from './sdk-unmodelled-nested-paths.js';
import {
  BOOLEAN_KEYS,
  DATA_LAKE_SETTINGS_TYPE,
  LIST_KEYS,
} from './providers/lakeformation-data-lake-settings/settings-merge.js';
import { isCfnIgnoredProperty } from './cfn-ignored-registry.js';

export { PROPERTY_COVERAGE_BY_TYPE };
export type { PropertyCoverage };

export function getPropertyCoverage(resourceType: string): PropertyCoverage | undefined {
  return PROPERTY_COVERAGE_BY_TYPE.get(resourceType);
}

/**
 * Snapshot-known keys only: the state and diff narrowings read this list and must stay
 * fixture-only.
 */
export function findSdkUnwiredProperties(
  resourceType: string,
  templateProperties: Record<string, unknown> | undefined
): Array<{ property: string; rationale: string }> {
  if (!templateProperties) return [];
  const coverage = getPropertyCoverage(resourceType);
  if (!coverage) return [];
  const drops: Array<{ property: string; rationale: string }> = [];
  for (const prop of Object.keys(templateProperties)) {
    if (coverage.handled.has(prop)) continue;
    const rationale = coverage.sdkUnwired.get(prop);
    if (rationale === undefined) continue;
    drops.push({ property: prop, rationale });
  }
  return drops.sort((a, b) => a.property.localeCompare(b.property));
}

export const UNRECOGNIZED_PROPERTY_RATIONALE = "not in cdkd's CFn schema snapshot";

/** The single routing predicate: every route decision and annotation must use it so none disagrees. */
export function findActionableSdkUnwired(
  resourceType: string,
  templateProperties: Record<string, unknown> | undefined,
  allowedKeys: ReadonlySet<string>,
  recordedProperties?: Record<string, unknown>,
  options?: UnresolvedValueOption
): Array<{ property: string; rationale: string }> {
  const valueRouted = findValueRoutedProperties(
    resourceType,
    templateProperties,
    recordedProperties
  );
  const drops = (
    valueRouted.length === 0
      ? findSdkUnwiredProperties(resourceType, templateProperties)
      : [...findSdkUnwiredProperties(resourceType, templateProperties), ...valueRouted].sort(
          (a, b) => a.property.localeCompare(b.property)
        )
  ).filter(({ property }) => !allowedKeys.has(`${resourceType}:${property}`));
  const unrecognized = findRoutableUnrecognizedProperties(
    resourceType,
    templateProperties,
    allowedKeys,
    recordedProperties,
    options
  );
  if (unrecognized.length === 0) return drops;
  return [
    ...drops,
    ...unrecognized.map((property) => ({ property, rationale: UNRECOGNIZED_PROPERTY_RATIONALE })),
  ].sort((a, b) => a.property.localeCompare(b.property));
}

export const AWS_CN_CROSS_REGION_REPLICA_RATIONALE =
  "an aws-cn cross-region read replica: RDS in China honours its PreSignedUrl, which the AWS SDK for JavaScript signs for the commercial amazonaws.com host rather than the amazonaws.com.cn one CloudFormation's handler signs for";

/**
 * RDS in aws-cn honours cross-region PreSignedUrl, but the JS SDK signs it for amazonaws.com, so
 * those replicas go via Cloud Control.
 */
export function findValueRoutedProperties(
  resourceType: string,
  templateProperties: Record<string, unknown> | undefined,
  recordedProperties?: Record<string, unknown>
): Array<{ property: string; rationale: string }> {
  const nested = findSdkUnmodelledNestedProperties(resourceType, templateProperties);
  if (resourceType === DATA_LAKE_SETTINGS_TYPE) {
    return replacesDataLakeSettings(templateProperties, recordedProperties)
      ? [...nested, { property: 'MutationType', rationale: DATA_LAKE_REPLACE_RATIONALE }]
      : nested;
  }
  const property = CROSS_REGION_REPLICA_SOURCE_KEYS[resourceType];
  if (property === undefined) return nested;
  const source = templateProperties?.[property];
  if (typeof source !== 'string' || !source.startsWith('arn:aws-cn:')) return nested;
  if (sameRegion(ambientRegion(), source.split(':')[3])) return nested;
  return [...nested, { property, rationale: AWS_CN_CROSS_REGION_REPLICA_RATIONALE }];
}

const DATA_LAKE_REPLACE_RATIONALE =
  "Cloud Control's handler writes REPLACE mode as CloudFormation does; cdkd's SDK provider writes APPEND";

/**
 * A recorded APPEND resource stays on the SDK provider, whose update refuses the mode change:
 * Cloud Control would replace settings that other stacks share.
 */
function replacesDataLakeSettings(
  properties: Record<string, unknown> | undefined,
  recorded: Record<string, unknown> | undefined
): boolean {
  if (properties?.['MutationType'] !== 'REPLACE') return false;
  if (recorded === undefined || recorded['MutationType'] === 'REPLACE') return true;
  // A record that only names other properties is of another type: the logical id changed its type.
  const own: ReadonlySet<string> = new Set([
    ...LIST_KEYS,
    ...BOOLEAN_KEYS,
    'Parameters',
    'MutationType',
  ]);
  const names = Object.keys(recorded);
  return names.length > 0 && !names.some((name) => own.has(name));
}

/** Why Cloud Control cannot write this bag of a type it otherwise takes. */
export function ccRefusesValueReason(
  resourceType: string,
  properties: Record<string, unknown> | undefined
): string | undefined {
  if (resourceType !== DATA_LAKE_SETTINGS_TYPE || properties?.['MutationType'] === 'REPLACE') {
    return undefined;
  }
  return 'Cloud Control only accepts it with MutationType REPLACE';
}

const CROSS_REGION_REPLICA_SOURCE_KEYS: Readonly<Record<string, string>> = {
  'AWS::RDS::DBInstance': 'SourceDBInstanceIdentifier',
  'AWS::RDS::DBCluster': 'ReplicationSourceIdentifier',
};

/**
 * Use 'changed' only for validators that refuse on a route-driving key; describing surfaces use
 * 'unchanged'.
 */
export interface UnresolvedValueOption {
  unresolvedAs?: 'unchanged' | 'changed';
}

// Read-only keys must not route: CloudFormation ignores them, so Cloud Control would fail a
// working deploy.
export function findRoutableUnrecognizedProperties(
  resourceType: string,
  templateProperties: Record<string, unknown> | undefined,
  allowedKeys: ReadonlySet<string>,
  recordedProperties?: Record<string, unknown>,
  options?: UnresolvedValueOption
): string[] {
  const coverage = getPropertyCoverage(resourceType);
  if (!templateProperties || !coverage) return [];
  if (coverage.ccRouteUnavailable || hasNoCloudControlHandlers(resourceType)) return [];
  if (ccRefusesValueReason(resourceType, templateProperties) !== undefined) return [];
  return findUnrecognizedProperties(resourceType, templateProperties).filter(
    (property) =>
      !coverage.readOnly.has(property) &&
      !allowedKeys.has(`${resourceType}:${property}`) &&
      !isCfnIgnoredProperty(resourceType, property) &&
      !(
        recordedProperties != null &&
        typeof recordedProperties === 'object' &&
        Object.hasOwn(recordedProperties, property) &&
        sameJsonValue(
          recordedProperties[property],
          templateProperties[property],
          options?.unresolvedAs ?? 'unchanged'
        )
      )
  );
}

/** Compare JSON forms: a null-prototype bag must not differ from parsed state. */
function sameJsonValue(
  recorded: unknown,
  desired: unknown,
  unresolvedAs: 'unchanged' | 'changed'
): boolean {
  const recordedJson = toJsonValue(recorded);
  // The record keeps secrets as `{{resolve:...}}`, never equal to the resolved value; treat as
  // unchanged to keep the existing route.
  if (JSON.stringify(recordedJson)?.includes('{{resolve:') === true) return true;
  const desiredJson = toJsonValue(desired);
  if (containsIntrinsic(desiredJson)) return unresolvedAs === 'unchanged';
  return isDeepStrictEqual(recordedJson, desiredJson);
}

export function containsIntrinsic(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsIntrinsic);
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(
    ([key, child]) => key === 'Ref' || key.startsWith('Fn::') || containsIntrinsic(child)
  );
}

function toJsonValue(value: unknown): unknown {
  return value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as unknown);
}

/**
 * Returns [] if any drop is not allowed: that one routes the whole resource to Cloud Control,
 * which writes every key.
 */
export function findAcceptedSdkUnwired(
  resourceType: string,
  templateProperties: Record<string, unknown> | undefined,
  allowedKeys: ReadonlySet<string>,
  recordedProperties?: Record<string, unknown>
): string[] {
  if (
    findRoutableUnrecognizedProperties(
      resourceType,
      templateProperties,
      allowedKeys,
      recordedProperties
    ).length > 0 ||
    findValueRoutedProperties(resourceType, templateProperties, recordedProperties).some(
      ({ property }) => !allowedKeys.has(`${resourceType}:${property}`)
    )
  ) {
    return [];
  }
  const drops = findSdkUnwiredProperties(resourceType, templateProperties);
  const accepted: string[] = [];
  for (const { property } of drops) {
    if (!allowedKeys.has(`${resourceType}:${property}`)) return [];
    accepted.push(property);
  }
  return accepted;
}

/** Returns the input itself when nothing applies; callers may compare by reference. */
export function withoutSdkUnwiredProperties(
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  const sent = withoutSdkUnmodelledNestedMembers(resourceType, properties);
  const removable = removableSdkUnwired(resourceType, sent);
  if (removable.length === 0) return sent;
  const written = { ...sent };
  for (const property of removable) delete written[property];
  return written;
}

/**
 * Must narrow in step with the record side, or the key diffs on every deploy (a replacement if
 * create-only).
 */
export function withoutAcceptedSdkUnwiredProperties(
  resourceType: string,
  properties: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  recordedProperties?: Record<string, unknown>
): Record<string, unknown> {
  const removable = excludeCreateOnly(
    resourceType,
    findAcceptedSdkUnwired(resourceType, properties, allowedKeys, recordedProperties)
  );
  // A member the flag does not cover routes the resource to Cloud Control, which sends them all.
  const sent =
    findActionableSdkUnwired(resourceType, properties, allowedKeys, recordedProperties).length === 0
      ? withoutSdkUnmodelledNestedMembers(resourceType, properties)
      : properties;
  if (removable.length === 0) return sent;
  const written = { ...sent };
  for (const property of removable) delete written[property];
  return written;
}

/**
 * Keep create-only drops: removing one makes it read as added, which replaces (deletes and
 * re-creates) the resource.
 */
function removableSdkUnwired(
  resourceType: string,
  properties: Record<string, unknown> | undefined
): string[] {
  return excludeCreateOnly(
    resourceType,
    findSdkUnwiredProperties(resourceType, properties).map(({ property }) => property)
  );
}

function excludeCreateOnly(resourceType: string, names: string[]): string[] {
  if (names.length === 0) return names;
  const createOnly = getPropertyCoverage(resourceType)?.createOnlyDrops;
  if (createOnly === undefined || createOnly.size === 0) return names;
  return names.filter((property) => !createOnly.has(property));
}

/**
 * Create-only drops not named in `acceptedCreateOnlyDrops` are presumed in AWS (e.g. imported
 * records).
 */
export function withoutUnwrittenSdkUnwiredProperties(
  resourceType: string,
  recordedProperties: Record<string, unknown>,
  desiredProperties: Record<string, unknown> | undefined,
  allowedKeys: ReadonlySet<string>,
  evidence: ReadonlySet<string>
): Record<string, unknown> {
  const createOnly = getPropertyCoverage(resourceType)?.createOnlyDrops;
  const removable = findSdkUnwiredProperties(resourceType, recordedProperties)
    .map(({ property }) => property)
    .filter((property) => createOnly?.has(property) !== true)
    .concat(
      evidenceNamedUnwritten(
        resourceType,
        recordedProperties,
        desiredProperties,
        allowedKeys,
        evidence
      ).filter(
        (property) =>
          desiredProperties === undefined ||
          !Object.hasOwn(desiredProperties, property) ||
          askedUnchanged(recordedProperties, desiredProperties, property)
      )
    );
  // Also heals a record an older cdkd wrote with the members kept.
  const sent = withoutSdkUnmodelledNestedMembers(resourceType, recordedProperties);
  if (removable.length === 0) return sent;
  const narrowed = { ...sent };
  for (const property of removable) delete narrowed[property];
  return narrowed;
}

export function findUnwrittenCreateOnlyDrops(
  resourceType: string,
  recordedProperties: Record<string, unknown>,
  desiredProperties: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  evidence: ReadonlySet<string>
): string[] {
  return evidenceNamedUnwritten(
    resourceType,
    recordedProperties,
    desiredProperties,
    allowedKeys,
    evidence
  ).filter(
    (property) =>
      Object.hasOwn(desiredProperties, property) &&
      askedUnchanged(recordedProperties, desiredProperties, property)
  );
}

function evidenceNamedUnwritten(
  resourceType: string,
  recordedProperties: Record<string, unknown>,
  desiredProperties: Record<string, unknown> | undefined,
  allowedKeys: ReadonlySet<string>,
  evidence: ReadonlySet<string>
): string[] {
  if (evidence.size === 0) return [];
  const createOnly = getPropertyCoverage(resourceType)?.createOnlyDrops ?? new Set<string>();
  const accepted = new Set(
    findAcceptedSdkUnwired(resourceType, desiredProperties, allowedKeys, recordedProperties)
  );
  const dropped = findSdkUnwiredProperties(resourceType, recordedProperties)
    .map(({ property }) => property)
    .filter(
      (property) => createOnly.has(property) && evidence.has(property) && !accepted.has(property)
    );
  return [
    ...dropped,
    ...findHandledUnwrittenCreateOnly(resourceType, recordedProperties, evidence),
  ].sort((a, b) => a.localeCompare(b));
}

function askedUnchanged(
  recordedProperties: Record<string, unknown>,
  desiredProperties: Record<string, unknown>,
  property: string
): boolean {
  return sameJsonValue(recordedProperties[property], desiredProperties[property], 'unchanged');
}

/**
 * Validated but never sent (the JS SDK derives the region from the source ARN), so not
 * "unwritten".
 */
export const HANDLED_NEVER_SENT_CREATE_ONLY: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['AWS::RDS::DBInstance', new Set(['SourceRegion'])],
  ['AWS::RDS::DBCluster', new Set(['SourceRegion'])],
]);

export function findHandledUnwrittenCreateOnly(
  resourceType: string,
  recordedProperties: Record<string, unknown>,
  evidence: ReadonlySet<string>
): string[] {
  if (evidence.size === 0) return [];
  const handled = getPropertyCoverage(resourceType)?.handled;
  if (handled === undefined) return [];
  const neverSent = HANDLED_NEVER_SENT_CREATE_ONLY.get(resourceType);
  const createOnlyRoots = new Set(
    (CREATE_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? [])
      .filter((path) => path.length === 1)
      .map((path) => path[0])
  );
  return [...evidence]
    .filter(
      (property) =>
        handled.has(property) &&
        neverSent?.has(property) !== true &&
        createOnlyRoots.has(property) &&
        Object.hasOwn(recordedProperties, property)
    )
    .sort((a, b) => a.localeCompare(b));
}

export function acceptedCreateOnlyDropsEvidence(
  recordedProperties: Record<string, unknown>,
  resourceType: string,
  provisionedBy: 'sdk' | 'cc-api' | undefined,
  carried?: ReadonlySet<string>
): string[] | undefined {
  if (provisionedBy !== 'sdk') return undefined;
  const createOnly = getPropertyCoverage(resourceType)?.createOnlyDrops ?? new Set<string>();
  const names = findSdkUnwiredProperties(resourceType, recordedProperties)
    .map(({ property }) => property)
    .filter(
      (property) => createOnly.has(property) && (carried === undefined || carried.has(property))
    );
  const handled =
    carried === undefined
      ? []
      : findHandledUnwrittenCreateOnly(resourceType, recordedProperties, carried);
  const all = [...names, ...handled].sort((a, b) => a.localeCompare(b));
  return all.length > 0 ? all : undefined;
}

export function unwrittenCreateOnlyReplacement(
  resourceType: string,
  recordedProperties: Record<string, unknown>,
  desiredProperties: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  evidence: ReadonlySet<string>,
  replacingPaths: readonly string[]
): string[] {
  if (replacingPaths.length === 0) return [];
  const unwritten = findUnwrittenCreateOnlyDrops(
    resourceType,
    recordedProperties,
    desiredProperties,
    allowedKeys,
    evidence
  );
  if (unwritten.length === 0) return [];
  return replacingPaths.every((path) => unwritten.includes(path)) ? unwritten : [];
}

export function unsupportedPropertyIssueUrl(resourceType: string, property: string): string {
  const title = encodeURIComponent(`Support property ${resourceType}.${property}`);
  return `https://github.com/go-to-k/cdkd/issues/new?title=${title}&labels=resource-support`;
}

export function findUnrecognizedProperties(
  resourceType: string,
  templateProperties: Record<string, unknown> | undefined
): string[] {
  if (!templateProperties) return [];
  const coverage = getPropertyCoverage(resourceType);
  if (!coverage) return [];
  const unrecognized: string[] = [];
  for (const prop of Object.keys(templateProperties)) {
    // Match intrinsic keys by presence: the resolver treats a mixed bag as the intrinsic too.
    if (prop === 'Ref' || prop.startsWith('Fn::')) continue;
    if (coverage.handled.has(prop)) continue;
    if (coverage.sdkUnwired.has(prop)) continue;
    unrecognized.push(prop);
  }
  return unrecognized.sort((a, b) => a.localeCompare(b));
}
