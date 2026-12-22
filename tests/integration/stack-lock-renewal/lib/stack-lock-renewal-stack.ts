import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as cr from 'aws-cdk-lib/custom-resources';

/** covers: Custom::CdkdLockRenewalSleep */
export class StackLockRenewalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const sleepSeconds = Number(process.env.CDKD_LOCK_RENEWAL_SLEEP_SECONDS ?? '150');

    const onEvent = new lambda.Function(this, 'SleepOnEvent', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        [
          'import time',
          '',
          'def handler(event, context):',
          '    if event.get("RequestType") == "Create":',
          `        time.sleep(${String(sleepSeconds)})`,
          '    return {"PhysicalResourceId": "cdkd-lock-renewal-sleep"}',
        ].join('\n')
      ),
      timeout: cdk.Duration.seconds(Math.min(900, sleepSeconds + 120)),
      memorySize: 128,
    });
    onEvent.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const provider = new cr.Provider(this, 'SleepProvider', {
      onEventHandler: onEvent,
    });

    new cdk.CustomResource(this, 'Sleep', {
      serviceToken: provider.serviceToken,
      resourceType: 'Custom::CdkdLockRenewalSleep',
    });
  }
}
