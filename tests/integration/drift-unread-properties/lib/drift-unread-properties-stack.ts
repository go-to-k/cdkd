import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

export class DriftUnreadPropertiesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const team = process.env.CDKD_INTEG_TEAM ?? 'one';

    const reader = new iam.Role(this, 'Reader', {
      assumedBy: new iam.AccountRootPrincipal(),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AdministratorAccess')],
      inlinePolicies: {
        deny: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              effect: iam.Effect.DENY,
              actions: ['glue:GetTags', 'dynamodb:GetResourcePolicy'],
              resources: ['*'],
            }),
          ],
        }),
      },
    });
    new cdk.CfnOutput(this, 'ReaderArn', { value: reader.roleArn });

    const glueRole = new iam.Role(this, 'GlueRole', {
      assumedBy: new iam.ServicePrincipal('glue.amazonaws.com'),
    });
    const glueSet = (prefix: string, tags?: Record<string, string>) => {
      const job = new glue.CfnJob(this, `${prefix}Job`, {
        role: glueRole.roleArn,
        command: { name: 'pythonshell', pythonVersion: '3.9', scriptLocation: 's3://example-bucket/x.py' },
        maxCapacity: 0.0625,
        tags,
      });
      new glue.CfnTrigger(this, `${prefix}Trigger`, {
        type: 'ON_DEMAND',
        actions: [{ jobName: job.ref }],
        tags,
      });
      new glue.CfnCrawler(this, `${prefix}Crawler`, {
        role: glueRole.roleArn,
        databaseName: 'default',
        targets: { s3Targets: [{ path: 's3://example-bucket/csv/' }] },
        tags,
      });
      new glue.CfnWorkflow(this, `${prefix}Workflow`, { description: 'cdkd', tags });
      const connection = new glue.CfnConnection(this, `${prefix}Connection`, {
        catalogId: this.account,
        connectionInput: {
          name: `cdkd-unread-${prefix.toLowerCase()}`,
          connectionType: 'KAFKA',
          connectionProperties: { KAFKA_BOOTSTRAP_SERVERS: 'kafka.example.com:9094' },
        },
      });
      if (tags) connection.addPropertyOverride('Tags', tags);
    };
    glueSet('Tagged', { team });
    glueSet('Bare');

    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.91.0.0/16' });
    new ec2.CfnVPCEndpoint(this, 'Endpoint', {
      vpcId: vpc.ref,
      serviceName: `com.amazonaws.${this.region}.s3`,
      vpcEndpointType: 'Gateway',
    });
    new efs.CfnFileSystem(this, 'Fs', {}).applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    new apigateway.CfnRestApi(this, 'Api', { name: 'cdkd-unread-properties' });
    const key = {
      attributeDefinitions: [{ attributeName: 'pk', attributeType: 'S' }],
      keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
      billingMode: 'PAY_PER_REQUEST',
    };
    new dynamodb.CfnTable(this, 'Table', key).applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const globalTable = new dynamodb.CfnGlobalTable(this, 'GlobalTable', {
      ...key,
      streamSpecification: { streamViewType: 'KEYS_ONLY' },
      replicas: [{ region: this.region, tags: [{ key: 'team', value: team }] }],
    });
    globalTable.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    if (process.env.CDKD_INTEG_FAIL === 'true') {
      // Out of range, so the deploy fails once the table's update is done.
      new sqs.CfnQueue(this, 'Broken', { messageRetentionPeriod: 1 }).addDependency(globalTable);
    }

    new logs.CfnLogGroup(this, 'Logs', {}).applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const pool = new cognito.UserPool(this, 'Pool', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    const client = pool.addClient('Client');
    const identities = new cognito.CfnIdentityPool(this, 'Identities', {
      allowUnauthenticatedIdentities: false,
      cognitoIdentityProviders: [
        { clientId: client.userPoolClientId, providerName: pool.userPoolProviderName },
      ],
    });
    const identityRole = (id: string) =>
      new iam.Role(this, id, {
        assumedBy: new iam.WebIdentityPrincipal('cognito-identity.amazonaws.com', {
          StringEquals: { 'cognito-identity.amazonaws.com:aud': identities.ref },
        }),
      });
    const admin = identityRole('AdminRole');
    const user = identityRole('UserRole');
    new cognito.CfnIdentityPoolRoleAttachment(this, 'RoleAttachment', {
      identityPoolId: identities.ref,
      roles: { authenticated: user.roleArn },
      roleMappings: {
        pool: {
          type: 'Rules',
          ambiguousRoleResolution: 'Deny',
          identityProvider: `${pool.userPoolProviderName}:${client.userPoolClientId}`,
          rulesConfiguration: {
            rules: [
              { claim: 'custom:dept', matchType: 'Equals', value: 'admin', roleArn: admin.roleArn },
              { claim: 'custom:dept', matchType: 'StartsWith', value: 'a', roleArn: user.roleArn },
            ],
          },
        },
      },
    });
  }
}
