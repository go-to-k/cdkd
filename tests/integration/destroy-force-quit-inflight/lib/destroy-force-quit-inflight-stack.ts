import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/** The table and stream deletes wait until AWS reports them gone, so a kill lands mid-delete. */
export class DestroyForceQuitInflightStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // CDKD_TEST_TABLE_KEY=pk2 changes the create-only key schema (the replacement arms).
    new ddb.Table(this, 'Table', {
      tableName: `${this.stackName}-table`,
      partitionKey: {
        name: process.env.CDKD_TEST_TABLE_KEY ?? 'pk',
        type: ddb.AttributeType.STRING,
      },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    // CDKD_TEST_DROP_STREAM=true removes the stream from the template (the removal-cleanup arms).
    if (process.env.CDKD_TEST_DROP_STREAM !== 'true') {
      new kinesis.Stream(this, 'Stream', {
        streamName: process.env.CDKD_TEST_STREAM_NAME ?? `${this.stackName}-stream`,
        shardCount: 1,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
    }
    // CDKD_TEST_ROLLBACK=true adds a stream, changes the queue in place and adds a queue AWS refuses
    // (the automatic-rollback arm); CDKD_TEST_ROLLBACK_FIXED=true makes that queue valid.
    const rollbackArm = process.env.CDKD_TEST_ROLLBACK === 'true';
    const queue = new sqs.Queue(this, 'Q', {
      queueName: `${this.stackName}-queue`,
      ...(rollbackArm && { visibilityTimeout: cdk.Duration.seconds(60) }),
    });
    if (rollbackArm) {
      const rbStream = new kinesis.CfnStream(this, 'RbStream', {
        name: `${this.stackName}-rb-stream`,
        shardCount: 1,
      });
      rbStream.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      queue.node.addDependency(rbStream);
      const bad = new sqs.CfnQueue(this, 'RbBad', {
        queueName: `${this.stackName}-rb-bad`,
        messageRetentionPeriod: process.env.CDKD_TEST_ROLLBACK_FIXED === 'true' ? 345600 : 9999999,
      });
      bad.addDependency(queue.node.defaultChild as cdk.CfnResource);
    }
    // CDKD_TEST_READOPT=true adds RaStream; CDKD_TEST_READOPT_RENAME=true renames it (a create-first
    // replacement) and adds a queue AWS refuses, so the automatic rollback re-adopts the old stream.
    if (process.env.CDKD_TEST_READOPT === 'true') {
      const renamed = process.env.CDKD_TEST_READOPT_RENAME === 'true';
      const raStream = new kinesis.CfnStream(this, 'RaStream', {
        name: `${this.stackName}-ra-stream-${renamed ? 'v2' : 'v1'}`,
        shardCount: 1,
      });
      raStream.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      if (renamed) {
        const raBad = new sqs.CfnQueue(this, 'RaBad', {
          queueName: `${this.stackName}-ra-bad`,
          messageRetentionPeriod: 9999999,
        });
        raBad.addDependency(raStream);
      }
    }
    // CDKD_TEST_IN_UPDATE=true adds IuRole, named from the secret CDKD_TEST_IU_SECRET names, which
    // the plan does not resolve; CDKD_TEST_IN_UPDATE_RENAME=true changes it in place, so its
    // provider meets the secret's new value and replaces the role inside update(). The inline
    // policies keep the old role's delete busy. CDKD_TEST_IN_UPDATE_RETAIN=true sets
    // UpdateReplacePolicy: Retain, so that replacement keeps the old role.
    if (process.env.CDKD_TEST_IN_UPDATE === 'true') {
      const renamed = process.env.CDKD_TEST_IN_UPDATE_RENAME === 'true';
      const iuRole = new iam.CfnRole(this, 'IuRole', {
        roleName: `${this.stackName}-iu-role-{{resolve:secretsmanager:${process.env.CDKD_TEST_IU_SECRET}:SecretString:::}}`,
        assumeRolePolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { Service: 'scheduler.amazonaws.com' },
              Action: 'sts:AssumeRole',
            },
          ],
        },
        maxSessionDuration: renamed ? 7200 : 3600,
        policies: Array.from({ length: 25 }, (_, i) => ({
          policyName: `iu${i}`,
          policyDocument: {
            Version: '2012-10-17',
            Statement: [{ Effect: 'Allow', Action: 'sqs:GetQueueUrl', Resource: '*' }],
          },
        })),
      });
      if (process.env.CDKD_TEST_IN_UPDATE_RETAIN === 'true') {
        iuRole.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.RETAIN;
      }
    }
    const role = new iam.Role(this, 'SchedRole', {
      roleName: `${this.stackName}-role`,
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com'),
    });
    queue.grantSendMessages(role);
    const group = new scheduler.CfnScheduleGroup(this, 'Group', { name: `${this.stackName}-grp` });
    new scheduler.CfnSchedule(this, 'Sched', {
      name: `${this.stackName}-sched`,
      groupName: group.ref,
      scheduleExpression: 'rate(1 day)',
      state: 'DISABLED',
      flexibleTimeWindow: { mode: 'OFF' },
      target: { arn: queue.queueArn, roleArn: role.roleArn, input: '{"a":1}' },
    });
  }
}
