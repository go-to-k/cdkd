import { carriesSecretMask } from '../../secret-redaction.js';
import { COMPOSITE_ID_SEPARATOR, segmentAfterAnchor } from '../../../provisioning/composite-id.js';
import { lastTopicPolicySegment } from '../../../provisioning/providers/sns-topic-policy/topic-arns.js';
import type { RefStateLookup } from '../ref-values.js';

/**
 * With no usable `TableARN`, fall back to the composite id, never the table name: a name passes
 * readers that reject the composite.
 */
export function s3TablesTableRefFromPhysicalId(
  physicalId: string,
  stateLookup?: RefStateLookup
): string {
  if (!physicalId.includes(COMPOSITE_ID_SEPARATOR) || !stateLookup) return physicalId;
  const tableArn = stateLookup(['TableARN']);
  if (tableArn === undefined) return physicalId;
  if (carriesSecretMask(tableArn)) return tableArn;
  return tableArn.startsWith('arn:') && !tableArn.includes(COMPOSITE_ID_SEPARATOR)
    ? tableArn
    : physicalId;
}

/** A masked value counts as recorded, so redaction handling still applies. */
export function lacksRecordedTableArn(resource: {
  resourceType: string;
  physicalId: string;
  properties?: Record<string, unknown>;
  attributes?: Record<string, unknown>;
}): boolean {
  if (resource.resourceType !== 'AWS::S3Tables::Table') return false;
  if (!resource.physicalId.includes(COMPOSITE_ID_SEPARATOR)) return false;
  const recorded = (bag: Record<string, unknown> | undefined): boolean => {
    if (bag === undefined || !Object.hasOwn(bag, 'TableARN')) return false;
    const value = bag['TableARN'];
    return (
      typeof value === 'string' &&
      (carriesSecretMask(value) ||
        (value.startsWith('arn:') && !value.includes(COMPOSITE_ID_SEPARATOR)))
    );
  };
  return !recorded(resource.properties) && !recorded(resource.attributes);
}

/** CFn `Ref` is `<tableBucketARN>|<namespace>`; Cloud Control ids are in the reverse order. */
export function s3TablesNamespaceRefFromPhysicalId(physicalId: string): string {
  const parts = physicalId.split(COMPOSITE_ID_SEPARATOR);
  if (parts.length !== 2) return physicalId;
  const [first, second] = parts as [string, string];
  if (!first.startsWith('arn:') && second.startsWith('arn:') && first !== '') {
    return `${second}${COMPOSITE_ID_SEPARATOR}${first}`;
  }
  return physicalId;
}

export function vpcGatewayAttachmentRefFromPhysicalId(physicalId: string): string {
  const parts = physicalId.split(COMPOSITE_ID_SEPARATOR);
  if (parts.length !== 2) return physicalId;
  const [gatewayId, vpcId] = parts as [string, string];
  if (!vpcId.startsWith('vpc-')) return physicalId;
  if (gatewayId.startsWith('igw-')) return `IGW${COMPOSITE_ID_SEPARATOR}${vpcId}`;
  if (gatewayId.startsWith('vgw-')) return `VGW${COMPOSITE_ID_SEPARATOR}${vpcId}`;
  return physicalId;
}

export function tgwRouteTablePropagationRefFromPhysicalId(physicalId: string): string {
  const parts = physicalId.split(COMPOSITE_ID_SEPARATOR);
  if (parts.length !== 2) return physicalId;
  const [routeTableId, attachmentId] = parts as [string, string];
  if (!routeTableId.startsWith('tgw-rtb-') || !attachmentId.startsWith('tgw-attach-')) {
    return physicalId;
  }
  return `${attachmentId}_${routeTableId}`;
}

/** Connection names may contain `|`; match the 12-digit catalog id so a bare name is not split. */
export function glueConnectionRefFromPhysicalId(physicalId: string): string {
  const match = /^\d{12}\|(.+)$/s.exec(physicalId);
  return match ? match[1]! : physicalId;
}

/** Both the action name and the group name may contain `|`. */
export function scheduledActionRefFromPhysicalId(
  physicalId: string,
  stateLookup?: RefStateLookup
): string {
  const firstPipe = physicalId.indexOf(COMPOSITE_ID_SEPARATOR);
  if (firstPipe < 0) return physicalId;
  if (physicalId.includes(COMPOSITE_ID_SEPARATOR, firstPipe + 1)) {
    const group = stateLookup?.(['AutoScalingGroupName']);
    if (group !== undefined && carriesSecretMask(group)) return group;
    const suffix = `${COMPOSITE_ID_SEPARATOR}${group ?? ''}`;
    if (suffix.length > 1 && physicalId.length > suffix.length && physicalId.endsWith(suffix)) {
      return physicalId.slice(0, physicalId.length - suffix.length);
    }
  }
  return physicalId.slice(0, firstPipe);
}

