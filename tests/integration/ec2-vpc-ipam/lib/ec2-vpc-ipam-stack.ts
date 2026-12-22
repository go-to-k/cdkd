import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * covers: AWS::EC2::IPAM
 * covers: AWS::EC2::IPAMPool
 * covers: AWS::EC2::IPAMPoolCidr
 */
const IPV6_POOL_CIDR = 'fd12:cd:5945::/48';
const IPV6_VPC_CIDR = 'fd12:cd:5945:100::/56';

export class Ec2VpcIpamStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    // The IPAM must be ADVANCED tier: the free tier refuses a pool in the private scope.
    const ipam = new ec2.CfnIPAM(this, 'Ipam', {
      tier: 'advanced',
      operatingRegions: [{ regionName: this.region }],
      tags: [
        { key: 'cdkd-integ', value: 'ec2-vpc-ipam' },
        // verify.sh's per-run nonce: its fallback cleanup deletes only an IPAM carrying this
        // value.
        ...(process.env.CDKD_IPAM_RUN_TAG
          ? [{ key: 'cdkd-integ-run', value: process.env.CDKD_IPAM_RUN_TAG }]
          : []),
      ],
    });

    const pool = new ec2.CfnIPAMPool(this, 'Pool', {
      addressFamily: 'ipv4',
      ipamScopeId: ipam.attrPrivateDefaultScopeId,
      locale: this.region,
      ...(isUpdate ? { description: 'cdkd-7007-updated' } : {}),
    });
    const poolStateReader = new ssm.CfnParameter(this, 'PoolStateReader', {
      type: 'String',
      value: pool.attrState,
    });
    new cdk.CfnOutput(this, 'PoolStateParam', { value: poolStateReader.ref });

    const poolCidr = new ec2.CfnIPAMPoolCidr(this, 'PoolCidr', {
      ipamPoolId: pool.attrIpamPoolId,
      cidr: '10.240.0.0/16',
    });

    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      ipv4IpamPoolId: pool.attrIpamPoolId,
      ipv4NetmaskLength: 28,
      ...(isUpdate ? { tags: [{ key: 'cdkd-5633', value: 'updated' }] } : {}),
    });
    // The allocation needs the pool's CIDR provisioned first.
    vpc.addDependency(poolCidr);

    new cdk.CfnOutput(this, 'VpcId', { value: vpc.ref });

    // A VPC with a pool-allocated CIDR cannot source a planning pool (overlap), so the subnet
    // needs a second, declared-CIDR VPC.
    const subnetVpcCidr = '10.241.0.0/20';
    const subnetVpc = new ec2.CfnVPC(this, 'SubnetVpc', { cidrBlock: subnetVpcCidr });
    new cdk.CfnOutput(this, 'SubnetVpcId', { value: subnetVpc.ref });

    // EC2 refuses some ULA ranges (fd00:...) for IPv6 pools; fd12:... is accepted.
    const ipv6Pool = new ec2.CfnIPAMPool(this, 'Ipv6Pool', {
      addressFamily: 'ipv6',
      ipamScopeId: ipam.attrPrivateDefaultScopeId,
      locale: this.region,
    });
    const ipv6PoolCidr = new ec2.CfnIPAMPoolCidr(this, 'Ipv6PoolCidr', {
      ipamPoolId: ipv6Pool.attrIpamPoolId,
      cidr: IPV6_POOL_CIDR,
    });
    // VPC must be destroyed before the IPv6 pool CIDR, whose delete only waits out allocations of
    // deleted VPCs.
    subnetVpc.addDependency(ipv6PoolCidr);
    const subnetVpcIpv6 = new ec2.CfnVPCCidrBlock(this, 'SubnetVpcIpv6', {
      vpcId: subnetVpc.ref,
      ipv6IpamPoolId: ipv6Pool.attrIpamPoolId,
      ipv6CidrBlock: IPV6_VPC_CIDR,
    });
    subnetVpcIpv6.addDependency(ipv6PoolCidr);
    new cdk.CfnOutput(this, 'Ipv6PoolId', { value: ipv6Pool.attrIpamPoolId });

    // EC2 refuses a VPC-sourced pool until IPAM monitors the VPC, minutes later: verify.sh deploys
    // in two steps.
    if (process.env.CDKD_IPAM_WITH_SUBNET === 'true') {
      const azId = process.env.CDKD_TEST_AZ_ID;
      if (!azId) throw new Error('CDKD_TEST_AZ_ID is required (verify.sh resolves it)');
      const sourceResource = {
        resourceId: subnetVpc.ref,
        resourceOwner: this.account,
        resourceRegion: this.region,
        resourceType: 'vpc',
      };
      const planningPool = new ec2.CfnIPAMPool(this, 'PlanningPool', {
        addressFamily: 'ipv4',
        ipamScopeId: ipam.attrPrivateDefaultScopeId,
        locale: this.region,
        sourceResource,
      });
      const planningPoolCidr = new ec2.CfnIPAMPoolCidr(this, 'PlanningPoolCidr', {
        ipamPoolId: planningPool.attrIpamPoolId,
        cidr: subnetVpcCidr,
      });
      // The subnet pool must name the same VPC source as its parent, or EC2 refuses it.
      const subnetPool = new ec2.CfnIPAMPool(this, 'SubnetPool', {
        addressFamily: 'ipv4',
        ipamScopeId: ipam.attrPrivateDefaultScopeId,
        locale: this.region,
        sourceIpamPoolId: planningPool.attrIpamPoolId,
        sourceResource,
      });
      subnetPool.addDependency(planningPoolCidr);
      const subnetPoolCidr = new ec2.CfnIPAMPoolCidr(this, 'SubnetPoolCidr', {
        ipamPoolId: subnetPool.attrIpamPoolId,
        cidr: '10.241.0.0/24',
      });
      const subnet = new ec2.CfnSubnet(this, 'Subnet', {
        vpcId: subnetVpc.ref,
        ipv4IpamPoolId: subnetPool.attrIpamPoolId,
        ipv4NetmaskLength: 28,
        availabilityZoneId: azId,
        ...(isUpdate ? { tags: [{ key: 'cdkd-5632', value: 'updated' }] } : {}),
      });
      // The allocation needs the subnet pool's CIDR provisioned first.
      subnet.addDependency(subnetPoolCidr);

      new cdk.CfnOutput(this, 'SubnetId', { value: subnet.ref });
      new cdk.CfnOutput(this, 'SubnetCidr', { value: subnet.attrCidrBlock });
      new cdk.CfnOutput(this, 'SubnetAzId', { value: subnet.attrAvailabilityZoneId });
      new cdk.CfnOutput(this, 'SubnetPoolId', { value: subnetPool.attrIpamPoolId });
      new cdk.CfnOutput(this, 'PlanningPoolId', { value: planningPool.attrIpamPoolId });

      // The IPv6 planning pool must also name the block's source pool, or provisioning fails with
      // a CIDR overlap.
      const ipv6PlanningPool = new ec2.CfnIPAMPool(this, 'Ipv6PlanningPool', {
        addressFamily: 'ipv6',
        ipamScopeId: ipam.attrPrivateDefaultScopeId,
        locale: this.region,
        sourceIpamPoolId: ipv6Pool.attrIpamPoolId,
        sourceResource,
      });
      // The VPC must hold the block before the planning pool can.
      ipv6PlanningPool.addDependency(subnetVpcIpv6);
      const ipv6PlanningPoolCidr = new ec2.CfnIPAMPoolCidr(this, 'Ipv6PlanningPoolCidr', {
        ipamPoolId: ipv6PlanningPool.attrIpamPoolId,
        cidr: IPV6_VPC_CIDR,
      });
      const ipv6Subnet = new ec2.CfnSubnet(this, 'Ipv6Subnet', {
        vpcId: subnetVpc.ref,
        ipv6Native: true,
        ipv6IpamPoolId: ipv6PlanningPool.attrIpamPoolId,
        ipv6NetmaskLength: 64,
        availabilityZoneId: azId,
        ...(isUpdate ? { tags: [{ key: 'cdkd-5945', value: 'updated' }] } : {}),
      });
      ipv6Subnet.addDependency(ipv6PlanningPoolCidr);
      new cdk.CfnOutput(this, 'Ipv6SubnetId', { value: ipv6Subnet.ref });
      new cdk.CfnOutput(this, 'Ipv6SubnetCidr', {
        value: cdk.Fn.select(0, ipv6Subnet.attrIpv6CidrBlocks),
      });
      new cdk.CfnOutput(this, 'Ipv6PlanningPoolId', { value: ipv6PlanningPool.attrIpamPoolId });
    }
    new cdk.CfnOutput(this, 'VpcCidr', { value: vpc.attrCidrBlock });
    new cdk.CfnOutput(this, 'IpamId', { value: ipam.attrIpamId });
    new cdk.CfnOutput(this, 'ScopeId', { value: ipam.attrPrivateDefaultScopeId });
    new cdk.CfnOutput(this, 'PoolId', { value: pool.attrIpamPoolId });
  }
}
