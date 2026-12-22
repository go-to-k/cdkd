import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as ssm from 'aws-cdk-lib/aws-ssm';

export class RdsFullStackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'DbVpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Isolated',
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
        },
      ],
    });

    const securityGroup = new ec2.SecurityGroup(this, 'DbSecurityGroup', {
      vpc,
      description: 'Security group for the rds-full-stack DBInstance',
      allowAllOutbound: true,
    });
    securityGroup.addIngressRule(
      securityGroup,
      ec2.Port.tcp(5432),
      'Allow Postgres access from within the security group'
    );

    const subnetGroup = new rds.SubnetGroup(this, 'DbSubnetGroup', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      description: 'Explicit subnet group for the rds-full-stack DBInstance',
    });

    const parameterGroup = new rds.ParameterGroup(this, 'DbParameterGroup', {
      engine: rds.DatabaseInstanceEngine.postgres({
        version: rds.PostgresEngineVersion.VER_16,
      }),
      description: 'Explicit parameter group for the rds-full-stack DBInstance',
      parameters: {
        application_name: 'cdkd-rds-full-stack',
      },
    });

    // The rename is create-only, so CDKD_TEST_UPDATE=true forces a create-first replacement.
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const dbInstance = new rds.DatabaseInstance(this, 'Database', {
      ...(isUpdate ? { instanceIdentifier: 'cdkd-rds-full-stack-replaced' } : {}),
      engine: rds.DatabaseInstanceEngine.postgres({
        version: rds.PostgresEngineVersion.VER_16,
      }),
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MICRO),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      subnetGroup,
      parameterGroup,
      securityGroups: [securityGroup],
      allocatedStorage: 20,
      storageType: rds.StorageType.GP2,
      multiAz: false,
      credentials: rds.Credentials.fromGeneratedSecret('dbadmin'),
      deletionProtection: false,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      deleteAutomatedBackups: true,
      backupRetention: cdk.Duration.days(0),
    });

    new ssm.StringParameter(this, 'DbEndpointParameter', {
      parameterName: '/cdkd/rds-full-stack/db-endpoint',
      stringValue: dbInstance.instanceEndpoint.hostname,
      description: 'Computed RDS endpoint address resolved via Fn::GetAtt',
    });

    new ssm.StringParameter(this, 'DbSubnetGroupArnParameter', {
      parameterName: '/cdkd/rds-full-stack/db-subnet-group-arn',
      stringValue: cdk.Fn.getAtt(
        (subnetGroup.node.defaultChild as rds.CfnDBSubnetGroup).logicalId,
        'DBSubnetGroupArn'
      ).toString(),
      description: 'DBSubnetGroup ARN resolved via Fn::GetAtt (issue 1824)',
    });

    new cdk.CfnOutput(this, 'DbEndpointAddress', {
      value: dbInstance.instanceEndpoint.hostname,
      description: 'RDS instance endpoint address (computed)',
    });
    new cdk.CfnOutput(this, 'DbEndpointPort', {
      value: cdk.Token.asString(dbInstance.instanceEndpoint.port),
      description: 'RDS instance endpoint port (computed)',
    });
    new cdk.CfnOutput(this, 'VpcId', {
      value: vpc.vpcId,
      description: 'VPC ID',
    });
  }
}
