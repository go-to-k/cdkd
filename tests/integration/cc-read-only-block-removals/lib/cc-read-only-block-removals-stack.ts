import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#8797: a Cloud Control `remove` of a top-level block whose
 * schema holds a read-only member drags that member, and Cloud Control
 * refuses the patch. Each removal follows its measured verdict:
 *
 * - RESET: a Lightsail instance's `Hardware` is written as `{Disks: []}` plus
 *   the live `CpuCount` / `RamSizeInGb`; the extra disk is detached and the
 *   open ports stay, as under CloudFormation.
 * - KEPT: a Customer Profiles domain's `RuleBasedMatching` sends no op; the
 *   deploy succeeds and matching stays enabled, as under CloudFormation.
 * - UNMEASURED with proof: an AgentCore harness's `Memory` whose managed
 *   memory ARN (read-only) the record holds is refused at plan, before any
 *   AWS call.
 * - ROLLBACK (go-to-k/cdkd#8811): a second harness gains `Memory` beside a
 *   queue that fails to create; the rollback's revert to the record without
 *   `Memory` keeps the block (Cloud Control refuses its removal) instead of
 *   failing, and the next deploy without it is refused at plan.
 *
 * Raw `CfnResource`s, so the properties do not depend on the pinned
 * aws-cdk-lib's L1 models.
 *
 * covers: AWS::Lightsail::Instance
 * covers: AWS::Lightsail::Disk
 * covers: AWS::CustomerProfiles::Domain
 * covers: AWS::BedrockAgentCore::Harness
 * covers: AWS::SQS::Queue
 *
 * Environment (verify.sh sets each phase inline):
 *   RORB_PHASE  1: every block declared. 2: Hardware and RuleBasedMatching
 *               removed. 3: phase 2 plus the harness Memory removed.
 *               4: phase 2 plus the rollback harness Memory and a queue that
 *               fails to create. 5: phase 2 again.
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

    new cdk.CfnResource(this, 'Domain', {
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

    const role = new iam.Role(this, 'HarnessRole', {
      // A literal name, so verify.sh sweeps and probes exactly this role.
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
        Memory: phase === '3' ? undefined : { ManagedMemoryConfiguration: { EventExpiryDuration: 30 } },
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
      // Below SQS's 60 s minimum: the create fails after the harness update.
      const failing = new cdk.CfnResource(this, 'FailingQueue', {
        type: 'AWS::SQS::Queue',
        properties: { MessageRetentionPeriod: 10 },
      });
      failing.addDependency(rollbackHarness);
    }
  }
}
