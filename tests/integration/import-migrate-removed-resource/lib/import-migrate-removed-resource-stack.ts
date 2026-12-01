import * as cdk from 'aws-cdk-lib';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import type { Construct } from 'constructs';

/**
 * A CloudFormation stack whose CDK code REMOVES resources after its last
 * `cdk deploy`, then migrated with `cdkd import --migrate-from-cloudformation`
 * (issue #7402).
 *
 * `cdk deploy` runs WITHOUT `CDKD_TEST_UPDATE` (v1): every resource below. The
 * migration and everything after it run WITH `CDKD_TEST_UPDATE=true` (v2), which
 * drops four of them, as the next `cdk deploy` would have deleted:
 *
 *  - `RemovedTopic`, a plain topic (`DeletionPolicy` absent): the next deploy
 *    deletes it;
 *  - an `SqsSubscription` of `KeptQueue` to `KeptTopic`: CDK emits the
 *    `AWS::SNS::Subscription` (which `Ref`s the kept topic and `GetAtt`s the
 *    kept queue, so its deployed properties resolve against them) and an
 *    `AWS::SQS::QueuePolicy` it `DependsOn` -- two removed rows depending on
 *    each other, which the next deploy deletes in that order;
 *  - `RetainedQueue`, `RemovalPolicy.RETAIN`: the next deploy drops its record
 *    and keeps it in AWS.
 *
 * The migration must adopt all four with their deployed definitions.
 *
 * The `Inner` nested stack (row pinned to the logical id `Inner`) keeps one
 * topic and loses another in v2: the child's removed topic must be adopted
 * with the DeletionPolicy CloudFormation held BEFORE cdkd's Retain update
 * (none), so the next deploy deletes it too.
 *
 * covers: AWS::SNS::Topic
 * covers: AWS::SNS::Subscription
 * covers: AWS::SQS::Queue
 * covers: AWS::SQS::QueuePolicy
 * covers: AWS::CloudFormation::Stack
 */
export class ImportMigrateRemovedResourceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const removed = process.env.CDKD_TEST_UPDATE === 'true';
    const name = (suffix: string): string => `cdkd-integ-mig-removed-${suffix}-${this.region}`;

    const keptTopic = new sns.Topic(this, 'KeptTopic', { topicName: name('kept') });
    const keptQueue = new sqs.Queue(this, 'KeptQueue', {
      queueName: name('kept'),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const inner = new cdk.NestedStack(this, 'Inner');
    if (inner.nestedStackResource) {
      (inner.nestedStackResource as cdk.CfnResource).overrideLogicalId('Inner');
    }
    new sns.Topic(inner, 'InnerKeptTopic', { topicName: name('inner-kept') });

    if (!removed) {
      new sns.Topic(inner, 'InnerRemovedTopic', { topicName: name('inner-plain') });
      new sns.Topic(this, 'RemovedTopic', { topicName: name('plain') });
      keptTopic.addSubscription(new subs.SqsSubscription(keptQueue));
      new sqs.Queue(this, 'RetainedQueue', {
        queueName: name('retained'),
        removalPolicy: cdk.RemovalPolicy.RETAIN,
      });
    }
  }
}
