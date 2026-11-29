import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';

/**
 * The name the load balancer keeps across the replacement. verify.sh reads
 * the same literal (`LB_NAME`); ELBv2 caps it at 32 characters.
 */
export const LOAD_BALANCER_NAME = 'cdkd-rb-skip-delete-first';

/**
 * go-to-k/cdkd#7343: an automatic rollback that SKIPS an operation, driven on
 * real AWS through a delete-first replacement whose new resource is created
 * and whose per-resource deadline then fires.
 *
 * covers: AWS::ElasticLoadBalancingV2::LoadBalancer
 *
 * `CDKD_TEST_UPDATE=true` flips the load balancer's create-only `Scheme`
 * (internal -> internet-facing) under the same `Name`. Under `--replace` the
 * create-first attempt collides on the name (`DuplicateLoadBalancerName`), so
 * cdkd deletes the old load balancer first, then creates the new one, which
 * reports its ARN before the provider's active-state wait (90-180 s). A
 * 30 s per-type `--resource-timeout` fires inside that wait.
 *
 * The load balancer is an L1 so the template carries no
 * `LoadBalancerAttributes` and no security group of its own: the create is
 * the one call the test needs, and the VPC's default group serves it. The
 * VPC is public-subnet only (an internet-facing scheme needs the internet
 * gateway), with no NAT gateway and no Elastic IP.
 */
export class RollbackSkipDeleteFirstStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const flipped = process.env.CDKD_TEST_UPDATE === 'true';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.73.0.0/16'),
      maxAzs: 2,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
      ],
    });

    const alb = new elbv2.CfnLoadBalancer(this, 'Alb', {
      name: LOAD_BALANCER_NAME,
      type: 'application',
      scheme: flipped ? 'internet-facing' : 'internal',
      subnets: vpc.publicSubnets.map((subnet) => subnet.subnetId),
    });
    alb.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    // An internet-facing load balancer needs the gateway attached first.
    alb.node.addDependency(vpc.internetConnectivityEstablished);
  }
}
