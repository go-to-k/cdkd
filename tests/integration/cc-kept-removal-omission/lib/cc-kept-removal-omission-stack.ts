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
 * covers: AWS::MediaTailor::PlaybackConfiguration
 * covers: AWS::CustomerProfiles::Domain
 * covers: AWS::CustomerProfiles::SegmentDefinition
 * covers: AWS::Bedrock::DataAutomationLibrary
 * covers: AWS::Bedrock::DataAutomationProject
 * covers: AWS::SageMaker::ModelPackageGroup
 * covers: AWS::SageMaker::ModelPackage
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

    // Both objects contain service-owned endpoints. Removing DASH also
    // restores the two writable settings to their service defaults.
    const audit = phase === 'audit';
    new cdk.CfnResource(this, 'Playback', {
      type: 'AWS::MediaTailor::PlaybackConfiguration',
      properties: {
        Name: `cdkd-krm-play-${suffix}`,
        AdDecisionServerUrl: 'https://ads.example.invalid/vast',
        VideoContentSourceUrl: 'https://video.example.invalid/',
        DashConfiguration: audit ? { OriginManifestType: 'SINGLE_PERIOD', MpdLocation: 'DISABLED' } : undefined,
        HlsConfiguration: audit ? {} : undefined,
      },
    });

    const domain = new cdk.CfnResource(this, 'Domain', {
      type: 'AWS::CustomerProfiles::Domain',
      properties: { DomainName: `cdkdkrm${suffix}`, DefaultExpirationDays: 90 },
    });
    // Cloud Control cannot revalidate the read model of this create-only
    // dimension. CloudFormation keeps both values, so no write is needed.
    new cdk.CfnResource(this, 'Segment', {
      type: 'AWS::CustomerProfiles::SegmentDefinition',
      properties: {
        DomainName: domain.ref,
        SegmentDefinitionName: `segment${suffix}`,
        DisplayName: `segment${suffix}`,
        SegmentGroups: {
          Include: 'ALL',
          Groups: [
            {
              Type: 'ALL',
              Dimensions: [
                { ProfileAttributes: { AccountNumber: { DimensionType: 'INCLUSIVE', Values: ['auditseven'] } } },
              ],
            },
          ],
        },
        Description: audit ? 'audit-seven' : undefined,
        SegmentSort: audit
          ? { Attributes: [{ Name: 'AccountNumber', Type: 'PROFILE', DataType: 'STRING', Order: 'DESC' }] }
          : undefined,
      },
    });

    const blocked = phase === 'blocked';
    new cdk.CfnResource(this, 'Library', {
      type: 'AWS::Bedrock::DataAutomationLibrary',
      properties: {
        LibraryName: `cdkd-krm-library-${suffix}`,
        LibraryDescription: blocked ? undefined : 'audit-seven',
        Tags: audit || blocked ? [{ Key: 'audit', Value: suffix }] : undefined,
      },
    });
    new cdk.CfnResource(this, 'Project', {
      type: 'AWS::Bedrock::DataAutomationProject',
      properties: {
        ProjectName: `cdkd-krm-project-${suffix}`,
        StandardOutputConfiguration: blocked ? undefined : { Document: { GenerativeField: { State: 'ENABLED' } } },
      },
    });

    // Concurrent version creation in one group can fail in SageMaker.
    // Give each metadata-only package its own group across both phases.
    const groupName = (id: string) =>
      new cdk.CfnResource(this, `${id}Group`, {
        type: 'AWS::SageMaker::ModelPackageGroup',
        properties: { ModelPackageGroupName: `cdkd-krm-${suffix}-${id}` },
      }).ref;
    new cdk.CfnResource(this, 'SourcePackage', {
      type: 'AWS::SageMaker::ModelPackage',
      properties: {
        ModelPackageGroupName: groupName('Source'),
        SourceUri: audit || blocked ? `urn:audit:cdkd-krm-${suffix}-Source` : undefined,
      },
    });
    new cdk.CfnResource(this, 'CardPackage', {
      type: 'AWS::SageMaker::ModelPackage',
      properties: {
        ModelPackageGroupName: groupName('Card'),
        ModelCard:
          audit || blocked
            ? {
                ModelCardStatus: 'Draft',
                ModelCardContent: JSON.stringify({ model_overview: { model_description: 'Metadata only' } }),
              }
            : undefined,
      },
    });
    // With customer metadata retained the status is kept in place.
    new cdk.CfnResource(this, 'StatusPackage', {
      type: 'AWS::SageMaker::ModelPackage',
      properties: {
        ModelPackageGroupName: groupName('Status'),
        CustomerMetadataProperties: { audit: 'seven' },
        ModelApprovalStatus: audit || blocked ? 'Rejected' : undefined,
      },
    });
  }
}
