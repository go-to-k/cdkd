import { mentionsMask } from './secret-redaction/recorded-secrecy.js';
import { holdsSecretDerivedEntry } from '../provisioning/iam-policy-targets.js';
import { isoTimestampAttribute } from '../provisioning/attribute-timestamp.js';
import { sdkPhysicalIdIsMinted } from './physical-id-classes.js';

/**
 * Add a type only if its SDK provider records this at create, equal to its resourceIdentity token,
 * and import() returns it in that format or not at all.
 */
export const SURVIVOR_IDENTITY_ATTRIBUTES: Readonly<Record<string, string>> = {
  'AWS::IAM::Role': 'RoleId',
  'AWS::IAM::ManagedPolicy': 'PolicyId',
  'AWS::DynamoDB::Table': 'TableId',
  'AWS::DynamoDB::GlobalTable': 'TableId',
  'AWS::RDS::DBInstance': 'DbiResourceId',
  'AWS::RDS::DBCluster': 'DBClusterResourceId',
  'AWS::DocDB::DBCluster': 'ClusterResourceId',
  'AWS::Neptune::DBCluster': 'ClusterResourceId',
  'AWS::IAM::User': 'UserId',
  'AWS::IAM::Group': 'GroupId',
  'AWS::IAM::InstanceProfile': 'InstanceProfileId',
  'AWS::Logs::LogGroup': 'LogGroupIdentity',
  'AWS::StepFunctions::StateMachine': 'CreationDate',
  'AWS::ECR::Repository': 'CreatedAt',
};

/**
 * What a delete compares before it acts by name. The types added here have no `resourceIdentity`
 * token equal to the attribute, so a rollback cannot compare a survivor with it. A value must stay
 * the same over every update, or the user's own resource can no longer be deleted.
 */
export const DELETE_IDENTITY_ATTRIBUTES: Readonly<Record<string, string>> = {
  ...SURVIVOR_IDENTITY_ATTRIBUTES,
  'AWS::S3Tables::Table': 'TableARN',
  'AWS::S3Vectors::VectorBucket': 'CreationTime',
  'AWS::RDS::DBProxy': 'DBProxyArn',
  'AWS::RDS::DBProxyEndpoint': 'DBProxyEndpointArn',
  'AWS::GameLift::GameServerGroup': 'AutoScalingGroupArn',
  'AWS::Pipes::Pipe': 'CreationTime',
  'AWS::Lambda::MicrovmImage': 'CreatedAt',
  'AWS::Lambda::WebFunctionEndpoint': 'CreatedAt',
  'AWS::Scheduler::Schedule': 'cdkd:CreationDate',
  // Only Cloud Control handles these: a create records them from the read a delete compares with.
  'AWS::Athena::WorkGroup': 'CreationTime',
  'AWS::CloudFront::KeyValueStore': 'Id',
  'AWS::CustomerProfiles::Domain': 'CreatedAt',
  'AWS::CustomerProfiles::ObjectType': 'CreatedAt',
  'AWS::ElastiCache::ServerlessCache': 'CreateTime',
  'AWS::ElastiCache::ServerlessCacheSnapshot': 'CreateTime',
  'AWS::IoTTwinMaker::Entity': 'CreationDateTime',
  'AWS::IoTTwinMaker::Workspace': 'CreationDateTime',
  'AWS::KinesisAnalyticsV2::Snapshot': 'SnapshotCreationTimestamp',
  'AWS::Lightsail::DatabaseSnapshot': 'CreatedAt',
  'AWS::Lightsail::DiskSnapshot': 'CreatedAt',
  'AWS::Location::GeofenceCollection': 'CreateTime',
  'AWS::Location::Tracker': 'CreateTime',
  'AWS::MediaPackage::Asset': 'CreatedAt',
  'AWS::OpenSearchServerless::Index': 'Uuid',
  'AWS::RDS::ClusterSnapshot': 'SnapshotCreateTime',
  'AWS::RDS::DBShardGroup': 'DBShardGroupResourceId',
  'AWS::RDS::DBSnapshot': 'SnapshotCreateTime',
  'AWS::RUM::AppMonitor': 'Id',
  'AWS::Redshift::Snapshot': 'SnapshotCreateTime',
  'AWS::S3Vectors::Index': 'CreationTime',
  'AWS::SCN::Dataset': 'CreatedTime',
  'AWS::SageMaker::FeatureGroup': 'CreationTime',
  'AWS::SageMaker::ModelPackage': 'CreationTime',
  'AWS::SageMaker::ModelPackageGroup': 'CreationTime',
};

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;

/**
 * Times compare as instants: Cloud Control and an SDK provider print one time with a different
 * fraction or offset, and a record can move between the two routes.
 */
export function isSameIdentityValue(recorded: string, live: string): boolean {
  if (recorded === live) return true;
  if (!ISO_INSTANT.test(recorded) || !ISO_INSTANT.test(live)) return false;
  // `.000Z` can be a whole-second time printed with a fraction.
  const wholeSecond = [recorded, live].some((text) => !/\.\d*[1-9]/.test(text));
  const apart = Math.abs(Date.parse(recorded) - Date.parse(live));
  return wholeSecond ? apart < 1000 : apart <= 1;
}

/**
 * Check the prefix: a Cloud Control security group without VpcId can record its reusable group
 * name as the id.
 */
