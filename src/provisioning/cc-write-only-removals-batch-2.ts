/**
 * Further Cloud Control omission measurements for #8310, merged into
 * CC_WRITE_ONLY_REMOVALS in cc-write-only-removals.ts.
 *
 * cfn-verdict: cc-write-only-removal-rows-2 (#8310)
 */
import type { CcWriteOnlyRemovalMeasurement } from './cc-write-only-removals.js';

const measurement = { measuredOn: '2026-12-15', evidence: '#8310' } as const;
const NO_OP = { ...measurement, verdict: 'no-op-cfn-parity' } as const;

function refuse(cause: string, nextStep: string): CcWriteOnlyRemovalMeasurement {
  return { ...measurement, verdict: 'refuse', cause, nextStep };
}

export const BATCH_2: [string, Readonly<Record<string, CcWriteOnlyRemovalMeasurement>>][] = [
  [
    'AWS::Batch::JobDefinition',
    {
      ResourceRetentionPolicy: refuse(
        'CloudFormation registered a new revision, while Cloud Control kept the active revision',
        'keep ResourceRetentionPolicy declared and specify SkipDeregisterOnUpdate explicitly'
      ),
    },
  ],
  [
    'AWS::KMS::Key',
    {
      RotationPeriodInDays: refuse(
        'CloudFormation reset the rotation period to 365 days, while Cloud Control kept the previous period',
        'set RotationPeriodInDays to the intended number of days'
      ),
      BypassPolicyLockoutSafetyCheck: refuse(
        'removing false left key rotation unchanged, but the key read cannot confirm the effect on later policy updates',
        'keep BypassPolicyLockoutSafetyCheck explicitly false to retain the safety check'
      ),
    },
  ],
  [
    'AWS::SNS::Subscription',
    {
      Region: NO_OP,
    },
  ],
  [
    'AWS::DynamoDB::GlobalTable',
    {
      GlobalSecondaryIndexes: refuse(
        'CloudFormation removed the indexes from both regions, while Cloud Control kept them',
        'keep GlobalSecondaryIndexes declared and remove only the entries you intend to delete'
      ),
      WriteProvisionedThroughputSettings: refuse(
        'CloudFormation requires write auto scaling for provisioned capacity, while Cloud Control can keep the old scaling targets and drop the setting from state',
        'keep WriteProvisionedThroughputSettings while provisioned. cdkd cannot use Cloud Control for a switch to on-demand billing that requires dropping this setting'
      ),
    },
  ],
  [
    'AWS::ServiceCatalog::CloudFormationProduct',
    {
      AcceptLanguage: NO_OP,
      ReplaceProvisioningArtifacts: NO_OP,
    },
  ],
  [
    'AWS::ServiceCatalog::LaunchNotificationConstraint',
    {
      AcceptLanguage: NO_OP,
    },
  ],
  [
    'AWS::ServiceCatalog::LaunchTemplateConstraint',
    {
      AcceptLanguage: NO_OP,
    },
  ],
  [
    'AWS::ServiceCatalog::ResourceUpdateConstraint',
    {
      AcceptLanguage: NO_OP,
    },
  ],
  [
    'AWS::ServiceCatalog::LaunchRoleConstraint',
    {
      AcceptLanguage: NO_OP,
    },
  ],
  [
    'AWS::ServiceCatalog::StackSetConstraint',
    {
      AcceptLanguage: NO_OP,
    },
  ],
];
