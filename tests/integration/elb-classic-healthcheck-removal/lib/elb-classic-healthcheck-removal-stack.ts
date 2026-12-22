import * as cdk from 'aws-cdk-lib';
import * as elb from 'aws-cdk-lib/aws-elasticloadbalancing';
import type { Construct } from 'constructs';

/**
 * CloudFormation replaces the LB when HealthCheck is removed; unnamed so the replacement can
 * create before delete.
 * covers: AWS::ElasticLoadBalancing::LoadBalancer
 */
export class ElbClassicHealthcheckRemovalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';

    const lb = new elb.CfnLoadBalancer(this, 'Clb', {
      availabilityZones: [cdk.Fn.select(0, cdk.Fn.getAzs())],
      listeners: [{ loadBalancerPort: '80', instancePort: '80', protocol: 'HTTP' }],
      healthCheck: isRemoval
        ? undefined
        : {
            target: isUpdate ? 'HTTP:80/healthz' : 'HTTP:80/',
            healthyThreshold: '3',
            unhealthyThreshold: '4',
            interval: '15',
            timeout: '5',
          },
      tags: [{ key: 'cdkd-integ', value: 'elb-classic-healthcheck-removal' }],
    });

    new cdk.CfnOutput(this, 'LoadBalancerName', { value: lb.ref });
  }
}
