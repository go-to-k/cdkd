import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as smsvoice from 'aws-cdk-lib/aws-smsvoice';
import * as bedrock from 'aws-cdk-lib/aws-bedrock';
import * as wisdom from 'aws-cdk-lib/aws-wisdom';
import type { Construct } from 'constructs';

/**
 * Three Cloud Control removals cdkd refuses at plan only while a sibling
 * keeps the refusal in force (go-to-k/cdkd#8040 batch 13). `CDKD_TEST_REMOVAL=true`
 * takes the shape a sibling lifts, which the deploy must send. The RCS
 * agent's inbound media is added by an update (`CDKD_TEST_UPDATE=true`), as
 * #8040 measured it: on the create the fresh role cannot write to the bucket
 * yet (`RESOURCE_NOT_ACCESSIBLE`).
 *
 * - RcsAgent: TwoWayMediaS3BucketName, TwoWayMediaS3KeyPrefix and
 *   TwoWayMediaS3Role removed together (each alone is refused).
 * - Bedrock Flow: Definition removed while DefinitionString is declared.
 * - Q in Connect AI guardrail: WordPolicyConfig removed while
 *   TopicPolicyConfig stays (removing the last policy is refused).
 *
 * covers: AWS::SMSVOICE::RcsAgent
 * covers: AWS::SMSVOICE::OptOutList
 * covers: AWS::Bedrock::Flow
 * covers: AWS::Wisdom::Assistant
 * covers: AWS::Wisdom::AIGuardrail
 */
export class CcRemovalLiftedRefusalsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const suffix = process.env.CLR_SUFFIX ?? 'local';
    const removal = process.env.CDKD_TEST_REMOVAL === 'true';
    const media = process.env.CDKD_TEST_UPDATE === 'true' && !removal;

    // --- RcsAgent: the inbound media triple -------------------------------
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
    // The agent writes a setup notification into the bucket, so it is not
    // empty at destroy: cdkd empties a bucket carrying CDK's auto-delete tag.
    const mediaBucket = new s3.CfnBucket(this, 'MediaBucket', {
      bucketName: `cdkd-clr-media-${suffix}`,
      tags: [
        { key: 'aws-cdk:auto-delete-objects', value: 'true' },
        // verify.sh's trap deletes the bucket only under this run's tag.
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

    // --- Bedrock Flow: Definition -> DefinitionString ---------------------
    const flowRole = new iam.Role(this, 'FlowRole', {
      roleName: `cdkd-clr-flow-${suffix}`,
      assumedBy: new iam.ServicePrincipal('bedrock.amazonaws.com'),
      inlinePolicies: {
        p: new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({ actions: ['bedrock:GetFlow'], resources: ['*'] })],
        }),
      },
    });
    // The output node's name tells the two definitions apart in GetFlow.
    // CloudFormation's spelling (PascalCase): DefinitionString holds "a
    // Definition with the same schema as the Definition property". Both
    // phases send this one shape, so only the carrying key differs.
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

    // --- Q in Connect AI guardrail: one of two policies removed -----------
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
  }
}
