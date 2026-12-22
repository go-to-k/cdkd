import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as sqs from 'aws-cdk-lib/aws-sqs';

export class ImportRetainDestroyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const kept = new ssm.StringParameter(this, 'Kept', { stringValue: 'retained' });
    kept.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    (kept.node.defaultChild as cdk.CfnResource).overrideLogicalId('Kept');

    const gone = new ssm.StringParameter(this, 'Gone', { stringValue: 'deleted' });
    (gone.node.defaultChild as cdk.CfnResource).overrideLogicalId('Gone');
  }
}

/**
 * `FailingQueue`'s out-of-range retention must fail the deploy after `Named` completes, leaving
 * its CREATE in the rollback journal.
 */
export class ImportRollbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const named = new ssm.CfnParameter(this, 'Named', {
      name: `${this.stackName}-named`,
      type: 'String',
      value: 'adopted',
    });
    named.overrideLogicalId('Named');

    if (process.env.INJECT_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.addDependency(named);
    }
  }
}
