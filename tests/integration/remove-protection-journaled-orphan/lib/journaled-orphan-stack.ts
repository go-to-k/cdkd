import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * The network is its OWN stack: the orphan LB holds ENIs in it, which would block destroying a
 * stack that owned both.
 * covers: AWS::EC2::VPC
 * covers: AWS::EC2::Subnet
 * covers: AWS::EC2::SecurityGroup
 */
export class JournaledOrphanNetStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.46.0.0/16' });
    const subnetA = new ec2.CfnSubnet(this, 'SubnetA', {
      vpcId: vpc.ref,
      cidrBlock: '10.46.0.0/24',
      availabilityZone: cdk.Fn.select(0, cdk.Fn.getAzs()),
    });
    const subnetB = new ec2.CfnSubnet(this, 'SubnetB', {
      vpcId: vpc.ref,
      cidrBlock: '10.46.1.0/24',
      availabilityZone: cdk.Fn.select(1, cdk.Fn.getAzs()),
    });
    const sg = new ec2.CfnSecurityGroup(this, 'Sg', {
      groupDescription: 'cdkd 4678 journaled orphan load balancer',
      vpcId: vpc.ref,
    });

    new cdk.CfnOutput(this, 'SubnetAId', { value: subnetA.ref });
    new cdk.CfnOutput(this, 'SubnetBId', { value: subnetB.ref });
    new cdk.CfnOutput(this, 'SgId', { value: sg.attrGroupId });
  }
}

/**
 * OrphanLb's CREATE must fail after AWS made it: deletion protection applies first, then the
 * malformed enforce flag fails SetSecurityGroups.
 * covers: AWS::ElasticLoadBalancingV2::LoadBalancer
 * covers: AWS::SSM::Parameter
 */
export class JournaledOrphanStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const anchor = new ssm.CfnParameter(this, 'Anchor', {
      type: 'String',
      value: 'cdkd-4678',
    });

    const subnets = (process.env.ORPHAN_SUBNETS ?? '').split(',').filter((s) => s !== '');
    if (subnets.length === 0) return;
    if (process.env.COMPLETED_LB === '1') {
      const completedLb = new elbv2.CfnLoadBalancer(this, 'CompletedLb', {
        name: 'cdkd-4678-completed',
        type: 'application',
        scheme: 'internal',
        subnets,
        securityGroups: [process.env.ORPHAN_SECURITY_GROUP ?? ''],
        loadBalancerAttributes: [{ key: 'deletion_protection.enabled', value: 'true' }],
      });
      completedLb.node.addDependency(anchor);
      const failLater = new ssm.CfnParameter(this, 'FailLater', {
        type: 'String',
        value: 'not-a-number',
        allowedPattern: '^[0-9]+$',
      });
      failLater.node.addDependency(completedLb);
      return;
    }
    const orphanLb = new elbv2.CfnLoadBalancer(this, 'OrphanLb', {
      name: 'cdkd-4678-orphan',
      type: 'application',
      scheme: 'internal',
      subnets,
      securityGroups: [process.env.ORPHAN_SECURITY_GROUP ?? ''],
      loadBalancerAttributes: [{ key: 'deletion_protection.enabled', value: 'true' }],
    });
    orphanLb.addPropertyOverride(
      'EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic',
      'cdkd-malformed'
    );
    orphanLb.node.addDependency(anchor);
  }
}

class ProtectedLbChild extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);
    // Pin the logical id so the child state key is `<Parent>~Child`.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');

    const anchor = new ssm.CfnParameter(this, 'ChildAnchor', {
      type: 'String',
      value: 'cdkd-4703',
    });
    const subnets = (process.env.ORPHAN_SUBNETS ?? '').split(',').filter((s) => s !== '');
    if (process.env.NESTED_LB !== '1' || subnets.length === 0) return;
    const nestedLb = new elbv2.CfnLoadBalancer(this, 'NestedLb', {
      name: 'cdkd-4703-nested',
      type: 'application',
      scheme: 'internal',
      subnets,
      securityGroups: [process.env.ORPHAN_SECURITY_GROUP ?? ''],
      loadBalancerAttributes: [{ key: 'deletion_protection.enabled', value: 'true' }],
    });
    nestedLb.node.addDependency(anchor);
  }
}

/** covers: AWS::CloudFormation::Stack */
export class JournaledOrphanNestedStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const child = new ProtectedLbChild(this, 'Child');
    if (process.env.NESTED_LB !== '1') return;
    const failLater = new ssm.CfnParameter(this, 'FailLater', {
      type: 'String',
      value: 'not-a-number',
      allowedPattern: '^[0-9]+$',
    });
    failLater.node.addDependency(child.nestedStackResource!);
  }
}