/** Policy names may contain `|`, so split at the LAST one. */
export function scalingPolicyRefFromPhysicalId(physicalId: string): string {
  const lastPipe = physicalId.lastIndexOf(COMPOSITE_ID_SEPARATOR);
  return lastPipe < 0 ? physicalId : physicalId.slice(0, lastPipe);
}

export function elasticBeanstalkChildRefFromPhysicalId(
  physicalId: string,
  stateLookup?: RefStateLookup
): string {
  const firstPipe = physicalId.indexOf(COMPOSITE_ID_SEPARATOR);
  if (firstPipe < 0) return physicalId;
  if (physicalId.includes(COMPOSITE_ID_SEPARATOR, firstPipe + 1)) {
    const application = stateLookup?.(['ApplicationName']);
    if (application !== undefined && carriesSecretMask(application)) return application;
    const anchored = segmentAfterAnchor(physicalId, application);
    if (anchored !== undefined) return anchored;
  }
  return physicalId.slice(firstPipe + 1);
}

export function anomalyDetectorRefFromPhysicalId(
  physicalId: string,
  stateLookup?: RefStateLookup
): string {
  return stateLookup?.(['AnomalyDetectorId']) ?? physicalId;
}

/**
 * CFn `Ref` is one topic ARN, fixed at create; the physical id joins all topics with `,` and can
 * change on update.
 */
export function snsTopicPolicyRefFromPhysicalId(
  physicalId: string,
  stateLookup?: RefStateLookup
): string {
  const recorded = stateLookup?.(['Id']);
  if (recorded !== undefined && recorded !== '' && !carriesSecretMask(recorded)) return recorded;
  return lastTopicPolicySegment(physicalId);
}

export const REF_FROM_PHYSICAL_ID_HELPERS: ReadonlyMap<
  string,
  (physicalId: string, stateLookup?: RefStateLookup) => string
> = new Map<string, (physicalId: string, stateLookup?: RefStateLookup) => string>([
  ['AWS::EC2::TransitGatewayRouteTablePropagation', tgwRouteTablePropagationRefFromPhysicalId],
  ['AWS::Glue::Connection', glueConnectionRefFromPhysicalId],
  ['AWS::AutoScaling::ScheduledAction', scheduledActionRefFromPhysicalId],
  ['AWS::ApplicationAutoScaling::ScalingPolicy', scalingPolicyRefFromPhysicalId],
  ['AWS::ElasticBeanstalk::ConfigurationTemplate', elasticBeanstalkChildRefFromPhysicalId],
  ['AWS::ElasticBeanstalk::ApplicationVersion', elasticBeanstalkChildRefFromPhysicalId],
  ['AWS::CloudWatch::AnomalyDetector', anomalyDetectorRefFromPhysicalId],
  ['AWS::SNS::TopicPolicy', snsTopicPolicyRefFromPhysicalId],
]);

export const REF_RETURNS_ARN_FROM_STATE = new Map<string, readonly string[]>([
  ['AWS::AppSync::ApiKey', ['Arn']],
  ['AWS::AppSync::DataSource', ['DataSourceArn']],
  ['AWS::AppSync::Resolver', ['ResolverArn']],
  ['AWS::AppSync::GraphQLApi', ['Arn']],
  ['AWS::S3Vectors::VectorBucket', ['VectorBucketArn']],
  ['AWS::Batch::JobDefinition', ['JobDefinitionArn']],
  ['AWS::AutoScalingPlans::ScalingPlan', ['ScalingPlanArn']],
]);

/** Every entry must also be in REF_RETURNS_ARN_FROM_STATE. */
export const REF_ARN_ATTRIBUTE_HEALED: ReadonlyMap<string, string> = new Map([
  ['AWS::AppSync::GraphQLApi', 'Arn'],
  ['AWS::S3Vectors::VectorBucket', 'VectorBucketArn'],
  ['AWS::Batch::JobDefinition', 'JobDefinitionArn'],
  ['AWS::AutoScalingPlans::ScalingPlan', 'ScalingPlanArn'],
]);

/** A masked value counts as recorded, so the masked-read refusal handles it. */
export function lacksRecordedRefArn(resource: {
  resourceType: string;
  physicalId: string;
  properties?: Record<string, unknown>;
  attributes?: Record<string, unknown>;
}): string | undefined {
  const attribute = REF_ARN_ATTRIBUTE_HEALED.get(resource.resourceType);
  if (attribute === undefined || resource.physicalId.startsWith('arn:')) return undefined;
  const recorded = (bag: Record<string, unknown> | undefined): boolean => {
    if (bag === undefined || !Object.hasOwn(bag, attribute)) return false;
    const value = bag[attribute];
    return (
      typeof value === 'string' &&
      (carriesSecretMask(value) || (value.startsWith('arn:') && !isPlaceholderArn(value)))
    );
  };
  return recorded(resource.properties) || recorded(resource.attributes) ? undefined : attribute;
}

/** Match only the region and account fields: the resource part may legitimately contain `*`. */
export function isPlaceholderArn(arn: string): boolean {
  const fields = arn.split(':');
  return fields.length >= 5 && (fields[3] === '*' || fields[4] === '*');
}
