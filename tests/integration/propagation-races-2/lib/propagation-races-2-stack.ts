import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';

export class PropagationRaces2Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const FIXTURE_TAG_KEY = 'cdkd:integ-fixture';
    const FIXTURE_TAG_VALUE = 'propagation-races-2';
    cdk.Tags.of(this).add(FIXTURE_TAG_KEY, FIXTURE_TAG_VALUE);

    const instanceRole = new iam.Role(this, 'InstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'Fresh role consumed by a same-deploy EC2 instance profile',
    });

    const instanceProfile = new iam.CfnInstanceProfile(this, 'InstanceProfile', {
      roles: [instanceRole.roleName],
    });

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
      ],
    });

    const sg = new ec2.SecurityGroup(this, 'InstanceSG', {
      vpc,
      description: 'SG for the propagation-race EC2 instance',
      allowAllOutbound: true,
    });

    const ami = ec2.MachineImage.latestAmazonLinux2023().getImage(this).imageId;

    // L1 keeps the instance on the SDK route. Don't spell type strings in comments: coverage
    // counts them.
    const instance = new ec2.CfnInstance(this, 'Instance', {
      imageId: ami,
      instanceType: 't3.micro',
      subnetId: vpc.publicSubnets[0].subnetId,
      securityGroupIds: [sg.securityGroupId],
      iamInstanceProfile: instanceProfile.ref,
      tags: [{ key: FIXTURE_TAG_KEY, value: FIXTURE_TAG_VALUE }],
    });
    instance.addDependency(instanceProfile);

    const fn = new lambda.Function(this, 'NotifiedFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        'exports.handler = async (e) => ({ statusCode: 200, body: "ok" });'
      ),
      timeout: cdk.Duration.seconds(10),
    });

    const notifyBucket = new s3.Bucket(this, 'NotifyBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
    });

    const permission = new lambda.CfnPermission(this, 'BucketInvokePermission', {
      action: 'lambda:InvokeFunction',
      functionName: fn.functionName,
      principal: 's3.amazonaws.com',
      sourceArn: notifyBucket.bucketArn,
      sourceAccount: this.account,
    });
    permission.addDependency(fn.node.defaultChild as cdk.CfnResource);
    permission.node.addDependency(notifyBucket);

    const policyRole = new iam.Role(this, 'BucketReaderRole', {
      assumedBy: new iam.AccountRootPrincipal(),
      description: 'Fresh role referenced by a same-deploy S3 bucket policy',
    });

    const policedBucket = new s3.Bucket(this, 'PolicedBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
    });

    const bucketPolicy = new s3.CfnBucketPolicy(this, 'PolicedBucketPolicy', {
      bucket: policedBucket.bucketName,
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'AllowFreshRoleRead',
            Effect: 'Allow',
            Principal: { AWS: policyRole.roleArn },
            Action: ['s3:GetObject'],
            Resource: `${policedBucket.bucketArn}/*`,
          },
        ],
      },
    });
    bucketPolicy.node.addDependency(policyRole);
    bucketPolicy.node.addDependency(policedBucket);

    const kmsRole = new iam.Role(this, 'KmsUserRole', {
      assumedBy: new iam.AccountRootPrincipal(),
      description: 'Fresh role referenced by a same-deploy KMS key policy',
    });

    const key = new kms.CfnKey(this, 'EncryptionKey', {
      description: 'Key whose policy references a same-deploy fresh role',
      keyPolicy: {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'AllowRootAdmin',
            Effect: 'Allow',
            Principal: { AWS: `arn:aws:iam::${this.account}:root` },
            Action: 'kms:*',
            Resource: '*',
          },
          {
            Sid: 'AllowFreshRoleUse',
            Effect: 'Allow',
            Principal: { AWS: kmsRole.roleArn },
            Action: ['kms:Encrypt', 'kms:Decrypt', 'kms:GenerateDataKey'],
            Resource: '*',
          },
        ],
      },
      tags: [{ key: FIXTURE_TAG_KEY, value: FIXTURE_TAG_VALUE }],
    });
    key.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    key.node.addDependency(kmsRole);

    const SMS_EXTERNAL_ID = 'cdkd-propagation-races-2-sms';

    const smsRole = new iam.Role(this, 'UserPoolsmsRole', {
      assumedBy: new iam.ServicePrincipal('cognito-idp.amazonaws.com', {
        conditions: { StringEquals: { 'sts:ExternalId': SMS_EXTERNAL_ID } },
      }),
      description: 'Fresh SNS-caller role consumed by a same-deploy Cognito UserPool',
      inlinePolicies: {
        'sns-publish': new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ['sns:Publish'],
              resources: ['*'],
            }),
          ],
        }),
      },
    });

    // `EnabledMfas` triggers the second role check (SetUserPoolMfaConfig); it needs MFA 'ON'.
    const userPool = new cognito.CfnUserPool(this, 'RacedUserPool', {
      userPoolName: `${cdk.Stack.of(this).stackName}-raced-pool`,
      mfaConfiguration: 'ON',
      enabledMfas: ['SMS_MFA'],
      smsConfiguration: {
        snsCallerArn: smsRole.roleArn,
        externalId: SMS_EXTERNAL_ID,
      },
      // Keep INACTIVE: a protected pool survives rollback and collides with the next run's name.
      deletionProtection: 'INACTIVE',
      userPoolTags: { [FIXTURE_TAG_KEY]: FIXTURE_TAG_VALUE },
    });
    userPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    userPool.node.addDependency(smsRole);

    new cdk.CfnOutput(this, 'InstanceId', { value: instance.ref });
    new cdk.CfnOutput(this, 'InstanceProfileName', { value: instanceProfile.ref });
    new cdk.CfnOutput(this, 'FunctionName', { value: fn.functionName });
    new cdk.CfnOutput(this, 'NotifyBucketName', { value: notifyBucket.bucketName });
    new cdk.CfnOutput(this, 'PolicedBucketName', { value: policedBucket.bucketName });
    new cdk.CfnOutput(this, 'KeyId', { value: key.ref });
    new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.ref });
    new cdk.CfnOutput(this, 'SmsRoleName', { value: smsRole.roleName });
  }
}
