import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import type { Construct } from 'constructs';

/**
 * covers: AWS::ElasticLoadBalancingV2::LoadBalancer, AWS::ElasticLoadBalancingV2::TargetGroup, AWS::ElasticLoadBalancingV2::Listener
 *
 * Only private subnets, no ingress and no registered targets. Each resource
 * declares one attribute. The read-back includes the service defaults (#8332).
 */
export class CcElbv2AttributesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.61.0.0/24' });
    const subnets = ['10.61.0.0/26', '10.61.0.64/26'].map(
      (cidrBlock, i) =>
        new ec2.CfnSubnet(this, 'Subnet' + i, {
          vpcId: vpc.ref,
          cidrBlock,
          availabilityZone: cdk.Fn.select(i, cdk.Fn.getAzs()),
          mapPublicIpOnLaunch: false,
        })
    );
    const group = new ec2.CfnSecurityGroup(this, 'Group', {
      groupDescription: id,
      vpcId: vpc.ref,
    });
    const update = process.env.CDKD_TEST_UPDATE === 'true';
    const alb = new elbv2.CfnLoadBalancer(this, 'Alb', {
      type: 'application',
      scheme: 'internal',
      subnets: subnets.map((s) => s.ref),
      securityGroups: [group.attrGroupId],
      loadBalancerAttributes: [
        { key: 'idle_timeout.timeout_seconds', value: update ? '90' : '80' },
      ],
    });
    const targets = new elbv2.CfnTargetGroup(this, 'Targets', {
      vpcId: vpc.ref,
      port: 80,
      protocol: 'HTTP',
      targetType: 'ip',
      targetGroupAttributes: [
        { key: 'deregistration_delay.timeout_seconds', value: update ? '60' : '45' },
      ],
    });
    new elbv2.CfnListener(this, 'Listener', {
      loadBalancerArn: alb.ref,
      protocol: 'HTTP',
      port: 80,
      defaultActions: [{ type: 'forward', targetGroupArn: targets.ref }],
      listenerAttributes: [
        { key: 'routing.http.response.server.enabled', value: update ? 'false' : 'true' },
      ],
    });
  }
}
