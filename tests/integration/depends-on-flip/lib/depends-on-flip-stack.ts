import * as cdk from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/** No property may differ between modes: records must stay NO_CHANGE so only dependencies change. */
class DependsOnFlipChild extends cdk.NestedStack {
  constructor(scope: Construct, id: string, prefix: string) {
    super(scope, id);
    // verify.sh relies on the child state key being `<Parent>~Nested`.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Nested');
    const param = (name: string): ssm.StringParameter =>
      new ssm.StringParameter(this, name, {
        parameterName: `/${prefix}/nested/${name.toLowerCase()}`,
        stringValue: name,
      });
    const na = param('NA');
    const nb = param('NB');
    const nc = param('NC');
    if (process.env.CDKD_TEST_FAIL_NESTED !== 'true') nc.node.addDependency(nb);
    if (process.env.CDKD_TEST_UPDATE === 'true') na.node.addDependency(nb);
  }
}

/**
 * The rejected queue must depend on the nested row, so the child deploys before the parent fails.
 * covers: AWS::SSM::Parameter, AWS::CloudFormation::Stack, AWS::SQS::Queue
 */
export class DependsOnFlipStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const flipped = process.env.CDKD_TEST_UPDATE === 'true';

    const a = new ssm.StringParameter(this, 'A', {
      parameterName: `/${this.stackName}/a`,
      stringValue: 'a',
    });
    const b = new ssm.StringParameter(this, 'B', {
      parameterName: `/${this.stackName}/b`,
      stringValue: flipped ? 'b2' : 'b',
    });

    if (flipped) {
      b.node.addDependency(a);
    } else {
      a.node.addDependency(b);
    }

    // Refused by AWS after B's update, so the deploy fails with B updated and A untouched.
    if (process.env.CDKD_TEST_FAIL_FLIP === 'true') {
      const refused = new sqs.CfnQueue(this, 'RefusedQueue', { messageRetentionPeriod: 9999999 });
      refused.node.addDependency(b);
    }

    const child = new DependsOnFlipChild(this, 'Nested', this.stackName);
    if (process.env.CDKD_TEST_FAIL_NESTED === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', { messageRetentionPeriod: 9999999 });
      failing.node.addDependency(child.nestedStackResource!);
    }
  }
}
