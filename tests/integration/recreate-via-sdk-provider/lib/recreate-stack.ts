import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * Seed 'cc-api' with --recreate-via-cc-api, not the SDK-unwired auto-route, which breaks once the
 * property gets wired.
 */
export class RecreateViaSdkProviderStack extends cdk.Stack {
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

    const phase = process.env['CDKD_INTEG_PHASE'] ?? 'base';
    if (!['base', 'seed', 'recreate'].includes(phase)) {
      throw new Error(`Unknown CDKD_INTEG_PHASE '${phase}' (expected base | seed | recreate)`);
    }
    const withRuntimeManagementConfig = phase === 'seed';

    const fn = new lambda.CfnFunction(this, 'RecreateProbe', {
      functionName: 'cdkd-recreate-via-sdk-provider-probe',
      runtime: 'python3.12',
      handler: 'index.handler',
      role: role.roleArn,
      code: {
        zipFile: [
          'def handler(event, context):',
          '    return {"statusCode": 200, "body": "cdkd #651 probe"}',
        ].join('\n'),
      },
      ...(withRuntimeManagementConfig
        ? { runtimeManagementConfig: { updateRuntimeOn: 'FunctionUpdate' } }
        : {}),
    });

    fn.addDependency(role.node.defaultChild as cdk.CfnElement);
  }
}
