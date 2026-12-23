import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

const NAMES: Record<string, string | undefined> = {
  base: 'cdkd-integ-ad-one',
  rename: 'cdkd-integ-ad-two',
  removed: undefined,
  'removed-fail': undefined,
  emptied: '',
};

/**
 * CDKD_TEST_PHASE picks the ad configuration's Name. `removed-fail` adds a parameter AWS refuses,
 * created after the reader, so the replacement is rolled back.
 * covers: AWS::IVS::AdConfiguration
 * covers: AWS::IVS::Channel
 */
export class IvsAdConfigurationNameReplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = process.env.CDKD_TEST_PHASE ?? 'base';
    if (!(phase in NAMES)) throw new Error(`unknown CDKD_TEST_PHASE ${phase}`);

    const channel = new cdk.CfnResource(this, 'Channel', { type: 'AWS::IVS::Channel' });
    const playbackHost = cdk.Fn.select(
      2,
      cdk.Fn.split('/', channel.getAtt('PlaybackUrl').toString())
    );
    const mediaTailor = new cdk.CfnResource(this, 'MediaTailor', {
      type: 'AWS::MediaTailor::PlaybackConfiguration',
      properties: {
        Name: `${this.stackName}-${process.env.CDKD_TEST_RUN_ID ?? 'standalone'}`,
        AdDecisionServerUrl: 'https://example.com/ads',
        VideoContentSourceUrl: `https://${playbackHost}/`,
        InsertionMode: 'PLAYER_SELECT',
      },
    });
    const ad = new cdk.CfnResource(this, 'Ad', {
      type: 'AWS::IVS::AdConfiguration',
      properties: {
        Name: NAMES[phase],
        MediaTailorPlaybackConfigurations: [
          { PlaybackConfigurationArn: mediaTailor.getAtt('PlaybackConfigurationArn') },
        ],
      },
    });
    const reader = new ssm.CfnParameter(this, 'Reader', { type: 'String', value: ad.ref });

    if (phase === 'removed-fail') {
      const refused = new ssm.CfnParameter(this, 'Refused', {
        type: 'String',
        value: 'no-match',
        allowedPattern: '^match$',
      });
      refused.addDependency(reader);
    }
  }
}
