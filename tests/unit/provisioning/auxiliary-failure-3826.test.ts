import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vite-plus/test';

/**
 * Issue #3826: a provider `create()` whose AUXILIARY call (a rule, a tag, an
 * attribute, an alias, a subscription...) fails with AWS's "already exists"
 * must not be classified as the resource's own name collision, while the MAIN
 * create's collision still is.
 *
 * Driven through the real providers and the real classifier. Each SDK client
 * class's `send` is stubbed on its PROTOTYPE, so every provider reaches its own
 * real client and the stub answers by COMMAND name: the main create resolves
 * with a canned response (or rejects, in the main-collision case), the named
 * auxiliary command rejects with an AWS-shaped "already exists", and anything
 * else resolves with its canned response or `{}`.
 */

vi.mock('../../../src/utils/logger.js', () => {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => logger),
  };
  return { getLogger: () => logger };
});

import { APIGatewayClient } from '@aws-sdk/client-api-gateway';
import { BedrockAgentCoreControlClient } from '@aws-sdk/client-bedrock-agentcore-control';
import { AppSyncClient } from '@aws-sdk/client-appsync';
import { AutoScalingClient } from '@aws-sdk/client-auto-scaling';
import { CloudTrailClient } from '@aws-sdk/client-cloudtrail';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { CodeBuildClient } from '@aws-sdk/client-codebuild';
import { CodeCommitClient } from '@aws-sdk/client-codecommit';
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { EC2Client } from '@aws-sdk/client-ec2';
import { ECRClient } from '@aws-sdk/client-ecr';
import { FraudDetectorClient } from '@aws-sdk/client-frauddetector';
import { EFSClient } from '@aws-sdk/client-efs';
import { NeptuneClient } from '@aws-sdk/client-neptune';
import { IAMClient } from '@aws-sdk/client-iam';
import { ElasticLoadBalancingV2Client } from '@aws-sdk/client-elastic-load-balancing-v2';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { KinesisClient } from '@aws-sdk/client-kinesis';
import { KMSClient } from '@aws-sdk/client-kms';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { RDSClient } from '@aws-sdk/client-rds';
import { Route53Client } from '@aws-sdk/client-route-53';
import { S3Client } from '@aws-sdk/client-s3';
import { S3VectorsClient } from '@aws-sdk/client-s3vectors';
import { ServiceDiscoveryClient } from '@aws-sdk/client-servicediscovery';
import { SNSClient } from '@aws-sdk/client-sns';
import { STSClient } from '@aws-sdk/client-sts';

import {
  isNameCollisionError,
  isNameCollisionErrorFrom,
} from '../../../src/deployment/retryable-errors.js';
import { maskSecretsInError } from '../../../src/deployment/secret-redaction.js';
import {
  auxiliaryLogicalId,
  markAuxiliaryFailure,
} from '../../../src/provisioning/auxiliary-failure.js';
import { AgentCoreRuntimeProvider } from '../../../src/provisioning/providers/agentcore-runtime-provider.js';
import { ApiGatewayProvider } from '../../../src/provisioning/providers/apigateway-provider.js';
import { AppSyncProvider } from '../../../src/provisioning/providers/appsync-provider.js';
import { ASGProvider } from '../../../src/provisioning/providers/asg-provider.js';
import { CloudTrailProvider } from '../../../src/provisioning/providers/cloudtrail-provider.js';
import { CodeBuildProvider } from '../../../src/provisioning/providers/codebuild-provider.js';
import { CodeCommitRepositoryProvider } from '../../../src/provisioning/providers/codecommit-repository-provider.js';
import { CognitoUserPoolProvider } from '../../../src/provisioning/providers/cognito-provider.js';
import { CustomResourceProvider } from '../../../src/provisioning/providers/custom-resource-provider.js';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { DynamoDBTableProvider } from '../../../src/provisioning/providers/dynamodb-table-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { ECRProvider } from '../../../src/provisioning/providers/ecr-provider.js';
import { FraudDetectorDetectorProvider } from '../../../src/provisioning/providers/frauddetector-detector-provider.js';
import { EFSProvider } from '../../../src/provisioning/providers/efs-provider.js';
import { NeptuneProvider } from '../../../src/provisioning/providers/neptune-provider.js';
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';
import {
  destroyStackRecordsView,
  withStackRecords,
} from '../../../src/deployment/stack-records-scope.js';
import type { ResourceState } from '../../../src/types/state.js';
import { EventBridgeBusProvider } from '../../../src/provisioning/providers/eventbridge-bus-provider.js';
import { EventBridgeRuleProvider } from '../../../src/provisioning/providers/eventbridge-rule-provider.js';
import { IAMAccessKeyProvider } from '../../../src/provisioning/providers/iam-access-key-provider.js';
import { IAMInstanceProfileProvider } from '../../../src/provisioning/providers/iam-instance-profile-provider.js';
import { IAMManagedPolicyProvider } from '../../../src/provisioning/providers/iam-managed-policy-provider.js';
import { IAMRoleProvider } from '../../../src/provisioning/providers/iam-role-provider.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import { KinesisStreamProvider } from '../../../src/provisioning/providers/kinesis-provider.js';
import { KMSProvider } from '../../../src/provisioning/providers/kms-provider.js';
import { LambdaFunctionProvider } from '../../../src/provisioning/providers/lambda-function-provider.js';
import { LogsLogGroupProvider } from '../../../src/provisioning/providers/logs-loggroup-provider.js';
import { LogsDeliveryDestinationProvider } from '../../../src/provisioning/providers/logs-delivery-destination-provider.js';
import { RDSDBProxyTargetGroupProvider } from '../../../src/provisioning/providers/rds-dbproxy-targetgroup-provider.js';
import { EmulatorRDSParameterGroupProvider } from '../../../src/provisioning/providers/rds-parameter-group-provider.js';
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import { Route53Provider } from '../../../src/provisioning/providers/route53-provider.js';
import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import { S3VectorsProvider } from '../../../src/provisioning/providers/s3-vectors-provider.js';
import { ServiceDiscoveryProvider } from '../../../src/provisioning/providers/servicediscovery-provider.js';
import { SNSTopicProvider } from '../../../src/provisioning/providers/sns-topic-provider.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import { awsSdkError } from '../_aws-sdk-error.js';
import { codeLines } from '../_code-lines.js';
import { companionFiles } from '../../../scripts/provider-companion-files.ts';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import { allowUnscopedCreateTokensForTests } from '../../../src/provisioning/providers/idempotency-token.js';

// These cases drive create() directly, outside a withStackScope scope, so the
// stack-scoped create token (go-to-k/cdkd#4428) is opted out of its guard.
beforeAll(() => {
  allowUnscopedCreateTokensForTests(true);
});
afterAll(() => {
  allowUnscopedCreateTokensForTests(false);
});

/** An SDK client class; its `send` lives on the shared Smithy base prototype. */
type ClientClass = { prototype: object };
type Sendable = { send: (command: unknown) => Promise<unknown> };

/**
 * One more auxiliary arm behind a case's mark site, for a call that needs a
 * different create path to reach it.
 */
interface AuxArm {
  command: string;
  /** Test-title label; defaults to `command`. */
  label?: string;
  /** Merged over the case's `properties`; an `undefined` value drops the key. */
  patch?: Record<string, unknown>;
  /**
   * A fresh handler per run, consulted before the canned responses: return a
   * response, throw, or return `undefined` to fall through.
   */
  override?: () => (name: string, input: Record<string, unknown>) => unknown;
  /** Commands the arm's path must send, proving it took that path. */
  mustSend?: string[];
  /** A subset the failing command's INPUT must match. */
  failingInput?: Record<string, unknown>;
}

