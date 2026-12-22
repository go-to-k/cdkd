import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as lattice from 'aws-cdk-lib/aws-vpclattice';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * MessageRetentionPeriod 1 (below SQS's 60) fails the queue on purpose, to force a rollback. DNS
 * support/hostnames are for private DNS.
 */
export class CdkdVpcLatticeVpcAssociationSgStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const removal = process.env['CDKD_TEST_REMOVAL'] === 'true';
    const noAssoc = process.env['CDKD_TEST_NO_ASSOC'] === 'true';
    const fail = process.env['CDKD_TEST_FAIL'] === 'true';
    const privateDns = process.env['CDKD_TEST_PRIVATE_DNS'] === 'true';

    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.80.0.0/16',
      enableDnsSupport: true,
      enableDnsHostnames: true,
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
    if (noAssoc) return;
    const assoc = new lattice.CfnServiceNetworkVpcAssociation(this, 'SnVpc', {
      serviceNetworkIdentifier: sn.attrId,
      vpcIdentifier: vpc.ref,
      ...(removal && !fail ? {} : { securityGroupIds: [sg.attrGroupId] }),
    });
    if (privateDns) assoc.addPropertyOverride('PrivateDnsEnabled', true);
    if (fail) {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', { messageRetentionPeriod: 1 });
      failing.addDependency(assoc);
    }
  }
}
