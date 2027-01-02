import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

const NAME = 'CdkdDriftDeclaredEmpty';

/** Every declared value here reads back as absent, as AWS's default, or in AWS's own spelling. */
export class DriftDeclaredEmptyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const made: cdk.CfnResource[] = [];
    const add = (logicalId: string, type: string, properties: object): cdk.CfnResource => {
      const resource = new cdk.CfnResource(this, logicalId, { type, properties });
      made.push(resource);
      return resource;
    };
    const role = new iam.Role(this, 'Role', {
      assumedBy: new iam.CompositePrincipal(
        new iam.ServicePrincipal('lambda.amazonaws.com'),
        new iam.ServicePrincipal('codebuild.amazonaws.com')
      ),
    });

    add('Zone', 'AWS::Route53::HostedZone', { Name: 'CdkdDriftEmpty.Example.net' });
    add('User', 'AWS::IAM::User', { Tags: [] });
    add('Repo', 'AWS::ECR::Repository', {
      LifecyclePolicy: {},
      EncryptionConfiguration: { EncryptionType: 'AES256', KmsKey: '' },
    });
    add('Cluster', 'AWS::ECS::Cluster', { ClusterSettings: [], Configuration: {} });
    add('Task', 'AWS::ECS::TaskDefinition', {
      Family: NAME,
      ContainerDefinitions: [{ Name: 'app', Image: 'busybox', Memory: 128 }],
      RuntimePlatform: {},
    });
    add('Table', 'AWS::DynamoDB::Table', {
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
      BillingMode: 'PAY_PER_REQUEST',
      SSESpecification: { SSEEnabled: false },
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: false },
      OnDemandThroughput: {},
    });
    add('Fn', 'AWS::Lambda::Function', {
      Runtime: 'nodejs22.x',
      Handler: 'index.handler',
      Role: role.roleArn,
      Code: { ZipFile: 'exports.handler = async () => "ok";' },
      KmsKeyArn: '',
      FileSystemConfigs: [],
      Environment: { Variables: { BLANK: '', KEPT: 'x' } },
    });
    add('Param', 'AWS::SSM::Parameter', { Type: 'String', Value: 'a', Policies: '' });
    add('Build', 'AWS::CodeBuild::Project', {
      Artifacts: { Type: 'NO_ARTIFACTS' },
      Environment: {
        ComputeType: 'BUILD_GENERAL1_SMALL',
        Image: 'aws/codebuild/standard:7.0',
        Type: 'LINUX_CONTAINER',
      },
      ServiceRole: role.roleArn,
      Source: { Type: 'NO_SOURCE', BuildSpec: 'version: 0.2\nphases: {build: {commands: [ls]}}' },
      EncryptionKey: '',
    });
    add('Graph', 'AWS::AppSync::GraphQLApi', {
      Name: NAME,
      AuthenticationType: 'API_KEY',
      EnvironmentVariables: {},
      LambdaAuthorizerConfig: {},
    });

    const topic = add('Topic', 'AWS::SNS::Topic', {});
    const inbox = add('Inbox', 'AWS::SQS::Queue', {});
    add('Subscription', 'AWS::SNS::Subscription', {
      TopicArn: topic.ref,
      Protocol: 'sqs',
      Endpoint: inbox.getAtt('Arn'),
      FilterPolicy: {},
    });

    const vpc = add('Vpc', 'AWS::EC2::VPC', { CidrBlock: '10.97.0.0/24' });
    const acl = add('Acl', 'AWS::EC2::NetworkAcl', { VpcId: vpc.ref });
    add('AclEntry', 'AWS::EC2::NetworkAclEntry', {
      NetworkAclId: acl.ref,
      RuleNumber: 100,
      Protocol: -1,
      RuleAction: 'ALLOW',
      CidrBlock: '0.0.0.0/0',
    });

    const api = add('Api', 'AWS::ApiGateway::RestApi', { Name: NAME });
    const method = add('Method', 'AWS::ApiGateway::Method', {
      RestApiId: api.ref,
      ResourceId: api.getAtt('RootResourceId'),
      HttpMethod: 'GET',
      AuthorizationType: 'NONE',
      Integration: {
        Type: 'MOCK',
        RequestParameters: {},
        RequestTemplates: {},
        IntegrationResponses: [],
      },
    });
    const deployment = add('Deployment', 'AWS::ApiGateway::Deployment', { RestApiId: api.ref });
    deployment.addResourceDependency(method);
    add('Stage', 'AWS::ApiGateway::Stage', {
      RestApiId: api.ref,
      DeploymentId: deployment.ref,
      StageName: 'test',
      AccessLogSetting: {},
      CanarySetting: {},
      MethodSettings: [],
    });
    const http = add('Http', 'AWS::ApiGatewayV2::Api', { Name: NAME, ProtocolType: 'HTTP' });
    add('HttpIntegration', 'AWS::ApiGatewayV2::Integration', {
      ApiId: http.ref,
      IntegrationType: 'HTTP_PROXY',
      IntegrationMethod: 'GET',
      IntegrationUri: 'https://example.com',
      PayloadFormatVersion: '1.0',
      Description: '',
      RequestParameters: {},
      ResponseParameters: {},
    });

    // SQS refuses a delay above 900 seconds, after every other resource exists.
    const last = new cdk.CfnResource(this, 'Last', {
      type: 'AWS::SQS::Queue',
      properties: { DelaySeconds: process.env.CDKD_TEST_FIXED === 'true' ? 1 : 100000 },
    });
    for (const resource of made) last.addResourceDependency(resource);
  }
}
