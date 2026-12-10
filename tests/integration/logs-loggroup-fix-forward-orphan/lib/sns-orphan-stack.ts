import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';

/**
 * go-to-k/cdkd#7977, the SNS topic arm: an orphan a failed SDK-route CREATE
 * journaled, deleted by hand as cdkd tells the user, is settled as gone by
 * `cdkd destroy` (exit 0) instead of being warned about as "left in AWS"
 * forever. `SNSTopicProvider` has no `resourceIdentity`, so the journal
 * records no identity; its `readResourceAbsence` (GetTopicAttributes) is what
 * proves the topic gone.
 *
 * Only in the app with `WITH_SNS_ORPHAN=true`, so the other stack's phases
 * see the app they always did. verify.sh deploys it as a role that may create
 * and read a topic but may neither SetTopicAttributes nor DeleteTopic:
 *
 * - `SnsAnchor` (a log group with no retention: a CREATE that role completes)
 *   gives the stack a state record, so the failed deploy leaves one, as a
 *   user's stack would.
 * - `SnsOrphan` (after the anchor, by its dependency) declares a
 *   `DataProtectionPolicy`, which `create` applies with a SetTopicAttributes
 *   after CreateTopic (src/provisioning/providers/sns-topic/create.ts). It
 *   fails there, the provider's own DeleteTopic cleanup is refused too, and
 *   the topic is journaled as made before the failure.
 *
 * L1 resources with explicit names under the fixture's `cdkd-lgffo-` prefix,
 * using only properties the SDK providers handle (`provisionedBy: sdk`).
 */
export class SnsOrphanStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const anchor = new logs.CfnLogGroup(this, 'SnsAnchor', {
      logGroupName: 'cdkd-lgffo-sns-anchor',
    });
    const topic = new sns.CfnTopic(this, 'SnsOrphan', {
      topicName: 'cdkd-lgffo-sns-orphan',
      dataProtectionPolicy: {
        Name: 'cdkd-lgffo-sns-orphan-dpp',
        Description: 'go-to-k/cdkd#7977 integ: applied by SetTopicAttributes after CreateTopic',
        Version: '2021-06-01',
        Statement: [
          {
            Sid: 'audit',
            DataDirection: 'Inbound',
            Principal: ['*'],
            DataIdentifier: ['arn:aws:dataprotection::aws:data-identifier/EmailAddress'],
            Operation: { Audit: { SampleRate: '99', FindingsDestination: {} } },
          },
        ],
      },
    });
    topic.addResourceDependency(anchor);
  }
}
