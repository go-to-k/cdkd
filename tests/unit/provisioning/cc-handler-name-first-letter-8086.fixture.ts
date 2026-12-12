/**
 * go-to-k/cdkd#8086: the Cloud Control-only types cdkd names because their
 * handler's own name may start with a digit, which the service refuses.
 * Shared by `cc-handler-name-first-letter-8086.test.ts` and the route-parity
 * test (`generated-name-route-parity-5095.test.ts`).
 */
export const CC_HANDLER_LETTER_FIRST_TYPES = [
  'AWS::Backup::Framework',
  'AWS::Backup::ReportPlan',
  'AWS::DAX::Cluster',
  'AWS::DAX::ParameterGroup',
  'AWS::DAX::SubnetGroup',
  'AWS::DMS::Certificate',
  'AWS::DMS::Endpoint',
  'AWS::DMS::EventSubscription',
  'AWS::DMS::ReplicationInstance',
  'AWS::DMS::ReplicationSubnetGroup',
  'AWS::DMS::ReplicationTask',
  'AWS::DocDB::DBClusterParameterGroup',
  'AWS::DocDB::EventSubscription',
  'AWS::ElastiCache::ReplicationGroup',
  'AWS::Elasticsearch::Domain',
  'AWS::NeptuneGraph::Graph',
  'AWS::ObservabilityAdmin::TelemetryPipelines',
  'AWS::OpenSearchServerless::SecurityConfig',
  'AWS::OpenSearchService::Domain',
  'AWS::RDS::DBShardGroup',
  'AWS::Redshift::Cluster',
  'AWS::Timestream::InfluxDBCluster',
  'AWS::Timestream::InfluxDBInstance',
];
