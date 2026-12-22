import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/** covers: AWS::RDS::DBInstance, AWS::SSM::Parameter */
export class RdsDbinstanceGetattAttributesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      natGateways: 0,
      maxAzs: 2,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [{ name: 'iso', subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
    });

    const port = Number(process.env['CDKD_TEST_DB_PORT'] ?? '5432');
    const ca = process.env['CDKD_TEST_DB_CA'] ?? 'rds-ca-rsa2048-g1';

    const db = new rds.DatabaseInstance(this, 'Db', {
      instanceIdentifier: `${id.toLowerCase()}-db`,
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 }),
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      allocatedStorage: 20,
      // Set from the first deploy so each update phase changes these.
      port,
      caCertificate: rds.CaCertificate.of(ca),
      iamAuthentication: true,
      // No deleteAutomatedBackups: it is SDK-unwired and would route the instance to Cloud
      // Control, bypassing the SDK path under test.
      backupRetention: cdk.Duration.days(0),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const role = new iam.Role(this, 'AppRole', {
      roleName: `${id}-app`,
      assumedBy: new iam.AccountRootPrincipal(),
    });
    db.grantConnect(role, 'app');

    const cfnDb = db.node.defaultChild as rds.CfnDBInstance;
    // A CA change is waited on only beside a restart, as in CloudFormation; phase 2's CA reader
    // needs that wait.
    cfnDb.addPropertyOverride('CertificateRotationRestart', true);
    new cdk.CfnOutput(this, 'DbiResourceId', { value: db.instanceResourceId });
    new cdk.CfnOutput(this, 'EndpointHostedZoneId', { value: cfnDb.attrEndpointHostedZoneId });
    new cdk.CfnOutput(this, 'CertCA', { value: cfnDb.attrCertificateDetailsCaIdentifier });
    new cdk.CfnOutput(this, 'CertValidTill', { value: cfnDb.attrCertificateDetailsValidTill });
    new cdk.CfnOutput(this, 'EndpointPort', { value: db.dbInstanceEndpointPort });

    new ssm.StringParameter(this, 'PortReader', {
      parameterName: `/${id}/db-port`,
      stringValue: db.dbInstanceEndpointPort,
    });
    new ssm.StringParameter(this, 'CaReader', {
      parameterName: `/${id}/db-ca`,
      stringValue: cfnDb.attrCertificateDetailsCaIdentifier,
    });

    const newReaders = Number(process.env['CDKD_TEST_NEW_PORT_READERS'] ?? '0');
    for (let n = 1; n <= newReaders; n++) {
      new ssm.StringParameter(this, `NewPortReader${n}`, {
        parameterName: `/${id}/db-port-new-${n}`,
        stringValue: db.dbInstanceEndpointPort,
      });
    }
  }
}
