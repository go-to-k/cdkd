import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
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
 * covers: AWS::IAM::ServerCertificate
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
    const last = phase === 'v3' || phase === 'v4';
    const trustStore =
      last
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
    if (!last) {
      listener.addCertificates(
        'Extra',
        phase === 'v1'
          ? [elbv2.ListenerCertificate.fromArn(certA)]
          : [elbv2.ListenerCertificate.fromArn(certB), elbv2.ListenerCertificate.fromArn(certDefault)]
      );
    }

    // CloudFormation deploys an empty list too.
    if (!last) {
      new elbv2.CfnListenerCertificate(this, 'EmptyCertificates', {
        listenerArn: listener.listenerArn,
        certificates: [],
      });
    }

    if (last) this.addNetworkListeners(vpc, certDefault, caBucket, phase === 'v3');

    // CloudFormation rejects `Id` in GetAtt for this type, so this output must fail to resolve.
    if (phase === 'v1') {
      const extra = listener.node.findChild('Extra1').node.defaultChild as elbv2.CfnListenerCertificate;
      new cdk.CfnOutput(this, 'UnsupportedCertificateId', { value: extra.getAtt('Id').toString() });
    }
    new cdk.CfnOutput(this, 'ListenerArn', { value: listener.listenerArn });
    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
  }

  /** AWS counts a Network Load Balancer's listener for up to 5 minutes after its delete returns. */
  private addNetworkListeners(vpc: ec2.Vpc, certDefault: string, caBucket: string, mutualTls: boolean): void {
    const nlb = new elbv2.CfnLoadBalancer(this, 'Nlb', {
      type: 'network',
      scheme: 'internal',
      subnets: vpc.selectSubnets({ subnetGroupName: 'A' }).subnetIds,
    });
    const group = new elbv2.CfnTargetGroup(this, 'NlbGroup', { vpcId: vpc.vpcId, port: 80, protocol: 'TCP' });
    const listener = (id: string, port: number, certificateArn: string, trustStoreArn?: string) =>
      new elbv2.CfnListener(this, id, {
        loadBalancerArn: nlb.ref,
        port,
        protocol: 'TLS',
        certificates: [{ certificateArn }],
        defaultActions: [{ type: 'forward', targetGroupArn: group.ref }],
        ...(trustStoreArn && { mutualAuthentication: { mode: 'verify', trustStoreArn } }),
      });
    // A key made for this run alone, for a certificate nothing trusts.
    const certificate = new iam.CfnServerCertificate(this, 'NlbCertificate', {
      serverCertificateName: process.env['CDKD_INTEG_STACK_CERT_NAME'] ?? 'cdkd-integ-lcvgw-placeholder',
      certificateBody: process.env['CDKD_INTEG_STACK_CERT_BODY'] ?? 'placeholder',
      privateKey: process.env['CDKD_INTEG_STACK_CERT_KEY'] ?? 'placeholder',
    });
    listener('NlbTls', 444, certificate.attrArn);
    if (mutualTls) {
      const store = new elbv2.CfnTrustStore(this, 'NlbTrustStore', {
        name: 'cdkd-integ-lcvgw-nlb',
        caCertificatesBundleS3Bucket: caBucket,
        caCertificatesBundleS3Key: 'ca.pem',
      });
      listener('NlbMutualTls', 443, certDefault, store.ref);
    }
  }
}
