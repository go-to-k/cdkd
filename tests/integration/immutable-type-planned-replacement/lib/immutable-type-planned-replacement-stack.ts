import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lex from 'aws-cdk-lib/aws-lex';
import * as mediapackage from 'aws-cdk-lib/aws-mediapackage';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * verify.sh reads the packaging configuration by its fixed `Id`; keep the two in sync.
 * `CDKD_TEST_UPDATE=guarded` changes the bot version, whose type has no update handler either but
 * whose delete loses a published snapshot.
 *   covers: AWS::MediaPackage::PackagingConfiguration, AWS::Lex::Bot, AWS::Lex::BotVersion
 */
export class ImmutableTypePlannedReplacementStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const group = new mediapackage.CfnPackagingGroup(this, 'Group', { id: 'cdkd-integ-immutable-pg' });
    const config = new mediapackage.CfnPackagingConfiguration(this, 'Config', {
      id: 'cdkd-integ-immutable-pc',
      packagingGroupId: group.ref,
      hlsPackage: {
        hlsManifests: [{ manifestName: 'index' }],
        segmentDurationSeconds: process.env.CDKD_TEST_UPDATE === 'true' ? 4 : 6,
      },
    });
    new ssm.CfnParameter(this, 'Reader', { type: 'String', value: config.attrArn });

    const role = new iam.Role(this, 'BotRole', { assumedBy: new iam.ServicePrincipal('lexv2.amazonaws.com') });
    const bot = new lex.CfnBot(this, 'Bot', {
      name: 'cdkd-integ-immutable-bot',
      roleArn: role.roleArn,
      dataPrivacy: { ChildDirected: false },
      idleSessionTtlInSeconds: 300,
      autoBuildBotLocales: true,
      botLocales: [
        {
          localeId: 'en_US',
          nluConfidenceThreshold: 0.4,
          intents: [
            { name: 'Hello', sampleUtterances: [{ utterance: 'hello' }] },
            { name: 'FallbackIntent', parentIntentSignature: 'AMAZON.FallbackIntent' },
          ],
        },
      ],
    });
    new lex.CfnBotVersion(this, 'Version', {
      botId: bot.attrId,
      description: process.env.CDKD_TEST_UPDATE === 'guarded' ? 'two' : 'one',
      botVersionLocaleSpecification: [
        { localeId: 'en_US', botVersionLocaleDetails: { sourceBotVersion: 'DRAFT' } },
      ],
    });
  }
}
