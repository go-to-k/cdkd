import * as cdk from 'aws-cdk-lib';
import * as xray from 'aws-cdk-lib/aws-xray';
import type { Construct } from 'constructs';

/**
 * X-Ray cannot rename a rule: the update succeeds applying ReservoirSize but keeping the old
 * RuleName, which this fixture needs.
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
