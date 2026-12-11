import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as lattice from 'aws-cdk-lib/aws-vpclattice';
import type { Construct } from 'constructs';

/**
 * A VPC Lattice target group and service declared without a `name`
 * (issue #8063).
 *
 * The types have no SDK provider, so they go through Cloud Control. Their
 * schemas leave `Name` optional, and the create handler names an un-named one
 * `random-<uuid>` on EACH invocation: its re-invocation re-sends the create
 * under the same client token with another name, and VPC Lattice refuses it
 * ("The request uses the same client token as a previous, but non-identical
 * request"). The create failed on every stack and left the first target group
 * behind, still `CREATE_IN_PROGRESS`, so the remnant delete was refused and
 * the rollback could not delete the VPC. cdkd now fills a generated name on
 * the create (`FALLBACK_NAME_RULES`), as CloudFormation generates one.
 *
 * `CDKD_TEST_UPDATE=true` changes only mutable properties (the health check
 * path, the service's auth type), so both stay in place.
 *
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