interface Case {
  /**
   * Label: `<provider file stem> <type>`. The stem is load-bearing: the
   * population fence below maps each case to `<stem>-provider.ts`.
   */
  name: string;
  provider: () => ResourceProvider;
  resourceType: string;
  properties: Record<string, unknown>;
  /** Every SDK client class the create path sends through. */
  clients: ClientClass[];
  /** The command that creates the resource itself; absent when there is none. */
  main?: string;
  /** An auxiliary command the create path sends after (or before) `main`. */
  aux: string;
  /** A compensating command sent after the primary auxiliary command fails. */
  auxCleanup?: string;
  /**
   * More auxiliary commands behind the SAME mark site, each failed in a run of
   * its own. They raise the generic stand-in, except an entry whose command
   * IS `aux`, which raises `auxAwsError` when one is set.
   */
  alsoAux?: Array<string | AuxArm>;
  /** Canned responses by command name. */
  responses?: Record<string, unknown>;
  /** Commands that answer a not-found error (`name`, `message`) instead of a response. */
  notFound?: Record<string, { name: string; message: string }>;
  /** The stack's other records, bound around the create (`withStackRecords`). */
  stackRecords?: Record<string, ResourceState>;
  /** The AWS error the AUXILIARY command raises, when a real spelling is known. */
  auxAwsError?: { name: string; message: string };
  /**
   * The AWS error the MAIN command raises on a name collision, where the
   * service has its own spelling, so the main half exercises the classifier's
   * NAME arm (ELBv2) or the service's real prose rather than a generic stand-in.
   */
  mainAwsError?: { name: string; message: string };
  /** Extra environment for the create (e.g. `CDKD_NO_WAIT` to skip a waiter). */
  env?: Record<string, string>;
  /**
   * Why the main-collision half is not run, when it cannot be: the provider
   * ADOPTS an existing object rather than failing on it.
   */
  mainCollisionNotRaised?: string;
  /** The auxiliary call runs BEFORE the main create rather than after it. */
  auxRunsFirst?: boolean;
}

const LOGICAL_ID = 'Subject';
const COLLISION_TEXT = 'The object with that name already exists';

