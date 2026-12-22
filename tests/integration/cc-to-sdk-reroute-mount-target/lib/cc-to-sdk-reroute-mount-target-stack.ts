import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as efs from 'aws-cdk-lib/aws-efs';

/**
 * Consecutive phases must differ or the mount target is NO_CHANGE and never flips; seed and flip
 * match on purpose.
 */
const SECURITY_GROUP_BY_PHASE: Record<string, 'A' | 'B'> = {
  base: 'A',
  seed: 'B',
  pinned: 'A',
  flip: 'B',
};

/** covers: AWS::EFS::MountTarget */
export class CcToSdkRerouteMountTargetStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_PHASE ?? 'base';
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });
    const groupA = new ec2.SecurityGroup(this, 'GroupA', { vpc, description: 'reroute group A' });
    const groupB = new ec2.SecurityGroup(this, 'GroupB', { vpc, description: 'reroute group B' });
    const fileSystem = new efs.CfnFileSystem(this, 'FileSystem', { encrypted: true });

    const declared = (SECURITY_GROUP_BY_PHASE[phase] ?? 'A') === 'A' ? groupA : groupB;
    const mountTarget = new efs.CfnMountTarget(this, 'RerouteMountTarget', {
      fileSystemId: fileSystem.ref,
      subnetId: vpc.isolatedSubnets[0]!.subnetId,
      securityGroups: [declared.securityGroupId],
    });

    new cdk.CfnOutput(this, 'GroupAId', { value: groupA.securityGroupId });
    new cdk.CfnOutput(this, 'GroupBId', { value: groupB.securityGroupId });
    new cdk.CfnOutput(this, 'FileSystemId', { value: fileSystem.ref });
    new cdk.CfnOutput(this, 'MountTargetRef', { value: mountTarget.ref });
    new cdk.CfnOutput(this, 'MountTargetIp', { value: mountTarget.attrIpAddress });
  }
}
