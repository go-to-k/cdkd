import * as cdk from 'aws-cdk-lib';
import * as xray from 'aws-cdk-lib/aws-xray';
import type { Construct } from 'constructs';

/**
 * An X-Ray sampling rule renamed in the same update that changes its
 * reservoir size (go-to-k/cdkd#7504). The X-Ray handler applies the reservoir
 * size but keeps the old `RuleName` (it cannot rename; CloudFormation leaves it
 * too), so the update is a Cloud Control SUCCESS with one nested member of
 * `SamplingRule` left at its previous value beside a sibling that applied.
 *
 * covers: AWS::XRay::SamplingRule
 */
export class XrayUnappliedNestedStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';
    new xray.CfnSamplingRule(this, 'Rule', {
      samplingRule: {
        ruleName: update ? 'cdkd-integ-unapplied-b' : 'cdkd-integ-unapplied-a',
        reservoirSize: update ? 1 : 2,
        priority: 9100,
        fixedRate: 0.05,
        serviceName: '*',
        serviceType: '*',
        host: '*',
        httpMethod: '*',
        urlPath: '*',
        resourceArn: '*',
        version: 1,
      },
    });
  }
}
