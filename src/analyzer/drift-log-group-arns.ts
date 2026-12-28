/**
 * Properties that take a log group's ARN. `Fn::GetAtt` gives it with a closing `:*`, which some
 * services drop and others keep: both name the same group. A test holds this table equal to the
 * paths the registry schemas have, so a new one needs a row. `*` is each element of a list.
 */
export const LOG_GROUP_ARN_PATHS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  'AWS::APS::Scraper': [
    ['ScraperLoggingConfiguration', 'LoggingDestination', 'CloudWatchLogs', 'LogGroupArn'],
  ],
  'AWS::APS::Workspace': [
    ['LoggingConfiguration', 'LogGroupArn'],
    ['QueryLoggingConfiguration', 'Destinations', '*', 'CloudWatchLogs', 'LogGroupArn'],
  ],
  'AWS::AmplifyGen3::App': [
    ['PreviewEnvironment', 'Backend', 'DatabaseLogConfig', 'CloudWatchLogsConfig', 'LogGroupArn'],
    ['PreviewEnvironment', 'WafLogConfigs', '*', 'CloudWatchLogsConfig', 'LogGroupArn'],
    ['PreviewEnvironment', 'Web', 'AccessLogConfig', 'CloudWatchLogsConfig', 'LogGroupArn'],
    [
      'ProductionEnvironment',
      'Backend',
      'DatabaseLogConfig',
      'CloudWatchLogsConfig',
      'LogGroupArn',
    ],
    ['ProductionEnvironment', 'WafLogConfigs', '*', 'CloudWatchLogsConfig', 'LogGroupArn'],
    ['ProductionEnvironment', 'Web', 'AccessLogConfig', 'CloudWatchLogsConfig', 'LogGroupArn'],
  ],
  'AWS::AmplifyGen3::Environment': [
    ['Backend', 'DatabaseLogConfig', 'CloudWatchLogsConfig', 'LogGroupArn'],
    ['WafLogConfigs', '*', 'CloudWatchLogsConfig', 'LogGroupArn'],
    ['Web', 'AccessLogConfig', 'CloudWatchLogsConfig', 'LogGroupArn'],
  ],
  'AWS::ApiGateway::Deployment': [['StageDescription', 'AccessLogSetting', 'DestinationArn']],
  'AWS::ApiGateway::Stage': [['AccessLogSetting', 'DestinationArn']],
  'AWS::ApiGatewayV2::ApiGatewayManagedOverrides': [
    ['Stage', 'AccessLogSettings', 'DestinationArn'],
  ],
  'AWS::ApiGatewayV2::Stage': [['AccessLogSettings', 'DestinationArn']],
  'AWS::BackupGateway::Hypervisor': [['LogGroupArn']],
  'AWS::CloudTrail::Trail': [['CloudWatchLogsLogGroupArn']],
  'AWS::CloudWatch::LogAlarm': [['ScheduledQueryConfiguration', 'LogGroupIdentifiers', '*']],
  'AWS::Cognito::LogDeliveryConfiguration': [
    ['LogConfigurations', '*', 'CloudWatchLogsConfiguration', 'LogGroupArn'],
  ],
  'AWS::DataSync::Task': [['CloudWatchLogGroupArn']],
  'AWS::EC2::FlowLog': [['LogDestination']],
  'AWS::EC2::VPNConnection': [
    ['VpnTunnelOptionsSpecifications', '*', 'LogOptions', 'CloudwatchLogOptions', 'BgpLogGroupArn'],
    ['VpnTunnelOptionsSpecifications', '*', 'LogOptions', 'CloudwatchLogOptions', 'LogGroupArn'],
  ],
  'AWS::FIS::ExperimentTemplate': [
    ['LogConfiguration', 'CloudWatchLogsConfiguration', 'LogGroupArn'],
  ],
  'AWS::FSx::FileCache': [['LustreConfiguration', 'LogConfiguration', 'Destination']],
  'AWS::FSx::FileSystem': [
    ['LustreConfiguration', 'LogConfiguration', 'Destination'],
    ['WindowsConfiguration', 'AuditLogConfiguration', 'AuditLogDestination'],
    ['WindowsConfiguration', 'FsrmConfiguration', 'EventLogDestination'],
  ],
  'AWS::GameLift::ContainerFleet': [
    ['LogConfiguration', 'LogDestination'],
    ['LogConfiguration', 'LogGroupArn'],
  ],
  'AWS::GameLift::GameSessionQueue': [
    ['LogConfiguration', 'DeliveryDestinations', '*', 'DestinationArn'],
    ['LogConfiguration', 'DeliveryDestinations', '*', 'LogDestination'],
  ],
  'AWS::IoT::Logging': [['EventConfigurations', '*', 'LogDestination']],
  'AWS::Lex::Bot': [
    [
      'TestBotAliasSettings',
      'ConversationLogSettings',
      'TextLogSettings',
      '*',
      'Destination',
      'CloudWatch',
      'CloudWatchLogGroupArn',
    ],
  ],
  'AWS::Lex::BotAlias': [
    [
      'ConversationLogSettings',
      'TextLogSettings',
      '*',
      'Destination',
      'CloudWatch',
      'CloudWatchLogGroupArn',
    ],
  ],
  'AWS::Logs::Delivery': [['DeliveryDestinationArn']],
  'AWS::Logs::DeliveryDestination': [['DestinationResourceArn']],
  'AWS::Logs::LogAnomalyDetector': [['LogGroupArnList', '*']],
  'AWS::Logs::LogGroup': [['LogGroupArn']],
  'AWS::Logs::ScheduledQuery': [['LogGroupIdentifiers', '*']],
  'AWS::Logs::SubscriptionFilter': [['DestinationArn']],
  'AWS::Logs::Transformer': [['LogGroupIdentifier']],
  'AWS::MWAA::Environment': [
    ['LoggingConfiguration', 'DagProcessingLogs', 'CloudWatchLogGroupArn'],
    ['LoggingConfiguration', 'SchedulerLogs', 'CloudWatchLogGroupArn'],
    ['LoggingConfiguration', 'TaskLogs', 'CloudWatchLogGroupArn'],
    ['LoggingConfiguration', 'WebserverLogs', 'CloudWatchLogGroupArn'],
    ['LoggingConfiguration', 'WorkerLogs', 'CloudWatchLogGroupArn'],
  ],
  'AWS::MediaLive::EventBridgeRuleTemplate': [['EventTargets', '*', 'Arn']],
  'AWS::Pipes::Pipe': [['LogConfiguration', 'CloudwatchLogsLogDestination', 'LogGroupArn']],
  'AWS::Route53::HostedZone': [['QueryLoggingConfig', 'CloudWatchLogsLogGroupArn']],
  'AWS::Route53::QueryLoggingConfig': [['CloudWatchLogsLogGroupArn']],
  'AWS::Route53Resolver::ResolverQueryLoggingConfig': [['DestinationArn']],
  'AWS::SMSVOICE::ConfigurationSet': [
    ['EventDestinations', '*', 'CloudWatchLogsDestination', 'LogGroupArn'],
  ],
  'AWS::StorageGateway::NFSFileShare': [['AuditDestinationARN']],
  'AWS::StorageGateway::SMBFileShare': [['AuditDestinationARN']],
  'AWS::StepFunctions::StateMachine': [
    ['LoggingConfiguration', 'Destinations', '*', 'CloudWatchLogsLogGroup', 'LogGroupArn'],
  ],
  'AWS::Transfer::Server': [['StructuredLogDestinations', '*']],
  'AWS::Transfer::Workflow': [['StructuredLogDestinations', '*']],
  'AWS::VpcLattice::AccessLogSubscription': [['DestinationArn']],
  'AWS::WAFv2::LoggingConfiguration': [['LogDestinationConfigs', '*']],
};

const LOG_GROUP_ARN = /^(arn:[^:]*:logs:[^:]*:[^:]*:log-group:[^:]+)(?::\*)?$/;

/** Not for a policy or a source-ARN pattern, where `:*` covers the log streams. */
export function sameLogGroupArn(sent: string, read: string): boolean {
  const group = LOG_GROUP_ARN.exec(sent)?.[1];
  return group !== undefined && group === LOG_GROUP_ARN.exec(read)?.[1];
}
