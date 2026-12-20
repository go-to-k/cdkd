import { TOP_LEVEL_PROPERTIES } from '../provisioning/top-level-required.generated.js';
import { WRITABLE_GETATT_ATTRIBUTES } from '../provisioning/getatt-attributes.generated.js';
import { dynamicReferenceTokens, SECRET_MASK } from './secret-redaction.js';
import { getSnapshotTopLevelWriteOnlyProperties } from '../provisioning/write-only-properties.js';

/**
 * go-to-k/cdkd#8706: which `Fn::GetAtt` names a registry type's schema can
 * answer, from the committed schema bundle (`TOP_LEVEL_PROPERTIES`, every
 * registry type's top-level properties, read-only ones included).
 *
 * CloudFormation validates the name against the type's SCHEMA, not the
 * resource specification's attribute list (us-east-1, 2026-12-20, executed
 * stacks): `[Instance, PrimaryNetworkInterfaceId]` failed the reader with
 * `Requested attribute PrimaryNetworkInterfaceId does not exist in schema for
 * AWS::EC2::Instance`, while `ImageId` and `SubnetId` (writable properties
 * the specification does not list as attributes) resolved to the declared
 * AMI and subnet ids. A name outside the schema reached cdkd's physical-id
 * fallback and resolved to the instance id with a green deploy.
 */

/**
 * The resource specification's attributes whose top-level name the committed
 * schema does not declare (`getatt-schema-attributes-8706.test.ts` recomputes
 * this set from `@aws-cdk/aws-service-spec` and fails on any difference). Kept
 * out of {@link isAttributeOutsideSchema}: none has been executed against
 * CloudFormation, and the specification lists them, so the warning stays.
 * `AWS::DocDB::DBCluster.Id` is refused anyway, by the measured rejected-name
 * list in `intrinsic-resolver/getatt-refusals.ts`.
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

/** A custom resource's attributes are whatever its handler returns in `Data`. */
const FREE_FORM_ATTRIBUTE_TYPES: ReadonlySet<string> = new Set([
  'AWS::CloudFormation::CustomResource',
]);

const headOf = (attributeName: string): string => attributeName.split('.')[0] ?? attributeName;

/**
 * Whether CloudFormation fails `Fn::GetAtt [<resourceType>, <attributeName>]`
 * because the type's schema declares no property of that (top-level) name. A
 * type the bundle does not carry (a `Custom::` type, a private or third-party
 * type, a transform's type) answers `false`: cdkd cannot tell.
 */
export function isAttributeOutsideSchema(resourceType: string, attributeName: string): boolean {
  if (FREE_FORM_ATTRIBUTE_TYPES.has(resourceType)) return false;
  const properties = TOP_LEVEL_PROPERTIES.get(resourceType);
  if (properties === undefined) return false;
  const head = headOf(attributeName);
  if (properties.includes(head)) return false;
  return !SPEC_ATTRIBUTES_OUTSIDE_SCHEMA.has(`${resourceType}.${attributeName}`);
}

/**
 * Whether `topAttribute` is a WRITABLE schema property the resource
 * specification does not list as an attribute (`AWS::EC2::Instance`
 * `ImageId`): CloudFormation answers the property's value, which an SDK
 * provider's record does not hold, and the physical id is not it. `readOnly`
 * is the type's read-only top-level set; a read-only name is the #6242 rule's.
 */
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

/** A value holding a redaction stand-in at any depth: never served as an attribute. */
export function holdsStandIn(value: unknown): boolean {
  if (value === SECRET_MASK) return true;
  if (typeof value === 'string') return dynamicReferenceTokens(value).length > 0;
  if (Array.isArray(value)) return value.some(holdsStandIn);
  if (typeof value === 'object' && value !== null) return Object.values(value).some(holdsStandIn);
  return false;
}

/** `bag` at `path`, own keys through plain objects only (template text names the path). */
export function ownPath(bag: unknown, path: readonly string[]): { value: unknown } | undefined {
  let cursor = bag;
  for (const part of path) {
    if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) return undefined;
    if (!Object.hasOwn(cursor, part)) return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor === undefined || cursor === null ? undefined : { value: cursor };
}

/**
 * Whether `Fn::GetAtt [<resourceType>, <attributeName>]` names a writable
 * schema property (or a member of one) that the property's value answers:
 * its head is a top-level property, neither read-only (the #6242 rule) nor
 * write-only (CloudFormation's read model omits those, and a literal one
 * would leave the record unmasked: `MasterUserPassword`, `LoginProfile`).
 */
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

/**
 * go-to-k/cdkd#8715, go-to-k/cdkd#8722: the value CloudFormation answers for
 * `Fn::GetAtt` of a WRITABLE schema property (or a member of one) of an
 * SDK-provisioned resource: the property's value. MEASURED (us-east-1,
 * 2026-12-20, executed stacks on `AWS::EC2::Instance`): declared `ImageId`,
 * `SubnetId` and `MetadataOptions.HttpTokens` resolved to the declared
 * values; undeclared `Tenancy` and `MetadataOptions.HttpEndpoint` to the
 * values AWS holds (`default`, `enabled`); the whole `MetadataOptions` object
 * was accepted where an object is expected.
 *
 * From the record: the declared (resolved) `properties` first (a scalar
 * only: a declared object may be partial), else the deploy-time read-back
 * `observedProperties`. The first bag holding the path
 * decides: a value holding a redaction stand-in (`***`, a `{{resolve:...}}`
 * token, at any depth) there is refused, never replaced by the other bag's.
 * `'absent'` when neither bag holds the path (a live read may answer it).
 */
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
    // A declared object may name only part of what CloudFormation's read model
    // returns; only a read (the read-back, else the live read) answers it whole.
    if (index === 0 && typeof found.value === 'object') continue;
    return found;
  }
  // A stand-in on the way (a masked head object) is no absence: the live read
  // would serve the plaintext it stands for.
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
