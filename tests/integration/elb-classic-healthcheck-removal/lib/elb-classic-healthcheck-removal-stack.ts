import * as cdk from 'aws-cdk-lib';
import * as elb from 'aws-cdk-lib/aws-elasticloadbalancing';
import type { Construct } from 'constructs';

/**
 * A Classic Load Balancer whose `HealthCheck` the removal phase drops
 * (go-to-k/cdkd#8079). The registry schema leaves `HealthCheck` mutable, and a
 * change applies in place, but CloudFormation REPLACES the load balancer when
 * the block is removed (new physical id, health check back to the default
 * TCP:80). cdkd's measured removal row plans the same replacement; before it,
 * the deploy failed (Cloud Control `NotUpdatable`, "no replacement rule").
 *
 * Unnamed, so the replacement can create before it deletes; found by its
 * `cdkd-integ` tag for cleanup.
 *
 * Phases (env per phase): CDKD_TEST_UPDATE=true changes the health check
 * target (in place); CDKD_TEST_REMOVAL=true drops the block (replacement).
 *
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
