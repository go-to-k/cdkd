import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as pipes from 'aws-cdk-lib/aws-pipes';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

export class PipesInputTemplateRemovalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const removal = process.env.CDKD_TEST_REMOVAL === 'true';
    const removeEnrichment = process.env.CDKD_TEST_REMOVE_ENRICHMENT === 'true';
    const removeKey = process.env.CDKD_TEST_REMOVE_KEY === 'true';
    const dropKeyProp = removeKey || process.env.CDKD_TEST_DROP_KEY_PROP === 'true';
    const running = process.env.CDKD_TEST_RUNNING === 'true';
    const failAfterPipe = process.env.CDKD_TEST_FAIL_AFTER_PIPE === 'true';

    const source = new sqs.Queue(this, 'Source', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    const target = new sqs.Queue(this, 'Target', {
      fifo: true,
      contentBasedDeduplication: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const enrichment = new lambda.Function(this, 'Enrichment', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async (event) => event;'),
    });

    const role = new iam.Role(this, 'PipeRole', {
      assumedBy: new iam.ServicePrincipal('pipes.amazonaws.com'),
    });
    source.grantConsumeMessages(role);
    target.grantSendMessages(role);
    enrichment.grantInvoke(role);

    const key = removeKey
      ? undefined
      : new kms.Key(this, 'PipeKey', {
          removalPolicy: cdk.RemovalPolicy.DESTROY,
          pendingWindow: cdk.Duration.days(7),
        });
    key?.grantEncryptDecrypt(role);
    const logGroup = new logs.LogGroup(this, 'PipeLogs', {
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    logGroup.grantWrite(role);

    const pipe = new pipes.CfnPipe(this, 'Pipe', {
      roleArn: role.roleArn,
      source: source.queueArn,
      target: target.queueArn,
      desiredState: running ? 'RUNNING' : 'STOPPED',
      description: 'cdkd-6233-kept',
      ...(removal || dropKeyProp || key === undefined ? {} : { kmsKeyIdentifier: key.keyId }),
      ...(removal
        ? {}
        : {
            logConfiguration: {
              level: 'ERROR',
              cloudwatchLogsLogDestination: { logGroupArn: logGroup.logGroupArn },
            },
          }),
      ...(removeEnrichment ? {} : { enrichment: enrichment.functionArn }),
      ...(removal || removeEnrichment
        ? {}
        : { enrichmentParameters: { inputTemplate: '{"enriched": <$.body>}' } }),
      // The baseline filter matches every SQS message, so the delivery phase still delivers.
      ...(failAfterPipe
        ? {
            sourceParameters: {
              filterCriteria: { filters: [{ pattern: '{"eventSource":["cdkd:undone"]}' }] },
              sqsQueueParameters: { batchSize: 5 },
            },
          }
        : removal
          ? {}
          : {
              sourceParameters: {
                filterCriteria: { filters: [{ pattern: '{"eventSource":["aws:sqs"]}' }] },
                sqsQueueParameters: { batchSize: 20, maximumBatchingWindowInSeconds: 5 },
              },
            }),
      targetParameters: {
        ...(removal ? {} : { inputTemplate: '{"wrapped": <$.body>}' }),
        sqsQueueParameters: { messageGroupId: 'cdkd-6233-group' },
      },
    });

    if (failAfterPipe) {
      // SSM refuses a name under /aws, after the pipe's update was applied.
      new ssm.CfnParameter(this, 'Refused', {
        name: '/aws/cdkd-9760-refused',
        type: 'String',
        value: 'x',
      }).addDependency(pipe);
    }
  }
}
