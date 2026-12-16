import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as docdb from 'aws-cdk-lib/aws-docdb';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as events from 'aws-cdk-lib/aws-events';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as stepfunctions from 'aws-cdk-lib/aws-stepfunctions';
import type { Construct } from 'constructs';

/**
 * Run this fixture's Lambdas at the HOST's CPU architecture: cdkd local pins
 * `docker --platform` to the declared `Architectures`, and the CDK default
 * X86_64 runs under emulation on an arm64 host
 * (`tests/unit/integ-fixture-host-architecture.test.ts`).
 */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

// Writes one item and reads it back, so a run proves both the table name
// --from-state handed in and that the call reached the emulator's DynamoDB.
const TABLE_HANDLER = `
const { DynamoDBClient, PutItemCommand, GetItemCommand } = require('@aws-sdk/client-dynamodb');
const ddb = new DynamoDBClient({});
exports.handler = async () => {
  const TableName = process.env.TABLE_NAME;
  await ddb.send(new PutItemCommand({ TableName, Item: { id: { S: 'k1' }, v: { S: process.env.VERSION } } }));
  const r = await ddb.send(new GetItemCommand({ TableName, Key: { id: { S: 'k1' } } }));
  return { table: TableName, stored: r.Item && r.Item.v.S, version: process.env.VERSION };
};
`;

// Sends a message carrying the request path and receives it back: the queue
// URL comes from --from-state, and the round trip only succeeds if the SQS
// calls stayed on the emulator.
const API_HANDLER = `
const { SQSClient, SendMessageCommand, ReceiveMessageCommand } = require('@aws-sdk/client-sqs');
const sqs = new SQSClient({});
exports.handler = async (event) => {
  const QueueUrl = process.env.QUEUE_URL;
  await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: 'via ' + event.rawPath }));
  const r = await sqs.send(new ReceiveMessageCommand({ QueueUrl, WaitTimeSeconds: 2 }));
  return { statusCode: 200, body: JSON.stringify({ got: (r.Messages || []).map((m) => m.Body) }) };
};
`;

