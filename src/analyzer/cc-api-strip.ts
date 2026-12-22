/**
 * Rebuild into a null-prototype record and return non-plain objects as is: a `{}` literal drops an
 * own `__proto__` key.
 */

import { hasPlainPrototype, nullPrototypeRecord } from '../utils/own-keys.js';

const ALWAYS_STRIPPED_FIELDS = new Set<string>([
  'CreationDate',
  'CreationTime',
  'CreatedTime',
  'CreatedDate',
  'CreatedAt',
  'LastModifiedDate',
  'LastModifiedTime',
  'LastModified',
  'LastUpdatedTime',
  'LastUpdatedDate',
  'UpdatedAt',

  'OwnerId',
  'OwnerAccountId',
  'CreatedBy',
  'OwnerArn',

  'RevisionId',
  'LastUpdateStatus',
  'LastUpdateStatusReason',
  'LastUpdateStatusReasonCode',

  'StackId',
  'PhysicalResourceId',
  'LogicalResourceId',

  // Do not add State/Status, Arn, VersionId, AccountId, StackName, StartTime and the like: some
  // CFn types take them as settable inputs.
]);

export function stripCcApiAwsManagedFields(
  resourceType: string,
  awsProps: Record<string, unknown>
): Record<string, unknown> {
  void resourceType;
  return stripWalk(awsProps) as Record<string, unknown>;
}

/**
 * Keys under these maps are the user's own (a tag named `CreatedBy`), so nothing at or below them
 * is stripped.
 */
const FREE_FORM_MAP_PARENTS: ReadonlySet<string> = new Set([
  'Variables',
  'Parameters',
  'DefaultArguments',
  'DockerLabels',
  'Labels',
  'Tags',
  'UserPoolTags',
  'BackupPlanTags',
  'BackupVaultTags',
  'RecoveryPointTags',
  'TieringConfigurationTags',
  'TestAliasTags',
]);

function stripWalk(value: unknown, freeForm = false): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((element) => stripWalk(element, freeForm));
  }
  if (typeof value === 'object') {
    if (!hasPlainPrototype(value)) return value;
    const out = nullPrototypeRecord();
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (!freeForm && ALWAYS_STRIPPED_FIELDS.has(key)) continue;
      out[key] = stripWalk(child, freeForm || FREE_FORM_MAP_PARENTS.has(key));
    }
    return out;
  }
  return value;
}

export const STRIPPED_FIELDS_FOR_TEST: ReadonlySet<string> = ALWAYS_STRIPPED_FIELDS;
