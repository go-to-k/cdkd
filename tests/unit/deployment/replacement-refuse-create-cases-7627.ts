import type { ResourceProvider } from '../../../src/types/resource.js';
import { KinesisStreamProvider } from '../../../src/provisioning/providers/kinesis-provider.js';
import { IAMRoleProvider } from '../../../src/provisioning/providers/iam-role-provider.js';
import { IAMPolicyProvider } from '../../../src/provisioning/providers/iam-policy-provider.js';
import { IAMManagedPolicyProvider } from '../../../src/provisioning/providers/iam-managed-policy-provider.js';
import { IAMAccessKeyProvider } from '../../../src/provisioning/providers/iam-access-key-provider.js';
import { IAMInstanceProfileProvider } from '../../../src/provisioning/providers/iam-instance-profile-provider.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import { SNSTopicProvider } from '../../../src/provisioning/providers/sns-topic-provider.js';
import { SNSSubscriptionProvider } from '../../../src/provisioning/providers/sns-subscription-provider.js';
import { SNSTopicPolicyProvider } from '../../../src/provisioning/providers/sns-topic-policy-provider.js';
import { SQSQueueProvider } from '../../../src/provisioning/providers/sqs-queue-provider.js';
import { LambdaFunctionProvider } from '../../../src/provisioning/providers/lambda-function-provider.js';
import { LambdaEventSourceMappingProvider } from '../../../src/provisioning/providers/lambda-eventsource-provider.js';
import { LambdaPermissionProvider } from '../../../src/provisioning/providers/lambda-permission-provider.js';
import { LambdaUrlProvider } from '../../../src/provisioning/providers/lambda-url-provider.js';
import { LambdaLayerVersionProvider } from '../../../src/provisioning/providers/lambda-layer-provider.js';
import { LambdaEventInvokeConfigProvider } from '../../../src/provisioning/providers/lambda-event-invoke-config-provider.js';
import { LambdaMicrovmImageProvider } from '../../../src/provisioning/providers/lambda-microvm-image-provider.js';
import { LambdaNetworkConnectorProvider } from '../../../src/provisioning/providers/lambda-network-connector-provider.js';
import { LambdaWebFunctionEndpointProvider } from '../../../src/provisioning/providers/lambda-web-function-endpoint-provider.js';
import { LambdaWebFunctionRevisionProvider } from '../../../src/provisioning/providers/lambda-web-function-revision-provider.js';
import { SQSQueuePolicyProvider } from '../../../src/provisioning/providers/sqs-queue-policy-provider.js';

/** A template the provider's `create()` refuses before its first AWS call. */
export interface RefuseCreateCase {
  resourceType: string;
  provider: () => ResourceProvider;
  /** Which refusal the template trips. */
  why: string;
  refused: Record<string, unknown>;
  says: RegExp;
  physicalId?: string;
  recordProps?: Record<string, unknown>;
}

/** A malformed `Tags` entry: a tag without a Key (go-to-k/cdkd#3994). */
const BAD_TAGS = [{ Value: 'v' }];
const TAGS_SAY = /is not a list of tags with a non-empty string Key/;

