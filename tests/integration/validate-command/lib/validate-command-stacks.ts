import * as cdk from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

export interface ValidateStackProps extends cdk.StackProps {
  /** Declares one mistake per source `cdkd validate` reads. */
  readonly broken: boolean;
}

/** The plugin and an annotation refuse the broken form; cdkd refuses the unknown property. */
export class AppStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ValidateStackProps) {
    super(scope, id, props);
    const queue = new sqs.Queue(this, 'Queue', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      ...(props.broken ? {} : { visibilityTimeout: cdk.Duration.seconds(30) }),
    });
    cdk.Annotations.of(queue).addWarningV2('cdkd:test', 'CDKD_WARNING_MARKER');
    if (props.broken) {
      cdk.Annotations.of(queue).addError('CDKD_ERROR_MARKER');
      (queue.node.defaultChild as cdk.CfnResource).addPropertyOverride('NoSuchProperty', 'x');
    }
  }
}

/** A Stage's stack whose nested stack holds the mistake. */
export class NestedParentStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ValidateStackProps) {
    super(scope, id, props);
    const child = new cdk.NestedStack(this, 'Child');
    const queue = new sqs.Queue(child, 'ChildQueue', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      visibilityTimeout: cdk.Duration.seconds(30),
    });
    if (props.broken) {
      (queue.node.defaultChild as cdk.CfnResource).addPropertyOverride('NoSuchNestedProperty', 'x');
    }
  }
}
