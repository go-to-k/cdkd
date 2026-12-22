import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as timestream from 'aws-cdk-lib/aws-timestream';
import type { Construct } from 'constructs';

/**
 * One resource whose Cloud Control create takes about 16 minutes, past the
 * 15-minute poll cap every ordinary type used to have (go-to-k/cdkd#8869).
 *
 * covers: AWS::Timestream::InfluxDBInstance
 */
export class CcSlowCreateDefaultTimeoutStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [
        { name: 'db', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });
    const group = new ec2.SecurityGroup(this, 'Group', { vpc, allowAllOutbound: false });
    const password = new secretsmanager.Secret(this, 'Password', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      generateSecretString: { excludePunctuation: true, passwordLength: 24 },
    });
    new timestream.CfnInfluxDBInstance(this, 'Influx', {
      allocatedStorage: 20,
      dbInstanceType: 'db.influx.medium',
      deploymentType: 'SINGLE_AZ',
      dbStorageType: 'InfluxIOIncludedT1',
      publiclyAccessible: false,
      organization: 'cdkd',
      bucket: 'cdkd',
      username: 'cdkdadmin',
      password: password.secretValue.unsafeUnwrap(),
      vpcSubnetIds: vpc.isolatedSubnets.map((subnet) => subnet.subnetId),
      vpcSecurityGroupIds: [group.securityGroupId],
    });
    cdk.Tags.of(this).add('cdkd-integ', 'cc-slow-create-default-timeout');
  }
}
