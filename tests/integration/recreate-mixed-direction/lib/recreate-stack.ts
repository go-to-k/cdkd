import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * Seed BackProbe onto Cloud Control with the flag, not an SDK-unwired property: the SDK provider
 * may later wire that property.
 */
export class RecreateMixedDirectionStack extends cdk.Stack {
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

    const rawPhase = process.env['CDKD_INTEG_PHASE'] ?? '0';
    if (!['0', '1', '2'].includes(rawPhase)) {
      throw new Error(`Unknown CDKD_INTEG_PHASE '${rawPhase}' (expected 0 | 1 | 2)`);
    }
    const phase = Number(rawPhase);

    const runtimeManagementConfig = { updateRuntimeOn: 'FunctionUpdate' };

    const fwd = new lambda.CfnFunction(this, 'FwdProbe', {
      functionName: 'cdkd-recreate-mixed-direction-fwd',
      runtime: 'python3.12',
      handler: 'index.handler',
      role: role.roleArn,
      code: {
        zipFile: [
          'def handler(event, context):',
          '    return {"statusCode": 200, "body": "cdkd #651 fwd probe"}',
        ].join('\n'),
      },
      ...(phase === 2 ? { runtimeManagementConfig } : {}),
    });
    fwd.addDependency(role.node.defaultChild as cdk.CfnElement);

    const back = new lambda.CfnFunction(this, 'BackProbe', {
      functionName: 'cdkd-recreate-mixed-direction-back',
      runtime: 'python3.12',
      handler: 'index.handler',
      role: role.roleArn,
      code: {
        zipFile: [
          'def handler(event, context):',
          '    return {"statusCode": 200, "body": "cdkd #651 back probe"}',
        ].join('\n'),
      },
      ...(phase === 1 ? { runtimeManagementConfig } : {}),
    });
    back.addDependency(role.node.defaultChild as cdk.CfnElement);
  }
}
