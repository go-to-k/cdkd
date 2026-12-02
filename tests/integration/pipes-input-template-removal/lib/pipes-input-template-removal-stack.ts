import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as pipes from 'aws-cdk-lib/aws-pipes';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * Issue #6233: `UpdatePipe` keeps a member it is not sent, so removing an
 * `InputTemplate` used to leave the live input transformer in place.
 *
 * Baseline: SQS -> FIFO SQS pipe with a Lambda enrichment, an
 * `EnrichmentParameters.InputTemplate` and a `TargetParameters.InputTemplate`
 * beside `SqsQueueParameters.MessageGroupId`. `CDKD_TEST_REMOVAL=true` drops the
 * whole `EnrichmentParameters` block and ONLY the target's `InputTemplate`,
 * keeping `MessageGroupId` (the case cdkd used to miss without a warning).
 * `Description` and `Enrichment` are the retained siblings.
 * `CDKD_TEST_REMOVE_ENRICHMENT=true` (from the baseline) removes `Enrichment`
 * TOGETHER with `EnrichmentParameters`, as dropping an enrichment from a CDK
 * app does: the update then carries `Enrichment: ''` beside the
 * `EnrichmentParameters: { InputTemplate: '' }` clear.
 *
 * go-to-k/cdkd#7538: the pipe also declares a customer managed
 * `KmsKeyIdentifier` and an ERROR-level `LogConfiguration` to an in-stack log
 * group. `CDKD_TEST_REMOVAL=true` removes both from the pipe while the key and
 * the log group stay: CloudFormation keeps both live values, so cdkd must too.
 * go-to-k/cdkd#7603, in two steps: `CDKD_TEST_DROP_KEY_PROP=true` removes only
 * the pipe's `KmsKeyIdentifier` (the key is kept, as CloudFormation keeps it)
 * and `CDKD_TEST_RUNNING=true` starts the pipe; `CDKD_TEST_REMOVE_KEY=true`
 * then deletes the key resource while the pipe's template is unchanged. cdkd
 * switches the pipe to the AWS owned key before the key's deletion, where
 * CloudFormation keeps the reference and the pipe stops delivering.
 *
 * The pipe is STOPPED until `CDKD_TEST_RUNNING`.
 */
export class PipesInputTemplateRemovalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const removal = process.env.CDKD_TEST_REMOVAL === 'true';
    const removeEnrichment = process.env.CDKD_TEST_REMOVE_ENRICHMENT === 'true';
    const removeKey = process.env.CDKD_TEST_REMOVE_KEY === 'true';
    const dropKeyProp = removeKey || process.env.CDKD_TEST_DROP_KEY_PROP === 'true';
    const running = process.env.CDKD_TEST_RUNNING === 'true';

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

    new pipes.CfnPipe(this, 'Pipe', {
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
      targetParameters: {
        ...(removal ? {} : { inputTemplate: '{"wrapped": <$.body>}' }),
        sqsQueueParameters: { messageGroupId: 'cdkd-6233-group' },
      },
    });
  }
}
