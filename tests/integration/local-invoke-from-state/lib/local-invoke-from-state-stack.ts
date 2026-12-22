import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { EXPORT_NAME, SSM_PARAMETER_NAME, secretReference } from './shared.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class LocalInvokeFromStateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, 'MyBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    new lambda.Function(this, 'EchoBucketHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      environment: {
        BUCKET_NAME: bucket.bucketName,
        STATIC_VALUE: 'always-the-same',
        ACCOUNT_TAG: cdk.Fn.join('', ['acct-', cdk.Aws.ACCOUNT_ID]),
        PARAM_VALUE: ssm.StringParameter.valueForStringParameter(this, SSM_PARAMETER_NAME),
        REGION_VALUE: cdk.Aws.REGION,
        PARTITION_ARN: cdk.Fn.sub('arn:${AWS::Partition}:s3:::${B}', { B: bucket.bucketName }),
        SUFFIX_HOST: cdk.Fn.sub('s3.${AWS::URLSuffix}'),
        STACK_NAME_SUB: cdk.Fn.sub('${AWS::StackName}-sub'),
      },
      timeout: cdk.Duration.seconds(10),
    });

    new lambda.Function(this, 'EchoSecretHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      environment: {
        IMPORTED_SECRET: cdk.Fn.importValue(EXPORT_NAME),
        SAME_STACK_SECRET: secretReference(),
      },
      timeout: cdk.Duration.seconds(10),
    });

    // The state bucket name must match the one verify.sh uses.
    const stateBucketName =
      process.env['STATE_BUCKET'] || `cdkd-state-${cdk.Aws.ACCOUNT_ID}`;
    const readRole = new iam.Role(this, 'LocalReadRole', {
      assumedBy: new iam.AccountRootPrincipal(),
    });
    readRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetBucketLocation', 's3:ListBucket'],
        resources: [`arn:${cdk.Aws.PARTITION}:s3:::${stateBucketName}`],
      })
    );
    readRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject'],
        resources: [`arn:${cdk.Aws.PARTITION}:s3:::${stateBucketName}/cdkd/${this.stackName}/*`],
      })
    );
    // This role must hold no Secrets Manager permission: step 4i relies on that.
    readRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject'],
        resources: [`arn:${cdk.Aws.PARTITION}:s3:::${stateBucketName}/cdkd/_index/*`],
      })
    );
  }
}
