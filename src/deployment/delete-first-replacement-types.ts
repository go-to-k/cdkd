import { isDeepStrictEqual } from 'node:util';
import { DELETE_THEN_CREATE_TYPES } from '../provisioning/handler-timeouts.generated.js';
import { PRIMARY_IDENTIFIER_SNAPSHOT } from '../provisioning/primary-identifier-snapshot.generated.js';
import { canonicalizeIpv4Cidr } from '../utils/ipv4-cidr.js';
import { canonicalizeIpv6Cidr } from '../utils/ipv6-cidr.js';

type Bag = Readonly<Record<string, unknown>> | undefined;

/** The two property bags of a replacement; `planned` ones may hold values not known yet. */
export interface ReplacementBags {
  recorded: Bag;
  observed?: Bag;
  desired: Bag;
  planned?: boolean;
}

/** Reads one replacement; `same` needs a value, so two missing names prove nothing. */
interface SlotView {
  same(...path: string[]): boolean;
  sameOrUnset(...path: string[]): boolean;
  overlaps(key: string): boolean;
  /** Whether the old list names every entry of the new one, by the entries' `identity` members. */
  holdsEvery(key: string, identity: readonly string[]): boolean;
  desired(key: string): unknown;
}

/**
 * AWS refuses a second copy in the old one's slot, in words no collision check knows. Only types
 * with no typed custom-resource payload may join: delete-first skips the holder check.
 */
const DELETE_FIRST_REPLACEMENT_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::VPCGatewayAttachment',
  'AWS::EC2::SubnetRouteTableAssociation',
  'AWS::EC2::EIPAssociation',
  // One settings object per Region: after a create-first, the old copy's delete takes out the
  // entries the new copy declares.
  'AWS::LakeFormation::DataLakeSettings',
]);

/** As above, but only while the predicate says the new copy wants the old one's slot. */
const DELETE_FIRST_IN_SLOT: Readonly<Record<string, (view: SlotView) => boolean>> = {
  'AWS::EC2::NetworkInterfaceAttachment': (v) =>
    v.same('NetworkInterfaceId') || (v.same('InstanceId') && v.same('DeviceIndex')),
  'AWS::EC2::TransitGatewayRouteTableAssociation': (v) => v.same('TransitGatewayAttachmentId'),
  'AWS::EKS::IdentityProviderConfig': (v) => v.same('ClusterName'),
  'AWS::LicenseManagerUserSubscriptions::LicenseServerEndpoint': (v) =>
    v.same('IdentityProviderArn'),
  'AWS::Logs::AccountPolicy': (v) => v.same('PolicyType') && v.sameOrUnset('SelectionCriteria'),
  // Another profile shares the VPC only under a priority of its own.
  'AWS::Route53Profiles::ProfileAssociation': (v) =>
    v.same('ResourceId') &&
    (v.same('ProfileId') || v.desired('Priority') === undefined || v.same('Priority')),
};

/**
 * What a second copy collides on, for a type whose primary identifier AWS assigns. A type with
 * neither is never deleted first: nothing says whose copy the create met.
 */
