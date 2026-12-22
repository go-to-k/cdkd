import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**   covers: AWS::Lambda::Function, AWS::Lambda::CodeSigningConfig */
export class LambdaConfigFieldRemovalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';
    const handlerRollback = update && process.env.CDKD_TEST_HANDLER_ROLLBACK === 'true';

    // The signer profile deliberately does not exist: AWS checks only the ARN shape; a real one
    // would leak.
    const codeSigning = new lambda.CfnCodeSigningConfig(this, 'CodeSigning', {
      description: 'cdkd integ — issue #609 CodeSigningConfigArn wiring',
      allowedPublishers: {
        signingProfileVersionArns: [
          `arn:aws:signer:${this.region}:${this.account}:/signing-profiles/cdkd_integ_absent/AAAAAAAAAA`,
        ],
      },
      codeSigningPolicies: { untrustedArtifactOnDeployment: 'Warn' },
    });

    const fn = new lambda.Function(this, 'Fn', {
      functionName: `${this.stackName}-fn`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
      ...(update
        ? {}
        : {
            timeout: cdk.Duration.seconds(30),
            memorySize: 256,
            description: 'before removal',
            environment: { FOO: 'bar' },
            ephemeralStorageSize: cdk.Size.mebibytes(1024),
            tracing: lambda.Tracing.ACTIVE,
          }),
    });

    const cfnFnHandler = fn.node.defaultChild as lambda.CfnFunction;
    if (handlerRollback) {
      cfnFnHandler.addPropertyOverride('Handler', 'other.handler');
      // Retention 10 is deliberately invalid (SQS minimum 60 s) to force a rollback after the
      // function update.
      const doomed = new sqs.CfnQueue(this, 'DoomedQueue', { messageRetentionPeriod: 10 });
      doomed.addDependency(cfnFnHandler);
    } else if (update) {
      cfnFnHandler.addPropertyDeletionOverride('Handler');
    }
    if (update && process.env.CDKD_TEST_RUNTIME_REMOVAL === 'true') {
      cfnFnHandler.addPropertyDeletionOverride('Runtime');
    }

    if (!update) {
      const cfnFn = fn.node.defaultChild as lambda.CfnFunction;
      cfnFn.addPropertyOverride('RuntimeManagementConfig', {
        UpdateRuntimeOn: 'FunctionUpdate',
      });
      cfnFn.addPropertyOverride('CodeSigningConfigArn', codeSigning.ref);
      cfnFn.addPropertyOverride('RecursiveLoop', 'Allow');
    }

    // Keep in both phases: removing DurableConfig or TenancyConfig forces replacement; names are
    // fixed.
    const durableFn = new lambda.Function(this, 'DurableFn', {
      functionName: `${this.stackName}-durable-fn`,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
    });
    const cfnDurableFn = durableFn.node.defaultChild as lambda.CfnFunction;
    // The update drops retention on purpose: phase 2 asserts CloudFormation's 14-day default.
    cfnDurableFn.addPropertyOverride('DurableConfig', {
      ExecutionTimeout: 3600,
      ...(update ? {} : { RetentionPeriodInDays: 7 }),
    });
    cfnDurableFn.addPropertyOverride('TenancyConfig', {
      TenantIsolationMode: 'PER_TENANT',
    });
  }
}
