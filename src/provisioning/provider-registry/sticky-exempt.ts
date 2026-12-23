import {
  apiGatewayAuthorizerSdkPhysicalId,
  apiGatewayStageSdkPhysicalId,
  apiGatewayV2AuthorizerSdkPhysicalId,
  apiGatewayV2IntegrationSdkPhysicalId,
  apiGatewayV2RouteSdkPhysicalId,
  apiGatewayV2StageSdkPhysicalId,
  appSyncGraphQLApiSdkPhysicalId,
  codeCommitRepositorySdkPhysicalId,
  ecsServiceSdkPhysicalId,
  s3VectorsVectorBucketSdkPhysicalId,
  wafv2WebAclSdkPhysicalId,
} from '../sticky-exempt-physical-id.js';

import type { StickyExemptEntry } from './sticky-exempt-entry.js';
import { SSM_DOCUMENT_ENTRY } from './sticky-exempt-ssm-document.js';

export type { StickyExemptEntry, StickyExemptMode } from './sticky-exempt-entry.js';

const batch12 = (physicalIdForm: string): StickyExemptEntry => ({
  mode: 'sdk-coverage',
  physicalIdForm,
  issue: 'https://github.com/go-to-k/cdkd/issues/6588',
  integFixture: 'cc-to-sdk-reroute-common-types-12',
});

const batch2 = (physicalIdForm: string): StickyExemptEntry => ({
  mode: 'sdk-coverage',
  physicalIdForm,
  issue: 'https://github.com/go-to-k/cdkd/issues/6454',
  integFixture: 'cc-to-sdk-reroute-common-types-2',
});

/**
 * Entries need physicalId parity, or a normalizeCcPhysicalId, observed by the integ fixture on a
 * live resource.
 */
