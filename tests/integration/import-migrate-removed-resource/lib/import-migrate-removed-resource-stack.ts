import * as cdk from 'aws-cdk-lib';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * A CloudFormation stack whose CDK code REMOVES resources after its last
 * `cdk deploy`, then migrated with `cdkd import --migrate-from-cloudformation`
 * (issue #7402).
 *
 * `cdk deploy` runs WITHOUT `CDKD_TEST_UPDATE` (v1): every resource below. The
 * migration and everything after it run WITH `CDKD_TEST_UPDATE=true` (v2), which
 * drops three of them, as the next `cdk deploy` would have deleted:
 *
 *  - `RemovedTopic`, a plain topic (`DeletionPolicy` absent): the next deploy
 *    deletes it;
 *  - `RemovedSubscription`, which `Ref`s `KeptTopic` and `GetAtt`s `KeptQueue`,
 *    two resources v2 still declares: its deployed properties resolve against
 *    them, and the next deploy deletes it;
 *  - `RetainedQueue`, `RemovalPolicy.RETAIN`: the next deploy drops its record
 *    and keeps it in AWS.
 *
 * The migration must adopt all three with their deployed definitions.
 *
 * covers: AWS::SNS::Topic
 * covers: AWS::SNS::Subscription
 * covers: AWS::SQS::Queue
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

    if (!removed) {
      new sns.Topic(this, 'RemovedTopic', { topicName: name('plain') });
      new sns.CfnSubscription(this, 'RemovedSubscription', {
        topicArn: keptTopic.topicArn,
        protocol: 'sqs',
        endpoint: keptQueue.queueArn,
      });
      new sqs.Queue(this, 'RetainedQueue', {
        queueName: name('retained'),
        removalPolicy: cdk.RemovalPolicy.RETAIN,
      });
    }
  }
}
