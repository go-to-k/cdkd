import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as route53 from 'aws-cdk-lib/aws-route53';

/**
 * HealthCheckConfig.MeasureLatency (create-only) is deliberately undeclared: AWS defaults it to
 * false.
 *   covers: AWS::Route53::HealthCheck
 */
export class CcNestedCreateOnlyUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const updated = process.env.CDKD_TEST_UPDATE === 'true';

    const hc = new route53.CfnHealthCheck(this, 'Hc', {
      healthCheckConfig: {
        type: 'HTTPS',
        fullyQualifiedDomainName: 'example.com',
        resourcePath: '/',
        port: updated ? 443 : 8443,
        requestInterval: 30,
        failureThreshold: updated ? 4 : 5,
        enableSni: true,
      },
      healthCheckTags: [{ key: 'Name', value: `${this.stackName}-hc` }],
    });

    new cdk.CfnOutput(this, 'HealthCheckId', { value: hc.attrHealthCheckId });
  }
}
