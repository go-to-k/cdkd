import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sqs from 'aws-cdk-lib/aws-sqs';

// covers: AWS::CloudFormation::Stack
class ChildNestedStack extends cdk.NestedStack {
  public readonly queue: sqs.CfnQueue;

  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');

    this.queue = new sqs.CfnQueue(this, 'ChildQueue', {
      visibilityTimeout: Number(process.env.CHILD_VT ?? '30'),
    });
  }
}

/**
 * FailingQueue must depend on the nested row, so the child update completes before AWS rejects it
 * and rollback starts.
 */
export class NestedStackRollbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const child = new ChildNestedStack(this, 'Child');

    if (process.env.INJECT_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        messageRetentionPeriod: 9999999,
      });
      failing.node.addDependency(child.nestedStackResource!);
    }
  }
}
