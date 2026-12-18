import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

// CDKD_TEST_UPDATE=v2: every value moves to v2 and the nested stack's role
// policy gains an `s3:GetObject` statement, which broadens.
// CDKD_TEST_UPDATE=extra (go-to-k/cdkd#8256): a second nested stack, new, whose
// role policy broadens; it is declined, so it is never created.
// CDKD_TEST_UPDATE=child (go-to-k/cdkd#8589): only the nested role's
// description changes, so the parent's one change is the nested-stack row.
const MODES = (process.env['CDKD_TEST_UPDATE'] ?? '').split(',');
const V2 = MODES.includes('v2');
const EXTRA = MODES.includes('extra');
const CHILD = MODES.includes('child');
const VERSION = V2 ? 'v2' : 'v1';

/** The nested stack: a role whose policy broadens in v2, fed a parameter from its parent. */
class Child extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props: cdk.NestedStackProps & { input: string }) {
    super(scope, id, props);
    const role = new iam.Role(this, 'ChildRole', {
      roleName: 'cdkd-integ-7312-child',
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: CHILD ? `${props.input} (child)` : props.input,
    });
    role.addToPolicy(new iam.PolicyStatement({ actions: ['sqs:GetQueueUrl'], resources: ['*'] }));
    if (V2) role.addToPolicy(new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: ['*'] }));
  }
}

/**
 * go-to-k/cdkd#7312: `Input` is what the nested stack reads (its parameter),
 * `Marker` is a sibling the nested stack does not wait on.
 */
export class NestedApprovalOrderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const input = new ssm.StringParameter(this, 'Input', {
      parameterName: '/cdkd-integ-7312/input',
      stringValue: `input-${VERSION}`,
    });
    new ssm.StringParameter(this, 'Marker', {
      parameterName: '/cdkd-integ-7312/marker',
      stringValue: MODES.includes('policy') ? 'marker-policy' : `marker-${VERSION}`,
    });
    const child = new Child(this, 'Child', { input: input.stringValue });
    if (MODES.includes('policy')) {
      child.nestedStackResource!.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.RETAIN;
    }
    if (EXTRA) new Extra(this, 'Extra');
  }
}

/** go-to-k/cdkd#8256: a new nested stack whose creation broadens permissions. */
class Extra extends cdk.NestedStack {
  constructor(scope: Construct, id: string) {
    super(scope, id);
    const role = new iam.Role(this, 'ExtraRole', {
      roleName: 'cdkd-integ-8256-extra',
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    role.addToPolicy(new iam.PolicyStatement({ actions: ['sqs:GetQueueUrl'], resources: ['*'] }));
  }
}