/**
 * The documented `--aws-emulator` loop (docs/aws-emulator.md): deploy into a
 * local AWS Emulator, run the code with `cdkd local` against what was
 * deployed, redeploy a change, destroy.
 *
 * - A table + function (`cdkd local invoke --from-state`), UPDATED in place
 *   under CDKD_TEST_UPDATE=true: a GSI, more memory, a new VERSION env value.
 * - A queue + HTTP API (`cdkd local start-api --from-state`).
 * - A bucket with `autoDeleteObjects` + a `BucketDeployment`: their custom
 *   resources run in the Lambda runtime image on the host, not in the
 *   emulator's own runtime.
 * - A NestedStack holding a second table + function.
 * - An Aurora cluster and a PostgreSQL instance with custom parameter groups
 *   whose rds.force_ssl values change in place under CDKD_TEST_UPDATE=true.
 * - A secret attached to the cluster, then to the instance under
 *   CDKD_TEST_UPDATE=true: the attachment writes the target's connection
 *   information into the secret (go-to-k/cdkd#8349); then renamed, then
 *   removed, under CDKD_TEST_SECRET_ATTACHMENT.
 * - A second secret with a rotation schedule and a resource policy, both
 *   changed under CDKD_TEST_UPDATE=true and removed under
 *   CDKD_TEST_SECRET_ATTACHMENT=removed (go-to-k/cdkd#8351).
 * - A Step Functions activity, a type AWS Emulator's Cloud Control stores without creating:
 *   the deploy warns about it (go-to-k/cdkd#8351).
 * - Two published versions of a function and an alias on the first, with
 *   routing to the second and provisioned concurrency; CDKD_TEST_UPDATE=true
 *   moves the alias to the second version and drops both, and
 *   CDKD_TEST_SECRET_ATTACHMENT=removed removes the alias and the second
 *   version (go-to-k/cdkd#8357).
 * - An event bus renamed under CDKD_TEST_UPDATE=true: `Name` is create-only
 *   with no hand replacement rule, and the emulator's registry answers a stub
 *   schema for the type, so only cdkd's committed snapshot says it replaces
 *   (go-to-k/cdkd#8366). A second bus named after it is replaced with it.
 *
 * covers: AWS::DynamoDB::Table
 * covers: AWS::Lambda::Function
 * covers: AWS::SQS::Queue
 * covers: AWS::ApiGatewayV2::Api
 * covers: AWS::S3::Bucket
 * covers: Custom::CDKBucketDeployment
 * covers: Custom::S3AutoDeleteObjects
 * covers: AWS::CloudFormation::Stack
 * covers: AWS::RDS::DBClusterParameterGroup
 * covers: AWS::RDS::DBParameterGroup
 * covers: AWS::RDS::DBCluster
 * covers: AWS::RDS::DBInstance
 * covers: AWS::SecretsManager::Secret
 * covers: AWS::SecretsManager::SecretTargetAttachment
 * covers: AWS::DocDB::DBCluster
 * covers: AWS::SecretsManager::RotationSchedule
 * covers: AWS::SecretsManager::ResourcePolicy
 * covers: AWS::Lambda::Permission
 * covers: AWS::StepFunctions::Activity
 * covers: AWS::Lambda::Version
 * covers: AWS::Lambda::Alias
 * - An application load balancer whose listener has one rule: CDKD_TEST_UPDATE=true
 *   changes its priority, condition, action, transforms and tag, a failing
 *   deploy flips it for `cdkd rollback` to revert, CDKD_TEST_SECRET_ATTACHMENT
 *   =renamed resets its transforms and =removed removes it. AWS Emulator's
 *   Cloud Control stores a rule without creating it, so cdkd creates it with
 *   the ELBv2 API (go-to-k/cdkd#8391).
 *
 * covers: AWS::Events::EventBus
 * covers: AWS::EC2::VPC
 * covers: AWS::EC2::InternetGateway
 * covers: AWS::EC2::VPCGatewayAttachment
 * covers: AWS::EC2::Subnet
 * covers: AWS::ElasticLoadBalancingV2::LoadBalancer
 * covers: AWS::ElasticLoadBalancingV2::TargetGroup
 * covers: AWS::ElasticLoadBalancingV2::Listener
 * covers: AWS::ElasticLoadBalancingV2::ListenerRule
 *
 * With CDKD_TEST_OIDC_CERT_ARN (verify.sh imports a self-signed certificate
 * into the emulator and exports it for every phase), an HTTPS listener and an
 * `authenticate-oidc` rule (go-to-k/cdkd#8391).
 */
