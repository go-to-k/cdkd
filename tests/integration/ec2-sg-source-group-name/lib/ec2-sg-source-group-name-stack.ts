import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

/** Fixed group names: verify.sh reads and sweeps them by these literals. */
export const PEER_A = 'cdkd-integ-sgname-peer-a';
export const PEER_B = 'cdkd-integ-sgname-peer-b';
export const MAIN = 'cdkd-integ-sgname-main';

/**
 * SourceSecurityGroupName reaches only default-VPC groups, so no group here may set VpcId.
 * covers: AWS::EC2::SecurityGroup
 */
export class Ec2SgSourceGroupNameStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    const peerA = new ec2.CfnSecurityGroup(this, 'PeerA', {
      groupName: PEER_A,
      groupDescription: 'cdkd #5478 peer A',
    });
    const peerB = new ec2.CfnSecurityGroup(this, 'PeerB', {
      groupName: PEER_B,
      groupDescription: 'cdkd #5478 peer B',
    });
    const main = new ec2.CfnSecurityGroup(this, 'Main', {
      groupName: MAIN,
      groupDescription: 'cdkd #5478 group whose ingress names its peer',
      securityGroupIngress: [
        {
          ipProtocol: 'tcp',
          fromPort: 443,
          toPort: 443,
          sourceSecurityGroupName: isUpdate ? PEER_B : PEER_A,
        },
      ],
    });
    // A group name is no Ref, so the dependency must be declared.
    main.addDependency(peerA);
    main.addDependency(peerB);

    const sgTag = process.env.CDKD_TEST_SG_TAG;
    if (sgTag !== undefined) {
      const ccSg = new ec2.CfnSecurityGroup(this, 'CcSg', {
        groupDescription: 'cdkd #8485 ingress by peer name on Cloud Control',
        securityGroupIngress: [
          { ipProtocol: 'tcp', fromPort: 8443, toPort: 8443, sourceSecurityGroupName: PEER_B },
        ],
        tags: [{ key: 'cdkd-8485', value: sgTag }],
      });
      ccSg.addDependency(peerB);
    }
  }
}
