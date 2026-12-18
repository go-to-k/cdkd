/**
 * A sample per (scalable dimension, parent type) a scalable target writes:
 * the parent's physical id (and properties where the path needs them), a
 * `ResourceId` naming it, and one naming another resource. Shared by the
 * #7510 matcher test and the #8605 placement-parity test.
 */
export const SCALING_TARGET_SAMPLES: Record<string, { physicalId: string; properties?: Record<string, unknown>; resourceId: string; other: string }> = {
  'appstream:fleet:DesiredCapacity|AWS::AppStream::Fleet': { physicalId: 'fl', resourceId: 'fleet/fl', other: 'fleet/fl2' },
  'cassandra:table:ReadCapacityUnits|AWS::Cassandra::Table': { physicalId: 'ks|tb', resourceId: 'keyspace/ks/table/tb', other: 'keyspace/ks/table/tb2' },
  'cassandra:table:WriteCapacityUnits|AWS::Cassandra::Table': { physicalId: 'ks|tb', resourceId: 'keyspace/ks/table/tb', other: 'keyspace/ks2/table/tb' },
  'dynamodb:index:ReadCapacityUnits|AWS::DynamoDB::Table': { physicalId: 't', resourceId: 'table/t/index/i', other: 'table/t2/index/i' },
  'dynamodb:index:WriteCapacityUnits|AWS::DynamoDB::Table': { physicalId: 't', resourceId: 'table/t/index/i', other: 'table/t/index/' },
  'dynamodb:table:ReadCapacityUnits|AWS::DynamoDB::Table': { physicalId: 't', resourceId: 'table/t', other: 'table/t2' },
  'dynamodb:table:WriteCapacityUnits|AWS::DynamoDB::Table': { physicalId: 't', resourceId: 'table/t', other: 'table/t/index/i' },
  'ec2:spot-fleet-request:TargetCapacity|AWS::EC2::SpotFleet': { physicalId: 'sfr-1', resourceId: 'spot-fleet-request/sfr-1', other: 'spot-fleet-request/sfr-12' },
  'ecs:service:DesiredCount|AWS::ECS::Service': { physicalId: 'arn:aws:ecs:r:1:service/c/s', resourceId: 'service/c/s', other: 'service/c/s2' },
  'elasticmapreduce:instancegroup:InstanceCount|AWS::EMR::InstanceGroupConfig': { physicalId: 'ig-1', properties: { JobFlowId: 'j-1' }, resourceId: 'instancegroup/j-1/ig-1', other: 'instancegroup/j-2/ig-1' },
  'elasticache:cache-cluster:Nodes|AWS::ElastiCache::CacheCluster': { physicalId: 'cc', resourceId: 'cache-cluster/cc', other: 'cache-cluster/cc2' },
  'elasticache:replication-group:NodeGroups|AWS::ElastiCache::ReplicationGroup': { physicalId: 'rg', resourceId: 'replication-group/rg', other: 'replication-group/rg2' },
  'elasticache:replication-group:Replicas|AWS::ElastiCache::ReplicationGroup': { physicalId: 'rg', resourceId: 'replication-group/rg', other: 'replication-group/r' },
  'kafka:broker-storage:VolumeSize|AWS::MSK::Cluster': { physicalId: 'arn:aws:kafka:r:1:cluster/k/u', resourceId: 'arn:aws:kafka:r:1:cluster/k/u', other: 'arn:aws:kafka:r:1:cluster/k/v' },
  'lambda:function:ProvisionedConcurrency|AWS::Lambda::Alias': { physicalId: 'arn:aws:lambda:r:1:function:f:a', resourceId: 'function:f:a', other: 'function:f:b' },
  'lambda:function:ProvisionedConcurrency|AWS::Lambda::Version': { physicalId: 'arn:aws:lambda:r:1:function:f:3', resourceId: 'function:f:3', other: 'function:f:31' },
  'sagemaker:inference-component:DesiredCopyCount|AWS::SageMaker::InferenceComponent': { physicalId: 'arn:aws:sagemaker:r:1:inference-component/ic', resourceId: 'inference-component/ic', other: 'inference-component/ic2' },
  'workspaces:workspacespool:DesiredUserSessions|AWS::WorkSpaces::WorkspacesPool': { physicalId: 'wspool-1', resourceId: 'workspacespool/wspool-1', other: 'workspacespool/wspool-12' },
};