export class LocalAwsEmulatorStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const table = new dynamodb.Table(this, 'Table', {
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    if (update) {
      table.addGlobalSecondaryIndex({
        indexName: 'byV',
        partitionKey: { name: 'v', type: dynamodb.AttributeType.STRING },
      });
    }
    const tableFn = new lambda.Function(this, 'TableFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromInline(TABLE_HANDLER),
      memorySize: update ? 256 : 128,
      environment: { TABLE_NAME: table.tableName, VERSION: update ? 'v2' : 'v1' },
    });
    table.grantReadWriteData(tableFn);

    const queue = new sqs.Queue(this, 'Queue', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    const apiFn = new lambda.Function(this, 'ApiFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromInline(API_HANDLER),
      environment: { QUEUE_URL: queue.queueUrl },
    });
    queue.grantSendMessages(apiFn);
    queue.grantConsumeMessages(apiFn);
    const api = new apigwv2.HttpApi(this, 'HttpApi');
    api.addRoutes({ path: '/send', integration: new HttpLambdaIntegration('SendInt', apiFn) });

    const bucket = new s3.Bucket(this, 'Bucket', {
      autoDeleteObjects: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    new s3deploy.BucketDeployment(this, 'Site', {
      destinationBucket: bucket,
      sources: [s3deploy.Source.asset(path.join(import.meta.dirname, '..', 'site'))],
    });

    const inner = new cdk.NestedStack(this, 'Inner');
    const innerTable = new dynamodb.Table(inner, 'Table', {
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const innerFn = new lambda.Function(inner, 'TableFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromInline(TABLE_HANDLER),
      environment: { TABLE_NAME: innerTable.tableName, VERSION: 'nested' },
    });
    innerTable.grantReadWriteData(innerFn);

    // The fixture's RDS APIs are served by the emulator. This default is a dummy value.
    const dbPassword = new cdk.CfnParameter(this, 'DbPassword', {
      type: 'String',
      noEcho: true,
      default: 'cdkd-emulator-fixture-only',
    });
    const parameters = { 'rds.force_ssl': update ? '0' : '1' };
    const clusterGroup = new rds.CfnDBClusterParameterGroup(this, 'ClusterParameterGroup', {
      family: 'aurora-postgresql15',
      description: 'Emulator Aurora PostgreSQL parameter group',
      parameters,
    });
    const replay = process.env.CDKD_TEST_GROUP_REPLAY;
    const instanceGroup = new rds.CfnDBParameterGroup(this, 'InstanceParameterGroup', {
      family: 'postgres15',
      description: 'Emulator PostgreSQL parameter group',
      parameters: replay === 'omit' ? undefined : replay === 'fail'
        ? { 'rds.force_ssl': '1', log_min_duration_statement: '200' }
        : parameters,
    });
    if (replay === 'fail') {
      // Fail only after changing the instance group. The emulator has no
      // such group, so the journal can replay the preceding update.
      const missing = new rds.CfnDBInstance(this, 'MissingGroupInstance', {
        engine: 'postgres',
        engineVersion: '15',
        dbInstanceClass: 'db.t4g.micro',
        allocatedStorage: '20',
        dbParameterGroupName: 'cdkd-intentionally-absent',
        masterUsername: 'cdkd',
        masterUserPassword: dbPassword.valueAsString,
      });
      missing.addDependency(instanceGroup);
      missing.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }
    const cluster = new rds.CfnDBCluster(this, 'DbCluster', {
      engine: 'aurora-postgresql',
      engineVersion: '15',
      dbClusterParameterGroupName: clusterGroup.ref,
      masterUsername: 'cdkd',
      masterUserPassword: dbPassword.valueAsString,
    });
    const instance = new rds.CfnDBInstance(this, 'DbInstance', {
      engine: 'postgres',
      engineVersion: '15',
      dbInstanceClass: 'db.t4g.micro',
      allocatedStorage: '20',
      dbParameterGroupName: instanceGroup.ref,
      masterUsername: 'cdkd',
      masterUserPassword: dbPassword.valueAsString,
    });
    // go-to-k/cdkd#8349: the attachment adds the target's engine, host, port
    // and identifier to this secret; the update moves it to the instance.
    const dbSecret = new secretsmanager.CfnSecret(this, 'DbSecret', {
      secretString: cdk.Fn.join('', [
        '{"username":"cdkd","password":"',
        dbPassword.valueAsString,
        '"}',
      ]),
    });
    // CDKD_TEST_SECRET_ATTACHMENT=renamed gives the attachment a new logical
    // id (created before the old one is deleted, both on one secret);
    // =removed drops it, which removes its keys from the secret.
    const attachmentMode = process.env.CDKD_TEST_SECRET_ATTACHMENT;
    if (attachmentMode !== 'removed') {
      const attachmentId = attachmentMode === 'renamed' ? 'DbSecretAttachmentRenamed' : 'DbSecretAttachment';
      new secretsmanager.CfnSecretTargetAttachment(this, attachmentId, {
        secretId: dbSecret.ref,
        targetId: update ? instance.ref : cluster.ref,
        targetType: update ? 'AWS::RDS::DBInstance' : 'AWS::RDS::DBCluster',
      });
    }
    dbSecret.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    // A DocumentDB cluster's attachment writes `engine: mongo` (#8349).
    const docSecret = new secretsmanager.CfnSecret(this, 'DocDbSecret', {
      secretString: cdk.Fn.join('', [
        '{"username":"cdkd","password":"',
        dbPassword.valueAsString,
        '"}',
      ]),
    });
    const docCluster = new docdb.CfnDBCluster(this, 'DocDbCluster', {
      masterUsername: 'cdkd',
      masterUserPassword: dbPassword.valueAsString,
    });
    new secretsmanager.CfnSecretTargetAttachment(this, 'DocDbSecretAttachment', {
      secretId: docSecret.ref,
      targetId: docCluster.ref,
      targetType: 'AWS::DocDB::DBCluster',
    });
    docSecret.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    docCluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    // go-to-k/cdkd#8351: rotation and a resource policy reach the secret.
    // RotateImmediatelyOnUpdate false: this function only answers the test
    // step, so an immediate rotation would never finish.
    const rotatedSecret = new secretsmanager.CfnSecret(this, 'RotatedSecret', {
      secretString: '{"username":"cdkd"}',
    });
    rotatedSecret.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const rotationFn = new lambda.Function(this, 'RotationFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
    });
    const rotationInvoke = new lambda.CfnPermission(this, 'RotationFnInvoke', {
      action: 'lambda:InvokeFunction',
      functionName: rotationFn.functionArn,
      principal: 'secretsmanager.amazonaws.com',
    });
    if (attachmentMode !== 'removed') {
      const rotation = new secretsmanager.CfnRotationSchedule(this, 'SecretRotation', {
        secretId: rotatedSecret.ref,
        rotationLambdaArn: rotationFn.functionArn,
        rotateImmediatelyOnUpdate: false,
        rotationRules: { scheduleExpression: update ? 'rate(20 days)' : 'rate(10 days)' },
      });
      rotation.addDependency(rotationInvoke);
      new secretsmanager.CfnResourcePolicy(this, 'SecretPolicy', {
        secretId: rotatedSecret.ref,
        blockPublicPolicy: true,
        resourcePolicy: {
          Version: '2012-10-17',
          Statement: [
            {
              Sid: update ? 'CdkdReadV2' : 'CdkdReadV1',
              Effect: 'Allow',
              Principal: { AWS: `arn:${cdk.Aws.PARTITION}:iam::${cdk.Aws.ACCOUNT_ID}:root` },
              Action: 'secretsmanager:GetSecretValue',
              Resource: '*',
            },
          ],
        },
      });
    }
    // go-to-k/cdkd#8351: AWS Emulator's Cloud Control stores an activity
    // without creating it, so the deploy warns. Its registry knows the type,
    // so `cdkd export --dry-run` (Phase 4b) can still plan it.
    new stepfunctions.CfnActivity(this, 'NoopActivity', { name: `${this.stackName}-noop` });
    // go-to-k/cdkd#8366: the rename replaces the bus (a new one, the old one deleted).
    const renamedBus = new events.CfnEventBus(this, 'RenamedBus', {
      name: `${this.stackName}-bus-${update ? 'b' : 'a'}`,
    });
    // Its name follows the replaced bus's, so only the diff's promoted-reader
    // ceiling (create-only `Name`, not write-only) replaces it too.
    new events.CfnEventBus(this, 'FollowerBus', {
      name: cdk.Fn.join('', [renamedBus.attrName, '-follower']),
    });
    // go-to-k/cdkd#8357: versions and an alias reach the emulator. The two
    // descriptions make two versions of one unchanged function; B is
    // published after A, so A is the lower number.
    const aliasFn = new lambda.Function(this, 'AliasFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({ ok: true });'),
    });
    const versionA = new lambda.CfnVersion(this, 'AliasFnVersionA', {
      functionName: aliasFn.functionName,
      description: 'cdkd-a',
    });
    new cdk.CfnOutput(this, 'VersionAArn', { value: versionA.ref });
    if (attachmentMode !== 'removed') {
      const versionB = new lambda.CfnVersion(this, 'AliasFnVersionB', {
        functionName: aliasFn.functionName,
        description: 'cdkd-b',
      });
      versionB.addDependency(versionA);
      const alias = new lambda.CfnAlias(this, 'AliasFnLive', {
        functionName: aliasFn.functionName,
        name: 'live',
        functionVersion: update ? versionB.attrVersion : versionA.attrVersion,
        description: update ? 'cdkd-v2' : 'cdkd-v1',
        routingConfig: update
          ? undefined
          : { additionalVersionWeights: [{ functionVersion: versionB.attrVersion, functionWeight: 0.25 }] },
        provisionedConcurrencyConfig: update ? undefined : { provisionedConcurrentExecutions: 1 },
      });
      new cdk.CfnOutput(this, 'VersionBArn', { value: versionB.ref });
      new cdk.CfnOutput(this, 'AliasArn', { value: alias.ref });
    }
    // go-to-k/cdkd#8391: a listener rule reaches the emulator's listener.
    const ruleVpc = new ec2.CfnVPC(this, 'RuleVpc', { cidrBlock: '10.80.0.0/16' });
    const ruleIgw = new ec2.CfnInternetGateway(this, 'RuleIgw');
    const ruleIgwAttachment = new ec2.CfnVPCGatewayAttachment(this, 'RuleIgwAttachment', {
      vpcId: ruleVpc.ref,
      internetGatewayId: ruleIgw.ref,
    });
    const ruleSubnets = [0, 1].map(
      (i) =>
        new ec2.CfnSubnet(this, `RuleSubnet${i}`, {
          vpcId: ruleVpc.ref,
          cidrBlock: `10.80.${i}.0/24`,
          availabilityZone: cdk.Fn.select(i, cdk.Fn.getAzs()),
        })
    );
    const ruleLb = new elbv2.CfnLoadBalancer(this, 'RuleLb', {
      type: 'application',
      scheme: 'internet-facing',
      subnets: ruleSubnets.map((subnet) => subnet.ref),
    });
    ruleLb.node.addDependency(ruleIgwAttachment);
    const ruleTargets = new elbv2.CfnTargetGroup(this, 'RuleTargets', {
      protocol: 'HTTP',
      port: 80,
      targetType: 'ip',
      vpcId: ruleVpc.ref,
    });
    const ruleListener = new elbv2.CfnListener(this, 'RuleListener', {
      loadBalancerArn: ruleLb.ref,
      port: 80,
      protocol: 'HTTP',
      defaultActions: [{ type: 'fixed-response', fixedResponseConfig: { statusCode: '404' } }],
    });
    new cdk.CfnOutput(this, 'RuleListenerArn', { value: ruleListener.ref });
    new cdk.CfnOutput(this, 'RuleTargetGroupArn', { value: ruleTargets.ref });
    if (attachmentMode !== 'removed') {
      // The base rule forwards /cdkd/* at priority 10, tagged v1. The update
      // moves it to priority 20 with a host condition, a fixed response, a
      // URL rewrite and tag v2; CDKD_TEST_GROUP_REPLAY=fail flips it to
      // priority 30 and /flip/* in the deploy that then fails, which
      // `cdkd rollback` reverts; CDKD_TEST_SECRET_ATTACHMENT=renamed drops the
      // rewrite (a reset).
      const flipped = update && replay === 'fail';
      const rule = new elbv2.CfnListenerRule(this, 'ListenerRule', {
        listenerArn: ruleListener.ref,
        priority: flipped ? 30 : update ? 20 : 10,
        actions: update
          ? [
              {
                type: 'fixed-response',
                fixedResponseConfig: { statusCode: '200', contentType: 'text/plain', messageBody: 'cdkd' },
              },
            ]
          : [{ type: 'forward', targetGroupArn: ruleTargets.ref }],
        conditions: flipped
          ? [{ field: 'path-pattern', pathPatternConfig: { values: ['/flip/*'] } }]
          : update
            ? [{ field: 'host-header', hostHeaderConfig: { values: ['cdkd.example.com'] } }]
            : [{ field: 'path-pattern', pathPatternConfig: { values: ['/cdkd/*'] } }],
        transforms:
          update && attachmentMode !== 'renamed'
            ? [
                {
                  type: 'url-rewrite',
                  urlRewriteConfig: { rewrites: [{ regex: '^/cdkd/(.*)$', replace: '/$1' }] },
                },
              ]
            : undefined,
        tags: [{ key: 'cdkd-rule', value: update ? 'v2' : 'v1' }],
      });
      // The failing instance waits for the flipped rule, so the rollback
      // always has its update to revert.
      if (replay === 'fail') {
        (this.node.findChild('MissingGroupInstance') as cdk.CfnResource).addDependency(rule);
      }
      new cdk.CfnOutput(this, 'ListenerRuleArn', { value: rule.ref });
    }
    // go-to-k/cdkd#8391: an HTTPS listener (on the certificate verify.sh
    // imports into the emulator) whose rule authenticates with OIDC. Its
    // client secret is write-only, so `drift --revert` of an out-of-band
    // change to the action is refused, writing nothing.
    const oidcCertificate = process.env.CDKD_TEST_OIDC_CERT_ARN;
    if (oidcCertificate) {
      const oidcListener = new elbv2.CfnListener(this, 'OidcListener', {
        loadBalancerArn: ruleLb.ref,
        port: 443,
        protocol: 'HTTPS',
        certificates: [{ certificateArn: oidcCertificate }],
        defaultActions: [{ type: 'fixed-response', fixedResponseConfig: { statusCode: '404' } }],
      });
      // A second HTTPS listener, where the failing deploy moves KeepSecretRule.
      const oidcListenerB = new elbv2.CfnListener(this, 'OidcListenerB', {
        loadBalancerArn: ruleLb.ref,
        port: 8443,
        protocol: 'HTTPS',
        certificates: [{ certificateArn: oidcCertificate }],
        defaultActions: [{ type: 'fixed-response', fixedResponseConfig: { statusCode: '404' } }],
      });
      // Priority 4 from the renamed step on: an update that sends no action,
      // after which the read-back is captured with the secret the rule holds.
      const lateSteps = attachmentMode === 'renamed' || attachmentMode === 'removed';
      const oidcRule = new elbv2.CfnListenerRule(this, 'OidcRule', {
        listenerArn: oidcListener.ref,
        priority: lateSteps ? 4 : 5,
        actions: [
          {
            type: 'authenticate-oidc',
            order: 1,
            authenticateOidcConfig: {
              issuer: 'https://idp.example.com',
              authorizationEndpoint: 'https://idp.example.com/authorize',
              tokenEndpoint: 'https://idp.example.com/token',
              userInfoEndpoint: 'https://idp.example.com/userinfo',
              clientId: 'cdkd',
              // A dummy the emulator holds; nothing authenticates against it.
              clientSecret: 'cdkd-emulator-oidc-dummy',
            },
          },
          { type: 'fixed-response', order: 2, fixedResponseConfig: { statusCode: '200' } },
        ],
        conditions: [{ field: 'path-pattern', pathPatternConfig: { values: ['/oidc/*'] } }],
      });
      new cdk.CfnOutput(this, 'OidcRuleArn', { value: oidcRule.ref });
      new cdk.CfnOutput(this, 'OidcListenerBArn', { value: oidcListenerB.ref });
      // go-to-k/cdkd#8399: a listener whose DEFAULT action authenticates with
      // OIDC. Its read-back must hold no client secret, and a `drift --revert`
      // that would send the action without it (a port-only one too) is
      // refused before any write.
      const oidcDefaultListener = new elbv2.CfnListener(this, 'OidcDefaultListener', {
        loadBalancerArn: ruleLb.ref,
        port: 9443,
        protocol: 'HTTPS',
        certificates: [{ certificateArn: oidcCertificate }],
        defaultActions: [
          {
            type: 'authenticate-oidc',
            order: 1,
            authenticateOidcConfig: {
              issuer: 'https://idp.example.com',
              authorizationEndpoint: 'https://idp.example.com/authorize',
              tokenEndpoint: 'https://idp.example.com/token',
              userInfoEndpoint: 'https://idp.example.com/userinfo',
              clientId: 'cdkd',
              // A dummy the emulator holds; nothing authenticates against it.
              clientSecret: 'cdkd-emulator-listener-dummy',
            },
          },
          { type: 'fixed-response', order: 2, fixedResponseConfig: { statusCode: '200' } },
        ],
      });
      new cdk.CfnOutput(this, 'OidcDefaultListenerArn', { value: oidcDefaultListener.ref });
      // A rule that keeps the listener's existing OIDC secret
      // (`UseExistingClientSecret`, no secret declared). The failing deploy
      // moves it to the second listener (a replacement); verify.sh deletes
      // the old copy out of band, so `cdkd rollback` must re-create it from
      // a record without a secret, which cdkd refuses before any write.
      const keepRule = new elbv2.CfnListenerRule(this, 'KeepSecretRule', {
        listenerArn: update && replay === 'fail' ? oidcListenerB.ref : oidcListener.ref,
        priority: 7,
        actions: [
          {
            type: 'authenticate-oidc',
            order: 1,
            authenticateOidcConfig: {
              issuer: 'https://idp.example.com',
              authorizationEndpoint: 'https://idp.example.com/authorize',
              tokenEndpoint: 'https://idp.example.com/token',
              userInfoEndpoint: 'https://idp.example.com/userinfo',
              clientId: 'cdkd',
              useExistingClientSecret: true,
            },
          },
          { type: 'fixed-response', order: 2, fixedResponseConfig: { statusCode: '200' } },
        ],
        conditions: [{ field: 'path-pattern', pathPatternConfig: { values: ['/keep/*'] } }],
      });
      if (replay === 'fail') {
        (this.node.findChild('MissingGroupInstance') as cdk.CfnResource).addDependency(keepRule);
      }
      new cdk.CfnOutput(this, 'KeepSecretRuleArn', { value: keepRule.ref });
    }
    clusterGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    instanceGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    cluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    instance.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });
    new cdk.CfnOutput(this, 'BucketName', { value: bucket.bucketName });
    new cdk.CfnOutput(this, 'ClusterParameterGroupName', { value: clusterGroup.ref });
    new cdk.CfnOutput(this, 'InstanceParameterGroupName', { value: instanceGroup.ref });
    new cdk.CfnOutput(this, 'DbClusterIdentifier', { value: cluster.ref });
    new cdk.CfnOutput(this, 'DbInstanceIdentifier', { value: instance.ref });
    new cdk.CfnOutput(this, 'DbSecretArn', { value: dbSecret.ref });
    new cdk.CfnOutput(this, 'DocDbSecretArn', { value: docSecret.ref });
    new cdk.CfnOutput(this, 'DocDbClusterIdentifier', { value: docCluster.ref });
    new cdk.CfnOutput(this, 'RotatedSecretArn', { value: rotatedSecret.ref });
    new cdk.CfnOutput(this, 'RotationFnArn', { value: rotationFn.functionArn });
  }
}

