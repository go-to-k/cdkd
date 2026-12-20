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

/** A recorded scalar that stands in for a secret: never served as an attribute. */
function holdsStandIn(value: unknown): boolean {
  return (
    value === SECRET_MASK || (typeof value === 'string' && dynamicReferenceTokens(value).length > 0)
  );
}

/**
 * go-to-k/cdkd#8715: the value CloudFormation answers for `Fn::GetAtt` of a
 * WRITABLE schema property of an SDK-provisioned resource: the property's
 * value. MEASURED (us-east-1, 2026-12-20, executed stacks):
 * `[Instance, ImageId]` and `[Instance, SubnetId]` resolved to the declared
 * AMI and subnet ids, and an undeclared one to the value AWS holds.
 *
 * Read from the record, a top-level scalar only: the declared (resolved)
 * `properties` first, else the deploy-time read-back `observedProperties`
 * (what AWS held). A value holding
 * a redaction stand-in (`***`, a `{{resolve:...}}` token) is never served,
 * nor a read-only or non-schema name (other rules own those), nor a
 * write-only one (`MasterUserPassword`): CloudFormation's read model omits
 * those, and a literal one would leave the record unmasked.
 */
export function recordedWritableValue(
  resourceType: string,
  attributeName: string,
  readOnly: ReadonlySet<string>,
  record: { properties?: unknown; observedProperties?: unknown } | undefined
): { value: string | number | boolean } | undefined {
  // Measured on top-level scalars only: a dotted path (never a top-level
  // property name) or an object stays with the other rules.
  if (record === undefined) return undefined;
  const properties = TOP_LEVEL_PROPERTIES.get(resourceType);
  if (properties === undefined || !properties.includes(attributeName)) return undefined;
  if (readOnly.has(attributeName)) return undefined;
  if (getSnapshotTopLevelWriteOnlyProperties(resourceType)?.has(attributeName) !== false) {
    return undefined;
  }
  for (const bag of [record.properties, record.observedProperties]) {
    if (typeof bag !== 'object' || bag === null || !Object.hasOwn(bag, attributeName)) continue;
    const value = (bag as Record<string, unknown>)[attributeName];
    if (value === undefined || value === null) continue;
    // The first bag that holds the name decides: a stand-in there is never
    // replaced by the other bag's value.
    if (holdsStandIn(value)) return undefined;
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? { value }
      : undefined;
  }
  return undefined;
}
