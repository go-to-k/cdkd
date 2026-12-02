import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';

/**
 * Lambda SQS event source with `maxConcurrency`
 * (`ScalingConfig.MaximumConcurrency`, a newer ESM attribute) plus
 * `reportBatchItemFailures`. Both are easy-to-silent-drop ESM fields a basic
 * SQS->Lambda fixture never exercises. Confirmed CLEAN by a /hunt-bugs sweep;
 * this fixture is the regression guard.
 *
 * Issue #976 (removal-on-UPDATE): the base phase creates the ESM WITH
 * `FilterCriteria` + `ScalingConfig.MaximumConcurrency`; the UPDATE phase
 * (`CDKD_TEST_UPDATE=true`) REMOVES both from the template, and `batchSize`
 * with them (issue #1160: CloudFormation resets a removed SQS `BatchSize` to
 * 10, which cdkd used to leave at 5) and `enabled: false` (issue #1160:
 * CloudFormation sends `Enabled: true` on that removal, re-enabling the
 * mapping, which cdkd used to leave disabled). Before the fix, `LambdaEventSourceMappingProvider.update()`
 * omitted the removed properties from `UpdateEventSourceMapping` and AWS
 * silently kept filtering + kept the concurrency cap; the fix sends the
 * documented clear sentinels (`FilterCriteria: {}` / `ScalingConfig: {}`) so
 * AWS clears them. verify.sh asserts the AWS-current filter + cap before AND
 * after the update.
 */
const MAXCONC = 5;

/**
 * go-to-k/cdkd#7538 phases (CDKD_TEST_KMS, over the UPDATE phase's template):
 * - `set`: FilterCriteria back, encrypted with key A (`KmsKeyArn`).
 * - `removed`: `KmsKeyArn` DELETED, FilterCriteria kept, BatchSize 7 (the
 *   companion change). CloudFormation keeps the key (measured A/B); pre-fix
 *   cdkd sent `KMSKeyArn: ''`, falling back to the AWS-owned key.
 * - `rollback`: key B declared beside a queue SQS refuses (created after the
 *   mapping), so the deploy rolls back; the rollback must put back key A,
 *   which the restored record (`removed`) does not name — only its observed
 *   snapshot does.
 */
type KmsPhase = 'set' | 'removed' | 'rollback';

export class SqsEsmMaxConcurrencyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // UPDATE phase removes FilterCriteria + ScalingConfig + batchSize + enabled.
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const kmsPhase = (process.env.CDKD_TEST_KMS || undefined) as KmsPhase | undefined;

    const queue = new sqs.Queue(this, 'Queue', {
      queueName: `${this.stackName}-queue`,
      visibilityTimeout: cdk.Duration.seconds(60),
    });
    const fn = new lambda.Function(this, 'Fn', {
      functionName: `${this.stackName}-fn`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler=async()=>({batchItemFailures:[]});'),
    });

    fn.addEventSource(
      new SqsEventSource(queue, {
        // UPDATE phase: removed, so AWS must fall back to the SQS default 10.
        batchSize: isUpdate ? undefined : 5,
        // UPDATE phase: removed, so the mapping must be turned back on.
        enabled: isUpdate ? undefined : false,
        // Base phase: filter + concurrency cap set. UPDATE phase: both removed
        // (undefined) so the template no longer carries them — the removal
        // path must send the documented clear sentinels to AWS.
        maxConcurrency: isUpdate ? undefined : MAXCONC,
        reportBatchItemFailures: true,
        filters:
          isUpdate && kmsPhase === undefined
            ? undefined
            : [lambda.FilterCriteria.filter({ body: ['hunt'] })],
      })
    );

    if (kmsPhase !== undefined) {
      // Lambda decrypts the filter criteria with the mapping's key itself, so
      // each key policy lets the Lambda service principal decrypt.
      const keys = (['A', 'B'] as const).map((name) => {
        const key = new kms.Key(this, `FilterKey${name}`, {
          // Named, so verify.sh's cleanup finds a key a failed run left.
          alias: `alias/cdkd-sqs-esm-max-concurrency-${name}`,
          pendingWindow: cdk.Duration.days(7),
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        key.grantDecrypt(new iam.ServicePrincipal('lambda.amazonaws.com'));
        return key;
      });
      const esm = this.node
        .findAll()
        .find((c): c is lambda.CfnEventSourceMapping => c instanceof lambda.CfnEventSourceMapping);
      if (esm === undefined) throw new Error('no CfnEventSourceMapping in the stack');
      if (kmsPhase === 'set') {
        esm.addPropertyOverride('KmsKeyArn', keys[0]!.keyArn);
      } else if (kmsPhase === 'removed') {
        esm.addPropertyOverride('BatchSize', 7);
      } else if (kmsPhase === 'rollback') {
        esm.addPropertyOverride('BatchSize', 7);
        esm.addPropertyOverride('KmsKeyArn', keys[1]!.keyArn);
        // Refused by SQS (the minimum retention is 60 s) after the mapping's
        // update, so the deploy rolls that update back.
        const doomed = new sqs.CfnQueue(this, 'DoomedQueue', { messageRetentionPeriod: 10 });
        doomed.node.addDependency(esm);
      }
      new cdk.CfnOutput(this, 'FilterKeyAArn', { value: keys[0]!.keyArn });
      new cdk.CfnOutput(this, 'FilterKeyBArn', { value: keys[1]!.keyArn });
    }
  }
}
