import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

export interface FailingChildParentStackProps extends cdk.StackProps {
  parentResource: boolean;
}

/**
 * MessageRetentionPeriod 59 is deliberately invalid: SQS refuses it, so the child deploy fails on
 * every run.
 */
export class FailingChildParentStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: FailingChildParentStackProps) {
    super(scope, id, props);
    if (props.parentResource) {
      new ssm.StringParameter(this, 'ParentParam', {
        parameterName: `/cdkd-integ/${id}/parent`,
        stringValue: 'parent',
      });
    }
    // Deploy once without the child: a failed first deploy would roll the parent back to empty and
    // miss the destroy's main path.
    if (props.parentResource && process.env.CDKD_TEST_CHILD !== 'true') return;
    const child = new cdk.NestedStack(this, 'Child');
    const param = new ssm.StringParameter(child, 'ChildParam', {
      parameterName: `/cdkd-integ/${id}/child`,
      stringValue: 'child',
    });
    const queue = new sqs.CfnQueue(child, 'BadQueue', { messageRetentionPeriod: 59 });
    // After the parameter, so the child has something to roll back.
    queue.addDependency(param.node.defaultChild as cdk.CfnResource);
  }
}