const COLLISION_SLOTS: Readonly<Record<string, (view: SlotView) => boolean>> = {
  // One per account and Region.
  'AWS::AppFabric::AppBundle': () => true,
  'AWS::Glue::IdentityCenterConfiguration': () => true,
  'AWS::IoT::CertificateProvider': () => true,
  'AWS::NetworkFlowMonitor::Scope': () => true,
  'AWS::SageMaker::Workforce': () => true,
  'AWS::Backup::BackupAccessPoint': (v) => v.same('Name'),
  'AWS::CleanRooms::AnalysisTemplate': (v) => v.same('MembershipIdentifier') && v.same('Name'),
  'AWS::CleanRooms::ConfiguredTableAssociation': (v) =>
    v.same('MembershipIdentifier') && v.same('Name'),
  'AWS::CleanRooms::PrivacyBudgetTemplate': (v) =>
    v.same('MembershipIdentifier') &&
    v.same('PrivacyBudgetType') &&
    v.sameOrUnset('Parameters', 'ResourceArn'),
  'AWS::CloudFront::FieldLevelEncryptionProfile': (v) =>
    v.same('FieldLevelEncryptionProfileConfig', 'Name'),
  'AWS::CloudWatch::AccessGrant': (v) => v.same('DomainId') && v.same('Name'),
  'AWS::CloudWatch::DomainAccessGrantForOrganization': (v) => v.same('DomainId') && v.same('Name'),
  'AWS::CustomerProfiles::RecommenderSchema': (v) =>
    v.same('DomainName') && v.same('RecommenderSchemaName'),
  'AWS::EC2::SubnetCidrReservation': (v) => v.same('SubnetId') && v.overlaps('Cidr'),
  'AWS::EC2::LocalGatewayRouteTableVirtualInterfaceGroupAssociation': (v) =>
    v.same('LocalGatewayVirtualInterfaceGroupId'),
  'AWS::EKS::Capability': (v) => v.same('ClusterName') && v.same('CapabilityName'),
  'AWS::ElasticLoadBalancingProxy::Proxy': (v) => v.same('Name'),
  'AWS::EventsV2::Subscriber': (v) => v.same('EventBusArn') && v.same('Name'),
  'AWS::InspectorV2::Connector': (v) => v.same('Name'),
  'AWS::IoTSiteWise::Application': (v) => v.same('WorkspaceName') && v.same('Name'),
  'AWS::KafkaConnect::Connector': (v) => v.same('ConnectorName'),
  'AWS::LakeFormation::PrincipalPermissions': (v) =>
    v.same('Principal') && v.same('Resource') && v.sameOrUnset('Catalog'),
  'AWS::LakeFormation::Tag': (v) => v.same('TagKey') && v.sameOrUnset('CatalogId'),
  // A resource holds many tags, each under its key.
  'AWS::LakeFormation::TagAssociation': (v) =>
    v.same('Resource') && v.holdsEvery('LFTags', ['CatalogId', 'TagKey']),
  'AWS::LicenseManagerLinuxSubscriptions::SubscriptionProvider': (v) =>
    v.same('SubscriptionProviderSource'),
  'AWS::MediaConnect::FlowMediaStream': (v) =>
    v.same('FlowArn') && (v.same('MediaStreamName') || v.same('MediaStreamId')),
  'AWS::Oam::Link': (v) => v.same('SinkIdentifier'),
  'AWS::OpenSearchServerless::VpcEndpoint': (v) => v.same('Name'),
  'AWS::Personalize::Dataset': (v) => v.same('DatasetGroupArn') && v.same('DatasetType'),
  // The name is unique across every AWS account.
  'AWS::QuickSight::Account': (v) => v.same('AccountName'),
  'AWS::Redshift::QEV2IdcApplication': (v) => v.same('Qev2IdcApplicationName'),
  'AWS::Redshift::UsageLimit': (v) =>
    v.same('ClusterIdentifier') && v.same('FeatureType') && v.same('LimitType') && v.same('Period'),
  'AWS::Route53::QueryLoggingConfig': (v) => v.same('HostedZoneId'),
  'AWS::SageMaker::ComputeQuota': (v) => v.same('ClusterArn') && v.same('Name'),
  'AWS::SageMaker::Extension': (v) => v.same('ClusterArn') && v.same('ExtensionName'),
  'AWS::SageMaker::ProcessingJob': (v) => v.same('ProcessingJobName'),
  'AWS::Shield::Protection': (v) => v.same('ResourceArn'),
  'AWS::Shield::ProtectionGroup': (v) => v.same('ProtectionGroupId'),
  'AWS::SupportAuthZ::SupportPermit': (v) => v.same('Name'),
  'AWS::Transcribe::Vocabulary': (v) => v.same('VocabularyName'),
  'AWS::Wisdom::Assistant': (v) => v.same('Name'),
  'AWS::Wisdom::KnowledgeBase': (v) => v.same('Name'),
};

