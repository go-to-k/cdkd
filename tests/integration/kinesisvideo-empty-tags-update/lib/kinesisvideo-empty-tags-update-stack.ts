import * as cdk from 'aws-cdk-lib';
import * as kinesisvideo from 'aws-cdk-lib/aws-kinesisvideo';
import type { Construct } from 'constructs';

/**
 * covers: AWS::KinesisVideo::Stream
 * covers: AWS::KinesisVideo::SignalingChannel
 */
export class KinesisVideoEmptyTagsUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const updating = process.env.CDKD_TEST_UPDATE === 'true';

    // Deliberately no `tags` on either: the case under test.
    const stream = new kinesisvideo.CfnStream(this, 'Stream', {
      name: `${this.stackName}-stream`,
      dataRetentionInHours: updating ? 48 : 24,
      mediaType: 'video/h264',
    });
    const channel = new kinesisvideo.CfnSignalingChannel(this, 'Channel', {
      name: `${this.stackName}-channel`,
      type: 'SINGLE_MASTER',
      messageTtlSeconds: process.env.CDKD_TEST_REMOVAL === 'true' ? undefined : updating ? 120 : 60,
    });

    new cdk.CfnOutput(this, 'StreamArn', { value: stream.attrArn });
    new cdk.CfnOutput(this, 'ChannelArn', { value: channel.attrArn });
  }
}
