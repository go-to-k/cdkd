import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#7399. A postgres L2 DatabaseInstance with its own parameter
 * group. `CDKD_TEST_UPDATE=true` swaps the instance to a second group and
 * grows the storage in ONE deploy. A swap always leaves the new group
 * `pending-reboot`, so cdkd's settle wait and reboot run on every attempt (an
 * edit inside the same group reaches them only when the group still reads
 * `applying` after the ModifyDBInstance, a race). The storage change holds the
 * instance in `storage-optimization` long after the new size is in place, and
 * the instance returns to it after the reboot.
 */
export class RdsParamGroupStorageOptimizationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'iso', subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
    });
    const engine = rds.DatabaseInstanceEngine.postgres({
      version: rds.PostgresEngineVersion.of('16.10', '16'),
    });
    const paramsA = new rds.ParameterGroup(this, 'ParamsA', {
      engine,
      parameters: { log_min_duration_statement: '1000' },
    });
    const paramsB = new rds.ParameterGroup(this, 'ParamsB', {
      engine,
      parameters: { log_min_duration_statement: '2000' },
    });
    new rds.DatabaseInstance(this, 'Db', {
      engine,
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      allocatedStorage: update ? 25 : 20,
      parameterGroup: update ? paramsB : paramsA,
      credentials: rds.Credentials.fromGeneratedSecret('postgres'),
      backupRetention: cdk.Duration.days(0),
      deletionProtection: false,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
  }
}
