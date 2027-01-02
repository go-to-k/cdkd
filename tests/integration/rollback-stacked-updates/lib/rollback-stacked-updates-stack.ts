import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/** The first failing deploy changes the topic, the second the subscription that reads it. */
function addPair(scope: Construct, name: string): sns.CfnSubscription {
  const queue = new sqs.CfnQueue(scope, 'Queue', { queueName: `cdkd-integ-9601-${name}` });
  const topic = new sns.CfnTopic(scope, 'Topic', {
    topicName: `cdkd-integ-9601-${name}`,
    displayName: process.env.CDKD_TEST_DISPLAY ?? 'first',
  });
  return new sns.CfnSubscription(scope, 'Subscription', {
    topicArn: topic.ref,
    protocol: 'sqs',
    endpoint: queue.attrArn,
    rawMessageDelivery: process.env.CDKD_TEST_RAW === '1',
  });
}

export class RollbackStackedUpdatesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const own = addPair(this, 'top');
    const nested = new cdk.NestedStack(this, 'Child');
    addPair(nested, 'child');

    // Two policies write one inline policy name on one role; the subscription reads the first. The
    // role is in every phase, so no failed deploy touches it and only the shared name holds the second.
    const role = new iam.CfnRole(this, 'SharedRole', {
      roleName: 'cdkd-integ-9601-role',
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Principal: { Service: 'sns.amazonaws.com' }, Action: 'sts:AssumeRole' }],
      },
    });
    const shared: cdk.CfnResource[] = [];
    if (process.env.CDKD_TEST_POLICY === '1') {
      const statement = (action: string) => ({
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Action: action, Resource: '*' }],
      });
      const first = new iam.CfnPolicy(this, 'SharedPolicyFirst', {
        policyName: 'cdkd-integ-9601-shared',
        roles: [role.ref],
        policyDocument: statement('sns:GetTopicAttributes'),
      });
      const second = new iam.CfnPolicy(this, 'SharedPolicySecond', {
        policyName: 'cdkd-integ-9601-shared',
        roles: [role.ref],
        policyDocument: statement('sqs:GetQueueUrl'),
      });
      second.addDependency(first);
      own.addDependency(first);
      shared.push(second);
    }

    if (process.env.CDKD_TEST_FAIL === '1') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.addDependency(own);
      failing.node.addDependency(nested);
      for (const r of shared) failing.addDependency(r);
    }
  }
}