export const PHYSICAL_ID_IS_IDENTITY_TYPES: Readonly<Record<string, string>> = {
  'AWS::EC2::VPC': 'vpc-',
  'AWS::EC2::Subnet': 'subnet-',
  'AWS::EC2::SecurityGroup': 'sg-',
  'AWS::EC2::RouteTable': 'rtb-',
  'AWS::EC2::InternetGateway': 'igw-',
  'AWS::EC2::NatGateway': 'nat-',
  'AWS::EC2::NetworkInterface': 'eni-',
  'AWS::EC2::Instance': 'i-',
  'AWS::ElasticLoadBalancingV2::LoadBalancer': 'arn:',
  'AWS::ElasticLoadBalancingV2::TargetGroup': 'arn:',
  'AWS::ElasticLoadBalancingV2::Listener': 'arn:',
  'AWS::ElasticLoadBalancingV2::ListenerRule': 'arn:',
};

export function physicalIdIsIdentity(
  resourceType: string,
  physicalId: string,
  provisionedBy: 'sdk' | 'cc-api' | undefined
): boolean {
  const prefix = Object.hasOwn(PHYSICAL_ID_IS_IDENTITY_TYPES, resourceType)
    ? PHYSICAL_ID_IS_IDENTITY_TYPES[resourceType]
    : undefined;
  if (prefix !== undefined) return physicalId.startsWith(prefix);
  return provisionedBy === 'sdk' && sdkPhysicalIdIsMinted(resourceType, physicalId);
}

/** Drop the fraction: create and describe responses may differ in precision. */
export function identityTimestamp(value: Date | undefined | null): string | undefined {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return undefined;
  return isoTimestampAttribute(new Date(Math.floor(value.getTime() / 1000) * 1000));
}

export function isRecordedIdentityAttribute(resourceType: string, key: string): boolean {
  return (
    Object.hasOwn(DELETE_IDENTITY_ATTRIBUTES, resourceType) &&
    DELETE_IDENTITY_ATTRIBUTES[resourceType] === key
  );
}

export function keepRecordedIdentity(
  resourceType: string,
  previous: Readonly<Record<string, unknown>> | undefined,
  next: Record<string, unknown>,
  onDiffering?: (attribute: string) => void
): Record<string, unknown> {
  if (!Object.hasOwn(DELETE_IDENTITY_ATTRIBUTES, resourceType)) return next;
  const key = DELETE_IDENTITY_ATTRIBUTES[resourceType]!;
  const held = previous !== undefined && Object.hasOwn(previous, key) ? previous[key] : undefined;
  const recorded = isUsableIdentityValue(held) ? held : undefined;
  if (recorded === undefined || next[key] === recorded) return next;
  const found = next[key];
  if (
    Object.hasOwn(next, key) &&
    found !== undefined &&
    !(typeof found === 'string' && isSameIdentityValue(recorded, found))
  ) {
    onDiffering?.(key);
  }
  return { ...next, [key]: recorded };
}

export function attributesAfterUpdate(
  resourceType: string,
  previous: Record<string, unknown> | undefined,
  result: { attributes?: Record<string, unknown> | undefined; wasReplaced?: boolean | undefined },
  onDiffering?: (attribute: string) => void
): Record<string, unknown> | undefined {
  if (result.wasReplaced) return result.attributes;
  const next = result.attributes ?? previous;
  return next === undefined
    ? undefined
    : keepRecordedIdentity(resourceType, previous, next, onDiffering);
}

export function withoutDeadIdentity(
  resourceType: string,
  attributes: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (attributes === undefined || !Object.hasOwn(DELETE_IDENTITY_ATTRIBUTES, resourceType)) {
    return attributes;
  }
  const key = DELETE_IDENTITY_ATTRIBUTES[resourceType]!;
  if (!Object.hasOwn(attributes, key)) return attributes;
  const { [key]: _dead, ...rest } = attributes;
  return rest;
}

export function newCopyDeleteAttributes(
  resourceType: string,
  current: Record<string, unknown> | undefined,
  oldDeletedBeforeCreate: boolean | undefined,
  previous: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (oldDeletedBeforeCreate !== true || !Object.hasOwn(DELETE_IDENTITY_ATTRIBUTES, resourceType)) {
    return current;
  }
  const key = DELETE_IDENTITY_ATTRIBUTES[resourceType]!;
  return current?.[key] !== undefined && current[key] === previous?.[key]
    ? withoutDeadIdentity(resourceType, current)
    : current;
}

export function isUsableIdentityValue(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== '' &&
    !mentionsMask(value) &&
    !holdsSecretDerivedEntry(value)
  );
}

export function replaceDeadIdentity(
  resourceType: string,
  attributes: Record<string, unknown> | undefined,
  previous: Record<string, unknown> | undefined,
  madeIdentity: string | undefined
): Record<string, unknown> | undefined {
  const dropped = newCopyDeleteAttributes(resourceType, attributes, true, previous);
  if (dropped === attributes || madeIdentity === undefined || madeIdentity === '') return dropped;
  // The token a create journals equals the attribute only for these.
  if (!Object.hasOwn(SURVIVOR_IDENTITY_ATTRIBUTES, resourceType)) return dropped;
  return { ...dropped, [DELETE_IDENTITY_ATTRIBUTES[resourceType]!]: madeIdentity };
}