function at(bag: Bag, path: readonly string[]): unknown {
  let node: unknown = bag;
  for (const key of path) {
    if (node === null || typeof node !== 'object' || !Object.hasOwn(node, key)) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node ?? undefined;
}

const mayBeUnresolved = (value: unknown): boolean =>
  /"(?:Ref|Fn::\w+)":/.test(JSON.stringify(value) ?? '');

function cidrsOverlap(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const [wide, narrow] = [a, b].sort(
    (x, y) => Number(x.split('/')[1]) - Number(y.split('/')[1])
  ) as [string, string];
  const within = `${narrow.split('/')[0]}/${wide.split('/')[1]}`;
  const canonical = (cidr: string): string | undefined =>
    canonicalizeIpv4Cidr(cidr) ?? canonicalizeIpv6Cidr(cidr);
  return canonical(wide) !== undefined && canonical(wide) === canonical(within);
}

function viewOf({ recorded, observed, desired, planned }: ReplacementBags): SlotView {
  // AWS reads a default back for what neither template sets: that is no difference.
  const both = (path: string[]): [unknown, unknown] => {
    const next = at(desired, path);
    return [at(recorded, path) ?? (next === undefined ? undefined : at(observed, path)), next];
  };
  const unknown = (next: unknown): boolean => planned === true && mayBeUnresolved(next);
  const same = (path: string[]): boolean => {
    const [held, next] = both(path);
    return unknown(next) || isDeepStrictEqual(held, next);
  };
  return {
    same: (...path) => at(desired, path) !== undefined && same(path),
    sameOrUnset: (...path) => same(path),
    overlaps: (key) => {
      const [held, next] = both([key]);
      return unknown(next) || cidrsOverlap(held, next);
    },
    holdsEvery: (key, identity) => {
      const [held, next] = both([key]);
      if (unknown(next)) return true;
      if (!Array.isArray(held) || !Array.isArray(next) || next.length === 0) return false;
      const idOf = (entry: unknown): unknown[] => identity.map((name) => at(entry as Bag, [name]));
      return next.every((entry) =>
        held.some((other) => isDeepStrictEqual(idOf(other), idOf(entry)))
      );
    },
    desired: (key) => at(desired, [key]),
  };
}

export function replacesDeleteFirst(
  oldType: string,
  newType: string,
  bags: ReplacementBags
): boolean {
  if (oldType !== newType) return false;
  if (DELETE_FIRST_REPLACEMENT_TYPES.has(newType)) return true;
  return (
    Object.hasOwn(DELETE_FIRST_IN_SLOT, newType) && DELETE_FIRST_IN_SLOT[newType]!(viewOf(bags))
  );
}

/** The create takes the parent's one slot over from the old copy, so it never collides with it. */
const CREATE_TAKES_OVER: ReadonlySet<string> = new Set([
  'AWS::EC2::SubnetNetworkAclAssociation',
  'AWS::EC2::VPCDHCPOptionsAssociation',
]);

/**
 * CloudFormation deletes these first. cdkd does once the create collides: a copy that can exist
 * beside the old one keeps the old one until it is up. A replacement that asks for another slot
 * met another resource's copy, so deleting the old one would only destroy it.
 */
export function deletesFirstOnCollision(
  oldType: string,
  newType: string,
  bags: ReplacementBags
): boolean {
  if (
    oldType !== newType ||
    !DELETE_THEN_CREATE_TYPES.has(newType) ||
    CREATE_TAKES_OVER.has(newType)
  ) {
    return false;
  }
  const view = viewOf(bags);
  if (Object.hasOwn(COLLISION_SLOTS, newType)) return COLLISION_SLOTS[newType]!(view);
  // An AWS-assigned member is never in the template, so such an identifier proves nothing.
  const identifier = (PRIMARY_IDENTIFIER_SNAPSHOT.get(newType) ?? []).map(
    (pointer) => pointer.split('/')[2] ?? ''
  );
  return identifier.length > 0 && identifier.every((key) => view.same(key));
}
