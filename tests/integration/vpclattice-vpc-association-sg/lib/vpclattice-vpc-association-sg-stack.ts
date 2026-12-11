import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as lattice from 'aws-cdk-lib/aws-vpclattice';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#8037: an `AWS::VpcLattice::ServiceNetworkVpcAssociation` with
 * `SecurityGroupIds`. With `CDKD_TEST_REMOVAL=true` the property leaves the
 * template, which cdkd must refuse before any AWS call: the VPC Lattice API
 * cannot remove every security group, so Cloud Control kept them and the
 * deploy reported success, and CloudFormation fails the same update.
 *
 * A bare VPC (no subnets, no NAT): the association needs only the VPC id.
 */
export class CdkdVpcLatticeVpcAssociationSgStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const removal = process.env['CDKD_TEST_REMOVAL'] === 'true';

    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.80.0.0/16',
      tags: [{ key: 'cdkd-integ', value: '8037' }],
    });
    const sg = new ec2.CfnSecurityGroup(this, 'Sg', {
      groupDescription: 'cdkd 8037 lattice association',
      vpcId: vpc.ref,
      tags: [{ key: 'cdkd-integ', value: '8037' }],
    });
    const sn = new lattice.CfnServiceNetwork(this, 'Sn', {
      name: 'cdkd-8037-sn',
    });
    new lattice.CfnServiceNetworkVpcAssociation(this, 'SnVpc', {
      serviceNetworkIdentifier: sn.attrId,
      vpcIdentifier: vpc.ref,
      ...(removal ? {} : { securityGroupIds: [sg.attrGroupId] }),
    });
  }
}
