import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';

/**
 * covers: AWS::ElasticLoadBalancingV2::LoadBalancer
 * covers: AWS::ElasticLoadBalancingV2::Listener
 * covers: AWS::ElasticLoadBalancingV2::ListenerRule
 * covers: AWS::ElasticLoadBalancingV2::TargetGroup
 * covers: AWS::EC2::SecurityGroupIngress
 */
export class AlbStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Dual-stack so the ALB can use `IpAddressType: dualstack`.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      ipProtocol: ec2.IpProtocol.DUAL_STACK,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
      ],
    });

    const sg = new ec2.SecurityGroup(this, 'AlbSg', {
      vpc,
      description: 'ALB Security Group',
      allowAllOutbound: true,
    });
    sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'Allow HTTP');

    const removal = process.env.CDKD_TEST_REMOVAL === 'true';
    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      vpc,
      internetFacing: true,
      securityGroup: sg,
      ...(removal ? {} : { ipAddressType: elbv2.IpAddressType.DUAL_STACK }),
    });

    // http2 'false' is non-default to catch a list reset; restate deletion_protection 'false' (L2
    // emits it, the override replaces all; 'true' blocks destroy).
    const cfnAlb = alb.node.defaultChild as elbv2.CfnLoadBalancer;
    cfnAlb.addPropertyOverride('LoadBalancerAttributes', [
      { Key: 'deletion_protection.enabled', Value: 'false' },
      { Key: 'routing.http2.enabled', Value: 'false' },
      ...(removal ? [] : [{ Key: 'idle_timeout.timeout_seconds', Value: update ? '180' : '120' }]),
    ]);

    const targetGroup = new elbv2.ApplicationTargetGroup(this, 'TargetGroup', {
      vpc,
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      healthCheck: {
        path: '/',
        interval: cdk.Duration.seconds(30),
        ...(removal ? {} : { port: '8080' }),
      },
    });

    const cfnTargetGroup = targetGroup.node.defaultChild as elbv2.CfnTargetGroup;
    cfnTargetGroup.addPropertyOverride('IpAddressType', 'ipv4');
    if (!removal) {
      cfnTargetGroup.addPropertyOverride('TargetGroupAttributes', [
        { Key: 'deregistration_delay.timeout_seconds', Value: update ? '60' : '45' },
      ]);
    }
    // The removal phase leaves `update` false, so the target IP swaps back on purpose.
    cfnTargetGroup.addPropertyOverride('Targets', [
      { Id: update ? '10.0.0.101' : '10.0.0.100', Port: 80 },
    ]);
    // An IP target must be inside a subnet, and dual-stack subnets wait on the IPv6 CIDR: without
    // this edge the group can be created too early.
    targetGroup.node.addDependency(vpc.publicSubnets[0]!);

    new elbv2.CfnTargetGroup(this, 'GeneveTargetGroup', {
      protocol: 'GENEVE',
      port: 6081,
      vpcId: vpc.vpcId,
      targetType: 'ip',
      healthCheckProtocol: 'HTTP',
      healthCheckPath: '/',
      ...(removal ? {} : { healthCheckPort: '8080' }),
    });

    const listener = alb.addListener('Listener', {
      port: 80,
      defaultTargetGroups: [targetGroup],
    });

    const cfnListener = listener.node.defaultChild as elbv2.CfnListener;
    if (!removal) {
      cfnListener.listenerAttributes = [
        { key: 'routing.http.response.server.enabled', value: 'false' },
      ];
    }
    // Not CDKD_TEST_REMOVAL: Phase 5 recreates the listener, which an ALB cannot do without Port
    // and Protocol.
    if (process.env.CDKD_TEST_LISTENER_REMOVAL === 'true') {
      cfnListener.addPropertyDeletionOverride('Port');
      cfnListener.addPropertyDeletionOverride('Protocol');
    }

    // 50001 is out of range on purpose: the rule replacement fails after the listener recreate,
    // forcing a rollback.
    new elbv2.CfnListenerRule(this, 'HealthRule', {
      listenerArn: listener.listenerArn,
      priority: process.env.ALB_RULE_BAD_PRIORITY === 'true' ? 50001 : 1,
      conditions: [{ field: 'path-pattern', values: ['/health'] }],
      actions: [{ type: 'fixed-response', fixedResponseConfig: { statusCode: '200', contentType: 'text/plain', messageBody: 'OK' } }],
    });

    // Protection applies before SetSecurityGroups fails, so cleanup cannot delete the LB; the
    // fix-forward needs a new name or it gets the old LB back.
    if (process.env.INJECT_LB_ORPHAN === 'true') {
      const fixForward = process.env.LB_FIX_FORWARD === 'true';
      const orphanLb = new elbv2.CfnLoadBalancer(this, 'OrphanLb', {
        name: fixForward ? 'cdkd-alb-orphan-ff' : 'cdkd-alb-orphan',
        type: 'application',
        scheme: 'internal',
        subnets: vpc.publicSubnets.map((subnet) => subnet.subnetId),
        securityGroups: [sg.securityGroupId],
      });
      if (!fixForward) {
        orphanLb.loadBalancerAttributes = [{ key: 'deletion_protection.enabled', value: 'true' }];
        orphanLb.addPropertyOverride(
          'EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic',
          'cdkd-malformed'
        );
      }
    }

    new cdk.CfnOutput(this, 'AlbDnsName', {
      value: alb.loadBalancerDnsName,
    });

    new cdk.CfnOutput(this, 'AlbArn', {
      value: alb.loadBalancerArn,
    });

    cdk.Tags.of(this).add('Project', 'cdkd');
    cdk.Tags.of(this).add('Example', 'alb');
  }
}
