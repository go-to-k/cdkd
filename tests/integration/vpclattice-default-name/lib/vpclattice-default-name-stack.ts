import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as lattice from 'aws-cdk-lib/aws-vpclattice';
import type { Construct } from 'constructs';

/**
 * covers: AWS::VpcLattice::TargetGroup
 * covers: AWS::VpcLattice::Service
 * covers: AWS::VpcLattice::Listener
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
      // Nothing answers at these addresses; AWS drains one it takes off all the same.
      targets: [
        { id: '10.0.0.10', port: 80 },
        ...(updating ? [] : [{ id: '10.0.0.11', port: 80 }]),
      ],
    });
    // AWS refuses a target outside every subnet of the VPC.
    targetGroup.node.addDependency(vpc);
    const service = new lattice.CfnService(this, 'Service', {
      authType: updating ? 'AWS_IAM' : 'NONE',
    });
    // Only a target of a group in use drains.
    new lattice.CfnListener(this, 'Listener', {
      serviceIdentifier: service.attrId,
      name: 'http',
      protocol: 'HTTP',
      port: 80,
      defaultAction: {
        forward: { targetGroups: [{ targetGroupIdentifier: targetGroup.attrId, weight: 1 }] },
      },
    });

    new cdk.CfnOutput(this, 'TargetGroupArn', { value: targetGroup.attrArn });
    new cdk.CfnOutput(this, 'ServiceArn', { value: service.attrArn });
    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
  }
}
