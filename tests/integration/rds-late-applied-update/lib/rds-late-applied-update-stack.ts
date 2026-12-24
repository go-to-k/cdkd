import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * PHASE: `base`, `class-storage`, `class-back`, `managed-fail`.
 * covers: AWS::RDS::DBInstance
 */
export class RdsLateAppliedUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = process.env.PHASE ?? 'base';
    const name = id.toLowerCase();

    // cleanup finds the VPC and subnets by these Name tags.
    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.44.0.0/16',
      tags: [{ key: 'Name', value: `${id}-vpc` }],
    });
    const subnets = [0, 1].map(
      (i) =>
        new ec2.CfnSubnet(this, `Subnet${i}`, {
          vpcId: vpc.ref,
          cidrBlock: `10.44.${i}.0/24`,
          availabilityZone: cdk.Fn.select(i, cdk.Fn.getAzs()),
          tags: [{ key: 'Name', value: `${id}-subnet-${i}` }],
        })
    );
    const dbSubnets = new rds.CfnDBSubnetGroup(this, 'DbSubnets', {
      dbSubnetGroupName: `${name}-db`,
      dbSubnetGroupDescription: 'cdkd #9094 integ',
      subnetIds: subnets.map((s) => s.ref),
    });

    const managed = phase === 'managed-fail';
    const db = new rds.CfnDBInstance(this, 'Db', {
      dbInstanceIdentifier: `${name}-db`,
      engine: 'postgres',
      engineVersion: '16',
      dbInstanceClass: phase === 'class-storage' ? 'db.t4g.small' : 'db.t4g.micro',
      allocatedStorage: '20',
      storageType: phase === 'base' ? 'gp2' : 'gp3',
      masterUsername: 'cdkd',
      ...(managed
        ? { manageMasterUserPassword: true }
        : { masterUserPassword: `{{resolve:secretsmanager:${id}-db:SecretString:password}}` }),
      dbSubnetGroupName: dbSubnets.ref,
      backupRetentionPeriod: 0,
    });
    db.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    if (managed) {
      // SQS refuses this value, after the database update.
      const broken = new sqs.CfnQueue(this, 'Broken', { visibilityTimeout: 999999 });
      broken.addDependency(db);
    }

    new cdk.CfnOutput(this, 'VpcId', { value: vpc.ref });
  }
}
