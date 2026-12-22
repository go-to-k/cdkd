import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sqs from 'aws-cdk-lib/aws-sqs';

export class RollbackSqsCooldownStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'rollback-sqs-cooldown');

    const suffix = process.env.QUEUE_SUFFIX ?? 'x';
    const named = new sqs.CfnQueue(this, 'NamedQueue', {
      queueName: `${this.stackName}-queue-${suffix}`,
      messageRetentionPeriod: 3600,
    });

    if (process.env.INJECT_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.node.addDependency(named);
    }
  }
}
