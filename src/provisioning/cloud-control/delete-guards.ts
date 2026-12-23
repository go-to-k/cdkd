import { DATA_LAKE_SETTINGS_TYPE } from '../providers/lakeformation-data-lake-settings/settings-merge.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { isTerminationProtectionPropagationError } from '../ec2-termination-protection.js';
import type { EC2Client } from '@aws-sdk/client-ec2';
import { isAmbiguousCcHandlerErrorCode } from '../../deployment/retryable-errors.js';
import { isWaitAbandonedError } from '../wait-abandoned.js';
import { CloudControlOperationFailedError } from './shared.js';
import { DELETE_IDENTITY_ATTRIBUTES } from '../../deployment/recorded-identity-attributes.js';
import { recordedIdentityId } from '../recorded-identity.js';
import { ccSdkHandOffAccepts } from '../final-snapshot.js';
import type { DeleteContext } from '../region-check.js';

/**
 * A state record can name a same-id resource in another region, and sticky cc-api routing sends it
 * here: confirm first.
 */
export const CC_DELETE_IDENTITY_CHECKED_TYPES: ReadonlySet<string> = new Set(['AWS::S3::Bucket']);

export function requiresCcDeleteIdentityCheck(resourceType: string): boolean {
  return CC_DELETE_IDENTITY_CHECKED_TYPES.has(resourceType);
}

/** Persisted in deployment events (user contract): do not rename. */
export const CC_DELETE_REGION_IDENTITY_GUARD = 'cc-delete-region-identity';

/** GetBucketLocation returns empty/null for us-east-1 and `EU` for eu-west-1. */
export function bucketLocationToRegion(constraint: string | null | undefined): string {
  const value = canonicalizeRegion((constraint ?? '').trim());
  if (value === '') return 'us-east-1';
  if (value === 'eu') return 'eu-west-1';
  return value;
}

/**
 * Match the error code only: a bare 404 from a proxy or S3-compatible endpoint does not mean the
 * bucket is absent.
 */
export function isNoSuchBucketError(error: unknown): boolean {
  return (error as { name?: string } | undefined)?.name === 'NoSuchBucket';
}

const CC_MODEL_OMITS_IDENTITY: ReadonlySet<string> = new Set([
  'AWS::DynamoDB::Table',
  'AWS::IAM::User',
  'AWS::IAM::Group',
  'AWS::IAM::InstanceProfile',
  'AWS::Logs::LogGroup',
  'AWS::StepFunctions::StateMachine',
  'AWS::ECR::Repository',
  'AWS::Scheduler::Schedule',
  // Its Cloud Control identifier is this ARN, so the delete is already exact.
  'AWS::S3Tables::Table',
]);

export const CC_DELETE_RECORDED_IDENTITY_ATTRIBUTES: ReadonlyMap<string, string> = new Map(
  Object.entries(DELETE_IDENTITY_ATTRIBUTES).filter(
    ([resourceType]) => !CC_MODEL_OMITS_IDENTITY.has(resourceType)
  )
);

export function recordedCcDeleteIdentity(
  resourceType: string,
  context: DeleteContext | undefined
): { key: string; value: string } | undefined {
  if (!CC_DELETE_RECORDED_IDENTITY_ATTRIBUTES.has(resourceType)) return undefined;
  return recordedIdentityId(resourceType, context);
}

/**
 * A `--remove-protection` delete of these can go to an SDK provider that compares the id itself.
 * Refusing first would drop its warning that a retried delete left the protection off, so the
 * Cloud Control compare runs only after the last hand-off.
 */
const REMOVE_PROTECTION_DELEGATE_COMPARES_IDENTITY: ReadonlySet<string> = new Set([
  'AWS::DocDB::DBCluster',
  'AWS::DynamoDB::GlobalTable',
  'AWS::Neptune::DBCluster',
  'AWS::RDS::DBCluster',
  'AWS::RDS::DBInstance',
]);

export function removeProtectionDelegateComparesIdentity(
  resourceType: string,
  context: DeleteContext | undefined
): boolean {
  return (
    context?.removeProtection === true &&
    REMOVE_PROTECTION_DELEGATE_COMPARES_IDENTITY.has(resourceType)
  );
}

export const SDK_DELETE_FAMILIES: ReadonlyMap<string, 'rds' | 'neptune'> = new Map([
  ['AWS::RDS::DBCluster', 'rds'],
  ['AWS::RDS::DBInstance', 'rds'],
  ['AWS::Neptune::DBCluster', 'neptune'],
]);

/**
 * Their CC handler takes no final snapshot and DeleteResource can't: use the SDK provider only
 * when a snapshot id is set.
 */
export const SNAPSHOT_SDK_DELETE_FAMILIES: ReadonlyMap<string, 'elasticache' | 'docdb'> = new Map<
  string,
  'elasticache' | 'docdb'
>([
  ['AWS::ElastiCache::CacheCluster', 'elasticache'],
  ['AWS::DocDB::DBCluster', 'docdb'],
]);

export const REMOVE_PROTECTION_SDK_DELETE_FAMILIES: ReadonlyMap<
  string,
  RemoveProtectionSdkDeleteFamily
