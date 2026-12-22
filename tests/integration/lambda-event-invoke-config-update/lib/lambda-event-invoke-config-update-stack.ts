import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as destinations from 'aws-cdk-lib/aws-lambda-destinations';

type RemovalPhase = 'retry-dest' | 'age-dest' | 'rollback';

// covers: AWS::Lambda::EventInvokeConfig
export class LambdaEventInvokeConfigUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    const dlq = new sqs.Queue(this, 'Dlq', {
      queueName: 'cdkd-event-invoke-config-update-test-dlq',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const fn = new lambda.Function(this, 'Fn', {
      functionName: 'cdkd-event-invoke-config-update-test-fn',
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        'exports.handler = async () => ({ statusCode: 200, body: "ok" });'
      ),
      maxEventAge: cdk.Duration.minutes(isUpdate ? 5 : 2),
      retryAttempts: isUpdate ? 2 : 1,
      onFailure: new destinations.SqsDestination(dlq),
    });

    const eic = fn.node.findChild('EventInvokeConfig').node
      .defaultChild as lambda.CfnEventInvokeConfig;

    if (process.env.CDKD_TEST_FN_ARN === 'true') {
      eic.addPropertyOverride('FunctionName', fn.functionArn);
    }

    const fnViaCr = process.env.CDKD_TEST_FN_VIA_CR;
    if (fnViaCr !== undefined && fnViaCr !== '') {
      const handler = new lambda.Function(this, 'FnSpellHandler', {
        functionName: 'cdkd-event-invoke-config-update-test-cr',
        runtime: lambda.Runtime.NODEJS_20_X,
        handler: 'index.handler',
        timeout: cdk.Duration.seconds(30),
        code: lambda.Code.fromInline(`
exports.handler = async (event) => {
  const props = event.ResourceProperties || {};
  if (event.RequestType === 'Delete') {
    return { Status: 'SUCCESS', PhysicalResourceId: event.PhysicalResourceId || 'fn-spell' };
  }
  return {
    PhysicalResourceId: 'fn-spell',
    Data: { Fn: props.Spell === 'arn' ? props.FnArn : props.FnName },
  };
};
`),
      });
      const spell = new cdk.CustomResource(this, 'FnSpell', {
        serviceToken: handler.functionArn,
        properties: { FnName: fn.functionName, FnArn: fn.functionArn, Spell: fnViaCr },
      });
      if (process.env.CDKD_TEST_FN_WIRE === 'true') {
        eic.addPropertyOverride('FunctionName', spell.getAttString('Fn'));
      }
    }

    const removal = process.env.CDKD_TEST_REMOVAL as RemovalPhase | undefined;
    if (removal === 'retry-dest') {
      eic.addPropertyDeletionOverride('MaximumRetryAttempts');
      eic.addPropertyDeletionOverride('DestinationConfig');
      eic.addPropertyOverride('MaximumEventAgeInSeconds', 180);
    } else if (removal === 'age-dest' || removal === 'rollback') {
      eic.addPropertyDeletionOverride('DestinationConfig');
      eic.addPropertyOverride('MaximumRetryAttempts', 0);
      if (removal === 'rollback') {
        eic.addPropertyOverride('MaximumEventAgeInSeconds', 600);
        // SQS refuses this (minimum retention 60 s) after the config update, forcing a rollback.
        const doomed = new sqs.CfnQueue(this, 'DoomedQueue', { messageRetentionPeriod: 10 });
        doomed.node.addDependency(eic);
      } else {
        eic.addPropertyDeletionOverride('MaximumEventAgeInSeconds');
      }
    }

    new cdk.CfnOutput(this, 'FnName', { value: fn.functionName });
    new cdk.CfnOutput(this, 'DlqArn', { value: dlq.queueArn });
  }
}
