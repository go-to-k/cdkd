import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

/**
 * covers: AWS::ElasticLoadBalancingV2::ListenerCertificate
 * covers: AWS::EC2::VPNGatewayRoutePropagation
 * covers: AWS::EC2::VPNGateway
 * covers: AWS::EC2::VPCGatewayAttachment
 * covers: AWS::ElasticLoadBalancingV2::LoadBalancer
 * covers: AWS::ElasticLoadBalancingV2::Listener
 * covers: AWS::ElasticLoadBalancingV2::TrustStore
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

    // CloudFormation rejects `Id` in GetAtt for this type, so this output must fail to resolve.
    if (phase === 'v1') {
      const extra = listener.node.findChild('Extra1').node.defaultChild as elbv2.CfnListenerCertificate;
      new cdk.CfnOutput(this, 'UnsupportedCertificateId', { value: extra.getAtt('Id').toString() });
    }
    new cdk.CfnOutput(this, 'ListenerArn', { value: listener.listenerArn });
    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
  }
}
