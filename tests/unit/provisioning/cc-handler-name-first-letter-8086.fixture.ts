/**
 * go-to-k/cdkd#8086: the Cloud Control-only types cdkd names because their
 * handler's own name may start with a digit, which the service refuses.
 * Shared by `cc-handler-name-first-letter-8086.test.ts` and the route-parity
 * test (`generated-name-route-parity-5095.test.ts`).
 */
export const CC_HANDLER_LETTER_FIRST_TYPES = [
  'AWS::AccessAnalyzer::Analyzer',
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
  'AWS::RDS::Integration',
  'AWS::Redshift::Cluster',
  'AWS::Redshift::Integration',
  'AWS::Timestream::InfluxDBCluster',
  'AWS::Timestream::InfluxDBInstance',
];

/**
 * Rows whose create API takes only a letter (or `_`) first while the CloudFormation schema has no
 * pattern: every capture row compared with its service's API model (2026-12-28).
 */
export const API_ONLY_LETTER_FIRST_ROWS = [
  'AWS::AccessAnalyzer::Analyzer.AnalyzerName',
  'AWS::AppSync::Resolver.DataSourceName',
  'AWS::DocDB::DBCluster.GlobalClusterIdentifier',
  'AWS::OpenSearchServerless::Collection.CollectionGroupName',
  'AWS::OpenSearchService::Domain.DomainName',
  'AWS::RDS::Integration.IntegrationName',
  'AWS::Redshift::Integration.IntegrationName',
];
