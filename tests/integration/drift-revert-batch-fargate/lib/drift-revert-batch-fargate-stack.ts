import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as batch from 'aws-cdk-lib/aws-batch';

/**
 * A CDK-default Fargate Batch compute environment for `cdkd drift --revert`
 * (go-to-k/cdkd#7239).
 *
 * covers: AWS::Batch::ComputeEnvironment
 *
 * The L2 declares the write-only `ReplaceComputeEnvironment: false` and
 * `UpdatePolicy: {}`. A deploy leaves both out of its Cloud Control update on a
 * Fargate environment (#6822); the revert re-sent them, and Batch refused every
 * revert ("can't be updated for Fargate compute environment").
 *
 * UPDATE (CDKD_TEST_UPDATE=true): `maxvCpus` 8 -> 4, in place.
 */
export class DriftRevertBatchFargateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const updating = process.env.CDKD_TEST_UPDATE === 'true';

    // Public subnets only: no NAT gateway, and no job ever runs.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'Public', subnetType: ec2.SubnetType.PUBLIC }],
    });

    const environment = new batch.FargateComputeEnvironment(this, 'Environment', {
      vpc,
      maxvCpus: updating ? 4 : 8,
    });

    new cdk.CfnOutput(this, 'ComputeEnvironmentArn', {
      value: environment.computeEnvironmentArn,
    });
  }
}