> = new Map<string, RemoveProtectionSdkDeleteFamily>([
  ['AWS::DocDB::DBCluster', 'docdb'],
  ['AWS::Neptune::DBInstance', 'neptune'],
  ['AWS::Cognito::UserPool', 'cognito'],
  ['AWS::ElasticLoadBalancingV2::LoadBalancer', 'elbv2'],
  ['AWS::DynamoDB::Table', 'dynamodb-table'],
  ['AWS::DynamoDB::GlobalTable', 'dynamodb-globaltable'],
  ['AWS::Logs::LogGroup', 'logs-loggroup'],
]);

type RemoveProtectionSdkDeleteFamily =
  | 'docdb'
  | 'neptune'
  | 'cognito'
  | 'elbv2'
  | 'dynamodb-table'
  | 'dynamodb-globaltable'
  | 'logs-loggroup';

export type SdkDeleteFamily = 'rds' | 'elasticache' | RemoveProtectionSdkDeleteFamily;

/**
 * Every SDK hand-off in delete must be listed here; the destroy runner derives deadline floors
 * from it.
 */
export const CC_DELETE_HAND_OFFS = {
  asg: {
    types: new Set(['AWS::AutoScaling::AutoScalingGroup']),
    when: (c: DeleteContext | undefined) => c?.removeProtection === true,
  },
  emr: {
    types: new Set(['AWS::EMR::Cluster']),
    when: (c: DeleteContext | undefined) => c?.removeProtection === true,
  },
  // DeleteResource empties the settings that every stack of the Region shares; the delete branch
  // keeps MutationType REPLACE on Cloud Control.
  'shared-data-lake-settings': {
    types: new Set([DATA_LAKE_SETTINGS_TYPE]),
    when: () => true,
  },
  'final-snapshot': {
    types: new Set(SNAPSHOT_SDK_DELETE_FAMILIES.keys()),
    when: (c: DeleteContext | undefined) => c?.finalSnapshotIdentifier !== undefined,
  },
  'no-snapshot': {
    types: new Set(SDK_DELETE_FAMILIES.keys()),
    when: (c: DeleteContext | undefined) =>
      c?.deletionPolicy === 'Delete' ||
      c?.skipFinalSnapshot === true ||
      c?.finalSnapshotIdentifier !== undefined,
  },
  'mrsc-global-table': {
    types: new Set(['AWS::DynamoDB::GlobalTable']),
    when: (c: DeleteContext | undefined) => c?.deletionPolicy !== 'Retain',
  },
  'iam-user': {
    types: new Set(['AWS::IAM::User']),
    // Unconditional: the Cloud Control handler would strip every access key the user has.
    when: () => true,
  },
  'remove-protection': {
    types: new Set(REMOVE_PROTECTION_SDK_DELETE_FAMILIES.keys()),
    when: (c: DeleteContext | undefined) => c?.removeProtection === true,
  },
} as const satisfies Record<
  string,
  { types: ReadonlySet<string>; when: (c: DeleteContext | undefined) => boolean }
>;

export type CcDeleteHandOff = keyof typeof CC_DELETE_HAND_OFFS;

export function ccDeleteHandsOff(
  branch: CcDeleteHandOff,
  resourceType: string,
  context: DeleteContext | undefined
): boolean {
  const entry = CC_DELETE_HAND_OFFS[branch];
  return entry.types.has(resourceType) && entry.when(context);
}

export function ccDeleteMayHandOff(
  resourceType: string,
  context: DeleteContext | undefined
): boolean {
  return (Object.keys(CC_DELETE_HAND_OFFS) as CcDeleteHandOff[]).some((branch) =>
    ccDeleteHandsOff(branch, resourceType, context)
  );
}

export function sdkDeleteFamilyOf(resourceType: string): SdkDeleteFamily | undefined {
  return (
    SDK_DELETE_FAMILIES.get(resourceType) ??
    SNAPSHOT_SDK_DELETE_FAMILIES.get(resourceType) ??
    REMOVE_PROTECTION_SDK_DELETE_FAMILIES.get(resourceType)
  );
}

/**
 * Cloud Control deletes of these RDS / Neptune types take a final snapshot even under a Delete
 * policy, so they go to the SDK provider.
 */
export function deletesThroughSdkProvider(
  resourceType: string,
  properties: Record<string, unknown> | undefined
): boolean {
  return SDK_DELETE_FAMILIES.has(resourceType) && ccSdkHandOffAccepts(resourceType, properties);
}

export interface ProtectedEc2Instance {
  readonly client: EC2Client;
  readonly observedOn: boolean;
}

/** A conflict counts as possibly deleting only if an earlier attempt may have been. */
export function ccDeleteMayHaveActed(
  error: unknown,
  isProtectedEc2Instance: boolean,
  priorMayBeDeleting: boolean
): boolean {
  if (isWaitAbandonedError(error)) return true;
  if (priorMayBeDeleting && isCcConflict(error)) return true;
  if (!(error instanceof CloudControlOperationFailedError) || error.ccOperation !== 'DELETE') {
    return false;
  }
  if (!isAmbiguousCcHandlerErrorCode(error.ccErrorCode)) return false;
  return !(isProtectedEc2Instance && isTerminationProtectionPropagationError(error.message));
}

export function isCcConflict(error: unknown): boolean {
  if (error instanceof CloudControlOperationFailedError) {
    return error.ccErrorCode === 'ResourceConflict';
  }
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'ResourceConflictException'
  );
}
