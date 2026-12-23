import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/**
 * covers: AWS::Lightsail::Instance
 * covers: AWS::Lightsail::Disk
 * covers: AWS::CustomerProfiles::Domain
 * covers: AWS::CustomerProfiles::ObjectType
 * covers: AWS::BedrockAgentCore::Harness
 * covers: AWS::SQS::Queue
 */
export class CcReadOnlyBlockRemovalsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = process.env.RORB_PHASE ?? '1';
    const prefix = 'cdkd-rorb';

    const disk = new cdk.CfnResource(this, 'ExtraDisk', {
      type: 'AWS::Lightsail::Disk',
      properties: { DiskName: `${prefix}-disk`, SizeInGb: 8, AvailabilityZone: `${this.region}a` },
    });
    const instance = new cdk.CfnResource(this, 'Instance', {
      type: 'AWS::Lightsail::Instance',
      properties: {
        InstanceName: `${prefix}-instance`,
        BlueprintId: 'amazon_linux_2023',
        BundleId: 'nano_3_0',
        AvailabilityZone: `${this.region}a`,
        Hardware:
          phase === '1'
            ? {
                Disks: [
                  { DiskName: `${prefix}-disk`, SizeInGb: 8, Path: '/dev/xvdf', IsSystemDisk: false },
                ],
              }
            : undefined,
        Networking: {
          Ports: [
            { FromPort: 22, ToPort: 22, Protocol: 'tcp' },
            { FromPort: 443, ToPort: 443, Protocol: 'tcp' },
          ],
        },
      },
    });
    instance.addDependency(disk);

    const domain = new cdk.CfnResource(this, 'Domain', {
      type: 'AWS::CustomerProfiles::Domain',
      properties: {
        DomainName: 'cdkd_rorb_domain',
        DefaultExpirationDays: 100,
        RuleBasedMatching:
          phase === '1'
            ? {
                Enabled: true,
                MatchingRules: [{ Rule: ['EmailAddress'] }],
                MaxAllowedRuleLevelForMatching: 1,
                MaxAllowedRuleLevelForMerging: 1,
                ConflictResolution: { ConflictResolvingModel: 'RECENCY' },
              }
            : undefined,
      },
    });

    // The service owns `_order`: its delete answers not found and leaves it until the domain goes.
    new cdk.CfnResource(this, 'BuiltInObjectType', {
      type: 'AWS::CustomerProfiles::ObjectType',
      properties: {
        DomainName: domain.ref,
        ObjectTypeName: '_order',
        TemplateId: '_order',
        Description: 'cdkd integ',
      },
    });

    const role = new iam.Role(this, 'HarnessRole', {
      // verify.sh sweeps and probes the role by this literal name.
      roleName: `${prefix}-harness-role`,
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com'),
      inlinePolicies: {
        harness: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream', 'logs:*'],
              resources: ['*'],
            }),
          ],
        }),
      },
    });
    role.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    new cdk.CfnResource(this, 'Harness', {
      type: 'AWS::BedrockAgentCore::Harness',
      properties: {
        HarnessName: 'cdkd_rorb_harness',
        ExecutionRoleArn: role.roleArn,
        Model: { BedrockModelConfig: { ModelId: 'amazon.nova-lite-v1:0' } },
        Memory:
          phase === '1' || phase === '2'
            ? { ManagedMemoryConfiguration: { EventExpiryDuration: 30 } }
            : undefined,
      },
    });

    const rollbackHarness = new cdk.CfnResource(this, 'RollbackHarness', {
      type: 'AWS::BedrockAgentCore::Harness',
      properties: {
        HarnessName: 'cdkd_rorb_rb_harness',
        ExecutionRoleArn: role.roleArn,
        Model: { BedrockModelConfig: { ModelId: 'amazon.nova-lite-v1:0' } },
        Memory: phase === '4' ? { ManagedMemoryConfiguration: { EventExpiryDuration: 30 } } : undefined,
      },
    });
    if (phase === '4') {
      // Deliberately below SQS's 60 s minimum, so the create fails after the harness update.
      const failing = new cdk.CfnResource(this, 'FailingQueue', {
        type: 'AWS::SQS::Queue',
        properties: { MessageRetentionPeriod: 10 },
      });
      failing.addDependency(rollbackHarness);
    }
  }
}