/**
 * A queue, topic and bucket with only `enforceSSL`, so each policy holds
 * nothing but the `aws:SecureTransport` Deny AWS Emulator cannot evaluate, and
 * an SQS event source mapping on that queue (go-to-k/cdkd#6636). A stack of its
 * own: CloudFormation cannot IMPORT a QueuePolicy or TopicPolicy, so the main
 * stack's `cdkd export --dry-run` phase would refuse them.
 *
 * covers: AWS::SQS::QueuePolicy
 * covers: AWS::SNS::Topic
 * covers: AWS::SNS::TopicPolicy
 * covers: AWS::S3::BucketPolicy
 * covers: AWS::Lambda::EventSourceMapping
 */
export class SslOnlyPoliciesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // On the emulator such a queue policy refused the mapping's read of it.
    const sslQueue = new sqs.Queue(this, 'SslQueue', {
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const consumerFn = new lambda.Function(this, 'ConsumerFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => {};'),
    });
    consumerFn.addEventSource(new SqsEventSource(sslQueue));
    const sslTopic = new sns.Topic(this, 'SslTopic', { enforceSSL: true });
    const sslBucket = new s3.Bucket(this, 'SslBucket', {
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });


    new cdk.CfnOutput(this, 'SslQueueUrl', { value: sslQueue.queueUrl });
    new cdk.CfnOutput(this, 'SslQueueArn', { value: sslQueue.queueArn });
    new cdk.CfnOutput(this, 'SslTopicArn', { value: sslTopic.topicArn });
    new cdk.CfnOutput(this, 'SslBucketName', { value: sslBucket.bucketName });
  }
}
