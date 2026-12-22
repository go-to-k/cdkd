import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';

/**
 * A QUIC target group requires a QuicServerId on every target and cannot set
 * `deregistration_delay.timeout_seconds`.
 * covers: AWS::ElasticLoadBalancingV2::LoadBalancer, AWS::ElasticLoadBalancingV2::TargetGroup, AWS::ElasticLoadBalancingV2::Listener
 */
export class CdkdNlbQuicServerIdStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';
    const removal = process.env.CDKD_TEST_REMOVAL === 'true';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ cidrMask: 24, name: 'Public', subnetType: ec2.SubnetType.PUBLIC }],
    });

    // verify.sh sweeps leftover VPCs by exactly this tag.
    cdk.Tags.of(vpc).add('cdkd-integ', '5394');

    const nlb = new elbv2.CfnLoadBalancer(this, 'Nlb', {
      name: 'cdkd-5394-quic-nlb',
      type: 'network',
      scheme: 'internal',
      subnets: vpc.publicSubnets.map((s) => s.subnetId),
    });

    const quicServerId = update ? '0xfedcba9876543210' : '0x0123456789abcdef';
    const tg = new elbv2.CfnTargetGroup(this, 'Tg', {
      name: 'cdkd-5394-quic-tg',
      protocol: 'QUIC',
      port: 443,
      targetType: 'ip',
      vpcId: vpc.vpcId,
      targets: [{ id: removal ? '10.0.0.11' : '10.0.0.10', quicServerId }],
    });

    new elbv2.CfnListener(this, 'Listener', {
      loadBalancerArn: nlb.ref,
      protocol: 'QUIC',
      port: 443,
      defaultActions: [{ type: 'forward', targetGroupArn: tg.ref }],
    });
  }
}
