import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

/**
 * The two Cloud Control `NON_PROVISIONABLE` types common L2 calls synthesize
 * (issue #7236), each served by its own SDK provider.
 *
 * covers: AWS::ElasticLoadBalancingV2::ListenerCertificate
 * covers: AWS::EC2::VPNGatewayRoutePropagation
 * covers: AWS::EC2::VPNGateway
 * covers: AWS::EC2::VPCGatewayAttachment
 * covers: AWS::ElasticLoadBalancingV2::LoadBalancer
 * covers: AWS::ElasticLoadBalancingV2::Listener
 * covers: AWS::ElasticLoadBalancingV2::TrustStore
 *
 * - `new ec2.Vpc({ vpnGateway: true })` synthesizes a VPN gateway, its
 *   attachment and a `VPNGatewayRoutePropagation` into the route tables of
 *   the subnet groups `vpnRoutePropagation` selects. Two isolated groups, no
 *   NAT: v1 propagates into group A, v2 into A and B (an in-place update that
 *   enables propagation on B's tables), v3 into B only (one that disables it
 *   on A's tables).
 * - An internal ALB with an HTTPS listener: its default certificate is the
 *   listener's own, and `listener.addCertificates(...)` synthesizes a
 *   `ListenerCertificate` per certificate. v1 adds certificate A; v2 passes B
 *   and the listener's own default ARN (the first resource updates in place
 *   from A to B, a second one adds the default ARN); v3 drops the call: both
 *   are deleted, the second one's delete sends a remove for the default ARN,
 *   and the default certificate stays.
 *
 * The certificates are IAM server certificates verify.sh uploads (a
 * self-signed pair each), passed in by ARN: the listener accepts an IAM server
 * certificate exactly as it accepts an ACM one.
 */
export class ListenerCertVgwPropagationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env['CDKD_TEST_UPDATE'] ?? 'v1';
    const certDefault = process.env['CDKD_INTEG_CERT_DEFAULT'] ?? 'arn:aws:iam::123456789012:server-certificate/default';
    const certA = process.env['CDKD_INTEG_CERT_A'] ?? 'arn:aws:iam::123456789012:server-certificate/a';
    const certB = process.env['CDKD_INTEG_CERT_B'] ?? 'arn:aws:iam::123456789012:server-certificate/b';
    const caBucket = process.env['CDKD_INTEG_CA_BUCKET'] ?? 'cdkd-integ-lcvgw-ca-placeholder';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.74.0.0/16'),
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { name: 'A', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
        { name: 'B', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
      vpnGateway: true,
      vpnRoutePropagation:
        phase === 'v1'
          ? [{ subnetGroupName: 'A' }]
          : phase === 'v2'
            ? [{ subnetGroupName: 'A' }, { subnetGroupName: 'B' }]
            : [{ subnetGroupName: 'B' }],
      restrictDefaultSecurityGroup: false,
    });

    const alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      vpc,
      internetFacing: false,
      vpcSubnets: { subnetGroupName: 'A' },
    });
    // v3 only (issue #7874): the listener verifies client certificates against
    // a trust store whose CA bundle verify.sh uploads, so the destroy deletes
    // the listener and then the trust store it was associated with.
    const trustStore =
      phase === 'v3'
        ? new elbv2.TrustStore(this, 'TrustStore', {
            bucket: s3.Bucket.fromBucketName(this, 'CaBucket', caBucket),
            key: 'ca.pem',
          })
        : undefined;
    const listener = alb.addListener('Https', {
      port: 443,
      protocol: elbv2.ApplicationProtocol.HTTPS,
      certificates: [elbv2.ListenerCertificate.fromArn(certDefault)],
      defaultAction: elbv2.ListenerAction.fixedResponse(200, { messageBody: 'ok' }),
      open: false,
      ...(trustStore && {
        mutualAuthentication: {
          mutualAuthenticationMode: elbv2.MutualAuthenticationMode.VERIFY,
          trustStore,
        },
      }),
    });
    if (phase !== 'v3') {
      listener.addCertificates(
        'Extra',
        phase === 'v1'
          ? [elbv2.ListenerCertificate.fromArn(certA)]
          : [elbv2.ListenerCertificate.fromArn(certB), elbv2.ListenerCertificate.fromArn(certDefault)]
      );
    }

    // #8329: CloudFormation rejects this schema identifier in GetAtt.
    if (phase === 'v1') {
      const extra = listener.node.findChild('Extra1').node.defaultChild as elbv2.CfnListenerCertificate;
      new cdk.CfnOutput(this, 'UnsupportedCertificateId', { value: extra.getAtt('Id').toString() });
    }
    new cdk.CfnOutput(this, 'ListenerArn', { value: listener.listenerArn });
    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
  }
}
