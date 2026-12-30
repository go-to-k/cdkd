import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import type { Construct } from 'constructs';

/**
 * Swap parameter groups, don't edit one: a swap always leaves `pending-reboot`; an edit reaches
 * the reboot only by a race.
 */
export class RdsParamGroupStorageOptimizationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';
    // A static parameter, which leaves the instance `pending-reboot`; no deploy reboots for it alone.
    const staticEdit = process.env.CDKD_TEST_STATIC === 'true';
    // RDS works on this without showing it, and refuses a reboot meanwhile (go-to-k/cdkd#9866).
    const insights = process.env.CDKD_TEST_INSIGHTS === 'true';
    // AWS keeps the last group attached, so its delete is refused and its record kept.
    const removal = process.env.CDKD_TEST_REMOVAL === 'true';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'iso', subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
    });
    const engine = rds.DatabaseInstanceEngine.postgres({
      // Major only: RDS stops offering a minor version for new instances.
      version: rds.PostgresEngineVersion.of('16', '16'),
    });
    const paramsA = new rds.ParameterGroup(this, 'ParamsA', {
      engine,
      parameters: { log_min_duration_statement: '1000' },
    });
    const paramsB = new rds.ParameterGroup(this, 'ParamsB', {
      engine,
      parameters: {
        log_min_duration_statement: '2000',
        ...(staticEdit && { max_connections: '60' }),
      },
    });
    new rds.DatabaseInstance(this, 'Db', {
      engine,
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      allocatedStorage: update ? 25 : 20,
      parameterGroup: removal ? undefined : update ? paramsB : paramsA,
      enablePerformanceInsights: insights,
      credentials: rds.Credentials.fromGeneratedSecret('postgres'),
      backupRetention: cdk.Duration.days(0),
      deletionProtection: false,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
  }
}
