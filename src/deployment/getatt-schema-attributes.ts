import { TOP_LEVEL_PROPERTIES } from '../provisioning/top-level-required.generated.js';
import { WRITABLE_GETATT_ATTRIBUTES } from '../provisioning/getatt-attributes.generated.js';
import { dynamicReferenceTokens, SECRET_MASK } from './secret-redaction.js';
import { getSnapshotTopLevelWriteOnlyProperties } from '../provisioning/write-only-properties.js';

/**
 * CloudFormation validates GetAtt names against the type's schema, not the resource spec's
 * attribute list.
 */

/**
 * Must match what getatt-schema-attributes-8706.test.ts recomputes. Unverified against CFn, so
 * these only warn, except DocDB DBCluster.Id, refused elsewhere.
 */
export const SPEC_ATTRIBUTES_OUTSIDE_SCHEMA: ReadonlySet<string> = new Set([
  'AWS::CloudWatch::AnomalyDetector.Id',
  'AWS::DataPipeline::Pipeline.Id',
  'AWS::DirectoryService::SimpleAD.Id',
  'AWS::DocDB::DBCluster.Id',
  'AWS::EC2::TransitGatewayMulticastGroupMember.SourceType',
  'AWS::EC2::TransitGatewayMulticastGroupSource.MemberType',
  'AWS::IoTWireless::ServiceProfile.LoRaWANResponse',
  'AWS::LakeFormation::DataLakeSettings.Id',
  'AWS::Location::Map.DataSource',
  'AWS::Macie::FindingsFilter.FindingsFilterListItems',
  'AWS::Redshift::Cluster.Id',
  'AWS::SES::ReceiptRule.Id',
  'AWS::ServiceCatalogAppRegistry::AttributeGroupAssociation.Id',
  'AWS::ServiceCatalogAppRegistry::ResourceAssociation.Id',
]);

const FREE_FORM_ATTRIBUTE_TYPES: ReadonlySet<string> = new Set([
  'AWS::CloudFormation::CustomResource',
]);

const headOf = (attributeName: string): string => attributeName.split('.')[0] ?? attributeName;

export function isAttributeOutsideSchema(resourceType: string, attributeName: string): boolean {
  if (FREE_FORM_ATTRIBUTE_TYPES.has(resourceType)) return false;
  const properties = TOP_LEVEL_PROPERTIES.get(resourceType);
  if (properties === undefined) return false;
  const head = headOf(attributeName);
  if (properties.includes(head)) return false;
  return !SPEC_ATTRIBUTES_OUTSIDE_SCHEMA.has(`${resourceType}.${attributeName}`);
}

export function isUnlistedWritableAttribute(
  resourceType: string,
  topAttribute: string,
  readOnly: ReadonlySet<string>
): boolean {
  const properties = TOP_LEVEL_PROPERTIES.get(resourceType);
  if (properties === undefined || !properties.includes(topAttribute)) return false;
  if (readOnly.has(topAttribute)) return false;
  return !(
    Object.hasOwn(WRITABLE_GETATT_ATTRIBUTES, resourceType) &&
    WRITABLE_GETATT_ATTRIBUTES[resourceType]!.includes(topAttribute)
  );
}

export function holdsStandIn(value: unknown): boolean {
  if (value === SECRET_MASK) return true;
  if (typeof value === 'string') return dynamicReferenceTokens(value).length > 0;
  if (Array.isArray(value)) return value.some(holdsStandIn);
  if (typeof value === 'object' && value !== null) return Object.values(value).some(holdsStandIn);
  return false;
}

export function ownPath(bag: unknown, path: readonly string[]): { value: unknown } | undefined {
  let cursor = bag;
  for (const part of path) {
    if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) return undefined;
    if (!Object.hasOwn(cursor, part)) return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor === undefined || cursor === null ? undefined : { value: cursor };
}

/** Write-only properties are excluded: CFn omits them, and a literal one would be left unmasked. */
export function isWritablePropertyAttribute(
  resourceType: string,
  attributeName: string,
  readOnly: ReadonlySet<string>
): boolean {
  const head = attributeName.split('.')[0]!;
  const properties = TOP_LEVEL_PROPERTIES.get(resourceType);
  if (properties === undefined || !properties.includes(head) || readOnly.has(head)) return false;
  return getSnapshotTopLevelWriteOnlyProperties(resourceType)?.has(head) === false;
}

export function recordedWritableValue(
  resourceType: string,
  attributeName: string,
  readOnly: ReadonlySet<string>,
  record: { properties?: unknown; observedProperties?: unknown } | undefined
): { value: unknown } | 'absent' | undefined {
  if (record === undefined || !isWritablePropertyAttribute(resourceType, attributeName, readOnly)) {
    return undefined;
  }
  const path = attributeName.split('.');
  const bags = [record.properties, record.observedProperties];
  for (const [index, bag] of bags.entries()) {
    const found = ownPath(bag, path);
    if (found === undefined) continue;
    if (holdsStandIn(found.value)) return undefined;
    // A declared object may be partial; only a read-back or live read answers it whole.
    if (index === 0 && typeof found.value === 'object') continue;
    return found;
  }
  // A masked object on the path is not absence: a live read would serve the plaintext it stands
  // for.
  for (const bag of [record.properties, record.observedProperties]) {
    for (let depth = 1; depth < path.length; depth++) {
      const prefix = ownPath(bag, path.slice(0, depth));
      if (
        prefix !== undefined &&
        (typeof prefix.value !== 'object' || holdsStandIn(prefix.value))
      ) {
        return undefined;
      }
    }
  }
  return 'absent';
}
