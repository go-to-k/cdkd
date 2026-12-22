import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';

export class RecreateViaCcApiStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const role = new iam.Role(this, 'FnRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AWSLambdaBasicExecutionRole'
        ),
      ],
    });

    const includeSdkUnwired =
      process.env['CDKD_INTEG_USE_SDK_UNWIRED'] === 'true';
    const configOnlyUpdate =
      process.env['CDKD_INTEG_CONFIG_ONLY_UPDATE'] === 'true';

    const fn = new lambda.CfnFunction(this, 'RecreateProbe', {
      functionName: 'cdkd-recreate-via-cc-api-probe',
      runtime: 'python3.12',
      handler: 'index.handler',
      role: role.roleArn,
      code: {
        zipFile: [
          'def handler(event, context):',
          '    return {"statusCode": 200, "body": "cdkd #615 probe"}',
        ].join('\n'),
      },
      ...(includeSdkUnwired
        ? { runtimeManagementConfig: { updateRuntimeOn: 'FunctionUpdate' } }
        : {}),
      // Phase 2b must leave `code` unchanged: the update must not re-send it.
      ...(configOnlyUpdate ? { timeout: 10 } : {}),
    });

    fn.addDependency(role.node.defaultChild as cdk.CfnElement);

    // No auto-delete: its custom resource would confound the `provisionedBy` assertions.
    const bucket = new s3.CfnBucket(this, 'RecreateProbeBucket', {
      bucketName: `cdkd-recreate-via-cc-api-probe-${cdk.Aws.ACCOUNT_ID}`,
    });
    bucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
