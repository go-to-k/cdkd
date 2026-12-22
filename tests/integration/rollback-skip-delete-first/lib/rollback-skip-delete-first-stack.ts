import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';

/** Must match `LB_NAME` in verify.sh; ELBv2 caps names at 32 characters. */
export const LOAD_BALANCER_NAME = 'cdkd-rb-skip-delete-first';

/**
 * `DeletionPolicy: Retain` on the flipped template is what makes the rollback skip instead of
 * re-creating the old load balancer.
 * covers: AWS::ElasticLoadBalancingV2::LoadBalancer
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
      ...(flipped && {
        loadBalancerAttributes: [{ key: 'deletion_protection.enabled', value: 'true' }],
        minimumLoadBalancerCapacity: { capacityUnits: 1 },
      }),
    });
    alb.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    if (flipped) {
      alb.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.RETAIN;
    }
    // An internet-facing load balancer needs the gateway attached first.
    alb.node.addDependency(vpc.internetConnectivityEstablished);
  }
}
