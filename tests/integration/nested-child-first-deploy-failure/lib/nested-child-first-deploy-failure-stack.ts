import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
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

/**
 * Arms for a nested create that never finishes (#9540).
 * CDKD_TEST_LEFT: `none` (no nested stack), `bad` (its queue is refused after its parameter), `slow`
 * (a custom resource holds the create open for a SIGKILL) or `done` (the same, without the wait).
 */
export class UnfinishedChildParentStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    const parent = new ssm.StringParameter(this, 'ParentParam', {
      parameterName: `/cdkd-integ/${id}/parent`,
      stringValue: 'parent',
    });
    const mode = process.env.CDKD_TEST_LEFT ?? 'none';
    if (mode === 'none') return;
    const child = new cdk.NestedStack(this, 'Child', {
      removalPolicy:
        process.env.CDKD_TEST_RETAIN === 'true'
          ? cdk.RemovalPolicy.RETAIN
          : process.env.CDKD_TEST_RETAIN === 'except'
            ? cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE
            : cdk.RemovalPolicy.DESTROY,
    });
    child.node.addDependency(parent);
    const param = new ssm.StringParameter(child, 'ChildParam', {
      parameterName: `/cdkd-integ/${id}/child`,
      stringValue: 'child',
    });
    if (mode === 'bad') {
      const queue = new sqs.CfnQueue(child, 'BadQueue', { messageRetentionPeriod: 59 });
      queue.node.addDependency(param);
      return;
    }
    // A role with no permission: the function can create no log group to leave behind.
    const role = new iam.Role(child, 'SlowRole', {
      roleName: `${id}-slow`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    const fn = new lambda.Function(child, 'SlowFn', {
      functionName: `${id}-slow`,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      role,
      timeout: cdk.Duration.seconds(120),
      code: lambda.Code.fromInline(
        `const r = require('cfn-response');
exports.handler = (e, c) => setTimeout(() => r.send(e, c, r.SUCCESS, {}, 'slow'),
  e.RequestType === 'Create' ? Number(e.ResourceProperties.WaitMs) : 0);`
      ),
    });
    const slow = new cdk.CustomResource(child, 'Slow', {
      serviceToken: fn.functionArn,
      properties: { WaitMs: mode === 'slow' ? '60000' : '0' },
    });
    slow.node.addDependency(param);
    // One Ctrl-C lets the running create finish, so the deploy stops only if a resource is left.
    const after = new ssm.StringParameter(child, 'AfterSlow', {
      parameterName: `/cdkd-integ/${id}/after`,
      stringValue: 'after',
    });
    after.node.addDependency(slow);
  }
}
