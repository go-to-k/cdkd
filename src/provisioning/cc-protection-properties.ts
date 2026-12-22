/**
 * Add only entries verified on AWS: exact schema name, not createOnly, flippable in place.
 * Write-only properties do not work.
 */
import type { ProtectionGuardSite } from './providers/deletion-protection-compensation.js';
import { pasteableAwsCommand, type PasteableAwsCommand } from './replacement-protection-advice.js';
import { isWaitAbandonedError } from './wait-abandoned.js';

export interface CcProtectionEntry {
  property: string;
  /** Sent as a JSON-patch `add`, which also replaces, so the flip is idempotent. */
  offValue: unknown;
  /**
   * Flip is recorded only if the live value equals this; a new entry also needs a restore spelling
   * in ccProtectionSite.
   */
  onValue: unknown;
}

const CC_PROTECTION_PROPERTIES: Record<string, CcProtectionEntry> = {
  'AWS::DSQL::Cluster': {
    property: 'DeletionProtectionEnabled',
    offValue: false,
    onValue: true,
  },
  'AWS::NeptuneGraph::Graph': { property: 'DeletionProtection', offValue: false, onValue: true },
  'AWS::SMSVOICE::ProtectConfiguration': {
    property: 'DeletionProtectionEnabled',
    offValue: false,
    onValue: true,
  },
  'AWS::VerifiedPermissions::PolicyStore': {
    property: 'DeletionProtection',
    offValue: { Mode: 'DISABLED' },
    onValue: { Mode: 'ENABLED' },
  },
  'AWS::EKS::Cluster': { property: 'DeletionProtection', offValue: false, onValue: true },
  'AWS::RDS::GlobalCluster': { property: 'DeletionProtection', offValue: false, onValue: true },
  'AWS::DocDB::GlobalCluster': { property: 'DeletionProtection', offValue: false, onValue: true },
};

export function ccProtectionProperty(resourceType: string): CcProtectionEntry | undefined {
  return CC_PROTECTION_PROPERTIES[resourceType];
}

export function ccProtectionRegistryTypes(): string[] {
  return Object.keys(CC_PROTECTION_PROPERTIES);
}

/**
 * Spelled as literals because the pasteable-command gate refuses a JSON value; unknown shapes
 * withhold the command.
 */
function restorePatchArg(
  aws: ReturnType<typeof pasteableAwsCommand>,
  entry: CcProtectionEntry
): PasteableAwsCommand {
  const on = JSON.stringify(entry.onValue);
  if (entry.property === 'DeletionProtection' && on === 'true') {
    return aws` --patch-document '[{"op":"add","path":"/DeletionProtection","value":true}]'`;
  }
  if (entry.property === 'DeletionProtectionEnabled' && on === 'true') {
    return aws` --patch-document '[{"op":"add","path":"/DeletionProtectionEnabled","value":true}]'`;
  }
  if (entry.property === 'DeletionProtection' && on === '{"Mode":"ENABLED"}') {
    return aws` --patch-document '[{"op":"add","path":"/DeletionProtection","value":{"Mode":"ENABLED"}}]'`;
  }
  return aws`${''}`;
}

export function ccProtectionSite(
  resourceType: string,
  physicalId: string,
  entry: CcProtectionEntry,
  region: string | undefined
): ProtectionGuardSite {
  return {
    subject: resourceType,
    guardName: entry.property,
    noun: 'resource',
    isNotFound: (error) => {
      if (typeof error !== 'object' || error === null) return false;
      const e = error as { name?: unknown; ccErrorCode?: unknown };
      // An abandoned re-enable wait is unknown state, never NotFound.
      return (
        !isWaitAbandonedError(error) &&
        (e.name === 'ResourceNotFoundException' || e.ccErrorCode === 'NotFound')
      );
    },
    notFoundMeaning:
      'Cloud Control answered NotFound. That most commonly means the resource is gone, and it ' +
      'can also mean it is not in this region or account.',
    commands: () => {
      const aws = pasteableAwsCommand();
      const regionArg = region ? aws` --region ${region}` : aws``;
      const restore = aws`aws cloudcontrol update-resource --type-name ${resourceType} --identifier ${physicalId}${regionArg}${restorePatchArg(aws, entry)}`;
      return {
        check:
          aws`aws cloudcontrol get-resource --type-name ${resourceType} --identifier ${physicalId}${regionArg}`.render(),
        restoreAfterNotFound: restore.render(),
        restoreLive: restore.render(),
      };
    },
  };
}
