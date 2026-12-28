import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * No reader declares a dependency on the VPCCidrBlock. `Late` gains its block and its readers in an
 * update (`CDKD_TEST_UPDATE=ipv6`).
 */
export class VpcIpv6BlockReaderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    cdk.Tags.of(this).add('cdkd-integ', 'vpc-ipv6-block-reader');

    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.61.0.0/16' });
    const late = new ec2.CfnVPC(this, 'LateVpc', { cidrBlock: '10.62.0.0/16' });
    this.addIpv6(vpc, 'First', '10.61.1.0/24');
    if (process.env.CDKD_TEST_UPDATE === 'ipv6') this.addIpv6(late, 'Late', '10.62.1.0/24');
  }

  private addIpv6(vpc: ec2.CfnVPC, prefix: string, cidrBlock: string): void {
    const block = cdk.Fn.select(0, vpc.attrIpv6CidrBlocks);
    new ssm.CfnParameter(this, `${prefix}Param`, { type: 'String', value: block });
    new ssm.CfnParameter(this, `${prefix}SubParam`, { type: 'String', value: `v6=${block}` });
    new ec2.CfnSubnet(this, `${prefix}Subnet`, {
      vpcId: vpc.ref,
      cidrBlock,
      ipv6CidrBlock: cdk.Fn.select(0, cdk.Fn.cidr(block, 1, '64')),
    });
    new ec2.CfnVPCCidrBlock(this, `${prefix}Block`, {
      vpcId: vpc.ref,
      amazonProvidedIpv6CidrBlock: true,
    });
  }
}
