import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';

/**
 * SnsAnchor must create under the restricted role, before the orphans, so the failed deploy leaves
 * a state record. SDK-route properties only.
 */
export class SnsOrphanStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const anchor = new logs.CfnLogGroup(this, 'SnsAnchor', {
      logGroupName: 'cdkd-lgffo-sns-anchor',
    });
    const dataProtectionPolicy = {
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
    };
    for (const [id, topicName] of [
      ['SnsOrphan', 'cdkd-lgffo-sns-orphan'],
      ['SnsOrphanLive', 'cdkd-lgffo-sns-orphan-live'],
    ] as const) {
      const topic = new sns.CfnTopic(this, id, { topicName, dataProtectionPolicy });
      topic.addResourceDependency(anchor);
    }
  }
}
