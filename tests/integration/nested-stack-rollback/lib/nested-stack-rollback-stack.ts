import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

// covers: AWS::CloudFormation::Stack
class ChildNestedStack extends cdk.NestedStack {
  public readonly queue: sqs.CfnQueue;

  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');

    this.queue = new sqs.CfnQueue(this, 'ChildQueue', {
      visibilityTimeout: Number(process.env.CHILD_VT ?? '30'),
    });

    if (process.env.FEED_KEY) {
      const feed = new cdk.CfnParameter(this, 'Feed', {
        type: 'AWS::SSM::Parameter::Value<String>',
      });
      new ssm.CfnParameter(this, 'Fed', { type: 'String', value: feed.valueAsString });
    }

    if (process.env.WITH_GRAND === 'true') {
      const grand = new GrandNestedStack(this, 'Grand');
      grand.nestedStackResource!.node.addDependency(this.queue);
    }
  }
}

/** GrandDoomed must depend on GrandParam, so an update completes before the failure at this depth. */
class GrandNestedStack extends cdk.NestedStack {
  constructor(scope: Construct, id: string) {
    super(scope, id);
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Grand');

    const param = new ssm.CfnParameter(this, 'GrandParam', {
      type: 'String',
      value: `vt-${process.env.CHILD_VT ?? '30'}`,
      // AWS refuses the update: the value does not match.
      ...(process.env.GRAND_REFUSED === 'true' && { allowedPattern: '^y$' }),
    });
    if (process.env.GRAND_FAIL === 'true') {
      const doomed = new ssm.CfnParameter(this, 'GrandDoomed', {
        type: 'String',
        value: 'x',
        allowedPattern: '^y$',
      });
      doomed.addDependency(param);
    }
  }
}

/**
 * FailingQueue must depend on the nested row, so the child update completes before AWS rejects it
 * and rollback starts.
 */
export class NestedStackRollbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const child = new ChildNestedStack(
      this,
      'Child',
      process.env.FEED_KEY ? { parameters: { Feed: process.env.FEED_KEY } } : undefined
    );

    if (process.env.INJECT_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        messageRetentionPeriod: 9999999,
      });
      failing.node.addDependency(child.nestedStackResource!);
    }
  }
}
