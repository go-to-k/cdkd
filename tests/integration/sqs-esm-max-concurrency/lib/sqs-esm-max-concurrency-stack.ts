import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';

const MAXCONC = 5;

/**
 * CloudFormation keeps a removed `KmsKeyArn`; `removed` also sets BatchSize 7 as a companion
 * change.
 */
type KmsPhase = 'set' | 'removed' | 'rollback';

export class SqsEsmMaxConcurrencyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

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
        batchSize: isUpdate ? undefined : 5,
        enabled: isUpdate ? undefined : false,
        maxConcurrency: isUpdate ? undefined : MAXCONC,
        reportBatchItemFailures: true,
        filters:
          isUpdate && kmsPhase === undefined
            ? undefined
            : [lambda.FilterCriteria.filter({ body: ['hunt'] })],
      })
    );

    if (kmsPhase !== undefined) {
      // Lambda decrypts the filter criteria with the mapping's key, so each key policy must let it
      // decrypt.
      const keys = (['A', 'B'] as const).map((name) => {
        const key = new kms.Key(this, `FilterKey${name}`, {
          // Named alias, so verify.sh's cleanup finds a key a failed run left.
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
        // Below SQS's 60s minimum retention: fails after the mapping's update, forcing its
        // rollback.
        const doomed = new sqs.CfnQueue(this, 'DoomedQueue', { messageRetentionPeriod: 10 });
        doomed.node.addDependency(esm);
      }
      new cdk.CfnOutput(this, 'FilterKeyAArn', { value: keys[0]!.keyArn });
      new cdk.CfnOutput(this, 'FilterKeyBArn', { value: keys[1]!.keyArn });
    }
  }
}
