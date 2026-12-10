import * as cdk from 'aws-cdk-lib';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * Issue #6226 — removing `TracingConfig`, `ContentBasedDeduplication` or
 * `ArchivePolicy` from an `AWS::SNS::Topic` used to fail the deploy: cdkd
 * reset the removed attribute to `''`, which SNS refuses for all three.
 * CloudFormation resets them to `PassThrough` / `false` / no archive policy.
 *
 * Every removed attribute is templated at its NON-default value in the
 * baseline, so the removal phase can tell "reset" from "never set". The
 * standard topic's `DisplayName` is the RETAINED sibling: it rides in the
 * same update and must survive.
 *
 * `UnsetTopic` never declares `TracingConfig`, so its drift baseline reads
 * `''`: `verify.sh` turns tracing on out of band and `cdkd drift --revert`
 * must reset it to `PassThrough` and then report no drift.
 *
 * `CDKD_TEST_REMOVAL=true` drops the three attributes.
 *
 * go-to-k/cdkd#8000 — `SignatureVersion` too: SNS refuses `''`, and
 * CloudFormation resets a removed one to `1`. The standard topic templates
 * `2` in the baseline and drops it with the others. `CDKD_TEST_ROLLBACK=true`
 * (on top of the removal) re-adds `SignatureVersion: 2` and an archive policy
 * to the FIFO topic beside a queue AWS refuses, so the deploy fails and the
 * rollback must reset BOTH: the archive policy comes after `SignatureVersion`
 * in the update, and a refused reset used to stop the revert there.
 */
export class SnsTopicAttrRemovalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const removal = process.env.CDKD_TEST_REMOVAL === 'true';
    const rollback = process.env.CDKD_TEST_ROLLBACK === 'true';

    const standard = new sns.Topic(this, 'StandardTopic', {
      displayName: 'cdkd-6226-kept',
      ...(removal ? {} : { tracingConfig: sns.TracingConfig.ACTIVE, signatureVersion: '2' }),
    });

    const fifo = new sns.Topic(this, 'FifoTopic', {
      fifo: true,
      ...(removal ? {} : { contentBasedDeduplication: true, messageRetentionPeriodInDays: 7 }),
      ...(rollback ? { signatureVersion: '2', messageRetentionPeriodInDays: 7 } : {}),
    });

    if (rollback) {
      // Out of range (min 60): AWS refuses the create, after the topic update.
      const fail = new sqs.CfnQueue(this, 'FailQueue', { messageRetentionPeriod: 1 });
      fail.node.addDependency(fifo);
    }

    new sns.Topic(this, 'UnsetTopic');

    new cdk.CfnOutput(this, 'StandardTopicArn', { value: standard.topicArn });
    new cdk.CfnOutput(this, 'FifoTopicArn', { value: fifo.topicArn });
  }
}