export const REFUSE_CREATE_CASES: RefuseCreateCase[] = [
  {
    resourceType: 'AWS::Kinesis::Stream',
    provider: () => new KinesisStreamProvider(),
    why: 'PROVISIONED without ShardCount',
    refused: { Name: 'mystream' },
    says: /declares a PROVISIONED stream without ShardCount/,
  },
  {
    resourceType: 'AWS::Kinesis::Stream',
    provider: () => new KinesisStreamProvider(),
    why: 'malformed Tags',
    refused: { Name: 'mystream', ShardCount: 1, Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::Kinesis::Stream',
    provider: () => new KinesisStreamProvider(),
    why: 'a StreamModeDetails that is no object',
    refused: { Name: 'mystream', ShardCount: 1, StreamModeDetails: 'ON_DEMAND' },
    says: /StreamModeDetails must be an object/,
  },
  {
    resourceType: 'AWS::IAM::Role',
    provider: () => new IAMRoleProvider(),
    why: 'no AssumeRolePolicyDocument',
    refused: { RoleName: 'r' },
    says: /AssumeRolePolicyDocument is required/,
  },
  {
    resourceType: 'AWS::IAM::Role',
    provider: () => new IAMRoleProvider(),
    why: 'malformed Tags',
    refused: { AssumeRolePolicyDocument: { Version: '2012-10-17' }, Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::IAM::Policy',
    provider: () => new IAMPolicyProvider(),
    why: 'a Roles that is no list',
    refused: { PolicyName: 'p', PolicyDocument: { Version: '2012-10-17' }, Roles: 'r' },
    says: /Roles of IAM policy Res is not a list of IAM names/,
  },
  {
    resourceType: 'AWS::IAM::ManagedPolicy',
    provider: () => new IAMManagedPolicyProvider(),
    why: 'no PolicyDocument',
    refused: { ManagedPolicyName: 'p' },
    says: /PolicyDocument is required for IAM managed policy/,
  },
  {
    resourceType: 'AWS::IAM::AccessKey',
    provider: () => new IAMAccessKeyProvider(),
    why: 'no UserName',
    refused: {},
    says: /AccessKey Res requires UserName/,
  },
  {
    resourceType: 'AWS::IAM::InstanceProfile',
    provider: () => new IAMInstanceProfileProvider(),
    why: 'a Roles that is no list',
    refused: { Roles: 'r' },
    says: /Roles of IAM instance profile Res is not a list of IAM role names/,
  },
  {
    resourceType: 'AWS::IAM::User',
    provider: () => new IAMUserGroupProvider(),
    why: 'a Groups that is no list',
    refused: { Groups: 'g' },
    says: /Groups of IAM user Res is not a list of IAM group names/,
  },
  {
    resourceType: 'AWS::IAM::UserToGroupAddition',
    provider: () => new IAMUserGroupProvider(),
    why: 'no GroupName',
    refused: { Users: ['u'] },
    says: /GroupName is required for Res/,
  },
  {
    resourceType: 'AWS::SNS::Topic',
    provider: () => new SNSTopicProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::SNS::Subscription',
    provider: () => new SNSSubscriptionProvider(),
    why: 'no TopicArn',
    refused: { Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:123456789012:q' },
    says: /TopicArn is required for SNS subscription/,
  },
  {
    resourceType: 'AWS::SNS::TopicPolicy',
    provider: () => new SNSTopicPolicyProvider(),
    why: 'no Topics',
    refused: { PolicyDocument: { Statement: [] } },
    says: /Topics is required for SNS topic policy/,
  },
  {
    resourceType: 'AWS::SQS::Queue',
    provider: () => new SQSQueueProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::SQS::QueuePolicy',
    provider: () => new SQSQueuePolicyProvider(),
    why: 'no Queues',
    refused: { PolicyDocument: { Statement: [] } },
    says: /Queues is required for SQS queue policy/,
  },
  {
    resourceType: 'AWS::Lambda::Function',
    provider: () => new LambdaFunctionProvider(),
    why: 'an empty template',
    refused: {},
    says: /Code is required for Lambda function/,
  },
  {
    resourceType: 'AWS::Lambda::EventSourceMapping',
    provider: () => new LambdaEventSourceMappingProvider(),
    why: 'an empty template',
    refused: {},
    says: /FunctionName is required for event source mapping/,
  },
  {
    resourceType: 'AWS::Lambda::Permission',
    provider: () => new LambdaPermissionProvider(),
    why: 'an empty template',
    refused: {},
    says: /FunctionName is required for Lambda permission/,
  },
  {
    resourceType: 'AWS::Lambda::Url',
    provider: () => new LambdaUrlProvider(),
    why: 'an empty template',
    refused: {},
    says: /TargetFunctionArn is required for Lambda URL/,
  },
  {
    resourceType: 'AWS::Lambda::LayerVersion',
    provider: () => new LambdaLayerVersionProvider(),
    why: 'an empty template',
    refused: {},
    says: /Content is required for Lambda layer version/,
  },
  {
    resourceType: 'AWS::Lambda::EventInvokeConfig',
    provider: () => new LambdaEventInvokeConfigProvider(),
    why: 'an empty template',
    refused: {},
    says: /FunctionName is required for Lambda EventInvokeConfig/,
  },
  {
    resourceType: 'AWS::Lambda::MicrovmImage',
    provider: () => new LambdaMicrovmImageProvider(),
    why: 'an empty template',
    refused: {},
    says: /required for MicroVM image/,
  },
  {
    resourceType: 'AWS::Lambda::NetworkConnector',
    provider: () => new LambdaNetworkConnectorProvider(),
    why: 'an empty template',
    refused: {},
    says: /Configuration\.VpcEgressConfiguration must be an object for Lambda network connector/,
  },
  {
    resourceType: 'AWS::Lambda::WebFunctionEndpoint',
    provider: () => new LambdaWebFunctionEndpointProvider(),
    why: 'an empty template',
    refused: {},
    says: /FunctionName must be a non-empty string for Lambda web function endpoint/,
  },
  {
    resourceType: 'AWS::Lambda::WebFunctionRevision',
    provider: () => new LambdaWebFunctionRevisionProvider(),
    why: 'an empty template',
    refused: {},
    says: /FunctionName must be a non-empty string for Lambda web function revision/,
  },
];
