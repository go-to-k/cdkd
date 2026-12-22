import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sns from 'aws-cdk-lib/aws-sns';

const DISPLAY_NAME_BY_PHASE: Record<string, string> = {
  base: 'before-reroute',
  seed: 'seeded-on-cc',
  pinned: 'pinned-on-cc',
  flip: 'after-reroute',
  // Same DisplayName as flip on purpose: this deploy's only change is dropping MaximumMessageSize.
  removed: 'after-reroute',
};

/**
 * Keep values under 262144: SNS refuses an email Subscribe (the identity witness) on a larger
 * maximum.
 */
const MAXIMUM_MESSAGE_SIZE_BY_PHASE: Record<string, number | undefined> = {
  base: 131072,
  seed: 131072,
  pinned: 131072,
  flip: 65536,
  removed: undefined,
};

/**
 * Each routing phase needs its own DisplayName: a NO_CHANGE deploy never calls the provider, so
 * never flips.
 */
export class CcToSdkRerouteStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_PHASE ?? 'base';
    const topic = new sns.Topic(this, 'RerouteTopic', {
      topicName: `${this.stackName}-topic`,
      displayName: DISPLAY_NAME_BY_PHASE[phase] ?? 'before-reroute',
    });
    const maximumMessageSize = MAXIMUM_MESSAGE_SIZE_BY_PHASE[phase];
    if (maximumMessageSize !== undefined) {
      (topic.node.defaultChild as sns.CfnTopic).addPropertyOverride(
        'MaximumMessageSize',
        maximumMessageSize
      );
    }

    new cdk.CfnOutput(this, 'TopicArn', { value: topic.topicArn });
  }
}
