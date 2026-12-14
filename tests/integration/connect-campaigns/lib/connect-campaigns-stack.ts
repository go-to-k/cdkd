import * as cdk from 'aws-cdk-lib';
import { CfnContactFlow, CfnContactFlowVersion, CfnInstance } from 'aws-cdk-lib/aws-connect';
import { CfnDomain } from 'aws-cdk-lib/aws-customerprofiles';
import { CfnCampaign } from 'aws-cdk-lib/aws-connectcampaignsv2';
import { CfnRole } from 'aws-cdk-lib/aws-iam';
import { CfnFunction } from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';

/**
 * #8313: use a literal instance ID on the children. Only the implicit
 * delete edge can order these before offboarding the instance.
 * covers: AWS::ConnectCampaignsV2::InstanceOnboarding
 * covers: AWS::ConnectCampaignsV2::InstanceIntegration
 * covers: AWS::ConnectCampaignsV2::Campaign
 */
export class ConnectCampaignsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const instance = new CfnInstance(this, 'Instance', {
      identityManagementType: 'CONNECT_MANAGED',
      instanceAlias: process.env.CDKD_TEST_ALIAS ?? 'cdkd-8313-synth',
      attributes: { inboundCalls: false, outboundCalls: true },
    });
    const role = new CfnRole(this, 'Role', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' }],
      },
    });
    const fn = new CfnFunction(this, 'Target', {
      runtime: 'nodejs22.x',
      handler: 'index.handler',
      role: role.attrArn,
      code: { zipFile: 'exports.handler = async () => ({});' },
    });
    new cdk.CfnOutput(this, 'InstanceId', { value: instance.attrId });
    new cdk.CfnOutput(this, 'FunctionArn', { value: fn.attrArn });
    if (process.env.CDKD_TEST_REMOVAL === 'true') return;

    new cdk.CfnResource(this, 'Onboarding', {
      type: 'AWS::ConnectCampaignsV2::InstanceOnboarding',
      properties: { ConnectInstanceId: instance.attrId, EncryptionConfig: { Enabled: false } },
    });
    const instanceId = process.env.CDKD_TEST_INSTANCE_ID;
    if (!instanceId) return;

    new cdk.CfnResource(this, 'Integration', {
      type: 'AWS::ConnectCampaignsV2::InstanceIntegration',
      properties: { ConnectInstanceId: instanceId, IntegrationArn: fn.attrArn, IntegrationType: 'LAMBDA' },
    });
    // A journey with an empty source and only a terminal action needs no
    // phone number or messaging channel. Never start it or supply any data.
    const domain = new CfnDomain(this, 'Source', {
      domainName: 'cdkd-' + instanceId,
      defaultExpirationDays: 1,
    });
    const flow = new CfnContactFlow(this, 'EndOnly', {
      instanceArn: instance.attrArn,
      name: 'cdkd-end-only',
      type: 'CAMPAIGN',
      content: JSON.stringify({
        Version: '2019-10-30',
        StartAction: 'EndFlow',
        Actions: [{ Identifier: 'EndFlow', Type: 'EndFlowExecution', Parameters: {}, Transitions: {} }],
      }),
    });
    const version = new CfnContactFlowVersion(this, 'FlowVersion', {
      contactFlowId: flow.attrContactFlowArn,
    });
    new CfnCampaign(this, 'Campaign', {
      connectInstanceId: instanceId,
      name: 'cdkd-offboard-' + instanceId,
      type: 'JOURNEY',
      connectCampaignFlowArn: version.attrContactFlowVersionArn,
      source: {
        eventTrigger: {
          customerProfilesDomainArn: this.formatArn({ service: 'profile', resource: 'domains', resourceName: domain.ref }),
        },
      },
    });
  }
}
