import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as lattice from 'aws-cdk-lib/aws-vpclattice';
import type { Construct } from 'constructs';

/**
 * covers: AWS::VpcLattice::TargetGroup
 * covers: AWS::VpcLattice::Service
 */
export class VpcLatticeDefaultNameStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const updating = process.env.CDKD_TEST_UPDATE === 'true';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      natGateways: 0,
      maxAzs: 1,
      subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
    });

    // Deliberately no `name` on either: the case under test.
    const targetGroup = new lattice.CfnTargetGroup(this, 'TargetGroup', {
      type: 'IP',
      config: {
        port: 80,
        protocol: 'HTTP',
        vpcIdentifier: vpc.vpcId,
        healthCheck: { enabled: true, path: updating ? '/healthz' : '/' },
      },
    });
    const service = new lattice.CfnService(this, 'Service', {
      authType: updating ? 'AWS_IAM' : 'NONE',
    });

    new cdk.CfnOutput(this, 'TargetGroupArn', { value: targetGroup.attrArn });
    new cdk.CfnOutput(this, 'ServiceArn', { value: service.attrArn });
    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
  }
}
