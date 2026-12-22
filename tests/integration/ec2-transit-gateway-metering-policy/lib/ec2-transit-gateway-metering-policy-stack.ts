import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';

/**
 * CDKD_TEST_PHASE: `initial`, `update`, `removal` (no middlebox attachments, no tags) or
 * `replace` (the removal template on the second gateway).
 */
export class TransitGatewayMeteringPolicyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_PHASE ?? 'initial';
    if (!['initial', 'update', 'removal', 'replace'].includes(phase)) {
      throw new Error(`unknown CDKD_TEST_PHASE: ${phase}`);
    }

    const gatewayA = new ec2.CfnTransitGateway(this, 'GatewayA', { description: `${id}-a` });
    const gatewayB = new ec2.CfnTransitGateway(this, 'GatewayB', { description: `${id}-b` });

    const attach = (name: string, cidr: string): ec2.CfnTransitGatewayVpcAttachment => {
      const vpc = new ec2.CfnVPC(this, `Vpc${name}`, {
        cidrBlock: cidr,
        tags: [{ key: 'Name', value: `${id}-vpc` }],
      });
      const subnet = new ec2.CfnSubnet(this, `Subnet${name}`, {
        vpcId: vpc.ref,
        cidrBlock: cidr,
        availabilityZone: cdk.Fn.select(0, cdk.Fn.getAzs()),
      });
      return new ec2.CfnTransitGatewayVpcAttachment(this, `Attachment${name}`, {
        transitGatewayId: gatewayA.ref,
        vpcId: vpc.ref,
        subnetIds: [subnet.ref],
      });
    };
    const first = attach('One', '10.77.0.0/26');
    const second = attach('Two', '10.78.0.0/26');

    const policy = new ec2.CfnTransitGatewayMeteringPolicy(this, 'Policy', {
      transitGatewayId: phase === 'replace' ? gatewayB.ref : gatewayA.ref,
      ...(phase === 'initial' && {
        middleboxAttachmentIds: [first.ref],
        tags: [
          { key: 'stage', value: 'initial' },
          { key: 'dropped', value: 'yes' },
        ],
      }),
      ...(phase === 'update' && {
        middleboxAttachmentIds: [second.ref],
        tags: [
          { key: 'stage', value: 'updated' },
          { key: 'added', value: 'yes' },
        ],
      }),
    });

    new ec2.CfnTransitGatewayMeteringPolicyEntry(this, 'Entry', {
      transitGatewayMeteringPolicyId: policy.ref,
      policyRuleNumber: 10,
      meteredAccount: 'transit-gateway-owner',
      sourceCidrBlock: '10.77.0.0/24',
    });

    new cdk.CfnOutput(this, 'PolicyId', { value: policy.attrTransitGatewayMeteringPolicyId });
    new cdk.CfnOutput(this, 'PolicyState', { value: policy.attrState });
    new cdk.CfnOutput(this, 'PolicyEffectiveAt', { value: policy.attrUpdateEffectiveAt });
    new cdk.CfnOutput(this, 'GatewayIdA', { value: gatewayA.ref });
    new cdk.CfnOutput(this, 'GatewayIdB', { value: gatewayB.ref });
    new cdk.CfnOutput(this, 'AttachmentIdOne', { value: first.ref });
    new cdk.CfnOutput(this, 'AttachmentIdTwo', { value: second.ref });
  }
}
