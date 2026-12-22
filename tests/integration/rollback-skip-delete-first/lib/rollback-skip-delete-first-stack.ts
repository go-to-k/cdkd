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
 * real AWS through a delete-first replacement whose new resource is created,
 * then fails its wiring and cannot be cleaned up.
 *
 * covers: AWS::ElasticLoadBalancingV2::LoadBalancer
 *
 * `CDKD_TEST_UPDATE=true` flips the load balancer's create-only `Scheme`
 * (internal -> internet-facing) under the same `Name`. Under `--replace` the
 * create-first attempt collides on the name (`DuplicateLoadBalancerName`), so
 * cdkd deletes the old load balancer first, then creates the new one. Its
 * `deletion_protection.enabled` is applied, then its minimum capacity is
 * refused (1 LCU is below AWS's floor), and the provider's cleanup of the new
 * load balancer is refused by that protection: it stays live.
 *
 * The flipped template also sets `DeletionPolicy: Retain` (its
 * `UpdateReplacePolicy` stays `Delete`, so the old load balancer is still
 * deleted first). Since go-to-k/cdkd#7349 the rollback RE-CREATES the old
 * resource a failed delete-first replacement deleted; it skips the op only
 * while the new copy is kept for good and may hold the old name. The
 * retained orphan is that copy (`replay-failed-replaced-deleted.ts`,
 * `newCopy === 'left'`), so the rollback still skips, which is what this
 * fixture pins (go-to-k/cdkd#7567).
 *
 * The load balancer is an L1 so the template carries only what the test needs
 * and no security group of its own: the VPC's default group serves it. The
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
      ...(flipped && {
        loadBalancerAttributes: [{ key: 'deletion_protection.enabled', value: 'true' }],
        minimumLoadBalancerCapacity: { capacityUnits: 1 },
      }),
    });
    alb.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    if (flipped) {
      // The new copy the failed replacement leaves is retained by the
      // rollback; verify.sh unprotects and deletes it before the destroy.
      alb.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.RETAIN;
    }
    // An internet-facing load balancer needs the gateway attached first.
    alb.node.addDependency(vpc.internetConnectivityEstablished);
  }
}
