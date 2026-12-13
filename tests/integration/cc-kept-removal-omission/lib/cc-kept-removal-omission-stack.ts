import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as ivschat from 'aws-cdk-lib/aws-ivschat';
import * as medialive from 'aws-cdk-lib/aws-medialive';

/**
 * Removing a property CloudFormation keeps but Cloud Control cannot remove
 * (go-to-k/cdkd#8169). An `AWS::SSM::Association`'s `Name` is schema-required:
 * Cloud Control's model validation rejected `remove /Name`, so the deploy
 * failed, while CloudFormation's handler updates the association without
 * `name` and SSM keeps the document. cdkd now leaves the key out of the patch.
 * The association targets a tag no instance carries, so it never runs.
 *
 * covers: AWS::SSM::Association
 * covers: AWS::IVSChat::Room
 * covers: AWS::MediaLive::CloudWatchAlarmTemplateGroup
 * covers: AWS::MediaLive::CloudWatchAlarmTemplate
 *
 * Environment (verify.sh sets each phase inline):
 *   KRM_PHASE   1: Name declared, MaxErrors 1. 2: Name removed, MaxErrors 2.
 *               audit, blocked, allowed, no-points: keep phase 2 and exercise #8040.
 *   KRM_SUFFIX  a per-run name suffix.
 */
export class CcKeptRemovalOmissionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.KRM_PHASE ?? '1';
    const suffix = process.env.KRM_SUFFIX ?? 'local';

    const association = new ssm.CfnAssociation(this, 'Assoc', {
      name: 'AWS-UpdateSSMAgent',
      associationName: `cdkd-krm-assoc-${suffix}`,
      targets: [{ key: 'tag:cdkd-krm-none', values: ['none'] }],
      maxErrors: phase === '1' ? '1' : '2',
    });
    if (phase !== '1') association.addPropertyDeletionOverride('Name');

    if (phase === '1' || phase === '2') return;

    // Both handlers keep the removed property when the update has the
    // required companion field. Tags alone cannot supply a room setting.
    new ivschat.CfnRoom(this, 'Room', {
      name: phase === 'audit' ? `room-${suffix}` : undefined,
      maximumMessageLength: phase === 'blocked' ? undefined : phase === 'audit' ? 320 : 321,
      tags: [{ key: 'audit', value: suffix }],
    });
    // Cloud Control can clear tags even when there are no room settings.
    new ivschat.CfnRoom(this, 'TagsOnly', {
      tags: phase === 'audit' || phase === 'blocked' ? [{ key: 'audit', value: suffix }] : undefined,
    });
    const group = new medialive.CfnCloudWatchAlarmTemplateGroup(this, 'Group', {
      name: `group-${suffix}`,
    });
    new medialive.CfnCloudWatchAlarmTemplate(this, 'Alarm', {
      groupIdentifier: group.ref,
      name: `alarm-${suffix}`,
      comparisonOperator: 'GreaterThanThreshold',
      metricName: 'InputVideoFrameRate',
      period: 60,
      statistic: 'Average',
      targetResourceType: 'MEDIALIVE_CHANNEL',
      threshold: 30,
      treatMissingData: 'missing',
      evaluationPeriods: 3,
      description: phase === 'audit' ? 'audit-six' : undefined,
      datapointsToAlarm: phase === 'allowed' ? 2 : undefined,
    });
  }
}
