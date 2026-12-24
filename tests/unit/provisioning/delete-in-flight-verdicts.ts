/**
 * What a second delete meets while the first runs, per type whose wait can throw.
 * joins: AWS refuses it, and cdkd waits for the first after reading that it runs (`via` names
 * the shared helper; without one, `why` says how). accepted: AWS takes it again. notFound: AWS
 * answers that the resource is gone.
 */
export interface Verdict {
  readonly second: 'joins' | 'accepted' | 'notFound';
  readonly via?: 'sendDeleteOrJoin' | 'joinsInFlightDelete';
  readonly why: string;
}

const refusedAs = (fault: string, via: Verdict['via']): Verdict => ({
  second: 'joins',
  ...(via && { via }),
  why: fault,
});

export const VERDICTS: Record<string, Verdict> = {
  'AWS::RDS::DBCluster': refusedAs('InvalidDBClusterStateFault', 'joinsInFlightDelete'),
  'AWS::RDS::DBInstance': refusedAs('InvalidDBInstanceState', 'joinsInFlightDelete'),
  'AWS::Neptune::DBCluster': refusedAs('InvalidDBClusterStateFault', 'joinsInFlightDelete'),
  'AWS::DocDB::DBCluster': refusedAs('InvalidDBClusterStateFault', 'joinsInFlightDelete'),
  'AWS::ElastiCache::CacheCluster': refusedAs('InvalidCacheClusterState', 'joinsInFlightDelete'),
  'AWS::Neptune::DBInstance': refusedAs('InvalidDBInstanceStateFault', 'sendDeleteOrJoin'),
  'AWS::DocDB::DBInstance': refusedAs('InvalidDBInstanceStateFault', 'sendDeleteOrJoin'),
  'AWS::FSx::FileSystem': refusedAs('any refusal while Lifecycle DELETING', 'sendDeleteOrJoin'),
  'AWS::Lambda::MicrovmImage': refusedAs('any refusal while DELETING', 'sendDeleteOrJoin'),
  'AWS::Lambda::Function': refusedAs('any refusal while State Deleting', 'sendDeleteOrJoin'),
  'AWS::Lambda::WebFunctionEndpoint': refusedAs('any refusal while Deleting', 'sendDeleteOrJoin'),
  'AWS::ServiceDiscovery::HttpNamespace': refusedAs('DuplicateRequest', 'sendDeleteOrJoin'),
  'AWS::ServiceDiscovery::PrivateDnsNamespace': refusedAs('DuplicateRequest', 'sendDeleteOrJoin'),
  'AWS::ServiceDiscovery::PublicDnsNamespace': refusedAs('DuplicateRequest', 'sendDeleteOrJoin'),
  'AWS::EC2::VPCGatewayAttachment': refusedAs(
    'IncorrectState: detachVpcGateway waits for the detach in flight',
    undefined
  ),
  'AWS::ECS::Service': refusedAs(
    'ServiceNotActiveException: the delete goes on to waitForServiceInactive',
    undefined
  ),
  'AWS::EMR::Cluster': refusedAs(
    'the state read before the terminate shows TERMINATING, so only the wait runs',
    undefined
  ),
  'AWS::LakeFormation::DataLakeSettings': {
    second: 'accepted',
    why: 'a second delete reads the settings again and writes only when an entry of its own is still there',
  },
  'AWS::AutoScaling::AutoScalingGroup': {
    second: 'accepted',
    why: 'measured: DeleteAutoScalingGroup succeeds on "Delete in progress", with or without ForceDelete',
  },
  'AWS::EFS::MountTarget': {
    second: 'accepted',
    why: 'measured: DeleteMountTarget succeeds on LifeCycleState deleting',
  },
  'AWS::DynamoDB::GlobalTable': {
    second: 'accepted',
    why: 'measured: AWS can refuse it with ResourceInUseException "Table is being deleted"; acceptResentTableDelete takes that as accepted',
  },
  'AWS::EC2::Instance': {
    second: 'accepted',
    why: 'API_TerminateInstances: "if you terminate an instance more than once, each call succeeds"',
  },
  'AWS::Lambda::NetworkConnector': {
    second: 'accepted',
    why: 'API_DeleteNetworkConnector: idempotent while the connector is deleting',
  },
  'AWS::Lambda::WebFunctionRevision': {
    second: 'notFound',
    why: 'measured: ResourceNotFoundException right after the accepted delete; it has no deleting state',
  },
};
