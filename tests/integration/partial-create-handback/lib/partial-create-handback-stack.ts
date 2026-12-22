import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as events from 'aws-cdk-lib/aws-events';
import * as sns from 'aws-cdk-lib/aws-sns';

/**
 * covers: AWS::ElasticLoadBalancingV2::TargetGroup, AWS::ElasticLoadBalancingV2::LoadBalancer,
 * AWS::SNS::Topic, AWS::Events::Rule, AWS::EC2::VPC, AWS::EC2::Subnet
 */
export class PartialCreateHandbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const mode = process.env.MODE;
    if (!['tg', 'topic', 'rule', 'lbvpc', 'lb'].includes(mode ?? '')) {
      throw new Error('MODE must be tg, topic, rule, lbvpc or lb (verify.sh sets it per phase)');
    }
    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.89.0.0/24' });
    const subnet = new ec2.CfnSubnet(this, 'Subnet', {
      vpcId: vpc.ref,
      cidrBlock: '10.89.0.0/26',
      availabilityZone: cdk.Fn.select(0, cdk.Fn.getAzs()),
    });
    if (mode === 'tg') {
      const tg = new elbv2.CfnTargetGroup(this, 'Tg', {
        targetType: 'lambda',
        targetGroupAttributes: [{ key: 'cdkd.not.an.attribute', value: 'x' }],
      });
      tg.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    } else if (mode === 'topic') {
      const topic = new sns.CfnTopic(this, 'Topic', {
        dataProtectionPolicy: { Name: 'cdkd-invalid' },
      });
      topic.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    } else if (mode === 'rule') {
      const rule = new events.CfnRule(this, 'Rule', {
        scheduleExpression: 'rate(1 day)',
        state: 'DISABLED',
        targets: [
          {
            id: 'x'.repeat(65),
            arn: `arn:${cdk.Aws.PARTITION}:sns:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:cdkd-pc-handback-none`,
          },
        ],
      });
      rule.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    } else if (mode === 'lb') {
      const lb = new elbv2.CfnLoadBalancer(this, 'Lb', {
        type: 'network',
        scheme: 'internal',
        subnets: [subnet.ref],
        loadBalancerAttributes: [{ key: 'cdkd.not.an.attribute', value: 'x' }],
      });
      lb.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }
  }
}
