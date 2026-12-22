import * as cdk from 'aws-cdk-lib';
import * as path from 'node:path';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as appsync from 'aws-cdk-lib/aws-appsync';
import * as apigwv2_integ from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';

// covers: AWS::Lambda::Permission
export class ExportStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const suffix = cdk.Names.uniqueResourceName(this, { maxLength: 8 }).toLowerCase();

    const envParam = new cdk.CfnParameter(this, 'Environment', {
      type: 'String',
      default: 'test',
      description: 'Environment name (used by parameter-override variant).',
    });

    const bucket = new s3.Bucket(this, 'Bucket', {
      bucketName: `cdkd-export-test-${process.env['CDKD_TEST_EXPORT_BUCKET_ID'] ?? suffix}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
      versioned: false,
    });

    // No `topicName` on purpose: covers export of an auto-generated name.
    const topic = new sns.Topic(this, 'Topic');

    const role = new iam.Role(this, 'CRRole', {
      roleName: `cdkd-export-test-${suffix}`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    new iam.Policy(this, 'InlinePolicy', {
      policyName: `cdkd-export-inline-${suffix}`,
      statements: [
        new iam.PolicyStatement({
          actions: ['logs:PutLogEvents'],
          resources: ['*'],
        }),
      ],
      roles: [role],
    });

    // Must PUT a cfn-response to event.ResponseURL, or CloudFormation operations hang until the
    // 1-hour timeout.
    const handler = new lambda.Function(this, 'CRHandler', {
      functionName: `cdkd-export-test-${suffix}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      role,
      code: lambda.Code.fromInline(`
        const https = require('https');
        const url = require('url');
        exports.handler = async (event) => {
          console.log('CR event:', JSON.stringify(event));
          const physicalId = 'cdkd-export-test-cr-${suffix}';
          if (event.ResponseURL) {
            const responseBody = JSON.stringify({
              Status: 'SUCCESS',
              Reason: 'OK',
              PhysicalResourceId: physicalId,
              StackId: event.StackId,
              RequestId: event.RequestId,
              LogicalResourceId: event.LogicalResourceId,
              Data: { Ack: 'ok' },
            });
            const parsedUrl = url.parse(event.ResponseURL);
            await new Promise((resolve, reject) => {
              const req = https.request(
                {
                  hostname: parsedUrl.hostname,
                  port: 443,
                  path: parsedUrl.path,
                  method: 'PUT',
                  headers: {
                    'content-type': '',
                    'content-length': responseBody.length,
                  },
                },
                (res) => {
                  res.on('data', () => {});
                  res.on('end', () => resolve());
                }
              );
              req.on('error', reject);
              req.write(responseBody);
              req.end();
            });
          }
          // Idempotent return value (cdkd's return-value fast path).
          return { PhysicalResourceId: physicalId, Data: { Ack: 'ok' } };
        };
      `),
      timeout: cdk.Duration.seconds(30),
    });

    new cdk.CustomResource(this, 'TestCR', {
      serviceToken: handler.functionArn,
      properties: {
        Marker: 'cdkd-export-integ',
        BucketName: bucket.bucketName,
        TopicArn: topic.topicArn,
      },
    });

    const worker = new lambda.Function(this, 'Worker', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => 1;'),
    });
    bucket.grantRead(worker);
    const site = new s3deploy.BucketDeployment(this, 'Site', {
      sources: [s3deploy.Source.asset(path.join(import.meta.dirname, '..', 'site'))],
      destinationBucket: bucket,
      destinationKeyPrefix: 'site/',
      // The handler will not empty a CDK-tagged owned bucket, so verify.sh empties it before
      // teardown.
      retainOnDelete: false,
      logGroup: new logs.LogGroup(this, 'SiteHandlerLogs', {
        retention: logs.RetentionDays.ONE_DAY,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
    });
    worker.addEnvironment('DEPLOYED_BUCKET', site.deployedBucket.bucketName);

    const httpApi = new apigwv2.HttpApi(this, 'HttpApi', {
      apiName: `cdkd-export-test-${suffix}`,
    });
    httpApi.addRoutes({
      path: '/echo',
      methods: [apigwv2.HttpMethod.GET],
      integration: new apigwv2_integ.HttpLambdaIntegration('EchoIntegration', handler),
    });

    // L1 only: L2 adds a schema resource that blocks export. Don't write its type name; the
    // coverage generator counts literals.
    const graphqlApi = new appsync.CfnGraphQLApi(this, 'GraphqlApi', {
      name: `cdkd-export-test-${suffix}`,
      authenticationType: 'API_KEY',
    });
    new appsync.CfnApiKey(this, 'GraphqlApiKey', { apiId: graphqlApi.attrApiId });

    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.199.0.0/16',
      tags: [{ key: 'Name', value: `cdkd-export-test-${suffix}` }],
    });
    const igw = new ec2.CfnInternetGateway(this, 'Igw', {
      tags: [{ key: 'Name', value: `cdkd-export-test-${suffix}` }],
    });
    const igwAttachment = new ec2.CfnVPCGatewayAttachment(this, 'IgwAttachment', {
      vpcId: vpc.ref,
      internetGatewayId: igw.ref,
    });
    const routeTable = new ec2.CfnRouteTable(this, 'RouteTable', { vpcId: vpc.ref });

    const ipv6Cidr = new ec2.CfnVPCCidrBlock(this, 'Ipv6Cidr', {
      vpcId: vpc.ref,
      amazonProvidedIpv6CidrBlock: true,
    });

    const defaultRoute = new ec2.CfnRoute(this, 'DefaultRoute', {
      routeTableId: routeTable.ref,
      destinationCidrBlock: '0.0.0.0/0',
      gatewayId: igw.ref,
    });
    defaultRoute.addDependency(igwAttachment);

    const defaultRouteV6 = new ec2.CfnRoute(this, 'DefaultRouteV6', {
      routeTableId: routeTable.ref,
      destinationIpv6CidrBlock: '::/0',
      gatewayId: igw.ref,
    });
    defaultRouteV6.addDependency(igwAttachment);
    // The IPv6 CIDR must be associated before a ::/0 route can reference it.
    defaultRouteV6.addDependency(ipv6Cidr);

    new ec2.CfnEIP(this, 'Eip', {
      domain: 'vpc',
      tags: [{ key: 'Name', value: `cdkd-export-test-${suffix}` }],
    });

    // Don't spell untested CFn type names here: the coverage generator counts any literal in this
    // file as covered.
    const ingressSg = new ec2.CfnSecurityGroup(this, 'IngressSg', {
      groupDescription: `cdkd-export-test-${suffix} sgr- identifier probe`,
      vpcId: vpc.ref,
    });
    new ec2.CfnSecurityGroupIngress(this, 'SgIngress', {
      groupId: ingressSg.attrGroupId,
      ipProtocol: 'tcp',
      fromPort: 443,
      toPort: 443,
      cidrIp: '10.199.0.0/16',
      description: 'HTTPS from within the fixture VPC',
    });

    new lambda.CfnEventInvokeConfig(this, 'HandlerEventInvokeConfig', {
      functionName: handler.functionName,
      qualifier: '$LATEST',
      maximumRetryAttempts: 1,
    });

    new cdk.CfnOutput(this, 'BucketName', { value: bucket.bucketName });
    new cdk.CfnOutput(this, 'WorkerRoleName', { value: worker.role!.roleName });
    new cdk.CfnOutput(this, 'TopicArn', { value: topic.topicArn });
    new cdk.CfnOutput(this, 'HttpApiUrl', { value: httpApi.apiEndpoint });
    // This output references the parameter so CDK does not prune it.
    new cdk.CfnOutput(this, 'EnvironmentValue', { value: envParam.valueAsString });
  }
}
