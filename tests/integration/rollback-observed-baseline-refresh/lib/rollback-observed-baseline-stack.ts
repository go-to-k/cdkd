import * as cdk from 'aws-cdk-lib';
import * as cloudformation from 'aws-cdk-lib/aws-cloudformation';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

export class RollbackObservedBaselineStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const fail = process.env.ROLLBACK_BASELINE_FAIL === 'true';
    // The deploy verify.sh kills while it waits for a signal nothing sends.
    const kill = process.env.ROLLBACK_BASELINE_KILL === 'true';

    const roleV2 = kill || process.env.ROLLBACK_BASELINE_ROLE_V2 === 'true';

    const bucket = new s3.Bucket(this, 'Bkt', {
      bucketName: `cdkd-rb-baseline-${this.account}-${this.region}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      ...(!fail &&
        !kill && {
        lifecycleRules: [{ expiration: cdk.Duration.days(30), prefix: 'tmp/' }],
      }),
    });

    const zone = new route53.PublicHostedZone(this, 'Zone', {
      zoneName: `cdkd-rb-baseline-${this.account}-${this.region}.internal`,
    });
    const record = new route53.CnameRecord(this, 'Cname', {
      zone,
      recordName: fail ? 'www2' : 'www',
      domainName: 'example.com',
      ttl: cdk.Duration.seconds(fail ? 60 : 300),
    });

    // Only the tag differs under `fail`, so the rollback never sends the retention.
    const logGroup = new logs.CfnLogGroup(this, 'Group', {
      logGroupName: '/cdkd/CdkdRollbackObservedBaseline',
      retentionInDays: 7,
      tags: [{ key: 'phase', value: fail ? 'v2' : 'v1' }],
    });
    logGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Declares no managed policy; ROLLBACK_BASELINE_ROLE_V2 deploys only another description.
    const role = new iam.CfnRole(this, 'Role', {
      roleName: `cdkd-rb-baseline-${this.region}`,
      description: roleV2 ? 'v2' : 'v1',
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'lambda.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      },
    });
    role.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // The write limit is outside `Replicas`, whose entry declares only its Region.
    new dynamodb.TableV2(this, 'Table', {
      tableName: 'CdkdRollbackObservedBaseline-table',
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand({ maxWriteRequestUnits: roleV2 ? 20 : 10 }),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Only the timeout differs under `fail`; Lambda sends the memory with it.
    const token = new cdk.CfnParameter(this, 'Token', { noEcho: true, default: 'cdkd-rb-9184-token' });
    const fn = new lambda.CfnFunction(this, 'Fn', {
      functionName: `cdkd-rb-baseline-${this.region}`,
      runtime: 'nodejs22.x',
      handler: 'index.handler',
      role: role.attrArn,
      code: { zipFile: 'exports.handler = async () => 1;' },
      memorySize: 128,
      timeout: fail ? 9 : 3,
      environment: { variables: { TOKEN: token.valueAsString } },
    });

    if (fail) {
      // L1, so CDK does not reject the out-of-range value at synth.
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: 'CdkdRollbackObservedBaseline-failing',
        messageRetentionPeriod: 10,
      });
      failing.node.addDependency(bucket);
      failing.node.addDependency(record);
      failing.node.addDependency(logGroup);
      failing.node.addDependency(role);
      failing.node.addDependency(fn);
    }

    if (kill) {
      const handle = new cloudformation.CfnWaitConditionHandle(this, 'NeverHandle');
      const wait = new cloudformation.CfnWaitCondition(this, 'NeverSignaled', {
        handle: handle.ref,
        timeout: '1800',
      });
      wait.node.addDependency(bucket);
      wait.node.addDependency(role);
    }
  }
}