export const STICKY_CC_MIGRATION_EXEMPT: ReadonlyMap<string, StickyExemptEntry> = new Map([
  [
    'AWS::Scheduler::Schedule',
    {
      mode: 'cc-broken' as const,
      physicalIdForm:
        'both layers store the bare schedule name; the state properties carry ' +
        'GroupName, so the SDK provider addresses existing records correctly',
      issue: 'https://github.com/go-to-k/cdkd/issues/961',
      integFixture: 'scheduler-custom-group',
    },
  ],
  [
    'AWS::AppConfig::Environment',
    {
      mode: 'cc-broken' as const,
      physicalIdForm:
        'both layers store <ApplicationId>|<EnvironmentId>: that is the Cloud ' +
        'Control primary identifier and what AppConfigEnvironmentProvider.create records',
      issue: 'https://github.com/go-to-k/cdkd/issues/5875',
      integFixture: 'appconfig-environment-delete-protection',
    },
  ],
  [
    'AWS::RDS::DBProxyTargetGroup',
    {
      mode: 'cc-broken' as const,
      physicalIdForm:
        'both layers store the TargetGroupArn: the schema primaryIdentifier is ' +
        'TargetGroupArn and RDSDBProxyTargetGroupProvider.create records the ' +
        'DescribeDBProxyTargetGroups TargetGroupArn',
      issue: 'https://github.com/go-to-k/cdkd/issues/4087',
      integFixture: 'rds-aurora',
    },
  ],
  [
    'AWS::Lambda::EventInvokeConfig',
    {
      mode: 'cc-broken' as const,
      physicalIdForm:
        'both layers store `<FunctionName>|<Qualifier>`: the schema primaryIdentifier ' +
        'is FunctionName + Qualifier and LambdaEventInvokeConfigProvider.create packs ' +
        'the same two with `|`',
      issue: 'https://github.com/go-to-k/cdkd/issues/4091',
      integFixture: 'lambda-event-invoke-config-update',
    },
  ],
  [
    'AWS::Pipes::Pipe',
    {
      mode: 'cc-broken' as const,
      physicalIdForm:
        'both layers store the pipe Name: the schema primaryIdentifier is Name and ' +
        'PipesPipeProvider.create records the Name it sent to CreatePipe',
      issue: 'https://github.com/go-to-k/cdkd/issues/4423',
      integFixture: 'cc-write-only-create-only',
    },
  ],
  [
    'AWS::GameLift::GameServerGroup',
    {
      mode: 'cc-broken' as const,
      physicalIdForm:
        'both layers store the GameServerGroupArn: the schema primaryIdentifier is ' +
        'GameServerGroupArn and GameLiftGameServerGroupProvider.create records the ' +
        'CreateGameServerGroup GameServerGroupArn',
      issue: 'https://github.com/go-to-k/cdkd/issues/7549',
      integFixture: 'gamelift-game-server-group',
    },
  ],
  [
    'AWS::SNS::Topic',
    {
      // A schema refresh that adds an SDK-unwired property to an admitted type must also wire it
      // in the provider.
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the topic ARN: the schema primaryIdentifier is ' +
        'TopicArn and SnsTopicProvider.create records the CreateTopic TopicArn',
      issue: 'https://github.com/go-to-k/cdkd/issues/2719',
      integFixture: 'cc-to-sdk-reroute',
    },
  ],
  [
    'AWS::Lambda::WebFunctionRevision',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the revision ARN: the schema primaryIdentifier is ' +
        'RevisionArn and LambdaWebFunctionRevisionProvider.create records the ' +
        'CreateWebFunctionRevision revisionArn',
      issue: 'https://github.com/go-to-k/cdkd/issues/4926',
      integFixture: 'lambda-web-function-revision-replace',
    },
  ],
  [
    'AWS::Lambda::WebFunctionEndpoint',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the endpoint ARN: the schema primaryIdentifier is ' +
        'EndpointArn and LambdaWebFunctionEndpointProvider.create records the ' +
        'CreateWebFunctionEndpoint endpointArn',
      issue: 'https://github.com/go-to-k/cdkd/issues/4926',
      integFixture: 'lambda-web-function-revision-replace',
    },
  ],
  [
    'AWS::Lambda::NetworkConnector',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the connector ARN: the schema primaryIdentifier is ' +
        'Arn and LambdaNetworkConnectorProvider.create records the ' +
        'CreateNetworkConnector Arn',
      issue: 'https://github.com/go-to-k/cdkd/issues/4928',
      integFixture: 'lambda-network-connector',
    },
  ],
  [
    'AWS::ElasticLoadBalancingV2::Listener',
    {
      // Not 'cc-broken': that would move an unflipped record's drift read to SDK against its CC
      // baseline.
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the listener ARN: the schema primaryIdentifier is ' +
        'ListenerArn and ELBv2Provider.create records the CreateListener ListenerArn',
      issue: 'https://github.com/go-to-k/cdkd/issues/4679',
      integFixture: 'alb',
    },
  ],
  [
    'AWS::EFS::MountTarget',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare `fsmt-...` id: the schema primaryIdentifier is Id ' +
        'and EFSProvider.create records the CreateMountTarget MountTargetId (Cloud ' +
        'Control Identifier measured us-east-1, 2026-11-02)',
      issue: 'https://github.com/go-to-k/cdkd/issues/5641',
      integFixture: 'cc-to-sdk-reroute-mount-target',
    },
  ],
  [
    'AWS::Route53::HostedZone',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare `Z...` zone id, without the `/hostedzone/` prefix ' +
        'Route 53 answers with: the schema primaryIdentifier is Id, Route53Provider.create ' +
        'strips the prefix, and the Cloud Control Identifier has none (measured ' +
        'us-east-1, 2026-11-02)',
      issue: 'https://github.com/go-to-k/cdkd/issues/5641',
      integFixture: 'cc-to-sdk-reroute-hosted-zone',
    },
  ],
  [
    'AWS::ECS::Service',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'Cloud Control stores `<serviceArn>|<cluster>` (the schema primaryIdentifier is ' +
        'ServiceArn + Cluster; measured us-east-1, 2026-11-03) while ECSProvider.create ' +
        'records the bare CreateService serviceArn; normalizeCcPhysicalId keeps the ARN ' +
        'part, which the fixture observed equal to the live service ARN',
      issue: 'https://github.com/go-to-k/cdkd/issues/5654',
      integFixture: 'cc-to-sdk-reroute-ecs-service',
      normalizeCcPhysicalId: ecsServiceSdkPhysicalId,
    },
  ],
  [
    'AWS::ApiGateway::RestApi',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare REST API id: the schema primaryIdentifier is ' +
        'RestApiId and ApiGatewayProvider.create records the CreateRestApi id ' +
        '(observed equal on a live API by the fixture)',
      issue: 'https://github.com/go-to-k/cdkd/issues/6141',
      integFixture: 'cc-to-sdk-reroute-rest-api',
    },
  ],
  [
    'AWS::EC2::SecurityGroup',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare `sg-...` group id: the schema primaryIdentifier is Id ' +
        'and EC2Provider.create records the CreateSecurityGroup GroupId',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types',
    },
  ],
  [
    'AWS::EC2::RouteTable',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare `rtb-...` id: the schema primaryIdentifier is ' +
        'RouteTableId and EC2Provider.create records the CreateRouteTable RouteTableId',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types',
    },
  ],
  [
    'AWS::ElasticLoadBalancingV2::TargetGroup',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the target group ARN: the schema primaryIdentifier is ' +
        'TargetGroupArn and ELBv2Provider.create records the CreateTargetGroup TargetGroupArn',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types',
    },
  ],
  [
    'AWS::KMS::Key',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare key id, not the key ARN (observed as a UUID; a ' +
        'multi-region `mrk-...` id was not exercised): the schema ' +
        'primaryIdentifier is KeyId and the KMS provider records the CreateKey KeyId',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types',
    },
  ],
  [
    'AWS::SecretsManager::Secret',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the secret ARN, random suffix included: the schema ' +
        'primaryIdentifier is Id (the ARN) and SecretsManagerSecretProvider.create ' +
        'records the CreateSecret ARN',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types',
    },
  ],
  [
    'AWS::Lambda::EventSourceMapping',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the mapping UUID: the schema primaryIdentifier is Id and ' +
        'LambdaEventSourceMappingProvider.create records the CreateEventSourceMapping UUID',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types',
    },
  ],
  [
    'AWS::IAM::Role',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare role name: the schema primaryIdentifier is RoleName ' +
        'and IAMRoleProvider.create records the name it created the role under',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types',
    },
  ],
  [
    'AWS::IAM::ManagedPolicy',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the policy ARN: the schema primaryIdentifier is PolicyArn and ' +
        'IAMManagedPolicyProvider.create records the CreatePolicy Arn',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types',
    },
  ],
  [
    'AWS::SQS::Queue',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the queue URL: the schema primaryIdentifier is QueueUrl and ' +
        'SQSQueueProvider.create records the CreateQueue QueueUrl',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types',
    },
  ],
  [
    'AWS::SSM::Parameter',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare parameter name: the schema primaryIdentifier is Name ' +
        'and SSMParameterProvider.create records the name it put the parameter under',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types',
    },
  ],
  [
    'AWS::EC2::VPC',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare `vpc-...` id: the schema primaryIdentifier is VpcId ' +
        'and EC2Provider.create records the CreateVpc VpcId',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types-2',
    },
  ],
  [
    'AWS::EC2::InternetGateway',
    batch2(
      'both layers store the bare `igw-...` id: the schema primaryIdentifier is ' +
        'InternetGatewayId and EC2Provider.create records the CreateInternetGateway id'
    ),
  ],
  [
    'AWS::EC2::NetworkAcl',
    batch2(
      'both layers store the bare `acl-...` id: the schema primaryIdentifier is Id ' +
        'and EC2Provider.create records the CreateNetworkAcl NetworkAclId'
    ),
  ],
  [
    'AWS::IAM::User',
    batch2(
      'both layers store the bare user name: the schema primaryIdentifier is UserName ' +
        'and the IAM user provider records the name it created the user under'
    ),
  ],
  [
    'AWS::IAM::Group',
    batch2(
      'both layers store the bare group name: the schema primaryIdentifier is ' +
        'GroupName and the IAM group provider records the name it created the group under'
    ),
  ],
  [
    'AWS::IAM::InstanceProfile',
    batch2(
      'both layers store the bare instance profile name: the schema primaryIdentifier ' +
        'is InstanceProfileName and IAMInstanceProfileProvider.create records that name'
    ),
  ],
  [
    'AWS::StepFunctions::StateMachine',
    batch2(
      'both layers store the state machine ARN: the schema primaryIdentifier is Arn ' +
        'and StepFunctionsProvider.create records the CreateStateMachine stateMachineArn'
    ),
  ],
  [
    'AWS::Lambda::Url',
    batch2(
      'both layers store the function ARN the URL is on, alias-qualified when ' +
        'Qualifier is set: the schema primaryIdentifier is FunctionArn and ' +
        'LambdaUrlProvider.create records the CreateFunctionUrlConfig FunctionArn ' +
        '(the fixture observed both the unqualified and the qualified form)'
    ),
  ],
  [
    'AWS::Cognito::UserPool',
    batch2(
      'both layers store the bare `<region>_...` pool id: the schema primaryIdentifier ' +
        'is UserPoolId and CognitoUserPoolProvider.create records the CreateUserPool Id'
    ),
  ],
  [
    'AWS::CloudFront::OriginAccessControl',
    batch2(
      'both layers store the bare origin access control id: the schema ' +
        'primaryIdentifier is Id and CloudFrontOACProvider.create records the ' +
        'CreateOriginAccessControl Id'
    ),
  ],
  [
    'AWS::KMS::Alias',
    batch2(
      'both layers store the `alias/...` name: the schema primaryIdentifier is ' +
        'AliasName and the KMS alias provider records the name it created the alias under'
    ),
  ],
  [
    'AWS::CloudFront::CloudFrontOriginAccessIdentity',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare `E...` identity id: the schema primaryIdentifier is ' +
        'Id and CloudFrontOAIProvider.create records the CreateCloudFrontOriginAccessIdentity Id',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types-3',
    },
  ],
  [
    'AWS::ServiceDiscovery::HttpNamespace',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare `ns-...` namespace id: the schema primaryIdentifier ' +
        'is Id and the Service Discovery provider records the Id of the namespace it created',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types-3',
    },
  ],
  [
    'AWS::Glue::Database',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare database name: the schema primaryIdentifier is ' +
        'DatabaseName and the Glue provider records DatabaseInput.Name, else DatabaseName, ' +
        'else the name it generated',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types-3',
    },
  ],
  [
    'AWS::Glue::Job',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare job name: the schema primaryIdentifier is Name ' +
        'and GlueJobProvider.create records the CreateJob Name',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types-3',
    },
  ],
  [
    'AWS::ECR::Repository',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare repository name: the schema primaryIdentifier is ' +
        'RepositoryName and ECRProvider.create records the CreateRepository repositoryName',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types-3',
    },
  ],
  [
    'AWS::Events::EventBus',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare bus name, not the ARN: the schema primaryIdentifier ' +
        'is Name and EventBridgeBusProvider.create records the bus name',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types-4',
    },
  ],
  [
    'AWS::ServiceDiscovery::PrivateDnsNamespace',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare `ns-...` namespace id: the schema primaryIdentifier ' +
        'is Id and the Service Discovery provider records the Id of the namespace it created',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types-4',
    },
  ],
  [
    'AWS::Glue::Workflow',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare workflow name: the schema primaryIdentifier is Name ' +
        'and the Glue provider records the CreateWorkflow Name',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types-4',
    },
  ],
  [
    'AWS::Glue::Crawler',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare crawler name: the schema primaryIdentifier is Name ' +
        'and GlueCrawlerProvider.create records the crawler name',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types-4',
    },
  ],
  [
    'AWS::ElasticLoadBalancingV2::LoadBalancer',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the load balancer ARN: the schema primaryIdentifier is ' +
        'LoadBalancerArn and the ELBv2 provider records the CreateLoadBalancer LoadBalancerArn',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types-4',
    },
  ],
  [
    'AWS::ServiceDiscovery::Service',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare `srv-...` service id: the schema primaryIdentifier ' +
        'is Id and the Service Discovery provider records the CreateService Id',
      issue: 'https://github.com/go-to-k/cdkd/issues/6454',
      integFixture: 'cc-to-sdk-reroute-common-types-5',
    },
  ],
  [
    'AWS::S3Tables::TableBucket',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the table bucket ARN: the schema primaryIdentifier is ' +
        'TableBucketARN and the S3 Tables provider records the CreateTableBucket arn',
      issue: 'https://github.com/go-to-k/cdkd/issues/6490',
      integFixture: 'cc-to-sdk-reroute-common-types-6',
    },
  ],
  [
    'AWS::BedrockAgentCore::Runtime',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare agentRuntimeId, not the ARN: the schema ' +
        'primaryIdentifier is AgentRuntimeId and the AgentCore Runtime provider records ' +
        'the CreateAgentRuntime agentRuntimeId',
      issue: 'https://github.com/go-to-k/cdkd/issues/6490',
      integFixture: 'cc-to-sdk-reroute-common-types-6',
    },
  ],
  [
    'AWS::BedrockAgentCore::Evaluator',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the evaluator ARN, not the bare id: the schema primaryIdentifier ' +
        'is EvaluatorArn and the AgentCore Evaluator provider records the CreateEvaluator evaluatorArn',
      issue: 'https://github.com/go-to-k/cdkd/issues/6490',
      integFixture: 'cc-to-sdk-reroute-common-types-6',
    },
  ],
  [
    'AWS::ApiGateway::Authorizer',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'Cloud Control stores `<restApiId>|<authorizerId>` (measured us-east-1, 2026-11-17; ' +
        'the live schema primaryIdentifier is RestApiId + AuthorizerId) while the API ' +
        'Gateway provider records the bare CreateAuthorizer id and reads RestApiId from the ' +
        'properties; normalizeCcPhysicalId keeps the authorizer id, which the fixture ' +
        'observed equal to the live authorizer',
      issue: 'https://github.com/go-to-k/cdkd/issues/6490',
      integFixture: 'cc-to-sdk-reroute-common-types-7',
      normalizeCcPhysicalId: apiGatewayAuthorizerSdkPhysicalId,
    },
  ],
  [
    'AWS::ApiGateway::Stage',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'Cloud Control stores `<restApiId>|<stageName>` (the schema primaryIdentifier is ' +
        'RestApiId + StageName; measured us-east-1, 2026-11-17) while the API Gateway ' +
        'provider records the bare stage name and reads RestApiId from the properties; ' +
        'normalizeCcPhysicalId keeps the stage name, which the fixture observed equal to ' +
        'the live stage',
      issue: 'https://github.com/go-to-k/cdkd/issues/6490',
      integFixture: 'cc-to-sdk-reroute-common-types-7',
      normalizeCcPhysicalId: apiGatewayStageSdkPhysicalId,
    },
  ],
  [
    'AWS::ApiGateway::Method',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store `<restApiId>|<resourceId>|<httpMethod>`: the Cloud Control ' +
        'Identifier takes that order (measured us-east-1, 2026-11-17; the committed schema ' +
        'fixture lists HttpMethod first) and the API Gateway provider packs the same three ' +
        'segments on PutMethod',
      issue: 'https://github.com/go-to-k/cdkd/issues/6490',
      integFixture: 'cc-to-sdk-reroute-common-types-7',
    },
  ],
  [
    'AWS::ApiGatewayV2::Stage',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'Cloud Control stores `<apiId>|<stageName>` (measured us-east-1, 2026-11-17, for a ' +
        'named stage and `$default`) while the API Gateway v2 provider records the bare ' +
        'stage name and reads ApiId from the properties; normalizeCcPhysicalId keeps the ' +
        'stage name, which the fixture observed equal to the live stage',
      issue: 'https://github.com/go-to-k/cdkd/issues/6490',
      integFixture: 'cc-to-sdk-reroute-common-types-8',
      normalizeCcPhysicalId: apiGatewayV2StageSdkPhysicalId,
    },
  ],
  [
    'AWS::ApiGatewayV2::Integration',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'Cloud Control stores `<apiId>|<integrationId>` (measured us-east-1, 2026-11-17) ' +
        'while the API Gateway v2 provider records the bare CreateIntegration id and reads ' +
        'ApiId from the properties; normalizeCcPhysicalId keeps the integration id, which ' +
        'the fixture observed equal to the live integration',
      issue: 'https://github.com/go-to-k/cdkd/issues/6490',
      integFixture: 'cc-to-sdk-reroute-common-types-8',
      normalizeCcPhysicalId: apiGatewayV2IntegrationSdkPhysicalId,
    },
  ],
  [
    'AWS::ApiGatewayV2::Route',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'Cloud Control stores `<apiId>|<routeId>` (measured us-east-1, 2026-11-17) while ' +
        'the API Gateway v2 provider records the bare CreateRoute id and reads ApiId from ' +
        'the properties; normalizeCcPhysicalId keeps the route id, which the fixture ' +
        'observed equal to the live route',
      issue: 'https://github.com/go-to-k/cdkd/issues/6490',
      integFixture: 'cc-to-sdk-reroute-common-types-8',
      normalizeCcPhysicalId: apiGatewayV2RouteSdkPhysicalId,
    },
  ],
  [
    'AWS::ApiGatewayV2::Authorizer',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'Cloud Control stores `<authorizerId>|<apiId>` (measured us-east-1, 2026-11-17; the ' +
        'live schema primaryIdentifier is AuthorizerId + ApiId, the reverse of the committed ' +
        'schema fixture) while the API Gateway v2 provider records the bare CreateAuthorizer ' +
        'id and reads ApiId from the properties; normalizeCcPhysicalId keeps the authorizer ' +
        'id, which the fixture observed equal to the live authorizer',
      issue: 'https://github.com/go-to-k/cdkd/issues/6490',
      integFixture: 'cc-to-sdk-reroute-common-types-8',
      normalizeCcPhysicalId: apiGatewayV2AuthorizerSdkPhysicalId,
    },
  ],
  [
    'AWS::AppSync::GraphQLApi',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'Cloud Control stores the API ARN `arn:<partition>:appsync:<region>:<account>:apis/<apiId>` ' +
        '(schema primaryIdentifier Arn; measured us-east-1, 2026-11-17) while the AppSync ' +
        'provider records the bare CreateGraphqlApi apiId; normalizeCcPhysicalId keeps the ' +
        'apiId, which the fixture observed equal to the live API',
      issue: 'https://github.com/go-to-k/cdkd/issues/6490',
      integFixture: 'cc-to-sdk-reroute-common-types-8',
      normalizeCcPhysicalId: appSyncGraphQLApiSdkPhysicalId,
    },
  ],
  [
    'AWS::S3Vectors::VectorBucket',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'Cloud Control stores the bucket ARN `arn:<partition>:s3vectors:<region>:<account>:bucket/<name>` ' +
        '(schema primaryIdentifier VectorBucketArn; measured us-east-1, 2026-11-17) while the ' +
        'S3 Vectors provider records the bare bucket name; normalizeCcPhysicalId keeps the ' +
        'name, which the fixture observed equal to the live bucket',
      issue: 'https://github.com/go-to-k/cdkd/issues/6490',
      integFixture: 'cc-to-sdk-reroute-common-types-8',
      normalizeCcPhysicalId: s3VectorsVectorBucketSdkPhysicalId,
    },
  ],
  [
    'AWS::WAFv2::WebACL',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'Cloud Control stores `<Name>|<Id>|<Scope>` (schema primaryIdentifier Name + Id + ' +
        'Scope, in that order; measured us-east-1, 2026-11-17, for REGIONAL and CLOUDFRONT) ' +
        'while the WAFv2 provider records the web ACL ARN; normalizeCcPhysicalId builds ' +
        '`arn:<partition>:wafv2:<region>:<account>:<regional|global>/webacl/<Name>/<Id>`, ' +
        'which the fixture observed equal to the live ARN',
      issue: 'https://github.com/go-to-k/cdkd/issues/6490',
      integFixture: 'cc-to-sdk-reroute-common-types-10',
      normalizeCcPhysicalId: wafv2WebAclSdkPhysicalId,
      normalizerReadsAccountId: true,
    },
  ],
  [
    'AWS::CodeCommit::Repository',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'Cloud Control stores the RepositoryId UUID (schema primaryIdentifier RepositoryId; ' +
        'measured us-east-1, 2026-11-17) while the CodeCommit provider records the ' +
        'repository name; normalizeCcPhysicalId takes the RepositoryName the record holds, ' +
        'which the fixture observed naming the repository of that id',
      issue: 'https://github.com/go-to-k/cdkd/issues/6490',
      integFixture: 'cc-to-sdk-reroute-common-types-10',
      normalizeCcPhysicalId: codeCommitRepositorySdkPhysicalId,
      ccIdentityAttribute: 'RepositoryId',
    },
  ],
  [
    'AWS::CloudFront::Distribution',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        "both layers store the bare distribution Id: Cloud Control's Identifier is the Id " +
        '(measured us-east-1, 2026-11-18; the schema primaryIdentifier) and the CloudFront ' +
        'Distribution provider records the CreateDistribution Id',
      issue: 'https://github.com/go-to-k/cdkd/issues/6490',
      integFixture: 'cc-to-sdk-reroute-cloudfront-distribution',
    },
  ],
  [
    'AWS::RDS::DBProxy',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        "both layers store the proxy name: Cloud Control's Identifier is the DBProxyName " +
        '(measured us-east-1, 2026-11-18; the schema primaryIdentifier) and the RDS DBProxy ' +
        'provider records the CreateDBProxy DBProxyName',
      issue: 'https://github.com/go-to-k/cdkd/issues/6490',
      integFixture: 'cc-to-sdk-reroute-common-types-11',
    },
  ],
  [
    'AWS::RDS::DBProxyEndpoint',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        "both layers store the endpoint name: Cloud Control's Identifier is the " +
        'DBProxyEndpointName (measured us-east-1, 2026-11-18; the schema primaryIdentifier) ' +
        'and the RDS DBProxyEndpoint provider records the CreateDBProxyEndpoint DBProxyEndpointName',
      issue: 'https://github.com/go-to-k/cdkd/issues/6490',
      integFixture: 'cc-to-sdk-reroute-common-types-11',
    },
  ],
  [
    'AWS::Events::Archive',
    batch12('both layers store the ArchiveName (primaryIdentifier) CreateArchive takes'),
  ],
  [
    'AWS::Logs::DeliverySource',
    batch12('both layers store the Name (primaryIdentifier) PutDeliverySource takes'),
  ],
  [
    'AWS::Logs::DeliveryDestination',
    batch12('both layers store the Name (primaryIdentifier) PutDeliveryDestination takes'),
  ],
  [
    'AWS::Logs::Delivery',
    batch12('both layers store the DeliveryId (primaryIdentifier) CreateDelivery mints'),
  ],
  [
    'AWS::EC2::VPCEndpoint',
    {
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store the bare `vpce-...` id: the schema primaryIdentifier is Id and ' +
        'EC2VPCEndpointProvider.create records the CreateVpcEndpoint VpcEndpointId',
      issue: 'https://github.com/go-to-k/cdkd/issues/6943',
      integFixture: 'cc-to-sdk-reroute-vpc-endpoint',
    },
  ],
  [
    'AWS::EC2::TransitGatewayMeteringPolicy',
    {
      // Cloud Control's create fails, so only `cdkd import` could record the type as cc-api; its
      // replacement would need that create.
      mode: 'cc-broken' as const,
      physicalIdForm:
        'both layers store the bare `tgw-mp-...` id: the schema primaryIdentifier is ' +
        'TransitGatewayMeteringPolicyId and EC2TransitGatewayMeteringPolicyProvider.create ' +
        'records the CreateTransitGatewayMeteringPolicy id',
      issue: 'https://github.com/go-to-k/cdkd/issues/8878',
      integFixture: 'ec2-transit-gateway-metering-policy',
    },
  ],
  [
    'AWS::LakeFormation::DataLakeSettings',
    {
      // Only `cdkd import` could record an APPEND resource as cc-api: Cloud Control's create refuses
      // that mode. A REPLACE one stays there by its value route.
      mode: 'sdk-coverage' as const,
      physicalIdForm:
        'both layers store <CatalogId>|<UniqueId>: that is the Cloud Control primary identifier ' +
        'and what LakeFormationDataLakeSettingsProvider.create records',
      issue: 'https://github.com/go-to-k/cdkd/issues/8998',
      integFixture: 'lakeformation-data-lake-settings',
    },
  ],
  [
    'AWS::FraudDetector::Detector',
    {
      mode: 'cc-broken' as const,
      physicalIdForm:
        'both layers store the detector ARN: the schema primaryIdentifier is Arn and ' +
        'FraudDetectorDetectorProvider.create records the GetDetectors arn',
      issue: 'https://github.com/go-to-k/cdkd/issues/9003',
      integFixture: 'frauddetector-detector',
    },
  ],
  [
    'AWS::SSM::Document', // Keep the 'AWS::SSM::Document' key as a literal in this map: generators read it as text.
    SSM_DOCUMENT_ENTRY,
  ],
]);
