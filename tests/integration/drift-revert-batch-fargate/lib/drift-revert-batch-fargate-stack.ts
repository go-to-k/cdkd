import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as batch from 'aws-cdk-lib/aws-batch';

/** covers: AWS::Batch::ComputeEnvironment */
export class DriftRevertBatchFargateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const updating = process.env.CDKD_TEST_UPDATE === 'true';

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
