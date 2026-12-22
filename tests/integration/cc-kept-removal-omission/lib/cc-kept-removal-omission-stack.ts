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
 * covers: AWS::IVSChat::LoggingConfiguration
 * covers: AWS::MediaLive::CloudWatchAlarmTemplateGroup
 * covers: AWS::MediaLive::CloudWatchAlarmTemplate
 * covers: AWS::MediaTailor::PlaybackConfiguration
 * covers: AWS::CustomerProfiles::Domain
 * covers: AWS::CustomerProfiles::SegmentDefinition
 * covers: AWS::Bedrock::DataAutomationLibrary
 * covers: AWS::Bedrock::DataAutomationProject
 * covers: AWS::SageMaker::ModelPackageGroup
 * covers: AWS::SageMaker::ModelPackage
 * covers: AWS::WAFv2::IPSet
 * covers: AWS::WAFv2::RuleGroup
 * covers: AWS::ResilienceHub::App
 * covers: AWS::ResilienceHub::ResiliencyPolicy
 * covers: AWS::NetworkManager::GlobalNetwork
 * covers: AWS::NetworkManager::Site
 * covers: AWS::NetworkManager::Device
 * covers: AWS::Logs::LogGroup
 * covers: AWS::Logs::LogAnomalyDetector
 *
 * Environment (verify.sh sets each phase inline):
 *   KRM_PHASE   1: Name declared, MaxErrors 1. 2: Name removed, MaxErrors 2.
 *               audit, blocked, allowed, no-points: keep phase 2 and exercise #8040.
 *   KRM_SUFFIX  a per-run name suffix.
 *   KRM_MOVE    replace one app while removing its policy.
 *   KRM_BREAK   fail after another replacement, leaving the old app for destroy.
 *   KRM_DROP_SEGMENT_TAGS   remove the remaining managed tags from the segment.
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
    // AWS keeps the removed logging list too, and it refuses to delete the
    // logging configuration while the room exists.
    const chatLogs = new cdk.CfnResource(this, 'ChatLogs', {
      type: 'AWS::Logs::LogGroup',
      properties: { LogGroupName: `cdkd-krm-chat-${suffix}` },
    });
    const chatLogging = new ivschat.CfnLoggingConfiguration(this, 'ChatLogging', {
      destinationConfiguration: { cloudWatchLogs: { logGroupName: chatLogs.ref } },
    });
    const room = new ivschat.CfnRoom(this, 'Room', {
      loggingConfigurationIdentifiers: phase === 'audit' ? [chatLogging.attrArn] : undefined,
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

    const audit = phase === 'audit';
    // The detector keeps an ARN, but the group's physical id is its name.
    // Without the recovered edge the group (above Assoc) would go first.
    const logs = new cdk.CfnResource(this, 'AuditLogGroup', {
      type: 'AWS::Logs::LogGroup',
      properties: { LogGroupName: `cdkd-krm-${suffix}` },
    });
    logs.addDependency(association);
    new cdk.CfnResource(this, 'Detector', {
      type: 'AWS::Logs::LogAnomalyDetector',
      properties: {
        DetectorName: `cdkd-krm-${suffix}`,
        LogGroupArnList: audit ? [this.formatArn({
          service: 'logs', resource: 'log-group', resourceName: logs.ref,
          arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
        })] : undefined,
      },
    });
    // #8260: after removal only the read-back ARN connects the app to
    // the policy. Destroy must still release the app before the policy.
    const failure = { RpoInSecs: 3600, RtoInSecs: 7200 };
    for (const id of ['Res', 'Move', 'Pending']) {
      const move = id === 'Move' && process.env.KRM_MOVE === 'true';
      const interrupt = id === 'Pending' && process.env.KRM_BREAK === 'true';
      const name = `cdkd-krm-${id}-${suffix}`;
      const policy = move ? undefined : new cdk.CfnResource(this, `${id}Policy`, {
        type: 'AWS::ResilienceHub::ResiliencyPolicy',
        properties: {
          PolicyName: name,
          Tier: 'NonCritical',
          Policy: { Software: failure, Hardware: failure, AZ: failure, Region: failure },
        },
      });
      // Give the policy a deeper level than the independent replacement.
      if (id === 'Pending') policy?.addDependency(association);
      const app = new cdk.CfnResource(this, `${id}App`, {
        type: 'AWS::ResilienceHub::App',
        properties: {
          Name: move || interrupt ? `${name}-new` : name,
          AppTemplateBody: JSON.stringify({
            version: '2.0', resources: [], appComponents: [], excludedResources: { logicalResourceIds: [] },
          }),
          ResourceMappings: [],
          ResiliencyPolicyArn: audit ? policy?.getAtt('PolicyArn') : undefined,
        },
      });
      if (id === 'Pending' && !audit && !interrupt) app.addPropertyOverride('ResiliencyPolicyArn', null);
      if (interrupt) {
        new cdk.CfnResource(this, 'Bad', {
          type: 'AWS::SQS::Queue', properties: { MessageRetentionPeriod: 1 },
        }).addDependency(app);
      }
    }
    // A site has a compound physical ID. The device holds only its local ID.
    const network = new cdk.CfnResource(this, 'Network', {
      type: 'AWS::NetworkManager::GlobalNetwork', properties: { Description: suffix },
    });
    // The room's delete waits for the device, the site and the network. Without
    // the recovered edge the logging configuration would go at once, before the room.
    network.addDependency(room);
    const networkId = network.getAtt('Id');
    const site = new cdk.CfnResource(this, 'Site', {
      type: 'AWS::NetworkManager::Site', properties: { GlobalNetworkId: networkId },
    });
    new cdk.CfnResource(this, 'Device', {
      type: 'AWS::NetworkManager::Device',
      properties: { GlobalNetworkId: networkId, SiteId: audit ? site.getAtt('SiteId') : undefined },
    });
    // WAF keeps these required properties. Change the description to prove
    // that omitting them from the patch still sends the sibling update.
    const waf = { Scope: 'REGIONAL', Description: audit ? 'before' : 'after' };
    new cdk.CfnResource(this, 'IpSet', {
      type: 'AWS::WAFv2::IPSet',
      properties: {
        ...waf,
        Addresses: ['2001:db8::/64'],
        IPAddressVersion: audit ? 'IPV6' : undefined,
      },
    });
    new cdk.CfnResource(this, 'Rules', {
      type: 'AWS::WAFv2::RuleGroup',
      properties: {
        ...waf,
        Capacity: audit ? 17 : undefined,
        VisibilityConfig: {
          CloudWatchMetricsEnabled: false,
          MetricName: 'AuditEight',
          SampledRequestsEnabled: false,
        },
      },
    });
    // Both objects contain service-owned endpoints. Removing DASH also
    // restores the two writable settings to their service defaults.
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
    // dimension. CloudFormation keeps the description and sort.
    const breakSegment = audit && process.env.KRM_ROLLBACK_SEGMENT === 'true';
    const segmentAudit = audit && !breakSegment;
    const mixed = segmentAudit && process.env.KRM_MIXED_SEGMENT === 'true';
    const segmentTags = segmentAudit
      ? [{ Key: 'Probe8242', Value: mixed ? 'mixed' : 'old' }, { Key: 'Drop8242', Value: 'gone' }]
      : [{ Key: 'Probe8242', Value: 'updated' }, { Key: 'Add8242', Value: 'new' }];
    const segment = new cdk.CfnResource(this, 'Segment', {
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
        Description: mixed ? 'changed' : segmentAudit ? 'audit-seven' : undefined,
        SegmentSort: segmentAudit
          ? { Attributes: [{ Name: 'AccountNumber', Type: 'PROFILE', DataType: 'STRING', Order: mixed ? 'ASC' : 'DESC' }] }
          : undefined,
        Tags: process.env.KRM_DROP_SEGMENT_TAGS === 'true' ? undefined : segmentTags,
      },
    });
    if (breakSegment) {
      new cdk.CfnResource(this, 'BadSegmentQueue', {
        type: 'AWS::SQS::Queue', properties: { MessageRetentionPeriod: 1 },
      }).addDependency(segment);
    }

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
