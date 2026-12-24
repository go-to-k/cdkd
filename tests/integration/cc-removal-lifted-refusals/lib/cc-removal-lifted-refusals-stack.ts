import * as cdk from 'aws-cdk-lib';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as iot from 'aws-cdk-lib/aws-iot';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as smsvoice from 'aws-cdk-lib/aws-smsvoice';
import * as eventschemas from 'aws-cdk-lib/aws-eventschemas';
import * as mediapackagev2 from 'aws-cdk-lib/aws-mediapackagev2';
import * as bedrock from 'aws-cdk-lib/aws-bedrock';
import * as wisdom from 'aws-cdk-lib/aws-wisdom';
import type { Construct } from 'constructs';

/**
 * Add RCS inbound media by update: on create the new role can't write yet
 * (RESOURCE_NOT_ACCESSIBLE).
 * covers: AWS::SMSVOICE::RcsAgent
 * covers: AWS::SMSVOICE::OptOutList
 * covers: AWS::Bedrock::Flow
 * covers: AWS::Wisdom::Assistant
 * covers: AWS::Wisdom::AIGuardrail
 * covers: AWS::EventSchemas::Registry
 * covers: AWS::EventSchemas::Schema
 * covers: AWS::MediaPackageV2::ChannelGroup
 * covers: AWS::MediaPackageV2::Channel
 * covers: AWS::MediaPackageV2::OriginEndpoint
 * covers: AWS::IoT::AccountAuditConfiguration
 * covers: AWS::IoT::ScheduledAudit
 * covers: AWS::Glue::Registry
 * covers: AWS::Glue::Schema
 */
export class CcRemovalLiftedRefusalsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const suffix = process.env.CLR_SUFFIX ?? 'local';
    const removal = process.env.CDKD_TEST_REMOVAL === 'true';
    const media = process.env.CDKD_TEST_UPDATE === 'true' && !removal;

    const smsRole = new iam.Role(this, 'SmsRole', {
      roleName: `cdkd-clr-sms-${suffix}`,
      assumedBy: new iam.ServicePrincipal('sms-voice.amazonaws.com'),
      inlinePolicies: {
        p: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({ actions: ['sns:Publish', 's3:PutObject'], resources: ['*'] }),
          ],
        }),
      },
    });
    // The agent writes into the bucket; the CDK auto-delete tag makes cdkd empty it at destroy.
    const mediaBucket = new s3.CfnBucket(this, 'MediaBucket', {
      bucketName: `cdkd-clr-media-${suffix}`,
      tags: [
        { key: 'aws-cdk:auto-delete-objects', value: 'true' },
        // verify.sh's trap deletes the bucket only when it carries this run's tag.
        { key: 'cdkd-integ-run', value: suffix },
      ],
    });
    mediaBucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const topic = new sns.CfnTopic(this, 'Topic', { topicName: `cdkd-clr-${suffix}` });
    const optOut = new smsvoice.CfnOptOutList(this, 'OptOut', {
      optOutListName: `cdkd-clr-${suffix}`,
    });
    new smsvoice.CfnRcsAgent(this, 'Rcs', {
      optOutListName: optOut.ref,
      twoWayEnabled: true,
      twoWayChannelArn: topic.ref,
      twoWayChannelRole: smsRole.roleArn,
      ...(!media
        ? {}
        : {
            twoWayMediaS3BucketName: mediaBucket.ref,
            twoWayMediaS3KeyPrefix: 'in/',
            twoWayMediaS3Role: smsRole.roleArn,
          }),
    });

    const flowRole = new iam.Role(this, 'FlowRole', {
      roleName: `cdkd-clr-flow-${suffix}`,
      assumedBy: new iam.ServicePrincipal('bedrock.amazonaws.com'),
      inlinePolicies: {
        p: new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({ actions: ['bedrock:GetFlow'], resources: ['*'] })],
        }),
      },
    });
    // DefinitionString takes CloudFormation's PascalCase spelling; keep one shape for both phases.
    const definition = (outputNode: string) => ({
      Nodes: [
        {
          Name: 'In',
          Type: 'Input',
          Configuration: { Input: {} },
          Outputs: [{ Name: 'document', Type: 'String' }],
        },
        {
          Name: outputNode,
          Type: 'Output',
          Configuration: { Output: {} },
          Inputs: [{ Name: 'document', Type: 'String', Expression: '$.data' }],
        },
      ],
      Connections: [
        {
          Name: 'c1',
          Type: 'Data',
          Source: 'In',
          Target: outputNode,
          Configuration: { Data: { SourceOutput: 'document', TargetInput: 'document' } },
        },
      ],
    });
    const flow = new bedrock.CfnFlow(this, 'Flow', {
      name: `cdkd-clr-flow-${suffix}`,
      executionRoleArn: flowRole.roleArn,
      ...(removal ? { definitionString: JSON.stringify(definition('OutString')) } : {}),
    });
    if (!removal) flow.addPropertyOverride('Definition', definition('OutDefinition'));

    const assistant = new wisdom.CfnAssistant(this, 'Assistant', {
      name: `cdkd-clr-${suffix}`,
      type: 'AGENT',
    });
    new wisdom.CfnAIGuardrail(this, 'Guardrail', {
      assistantId: assistant.attrAssistantId,
      name: `cdkd-clr-guard-${suffix}`,
      blockedInputMessaging: 'blocked',
      blockedOutputsMessaging: 'blocked',
      topicPolicyConfig: {
        topicsConfig: [{ name: 't1', definition: 'cdkd integ topic', type: 'DENY' }],
      },
      ...(removal
        ? {}
        : {
            wordPolicyConfig: {
              wordsConfig: [{ text: 'cdkdbadword' }],
              managedWordListsConfig: [{ type: 'PROFANITY' }],
            },
          }),
    });

    const registry = new eventschemas.CfnRegistry(this, 'Registry', {
      registryName: `cdkd-clr-${suffix}`,
    });
    // The Description removal is refused alone; the Content change lifts it, and AWS keeps the text.
    const schema = new eventschemas.CfnSchema(this, 'Schema', {
      registryName: `cdkd-clr-${suffix}`,
      schemaName: `cdkd-clr-${suffix}`,
      type: 'OpenApi3',
      content: JSON.stringify({
        openapi: '3.0.0',
        info: { version: removal ? '2.0.0' : media ? '1.1.0' : '1.0.0', title: 'Event' },
        paths: {},
        components: {
          schemas: { Event: { type: 'object', properties: { id: { type: 'string' } } } },
        },
      }),
      ...(removal ? {} : { description: media ? 'cdkd integ schema new' : 'cdkd integ schema' }),
    });
    schema.addDependency(registry);

    const channelGroup = new mediapackagev2.CfnChannelGroup(this, 'ChannelGroup', {
      channelGroupName: `cdkd-clr-${suffix}`,
    });
    const channel = new mediapackagev2.CfnChannel(this, 'Channel', {
      channelGroupName: `cdkd-clr-${suffix}`,
      channelName: `cdkd-clr-${suffix}`,
    });
    channel.addDependency(channelGroup);
    // The DashManifests removal is refused as the last manifest; HlsManifests lifts it.
    const endpoint = new mediapackagev2.CfnOriginEndpoint(this, 'Endpoint', {
      channelGroupName: `cdkd-clr-${suffix}`,
      channelName: `cdkd-clr-${suffix}`,
      originEndpointName: `cdkd-clr-${suffix}`,
      containerType: 'CMAF',
      hlsManifests: [{ manifestName: 'hls' }],
      ...(removal ? {} : { dashManifests: [{ manifestName: 'dash' }] }),
    });
    endpoint.addDependency(channel);

    // One audit configuration per account and Region; verify.sh refuses to run beside another one.
    const auditRole = new iam.Role(this, 'AuditRole', {
      roleName: `cdkd-clr-audit-${suffix}`,
      assumedBy: new iam.ServicePrincipal('iot.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSIoTDeviceDefenderAudit'),
      ],
    });
    const auditConfig = new iot.CfnAccountAuditConfiguration(this, 'AuditConfig', {
      accountId: this.account,
      roleArn: auditRole.roleArn,
      auditCheckConfigurations: { loggingDisabledCheck: { enabled: true } },
    });
    // The DayOfWeek removal is refused while Frequency stays; a new Frequency lifts it.
    const audit = new iot.CfnScheduledAudit(this, 'Audit', {
      scheduledAuditName: `cdkd-clr-${suffix}`,
      targetCheckNames: ['LOGGING_DISABLED_CHECK'],
      ...(removal ? { frequency: 'DAILY' } : { frequency: 'WEEKLY', dayOfWeek: 'THU' }),
    });
    audit.addDependency(auditConfig);

    // Glue refuses the Description removal alone; the Compatibility change lifts it, and AWS keeps the text.
    const glueRegistry = new glue.CfnRegistry(this, 'GlueRegistry', { name: `cdkd-clr-${suffix}` });
    const glueAlone = process.env.CLR_GLUE_ALONE === 'true';
    const glueSchema = new glue.CfnSchema(this, 'GlueSchema', {
      name: `cdkd-clr-${suffix}`,
      registry: { name: `cdkd-clr-${suffix}` },
      dataFormat: 'AVRO',
      // Glue refuses a Compatibility change without it.
      checkpointVersion: { isLatest: true },
      compatibility: removal ? 'FULL' : 'BACKWARD',
      schemaDefinition: JSON.stringify({
        type: 'record',
        name: 'Event',
        fields: [{ name: 'id', type: 'string' }],
      }),
      ...(removal || glueAlone ? {} : { description: 'cdkd integ glue schema' }),
    });
    glueSchema.addDependency(glueRegistry);
  }
}