const CASES: Case[] = [
  {
    // go-to-k/cdkd#2762: the tags a new runtime did not keep are set after
    // CreateAgentRuntime returned.
    name: 'agentcore-runtime AWS::BedrockAgentCore::Runtime',
    provider: () => new AgentCoreRuntimeProvider(),
    resourceType: 'AWS::BedrockAgentCore::Runtime',
    properties: {
      AgentRuntimeName: 'runtime',
      RoleArn: 'arn:aws:iam::123456789012:role/runtime',
      AgentRuntimeArtifact: { ContainerConfiguration: { ContainerUri: 'uri' } },
      Tags: { Env: 'dev' },
    },
    clients: [BedrockAgentCoreControlClient],
    main: 'CreateAgentRuntimeCommand',
    aux: 'TagResourceCommand',
    responses: {
      CreateAgentRuntimeCommand: {
        agentRuntimeId: 'runtime-1',
        agentRuntimeArn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runtime-1',
      },
      // The new runtime holds none of the tags it was sent.
      ListTagsForResourceCommand: { tags: {} },
      // The READY wait before the tag check (go-to-k/cdkd#6490).
      GetAgentRuntimeCommand: { status: 'READY' },
    },
  },
  {
    name: 'lambda-function AWS::Lambda::Function',
    provider: () => new LambdaFunctionProvider(),
    resourceType: 'AWS::Lambda::Function',
    properties: {
      FunctionName: 'fn',
      Role: 'arn:aws:iam::123456789012:role/r',
      Runtime: 'nodejs20.x',
      Handler: 'index.handler',
      Code: { ZipFile: 'exports.handler = async () => {};' },
      ReservedConcurrentExecutions: 5,
    },
    clients: [LambdaClient],
    main: 'CreateFunctionCommand',
    mainAwsError: { name: 'ResourceConflictException', message: 'Function already exist: fn' },
    aux: 'PutFunctionConcurrencyCommand',
    responses: {
      CreateFunctionCommand: {
        FunctionName: 'fn',
        FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn',
      },
    },
  },
  {
    name: 'apigateway AWS::ApiGateway::Stage',
    provider: () => new ApiGatewayProvider(),
    resourceType: 'AWS::ApiGateway::Stage',
    properties: {
      RestApiId: 'api1',
      StageName: 'prod',
      DeploymentId: 'dep1',
      ClientCertificateId: 'cert1',
    },
    clients: [APIGatewayClient],
    main: 'CreateStageCommand',
    mainAwsError: { name: 'ConflictException', message: 'Stage already exists' },
    aux: 'UpdateStageCommand',
    responses: { CreateStageCommand: { stageName: 'prod' } },
  },
  {
    name: 'apigateway AWS::ApiGateway::Method',
    provider: () => new ApiGatewayProvider(),
    resourceType: 'AWS::ApiGateway::Method',
    properties: {
      RestApiId: 'api1',
      ResourceId: 'res1',
      HttpMethod: 'GET',
      AuthorizationType: 'NONE',
      Integration: { Type: 'MOCK' },
    },
    clients: [APIGatewayClient],
    main: 'PutMethodCommand',
    mainAwsError: { name: 'ConflictException', message: 'Method already exists for this resource' },
    aux: 'PutIntegrationCommand',
  },
  {
    name: 'appsync AWS::AppSync::GraphQLApi',
    provider: () => new AppSyncProvider(),
    resourceType: 'AWS::AppSync::GraphQLApi',
    properties: {
      Name: 'api',
      AuthenticationType: 'API_KEY',
      EnvironmentVariables: { K: 'v' },
    },
    clients: [AppSyncClient],
    main: 'CreateGraphqlApiCommand',
    aux: 'PutGraphqlApiEnvironmentVariablesCommand',
    responses: {
      CreateGraphqlApiCommand: {
        graphqlApi: { apiId: 'a1', arn: 'arn:aws:appsync:us-east-1:123456789012:apis/a1', uris: {} },
      },
    },
  },
  {
    name: 'cloudtrail AWS::CloudTrail::Trail',
    provider: () => new CloudTrailProvider(),
    resourceType: 'AWS::CloudTrail::Trail',
    properties: { TrailName: 'trail', S3BucketName: 'bucket' },
    clients: [CloudTrailClient],
    main: 'CreateTrailCommand',
    mainAwsError: { name: 'TrailAlreadyExistsException', message: 'Trail trail already exists for customer: 123456789012' },
    aux: 'StartLoggingCommand',
    responses: { CreateTrailCommand: { TrailARN: 'arn:aws:cloudtrail:us-east-1:123456789012:trail/trail' } },
  },
  {
    // go-to-k/cdkd#2762: Visibility rides UpdateProjectVisibility after CreateProject.
    name: 'codebuild AWS::CodeBuild::Project',
    provider: () => new CodeBuildProvider(),
    resourceType: 'AWS::CodeBuild::Project',
    properties: {
      Name: 'proj',
      Source: { Type: 'NO_SOURCE', BuildSpec: 'version: 0.2' },
      Artifacts: { Type: 'NO_ARTIFACTS' },
      Environment: { Type: 'LINUX_CONTAINER', ComputeType: 'BUILD_GENERAL1_SMALL', Image: 'img' },
      ServiceRole: 'arn:aws:iam::123456789012:role/svc',
      Visibility: 'PUBLIC_READ',
    },
    clients: [CodeBuildClient],
    main: 'CreateProjectCommand',
    mainAwsError: {
      name: 'ResourceAlreadyExistsException',
      message: 'Project already exists: proj',
    },
    aux: 'UpdateProjectVisibilityCommand',
    responses: {
      CreateProjectCommand: {
        project: { name: 'proj', arn: 'arn:aws:codebuild:us-east-1:123456789012:project/proj' },
      },
    },
  },
  {
    name: 'codecommit-repository AWS::CodeCommit::Repository',
    provider: () => new CodeCommitRepositoryProvider(),
    resourceType: 'AWS::CodeCommit::Repository',
    properties: {
      RepositoryName: 'repo',
      Triggers: [
        { Name: 't', DestinationArn: 'arn:aws:sns:us-east-1:123456789012:t', Events: ['all'] },
      ],
    },
    clients: [CodeCommitClient],
    main: 'CreateRepositoryCommand',
    aux: 'PutRepositoryTriggersCommand',
    mainAwsError: { name: 'RepositoryNameExistsException', message: 'Repository named repo already exists' },
    responses: {
      CreateRepositoryCommand: {
        repositoryMetadata: {
          repositoryName: 'repo',
          repositoryId: 'id1',
          Arn: 'arn:aws:codecommit:us-east-1:123456789012:repo',
        },
      },
    },
  },
  {
    name: 'cognito AWS::Cognito::UserPool',
    provider: () => new CognitoUserPoolProvider(),
    resourceType: 'AWS::Cognito::UserPool',
    properties: { UserPoolName: 'pool', EnabledMfas: ['SOFTWARE_TOKEN_MFA'], MfaConfiguration: 'OPTIONAL' },
    clients: [CognitoIdentityProviderClient],
    main: 'CreateUserPoolCommand',
    aux: 'SetUserPoolMfaConfigCommand',
    responses: {
      CreateUserPoolCommand: {
        UserPool: { Id: 'us-east-1_abc', Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_abc' },
      },
    },
  },
  {
    name: 'ec2 AWS::EC2::VPC',
    provider: () => new EC2Provider(),
    resourceType: 'AWS::EC2::VPC',
    properties: { CidrBlock: '10.0.0.0/16', EnableDnsHostnames: true },
    clients: [EC2Client],
    main: 'CreateVpcCommand',
    aux: 'ModifyVpcAttributeCommand',
    responses: { CreateVpcCommand: { Vpc: { VpcId: 'vpc-1' } } },
  },
  {
    name: 'ec2 AWS::EC2::Subnet',
    provider: () => new EC2Provider(),
    resourceType: 'AWS::EC2::Subnet',
    properties: { VpcId: 'vpc-1', CidrBlock: '10.0.0.0/24', MapPublicIpOnLaunch: true },
    clients: [EC2Client],
    main: 'CreateSubnetCommand',
    aux: 'ModifySubnetAttributeCommand',
    responses: { CreateSubnetCommand: { Subnet: { SubnetId: 'subnet-1' } } },
  },
  {
    name: 'ec2 AWS::EC2::EIP',
    provider: () => new EC2Provider(),
    resourceType: 'AWS::EC2::EIP',
    properties: { Domain: 'vpc', InstanceId: 'i-1' },
    clients: [EC2Client],
    main: 'AllocateAddressCommand',
    aux: 'AssociateAddressCommand',
    responses: { AllocateAddressCommand: { AllocationId: 'eipalloc-1', PublicIp: '1.2.3.4' } },
  },
  {
    // The canonical shape: an inline rule AWS reports as a duplicate
    // ("InvalidPermission.Duplicate: the specified rule ... already exists").
    name: 'ec2 AWS::EC2::SecurityGroup',
    provider: () => new EC2Provider(),
    resourceType: 'AWS::EC2::SecurityGroup',
    properties: {
      GroupName: 'sg',
      GroupDescription: 'd',
      VpcId: 'vpc-1',
      SecurityGroupIngress: [{ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '0.0.0.0/0' }],
    },
    clients: [EC2Client],
    main: 'CreateSecurityGroupCommand',
    mainAwsError: { name: 'InvalidGroup.Duplicate', message: "The security group 'sg' already exists for VPC 'vpc-1'" },
    aux: 'AuthorizeSecurityGroupIngressCommand',
    auxAwsError: {
      name: 'InvalidPermission.Duplicate',
      message:
        'the specified rule "peer: 0.0.0.0/0, TCP, from port: 443, to port: 443, ALLOW" already exists',
    },
    responses: {
      CreateSecurityGroupCommand: { GroupId: 'sg-1' },
      DescribeSecurityGroupsCommand: { SecurityGroups: [{ GroupId: 'sg-1', VpcId: 'vpc-1' }] },
    },
  },
  {
    name: 'ec2 AWS::EC2::Instance',
    provider: () => new EC2Provider(),
    resourceType: 'AWS::EC2::Instance',
    properties: { ImageId: 'ami-1', IamInstanceProfile: 'profile' },
    clients: [EC2Client],
    main: 'RunInstancesCommand',
    aux: 'AssociateIamInstanceProfileCommand',
    responses: {
      RunInstancesCommand: { Instances: [{ InstanceId: 'i-1' }] },
      DescribeInstancesCommand: {
        Reservations: [{ Instances: [{ InstanceId: 'i-1', State: { Name: 'running' } }] }],
      },
      DescribeIamInstanceProfileAssociationsCommand: { IamInstanceProfileAssociations: [] },
    },
  },
  {
    name: 'ecr AWS::ECR::Repository',
    provider: () => new ECRProvider(),
    resourceType: 'AWS::ECR::Repository',
    properties: { RepositoryName: 'repo', LifecyclePolicy: { LifecyclePolicyText: '{}' } },
    clients: [ECRClient],
    main: 'CreateRepositoryCommand',
    aux: 'PutLifecyclePolicyCommand',
    mainAwsError: { name: 'RepositoryAlreadyExistsException', message: "The repository with name 'repo' already exists in the registry with id '123456789012'" },
    responses: {
      CreateRepositoryCommand: {
        repository: { repositoryName: 'repo', repositoryArn: 'arn:aws:ecr:us-east-1:123456789012:repository/repo' },
      },
    },
  },
  {
    // go-to-k/cdkd#2762: a role is attached after CreateDBCluster returned.
    name: 'neptune AWS::Neptune::DBCluster',
    provider: () => new NeptuneProvider(),
    resourceType: 'AWS::Neptune::DBCluster',
    properties: {
      DBClusterIdentifier: 'cluster',
      AssociatedRoles: [{ RoleArn: 'arn:aws:iam::123456789012:role/r' }],
    },
    clients: [NeptuneClient],
    main: 'CreateDBClusterCommand',
    mainAwsError: {
      name: 'DBClusterAlreadyExistsFault',
      message: 'DB Cluster already exists',
    },
    aux: 'AddRoleToDBClusterCommand',
    responses: {
      CreateDBClusterCommand: { DBCluster: {} },
      DescribeDBClustersCommand: { DBClusters: [{ Status: 'available' }] },
    },
  },
  {
    // go-to-k/cdkd#5639: a role is attached after CreateDBCluster returned.
    name: 'rds AWS::RDS::DBCluster',
    provider: () => new RDSProvider(),
    resourceType: 'AWS::RDS::DBCluster',
    properties: {
      DBClusterIdentifier: 'cluster',
      Engine: 'aurora-postgresql',
      AssociatedRoles: [{ RoleArn: 'arn:aws:iam::123456789012:role/r', FeatureName: 's3Import' }],
    },
    clients: [RDSClient],
    main: 'CreateDBClusterCommand',
    mainAwsError: {
      name: 'DBClusterAlreadyExistsFault',
      message: 'DB Cluster already exists',
    },
    aux: 'AddRoleToDBClusterCommand',
    responses: {
      CreateDBClusterCommand: { DBCluster: { DBClusterIdentifier: 'cluster' } },
      DescribeDBClustersCommand: { DBClusters: [{ Status: 'available' }] },
    },
  },
  {
    // go-to-k/cdkd#5640: a role is attached after CreateDBInstance returned.
    name: 'rds AWS::RDS::DBInstance',
    provider: () => new RDSProvider(),
    resourceType: 'AWS::RDS::DBInstance',
    properties: {
      DBInstanceIdentifier: 'instance',
      DBInstanceClass: 'db.t4g.micro',
      Engine: 'postgres',
      AssociatedRoles: [{ RoleArn: 'arn:aws:iam::123456789012:role/r', FeatureName: 's3Import' }],
    },
    clients: [RDSClient],
    main: 'CreateDBInstanceCommand',
    mainAwsError: {
      name: 'DBInstanceAlreadyExistsFault',
      message: 'DB instance already exists',
    },
    aux: 'AddRoleToDBInstanceCommand',
    responses: {
      CreateDBInstanceCommand: { DBInstance: { DBInstanceIdentifier: 'instance' } },
      DescribeDBInstancesCommand: { DBInstances: [{ DBInstanceStatus: 'available' }] },
    },
  },
  {
    name: 'rds-parameter-group AWS::RDS::DBParameterGroup',
    provider: () => new EmulatorRDSParameterGroupProvider(new RDSProvider()),
    resourceType: 'AWS::RDS::DBParameterGroup',
    properties: {
      DBParameterGroupName: 'params',
      Family: 'postgres15',
      Description: 'Instance parameters',
      Parameters: { work_mem: '123' },
    },
    clients: [RDSClient],
    main: 'CreateDBParameterGroupCommand',
    mainAwsError: {
      name: 'DBParameterGroupAlreadyExistsFault',
      message: 'DB parameter group already exists',
    },
    aux: 'DescribeDBParametersCommand',
    auxCleanup: 'DeleteDBParameterGroupCommand',
    responses: {
      CreateDBParameterGroupCommand: { DBParameterGroup: { DBParameterGroupName: 'params' } },
    },
  },
  {
    name: 'efs AWS::EFS::FileSystem',
    provider: () => new EFSProvider(),
    resourceType: 'AWS::EFS::FileSystem',
    properties: { BackupPolicy: { Status: 'ENABLED' } },
    clients: [EFSClient],
    main: 'CreateFileSystemCommand',
    aux: 'PutBackupPolicyCommand',
    responses: {
      CreateFileSystemCommand: { FileSystemId: 'fs-1', CreationTime: new Date(), FileSystemArn: 'arn:aws:elasticfilesystem:us-east-1:123456789012:file-system/fs-1' },
      DescribeFileSystemsCommand: { FileSystems: [{ FileSystemId: 'fs-1', LifeCycleState: 'available' }] },
    },
  },
  {
    name: 'frauddetector-detector AWS::FraudDetector::Detector',
    provider: () => new FraudDetectorDetectorProvider(),
    resourceType: 'AWS::FraudDetector::Detector',
    properties: {
      DetectorId: 'd',
      EventType: {
        Name: 'e',
        Inline: true,
        EventVariables: [{ Name: 'v', Inline: true, DataSource: 'EVENT', DataType: 'STRING', DefaultValue: 'x' }],
        EntityTypes: [{ Name: 'n', Inline: true }],
        Labels: [{ Name: 'l', Inline: true }],
      },
      Rules: [
        { RuleId: 'r', DetectorId: 'd', Language: 'DETECTORPL', Expression: '$v == "a"', Outcomes: [{ Name: 'o', Inline: true }] },
      ],
    },
    clients: [FraudDetectorClient],
    main: 'PutDetectorCommand',
    aux: 'CreateVariableCommand',
    auxRunsFirst: true,
    mainCollisionNotRaised: 'PutDetector is an upsert; the read before it refuses a detector that exists',
  },
  {
    name: 'elbv2 AWS::ElasticLoadBalancingV2::LoadBalancer',
    provider: () => new ELBv2Provider(),
    resourceType: 'AWS::ElasticLoadBalancingV2::LoadBalancer',
    properties: {
      Name: 'lb',
      Subnets: ['subnet-1', 'subnet-2'],
      LoadBalancerAttributes: [{ Key: 'idle_timeout.timeout_seconds', Value: '30' }],
    },
    clients: [ElasticLoadBalancingV2Client],
    main: 'CreateLoadBalancerCommand',
    mainAwsError: { name: 'DuplicateLoadBalancerNameException', message: "A load balancer with the same name 'lb' exists, but with different settings" },
    aux: 'ModifyLoadBalancerAttributesCommand',
    responses: {
      CreateLoadBalancerCommand: {
        LoadBalancers: [{ LoadBalancerArn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/lb/1' }],
      },
    },
    env: { CDKD_NO_WAIT: 'true' },
  },
  {
    name: 'elbv2 AWS::ElasticLoadBalancingV2::TargetGroup',
    provider: () => new ELBv2Provider(),
    resourceType: 'AWS::ElasticLoadBalancingV2::TargetGroup',
    properties: {
      Name: 'tg',
      Protocol: 'HTTP',
      Port: 80,
      VpcId: 'vpc-1',
      TargetGroupAttributes: [{ Key: 'deregistration_delay.timeout_seconds', Value: '30' }],
    },
    clients: [ElasticLoadBalancingV2Client],
    main: 'CreateTargetGroupCommand',
    mainAwsError: { name: 'DuplicateTargetGroupNameException', message: "A target group with the same name 'tg' exists, but with different settings" },
    aux: 'ModifyTargetGroupAttributesCommand',
    responses: {
      CreateTargetGroupCommand: {
        TargetGroups: [{ TargetGroupArn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/tg/1' }],
      },
    },
  },
  {
    name: 'elbv2 AWS::ElasticLoadBalancingV2::Listener',
    provider: () => new ELBv2Provider(),
    resourceType: 'AWS::ElasticLoadBalancingV2::Listener',
    properties: {
      LoadBalancerArn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/lb/1',
      Port: 80,
      Protocol: 'HTTP',
      DefaultActions: [{ Type: 'fixed-response', FixedResponseConfig: { StatusCode: '200' } }],
      ListenerAttributes: [{ Key: 'routing.http.response.server.enabled', Value: 'false' }],
    },
    clients: [ElasticLoadBalancingV2Client],
    main: 'CreateListenerCommand',
    aux: 'ModifyListenerAttributesCommand',
    responses: {
      // go-to-k/cdkd#7433: the port is free before the create.
      DescribeListenersCommand: { Listeners: [] },
      CreateListenerCommand: {
        Listeners: [{ ListenerArn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/lb/1/2' }],
      },
    },
  },
  {
    // go-to-k/cdkd#4583: the port already had a listener before the create
    // (CreateListener is idempotent), so the wiring failure skips the cleanup
    // and throws through its own mark site. It is another record of this
    // stack's (a construct moved), which go-to-k/cdkd#7433 lets the create
    // land on.
    stackRecords: {
      Moved: {
        physicalId: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/lb/1/2',
        resourceType: 'AWS::ElasticLoadBalancingV2::Listener',
        properties: {},
      },
    },
    name: 'elbv2 AWS::ElasticLoadBalancingV2::Listener (port held before the create)',
    provider: () => new ELBv2Provider(),
    resourceType: 'AWS::ElasticLoadBalancingV2::Listener',
    properties: {
      LoadBalancerArn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/lb/1',
      Port: 80,
      Protocol: 'HTTP',
      DefaultActions: [{ Type: 'fixed-response', FixedResponseConfig: { StatusCode: '200' } }],
      ListenerAttributes: [{ Key: 'routing.http.response.server.enabled', Value: 'false' }],
    },
    clients: [ElasticLoadBalancingV2Client],
    main: 'CreateListenerCommand',
    aux: 'ModifyListenerAttributesCommand',
    responses: {
      DescribeListenersCommand: {
        Listeners: [
          {
            Port: 80,
            ListenerArn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/lb/1/2',
          },
        ],
      },
      CreateListenerCommand: {
        Listeners: [{ ListenerArn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/lb/1/2' }],
      },
    },
  },
  {
    name: 'eventbridge-bus AWS::Events::EventBus',
    provider: () => new EventBridgeBusProvider(),
    resourceType: 'AWS::Events::EventBus',
    properties: { Name: 'bus', Policy: { Version: '2012-10-17', Statement: [] } },
    clients: [EventBridgeClient],
    main: 'CreateEventBusCommand',
    aux: 'PutPermissionCommand',
    mainAwsError: {
      name: 'ResourceAlreadyExistsException',
      message: 'Event bus bus already exists.',
    },
    responses: {
      CreateEventBusCommand: { EventBusArn: 'arn:aws:events:us-east-1:123456789012:event-bus/bus' },
    },
  },
  {
    name: 'eventbridge-rule AWS::Events::Rule',
    provider: () => new EventBridgeRuleProvider(),
    resourceType: 'AWS::Events::Rule',
    properties: {
      Name: 'rule',
      ScheduleExpression: 'rate(1 hour)',
      Targets: [{ Id: 't1', Arn: 'arn:aws:sqs:us-east-1:123456789012:q' }],
    },
    clients: [EventBridgeClient],
    main: 'PutRuleCommand',
    aux: 'PutTargetsCommand',
    responses: { PutRuleCommand: { RuleArn: 'arn:aws:events:us-east-1:123456789012:rule/rule' } },
  },
  {
    name: 'iam-role AWS::IAM::Role',
    provider: () => new IAMRoleProvider(),
    resourceType: 'AWS::IAM::Role',
    properties: {
      RoleName: 'role',
      AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] },
      ManagedPolicyArns: ['arn:aws:iam::aws:policy/ReadOnlyAccess'],
    },
    clients: [IAMClient],
    main: 'CreateRoleCommand',
    mainAwsError: { name: 'EntityAlreadyExistsException', message: 'Role with name role already exists.' },
    aux: 'AttachRolePolicyCommand',
    responses: {
      CreateRoleCommand: { Role: { RoleName: 'role', RoleId: 'AROA1', Arn: 'arn:aws:iam::123456789012:role/role' } },
    },
  },
  {
    name: 'iam-user-group AWS::IAM::User',
    provider: () => new IAMUserGroupProvider(),
    resourceType: 'AWS::IAM::User',
    properties: { UserName: 'user', LoginProfile: { Password: 'Passw0rd!Passw0rd!' } },
    clients: [IAMClient],
    main: 'CreateUserCommand',
    mainAwsError: { name: 'EntityAlreadyExistsException', message: 'User with name user already exists.' },
    aux: 'CreateLoginProfileCommand',
    responses: { CreateUserCommand: { User: { UserName: 'user', Arn: 'arn:aws:iam::123456789012:user/user' } } },
  },
  {
    name: 'iam-user-group AWS::IAM::Group',
    provider: () => new IAMUserGroupProvider(),
    resourceType: 'AWS::IAM::Group',
    properties: { GroupName: 'group', ManagedPolicyArns: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] },
    clients: [IAMClient],
    main: 'CreateGroupCommand',
    mainAwsError: { name: 'EntityAlreadyExistsException', message: 'Group with name group already exists.' },
    aux: 'AttachGroupPolicyCommand',
    responses: { CreateGroupCommand: { Group: { GroupName: 'group', Arn: 'arn:aws:iam::123456789012:group/group' } } },
  },
  {
    name: 'iam-instance-profile AWS::IAM::InstanceProfile',
    provider: () => new IAMInstanceProfileProvider(),
    resourceType: 'AWS::IAM::InstanceProfile',
    properties: { InstanceProfileName: 'profile', Roles: ['role'] },
    clients: [IAMClient],
    main: 'CreateInstanceProfileCommand',
    mainAwsError: { name: 'EntityAlreadyExistsException', message: 'Instance Profile profile already exists.' },
    aux: 'AddRoleToInstanceProfileCommand',
    responses: {
      CreateInstanceProfileCommand: {
        InstanceProfile: { InstanceProfileName: 'profile', Arn: 'arn:aws:iam::123456789012:instance-profile/profile' },
      },
    },
  },
  {
    name: 'iam-managed-policy AWS::IAM::ManagedPolicy',
    provider: () => new IAMManagedPolicyProvider(),
    resourceType: 'AWS::IAM::ManagedPolicy',
    properties: {
      ManagedPolicyName: 'policy',
      PolicyDocument: { Version: '2012-10-17', Statement: [] },
      Roles: ['role'],
    },
    clients: [IAMClient],
    main: 'CreatePolicyCommand',
    mainAwsError: { name: 'EntityAlreadyExistsException', message: 'A policy called policy already exists. Duplicate names are not allowed.' },
    aux: 'AttachRolePolicyCommand',
    responses: { CreatePolicyCommand: { Policy: { Arn: 'arn:aws:iam::123456789012:policy/policy' } } },
  },
  {
    name: 'iam-access-key AWS::IAM::AccessKey',
    provider: () => new IAMAccessKeyProvider(),
    resourceType: 'AWS::IAM::AccessKey',
    properties: { UserName: 'user', Status: 'Inactive' },
    clients: [IAMClient],
    main: 'CreateAccessKeyCommand',
    aux: 'UpdateAccessKeyCommand',
    responses: {
      CreateAccessKeyCommand: { AccessKey: { AccessKeyId: 'AKIA1', SecretAccessKey: 'secret' } },
    },
  },
  {
    name: 'kms AWS::KMS::Key',
    provider: () => new KMSProvider(),
    resourceType: 'AWS::KMS::Key',
    properties: { EnableKeyRotation: true },
    clients: [KMSClient],
    main: 'CreateKeyCommand',
    aux: 'EnableKeyRotationCommand',
    responses: {
      CreateKeyCommand: { KeyMetadata: { KeyId: 'k1', Arn: 'arn:aws:kms:us-east-1:123456789012:key/k1' } },
    },
  },
  {
    // The destination policy is put after the destination exists.
    name: 'logs-delivery-destination AWS::Logs::DeliveryDestination',
    provider: () => new LogsDeliveryDestinationProvider(),
    resourceType: 'AWS::Logs::DeliveryDestination',
    properties: {
      Name: 'dst',
      DestinationResourceArn: 'arn:aws:logs:us-east-1:123456789012:log-group:lg',
      DeliveryDestinationPolicy: { DeliveryDestinationPolicy: { Version: '2012-10-17', Statement: [] } },
    },
    clients: [CloudWatchLogsClient],
    main: 'PutDeliveryDestinationCommand',
    aux: 'PutDeliveryDestinationPolicyCommand',
    responses: {
      PutDeliveryDestinationCommand: {
        deliveryDestination: { name: 'dst', arn: 'arn:aws:logs:us-east-1:123456789012:delivery-destination:dst' },
      },
    },
    notFound: {
      GetDeliveryDestinationCommand: { name: 'ResourceNotFoundException', message: 'not found' },
    },
  },
  {
    name: 'logs-loggroup AWS::Logs::LogGroup',
    provider: () => new LogsLogGroupProvider(),
    resourceType: 'AWS::Logs::LogGroup',
    properties: { LogGroupName: 'lg', RetentionInDays: 7 },
    clients: [CloudWatchLogsClient, STSClient],
    main: 'CreateLogGroupCommand',
    aux: 'PutRetentionPolicyCommand',
    responses: { GetCallerIdentityCommand: { Account: '123456789012' } },
    // go-to-k/cdkd#6655: refused (no longer adopted), so the main half runs.
    mainAwsError: {
      name: 'ResourceAlreadyExistsException',
      message: 'The specified log group already exists',
    },
  },
  {
    // The target group is the proxy's own; this resource's create is the
    // target REGISTRATION, and the pool-config call before it is auxiliary.
    name: 'rds-dbproxy-targetgroup AWS::RDS::DBProxyTargetGroup',
    provider: () => new RDSDBProxyTargetGroupProvider(),
    resourceType: 'AWS::RDS::DBProxyTargetGroup',
    properties: {
      DBProxyName: 'proxy',
      TargetGroupName: 'default',
      ConnectionPoolConfigurationInfo: { MaxConnectionsPercent: 50 },
      DBInstanceIdentifiers: ['db1'],
    },
    clients: [RDSClient],
    main: 'RegisterDBProxyTargetsCommand',
    aux: 'ModifyDBProxyTargetGroupCommand',
    auxRunsFirst: true,
  },
  {
    name: 's3-bucket AWS::S3::Bucket',
    provider: () => new S3BucketProvider(),
    resourceType: 'AWS::S3::Bucket',
    properties: { BucketName: 'bucket', VersioningConfiguration: { Status: 'Enabled' } },
    clients: [S3Client, STSClient],
    main: 'CreateBucketCommand',
    aux: 'PutBucketVersioningCommand',
    responses: { GetCallerIdentityCommand: { Account: '123456789012' } },
    // The us-east-1 create pre-flight must find no bucket: one it finds under
    // this explicit BucketName is refused as already held (go-to-k/cdkd#4684).
    notFound: {
      GetBucketLocationCommand: { name: 'NoSuchBucket', message: 'The specified bucket does not exist' },
    },
    mainCollisionNotRaised:
      'CreateBucket BucketAlreadyOwnedByYou is ADOPTED for a generated name, and for an explicit one ' +
      'refused with its own collision mark (go-to-k/cdkd#4684, pinned in ' +
      'providers/s3-bucket-explicit-name-held-4684.test.ts); BucketAlreadyExists is deliberately ' +
      'unclassified (#3816)',
  },
  {
    // PR #8389: a declared LoggingConfiguration is sent after
    // CreateVectorBucket returned (the create has no logging member).
    name: 's3-vectors AWS::S3Vectors::VectorBucket',
    provider: () => new S3VectorsProvider(),
    resourceType: 'AWS::S3Vectors::VectorBucket',
    properties: {
      VectorBucketName: 'vb',
      LoggingConfiguration: {
        TargetBucket: 'log-bucket',
        TargetPrefix: 'logs/',
        TargetObjectKeyFormat: { PartitionedPrefix: { PartitionDateSource: 'EventTime' } },
      },
    },
    clients: [S3VectorsClient],
    main: 'CreateVectorBucketCommand',
    aux: 'PutVectorBucketLoggingCommand',
    responses: {
      CreateVectorBucketCommand: { vectorBucketArn: 'arn:aws:s3vectors:us-east-1:123456789012:bucket/vb' },
    },
  },
  {
    name: 'servicediscovery AWS::ServiceDiscovery::Service',
    provider: () => new ServiceDiscoveryProvider(),
    resourceType: 'AWS::ServiceDiscovery::Service',
    properties: { Name: 'svc', NamespaceId: 'ns-1', ServiceAttributes: { K: 'v' } },
    clients: [ServiceDiscoveryClient, STSClient],
    main: 'CreateServiceCommand',
    mainAwsError: { name: 'ServiceAlreadyExists', message: 'Service already exists.' },
    aux: 'UpdateServiceAttributesCommand',
    responses: {
      CreateServiceCommand: {
        Service: { Id: 'srv-1', Arn: 'arn:aws:servicediscovery:us-east-1:123456789012:service/srv-1' },
      },
      GetCallerIdentityCommand: { Account: '123456789012' },
    },
  },
  {
    name: 'sns-topic AWS::SNS::Topic',
    provider: () => new SNSTopicProvider(),
    resourceType: 'AWS::SNS::Topic',
    properties: {
      TopicName: 'topic',
      Subscription: [{ Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:123456789012:q' }],
    },
    // STS: the lookup before the create (go-to-k/cdkd#4403) builds the ARN
    // the name maps to; GetTopicAttributes answering reads as "held".
    clients: [SNSClient, STSClient],
    main: 'CreateTopicCommand',
    aux: 'SubscribeCommand',
    responses: {
      CreateTopicCommand: { TopicArn: 'arn:aws:sns:us-east-1:123456789012:topic' },
      GetCallerIdentityCommand: { Account: '123456789012', Arn: 'arn:aws:iam::123456789012:user/u' },
    },
  },
  {
    // No main create at all: every AWS call acts on something other than the
    // custom resource. The handler invoke is failed here.
    name: 'custom-resource AWS::CloudFormation::CustomResource',
    provider: () => new CustomResourceProvider(),
    resourceType: 'AWS::CloudFormation::CustomResource',
    properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:handler' },
    clients: [LambdaClient, S3Client, SNSClient, STSClient],
    aux: 'InvokeCommand',
    auxRunsFirst: true,
    responses: {
      GetCallerIdentityCommand: { Account: '123456789012' },
      GetFunctionCommand: { Configuration: { State: 'Active', LastUpdateStatus: 'Successful' } },
    },
  },
  {
    // One site, behind a flag set when the zone is created or ADOPTED. The main half
    // uses the stand-in: Route 53 allows duplicate zone NAMES, and its own
    // `HostedZoneAlreadyExists` is a caller-reference replay that the provider
    // ADOPTS (#2039) and whose text says "already been created".
    name: 'route53 AWS::Route53::HostedZone',
    provider: () => new Route53Provider(),
    resourceType: 'AWS::Route53::HostedZone',
    properties: {
      Name: 'example.com',
      VPCs: [
        { VPCId: 'vpc-1', VPCRegion: 'us-east-1' },
        { VPCId: 'vpc-2', VPCRegion: 'us-east-1' },
      ],
      HostedZoneFeatures: { EnableAcceleratedRecovery: true },
    },
    clients: [Route53Client],
    main: 'CreateHostedZoneCommand',
    aux: 'AssociateVPCWithHostedZoneCommand',
    alsoAux: [
      {
        // A replayed create ADOPTS the zone the lost first attempt made (#2039);
        // the auxiliary failing after that is still not this zone's collision.
        command: 'AssociateVPCWithHostedZoneCommand',
        label: 'AssociateVPCWithHostedZoneCommand after an adopted replay',
        override: () => {
          let callerReference: unknown;
          return (name, input) => {
            if (name === 'CreateHostedZoneCommand') {
              callerReference = input['CallerReference'];
              throw awsSdkError(
                'A hosted zone has already been created with the specified caller reference.',
                'HostedZoneAlreadyExists'
              );
            }
            const zone = { Id: '/hostedzone/Z1', Name: 'example.com.', CallerReference: callerReference };
            if (name === 'ListHostedZonesByNameCommand') return { HostedZones: [zone], IsTruncated: false };
            if (name === 'GetHostedZoneCommand') {
              return { HostedZone: zone, DelegationSet: { NameServers: ['ns-1.awsdns-01.org'] } };
            }
            return undefined;
          };
        },
        mustSend: ['ListHostedZonesByNameCommand', 'GetHostedZoneCommand'],
      },
    ],
    responses: {
      CreateHostedZoneCommand: {
        HostedZone: { Id: '/hostedzone/Z1', Name: 'example.com.' },
        DelegationSet: { NameServers: ['ns-1.awsdns-01.org'] },
      },
    },
  },
  {
    // The Accelerated Recovery arm's own site: it throws its OWN
    // ProvisioningError, which the outer catch rethrows as-is, so the mark sits
    // on the raw error before that wrap (go-to-k/cdkd#2319: the wrap then does
    // not restate the collision).
    name: 'route53 AWS::Route53::HostedZone (Accelerated Recovery)',
    provider: () => new Route53Provider(),
    resourceType: 'AWS::Route53::HostedZone',
    properties: {
      Name: 'example.com',
      HostedZoneFeatures: { EnableAcceleratedRecovery: true },
    },
    clients: [Route53Client],
    main: 'CreateHostedZoneCommand',
    aux: 'UpdateHostedZoneFeaturesCommand',
    responses: {
      CreateHostedZoneCommand: {
        HostedZone: { Id: '/hostedzone/Z1', Name: 'example.com.' },
        DelegationSet: { NameServers: ['ns-1.awsdns-01.org'] },
      },
    },
  },
  {
    name: 'kinesis AWS::Kinesis::Stream',
    provider: () => new KinesisStreamProvider(),
    resourceType: 'AWS::Kinesis::Stream',
    properties: {
      Name: 'stream',
      ShardCount: 1,
      Tags: [{ Key: 'k', Value: 'v' }],
      RetentionPeriodHours: 48,
      StreamEncryption: { EncryptionType: 'KMS', KeyId: 'alias/aws/kinesis' },
      DesiredShardLevelMetrics: ['IncomingBytes'],
    },
    clients: [KinesisClient],
    main: 'CreateStreamCommand',
    mainAwsError: {
      name: 'ResourceInUseException',
      message: 'Stream stream under account 123456789012 already exists.',
    },
    // The tags ride on CreateStream (go-to-k/cdkd#4971), so no tag call follows it.
    aux: 'IncreaseStreamRetentionPeriodCommand',
    alsoAux: [
      'StartStreamEncryptionCommand',
      'EnableEnhancedMonitoringCommand',
      {
        // Below the 24-hour default (AWS refuses it, but create() sends it).
        command: 'DecreaseStreamRetentionPeriodCommand',
        patch: { RetentionPeriodHours: 12 },
      },
    ],
    responses: {
      // The ACTIVE wait polls DescribeStreamSummary (go-to-k/cdkd#6242).
      DescribeStreamSummaryCommand: {
        StreamDescriptionSummary: {
          StreamStatus: 'ACTIVE',
          StreamARN: 'arn:aws:kinesis:us-east-1:123456789012:stream/stream',
        },
      },
    },
  },
  {
    // One site, in the catch that already rolls a partial table back.
    name: 'dynamodb-table AWS::DynamoDB::Table',
    provider: () => new DynamoDBTableProvider(),
    resourceType: 'AWS::DynamoDB::Table',
    properties: {
      TableName: 'table',
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
      AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
      BillingMode: 'PAY_PER_REQUEST',
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
      KinesisStreamSpecification: {
        StreamArn: 'arn:aws:kinesis:us-east-1:123456789012:stream/s',
      },
      ContributorInsightsSpecification: { Enabled: true },
      StreamSpecification: {
        StreamViewType: 'NEW_IMAGE',
        Tags: [{ Key: 'k', Value: 'v' }],
        ResourcePolicy: {
          PolicyDocument: {
            Version: '2012-10-17',
            Statement: [
              {
                Effect: 'Allow',
                Principal: { AWS: 'arn:aws:iam::123456789012:root' },
                Action: 'dynamodb:GetRecords',
                Resource: '*',
              },
            ],
          },
        },
      },
    },
    clients: [DynamoDBClient],
    main: 'CreateTableCommand',
    mainAwsError: { name: 'ResourceInUseException', message: 'Table already exists: table' },
    aux: 'UpdateContinuousBackupsCommand',
    alsoAux: [
      'UpdateTimeToLiveCommand',
      'EnableKinesisStreamingDestinationCommand',
      'UpdateContributorInsightsCommand',
      {
        // The PER-INDEX setting: the same command, with an IndexName (#1782).
        command: 'UpdateContributorInsightsCommand',
        label: 'UpdateContributorInsightsCommand for an index',
        patch: {
          ContributorInsightsSpecification: undefined,
          GlobalSecondaryIndexes: [
            {
              IndexName: 'gsi',
              KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'ALL' },
              ContributorInsightsSpecification: { Enabled: true },
            },
          ],
        },
        failingInput: { IndexName: 'gsi' },
      },
      // The two stream members act on the STREAM arn (#3458).
      'TagResourceCommand',
      'PutResourcePolicyCommand',
    ],
    responses: {
      DescribeTableCommand: {
        Table: {
          TableStatus: 'ACTIVE',
          TableArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/table',
          TableId: 't1',
          LatestStreamArn:
            'arn:aws:dynamodb:us-east-1:123456789012:table/table/stream/2026-01-01T00:00:00.000',
        },
      },
      // The waits after the Kinesis enable and the Contributor Insights enable
      // read the settled state (#7132).
      DescribeKinesisStreamingDestinationCommand: {
        KinesisDataStreamDestinations: [
          {
            StreamArn: 'arn:aws:kinesis:us-east-1:123456789012:stream/s',
            DestinationStatus: 'ACTIVE',
          },
        ],
      },
      DescribeContributorInsightsCommand: { ContributorInsightsStatus: 'ENABLED' },
    },
  },
  {
    // One site, in the catch that already retires a partial table (#3877).
    // AWS's measured replica refusal ("...already existed as tables", #3569)
    // does not read as a collision, so the replica add uses the stand-in.
    name: 'dynamodb-globaltable AWS::DynamoDB::GlobalTable',
    provider: () => new DynamoDBGlobalTableProvider(),
    resourceType: 'AWS::DynamoDB::GlobalTable',
    properties: {
      TableName: 'table',
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
      AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
      BillingMode: 'PAY_PER_REQUEST',
      StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
      Replicas: [{ Region: 'us-east-1' }, { Region: 'us-west-2' }],
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
    },
    clients: [DynamoDBClient],
    main: 'CreateTableCommand',
    mainAwsError: { name: 'ResourceInUseException', message: 'Table already exists: table' },
    // `addReplica`'s UpdateTable, for the non-local replica.
    aux: 'UpdateTableCommand',
    alsoAux: [
      {
        // Local replica only, so no replica add runs ahead of it and the
        // partial-create cleanup has no replica to wait out.
        command: 'UpdateTimeToLiveCommand',
        patch: { Replicas: [{ Region: 'us-east-1' }] },
      },
    ],
    responses: {
      DescribeTableCommand: {
        Table: {
          TableStatus: 'ACTIVE',
          TableArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/table',
          TableId: 't1',
          LatestStreamArn:
            'arn:aws:dynamodb:us-east-1:123456789012:table/table/stream/2026-01-01T00:00:00.000',
        },
      },
    },
  },
  {
    // #3995: the group's metrics and notifications ride their own APIs after
    // CreateAutoScalingGroup; a failure there retires the group and is marked.
    name: 'asg AWS::AutoScaling::AutoScalingGroup',
    provider: () => new ASGProvider(),
    resourceType: 'AWS::AutoScaling::AutoScalingGroup',
    properties: {
      AutoScalingGroupName: 'asg',
      MinSize: 0,
      MaxSize: 1,
      MetricsCollection: [{ Granularity: '1Minute' }],
      NotificationConfigurations: [
        { TopicARN: 'arn:aws:sns:us-east-1:123456789012:t', NotificationTypes: ['x'] },
      ],
    },
    clients: [AutoScalingClient],
    main: 'CreateAutoScalingGroupCommand',
    mainAwsError: {
      name: 'AlreadyExists',
      message: 'AutoScalingGroup by this name already exists - A group with the name asg already exists',
    },
    aux: 'EnableMetricsCollectionCommand',
    alsoAux: ['PutNotificationConfigurationCommand'],
    responses: { DescribeAutoScalingGroupsCommand: { AutoScalingGroups: [] } },
  },
];

function stubClients(
  c: Case,
  failing: string,
  arm?: AuxArm
): { sent: string[]; failingInputs: Record<string, unknown>[] } {
  const sent: string[] = [];
  const failingInputs: Record<string, unknown>[] = [];
  const override = arm?.override?.();
  for (const client of c.clients) {
    vi.spyOn(client.prototype as Sendable, 'send').mockImplementation(async (command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      const input = (command as { input?: Record<string, unknown> }).input ?? {};
      sent.push(name);
      if (name === failing) {
        failingInputs.push(input);
        const real =
          failing === c.main ? c.mainAwsError : failing === c.aux ? c.auxAwsError : undefined;
        throw real !== undefined
          ? awsSdkError(real.message, real.name)
          : awsSdkError(`${COLLISION_TEXT}.`, 'AlreadyExistsException');
      }
      const missing = c.notFound?.[name];
      if (missing !== undefined) throw awsSdkError(missing.message, missing.name);
      const overridden = override?.(name, input);
      if (overridden !== undefined) return structuredClone(overridden);
      return structuredClone(c.responses?.[name] ?? {});
    });
  }
  return { sent, failingInputs };
}

async function createError(c: Case, patch?: Record<string, unknown>): Promise<unknown> {
  const properties = { ...c.properties, ...patch };
  for (const [k, v] of Object.entries(properties)) if (v === undefined) delete properties[k];
  const create = (): Promise<unknown> =>
    c.provider().create(LOGICAL_ID, c.resourceType, structuredClone(properties));
  return (
    c.stackRecords === undefined
      ? create()
      : withStackRecords(destroyStackRecordsView(c.stackRecords), create)
  ).then(
      () => undefined,
      (e: unknown) => e
    );
}

describe('auxiliary create failures do not classify as a name collision (#3826)', () => {
  beforeEach(() => {
    vi.stubEnv('AWS_REGION', 'us-east-1');
  });

  function applyEnv(c: Case): void {
    for (const [k, v] of Object.entries(c.env ?? {})) vi.stubEnv(k, v);
  }
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  describe.each(CASES)('$name', (c) => {
    const arms: AuxArm[] = [c.aux, ...(c.alsoAux ?? [])].map((a) =>
      typeof a === 'string' ? { command: a } : a
    );
    it.each(arms.map((arm) => [arm.label ?? arm.command, arm] as const))(`an "already exists" from %s is not credited to the resource`, async (_title, arm) => {
      applyEnv(c);
      const { sent, failingInputs } = stubClients(c, arm.command, arm);
      const error = await createError(c, arm.patch);

      // The auxiliary call was REACHED, after the main create succeeded (or,
      // for a call made before it, with the main create never sent).
      expect(sent).toContain(arm.command);
      for (const needed of arm.mustSend ?? []) expect(sent).toContain(needed);
      if (arm.command === c.aux && c.auxCleanup !== undefined) {
        expect(sent.slice(sent.indexOf(arm.command) + 1)).toContain(c.auxCleanup);
      }
      if (arm.failingInput !== undefined) {
        expect(failingInputs).toContainEqual(expect.objectContaining(arm.failingInput));
      }
      if (c.main !== undefined) {
        if (c.auxRunsFirst === true) expect(sent).not.toContain(c.main);
        else expect(sent).toContain(c.main);
      }
      expect(error).toBeInstanceOf(Error);
      // The generic stand-in is not AWS-authored, so the top-level message
      // still RELAYS its collision signature: nothing was reworded, and the
      // mark alone is what keeps the verdict false. An AWS-authored
      // `auxAwsError` is named by its class (go-to-k/cdkd#2319), and the wrap
      // does not restate its "already exists" for an auxiliary failure, so the
      // message carries no signature; the chain still holds AWS's text.
      const awsAuthored = c.auxAwsError !== undefined && arm.command === c.aux;
      expect(isNameCollisionError((error as Error).message)).toBe(!awsAuthored);
      if (awsAuthored) {
        expect(isNameCollisionError(((error as Error).cause as Error).message)).toBe(true);
      }
      expect(isNameCollisionErrorFrom(error, LOGICAL_ID)).toBe(false);
    });

    const main = c.main;
    it.skipIf(main === undefined || c.mainCollisionNotRaised !== undefined)(`an "already exists" from ${main ?? '(no main create)'} still classifies`, async () => {
      if (main === undefined) return;
      applyEnv(c);
      const { sent } = stubClients(c, main);
      const error = await createError(c);

      expect(sent).toContain(main);
      if (c.auxRunsFirst !== true) expect(sent).not.toContain(c.aux);
      expect(isNameCollisionErrorFrom(error, LOGICAL_ID)).toBe(true);
    });
  });
});

describe('markAuxiliaryFailure', () => {
  it('anchors the SDK error to an id no template can spell', () => {
    const aws = awsSdkError(`${COLLISION_TEXT}.`);
    const top = new ProvisioningError(`Failed: ${aws.message}`, 'AWS::X::Y', 'Owner', 'p', aws);
    expect(isNameCollisionErrorFrom(top, 'Owner')).toBe(true);

    expect(markAuxiliaryFailure(top, 'Owner')).toBe(top);

    expect(isNameCollisionErrorFrom(top, 'Owner')).toBe(false);
    // The owner's wrapper keeps its id; the mark lands on the link beneath it.
    expect(top.logicalId).toBe('Owner');
    expect((aws as { logicalId?: unknown }).logicalId).toBe(auxiliaryLogicalId('Owner'));
    expect(auxiliaryLogicalId('Owner')).not.toMatch(/^[A-Za-z0-9]+$/);
    // Non-enumerable: it never reaches a serialized record.
    expect(Object.keys(aws)).not.toContain('logicalId');
    expect(JSON.stringify(aws)).not.toContain('auxiliary');
  });

  it('marks a bare caught SDK error directly', () => {
    const aws = awsSdkError(`${COLLISION_TEXT}.`);
    markAuxiliaryFailure(aws, 'Owner');
    const top = new ProvisioningError(`Failed: ${aws.message}`, 'AWS::X::Y', 'Owner', 'p', aws);
    expect(isNameCollisionErrorFrom(top, 'Owner')).toBe(false);
  });

  it('marks beneath a chain of owner wrappers, at the depth the classifier walks', () => {
    const aws = awsSdkError(`${COLLISION_TEXT}.`);
    const inner = new ProvisioningError(`Inner: ${aws.message}`, 'AWS::X::Y', 'Owner', 'p', aws);
    const middle = new ProvisioningError(`Middle: ${aws.message}`, 'AWS::X::Y', 'Owner', 'p', inner);
    const outer = new ProvisioningError(`Outer: ${aws.message}`, 'AWS::X::Y', 'Owner', 'p', middle);
    // The SDK error sits at depth 4, the deepest link the classifier's
    // 5-link walk reads.
    const top = new ProvisioningError(`Failed: ${aws.message}`, 'AWS::X::Y', 'Owner', 'p', outer);
    expect(isNameCollisionErrorFrom(top, 'Owner')).toBe(true);

    markAuxiliaryFailure(top, 'Owner');

    expect(isNameCollisionErrorFrom(top, 'Owner')).toBe(false);
    expect((aws as { logicalId?: unknown }).logicalId).toBe(auxiliaryLogicalId('Owner'));
  });

  it('marks a non-Error link, which the classifier also reads', () => {
    // A plain object whose NAME the classifier credits on its own.
    const link = { name: 'DuplicateTargetGroupNameException', message: 'dup' };
    const top = new ProvisioningError('Failed: dup', 'AWS::X::Y', 'Owner', 'p', link as never);
    expect(isNameCollisionErrorFrom(top, 'Owner')).toBe(true);

    markAuxiliaryFailure(top, 'Owner');

    expect(isNameCollisionErrorFrom(top, 'Owner')).toBe(false);
  });

  it('is idempotent: a marked chain gains no second mark', () => {
    const below = awsSdkError(`${COLLISION_TEXT}.`);
    const aws = Object.assign(awsSdkError(`${COLLISION_TEXT}.`), { cause: below });
    markAuxiliaryFailure(aws, 'Owner');
    markAuxiliaryFailure(aws, 'Other');
    expect((aws as { logicalId?: unknown }).logicalId).toBe(auxiliaryLogicalId('Owner'));
    expect(Object.getOwnPropertyDescriptor(below, 'logicalId')).toBeUndefined();
  });

  it('leaves primitives, frozen errors and a fixed non-string logicalId alone, without throwing', () => {
    expect(markAuxiliaryFailure('text', 'Owner')).toBe('text');
    expect(markAuxiliaryFailure(undefined, 'Owner')).toBeUndefined();

    const frozen = Object.freeze(awsSdkError(`${COLLISION_TEXT}.`));
    expect(markAuxiliaryFailure(frozen, 'Owner')).toBe(frozen);
    expect((frozen as { logicalId?: unknown }).logicalId).toBeUndefined();

    const fixed = awsSdkError(`${COLLISION_TEXT}.`);
    Object.defineProperty(fixed, 'logicalId', { value: 7, configurable: false });
    expect(markAuxiliaryFailure(fixed, 'Owner')).toBe(fixed);
    expect((fixed as { logicalId?: unknown }).logicalId).toBe(7);
  });
});

/**
 * Population fence: every `markAuxiliaryFailure(` call site in a provider file
 * has a CASES row for that file, and every row's file has as many sites. A new
 * wiring without a case, or a case whose site was deleted, fails here.
 *
 * The scan runs once at collection time over the REAL tree.
 */
const PROVIDERS_DIR = join(import.meta.dirname, '../../../src/provisioning/providers');
const MARK_CALL = /\bmarkAuxiliaryFailure\(/g;
const markSitesByFile: ReadonlyMap<string, number> = new Map(
  readdirSync(PROVIDERS_DIR)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => {
      // Comments are BLANKED by a real parser, not dropped by line: a call
      // after a closed block comment on the same line is still a site. A
      // provider's companion files (scripts/provider-companion-files.ts) hold
      // code split out of it, so their sites are the provider's sites.
      const code = [join(PROVIDERS_DIR, f), ...companionFiles(join(PROVIDERS_DIR, f))]
        .flatMap((path) => codeLines(readFileSync(path, 'utf8'), path).map((l) => l.text))
        .join('\n');
      return [f, code.match(MARK_CALL)?.length ?? 0] as const;
    })
    .filter(([, n]) => n > 0)
);

describe('the wiring and the CASES table cover the same population (#3826)', () => {
  it(
    'has one CASES row per markAuxiliaryFailure call site, file by file',
    () => {
      const casesByFile = new Map<string, number>();
      for (const c of CASES) {
        const file = `${c.name.split(' ')[0]}-provider.ts`;
        casesByFile.set(file, (casesByFile.get(file) ?? 0) + 1);
      }
      // Floors: an empty or collapsed scan would make the equality vacuous.
      expect(markSitesByFile.size).toBeGreaterThanOrEqual(20);
      expect([...markSitesByFile.values()].reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(30);
      expect(Object.fromEntries([...casesByFile].sort())).toEqual(
        Object.fromEntries([...markSitesByFile].sort())
      );
      // The label's stem must name the file the case's provider class lives
      // in, or swapping two labels keeps every per-file count equal.
      const misfiled = CASES.filter((c) => {
        const file = `${c.name.split(' ')[0]}-provider.ts`;
        const source = readFileSync(join(PROVIDERS_DIR, file), 'utf8');
        return !source.includes(`export class ${c.provider().constructor.name} `);
      }).map((c) => c.name);
      expect(misfiled).toEqual([]);
    },
    CONTENDED_CASE_TIMEOUT_MS
  );
});

describe('the mark survives maskSecretsInError (auxiliary-failure.ts header)', () => {
  it('keeps the anchor on the masked clone', () => {
    const aws = awsSdkError(`${COLLISION_TEXT} for s3cr3tvalue.`);
    const top = new ProvisioningError(`Failed: ${aws.message}`, 'AWS::X::Y', 'Owner', 'p', aws);
    markAuxiliaryFailure(top, 'Owner');

    const masked = maskSecretsInError(top, new Map(), (t) => t.replace('s3cr3tvalue', '***'));

    // A real clone: the masking rewrote the chain rather than returning it.
    expect(masked).not.toBe(top);
    const maskedCause = masked.cause as Error;
    expect(maskedCause).not.toBe(aws);
    expect(maskedCause.message).not.toContain('s3cr3tvalue');
    expect(Object.getOwnPropertyDescriptor(maskedCause, 'logicalId')).toMatchObject({
      value: auxiliaryLogicalId('Owner'),
      enumerable: false,
    });
    expect(isNameCollisionError(masked.message)).toBe(true);
    expect(isNameCollisionErrorFrom(masked, 'Owner')).toBe(false);
  });
});
