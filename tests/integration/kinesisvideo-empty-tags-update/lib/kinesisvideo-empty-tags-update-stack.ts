import * as cdk from 'aws-cdk-lib';
import * as kinesisvideo from 'aws-cdk-lib/aws-kinesisvideo';
import type { Construct } from 'constructs';

/**
 * A Kinesis Video stream and a signaling channel WITHOUT `tags` (issue #7798).
 *
 * Both types have no SDK provider, so they go through Cloud Control, whose
 * read model for an untagged resource carries `"Tags": []`. Cloud Control
 * applies an update patch on top of that model and its own model validation
 * refuses the merged model (`#/Tags: expected minimum item count: 1, found:
 * 0`), so every update failed, on `cdkd deploy` and on `cdkd drift --revert`.
 * cdkd now adds `remove /Tags` (`src/provisioning/cc-read-back-empty-keys.ts`).
 *
 * `CDKD_TEST_UPDATE=true` changes `dataRetentionInHours` (24 -> 48) and
 * `messageTtlSeconds` (60 -> 120): both mutable, so both update in place.
 *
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
