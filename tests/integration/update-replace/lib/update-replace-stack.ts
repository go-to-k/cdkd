import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

export class UpdateReplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    const inPlaceBucket = new s3.Bucket(this, 'InPlaceBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
      versioned: isUpdate,
    });

    const replaceSuffix = isUpdate ? 'v2' : 'v1';
    const replaceBucket = new s3.Bucket(this, 'ReplaceBucket', {
      bucketName: `cdkd-update-replace-${this.account}-${this.region}-${replaceSuffix}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
    });

    const role = new iam.Role(this, 'WorkerRole', {
      roleName: `cdkd-update-replace-${this.region}-worker`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    const actions = ['s3:GetObject'];
    if (isUpdate) {
      actions.push('s3:PutObject');
    }
    role.addToPolicy(
      new iam.PolicyStatement({
        actions,
        resources: [replaceBucket.arnForObjects('*')],
      })
    );

    new lambda.Function(this, 'WorkerFn', {
      functionName: `cdkd-update-replace-${this.region}-fn`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        'exports.handler = async () => ({ statusCode: 200, body: "ok" });'
      ),
      memorySize: isUpdate ? 256 : 128,
      environment: {
        STAGE: isUpdate ? 'prod' : 'dev',
      },
    });

    const vpc = ec2.Vpc.fromLookup(this, 'DefaultVpc', { isDefault: true });
    const sg = new ec2.SecurityGroup(this, 'WorkerSg', {
      vpc,
      description: 'cdkd update-replace ingress test SG',
      allowAllOutbound: true,
    });
    if (isUpdate) {
      sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'https in (update)');
    }

    new cdk.CfnOutput(this, 'InPlaceBucketName', { value: inPlaceBucket.bucketName });
    new cdk.CfnOutput(this, 'ReplaceBucketName', { value: replaceBucket.bucketName });
    new cdk.CfnOutput(this, 'RoleName', { value: role.roleName });
    new cdk.CfnOutput(this, 'FunctionName', { value: `cdkd-update-replace-${this.region}-fn` });
    new cdk.CfnOutput(this, 'SecurityGroupId', { value: sg.securityGroupId });
  }
}
