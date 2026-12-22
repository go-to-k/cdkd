import { AmbiguousCreateLatch, RecentIdSet } from '../ambiguous-create.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { refuseMalformedDesiredTags, type CfnTagEntry } from '../../tag-list.js';

/**
 * CreateKey has no idempotency token. Module-scoped because one process can build several
 * providers.
 */
export const createKeyLatch = new AmbiguousCreateLatch('CreateKey');
export const keysCreatedByThisProcess = new RecentIdSet();
export const pendingKeys = new Map<
  string,
  { keyId: string; keyArn: string; inputDigest: string; heldAtMs: number }
>();

export const supersededAttempts = new Map<string, number>();

/** PendingImport is the normal state of an EXTERNAL-origin key before material import. */
export const RESUMABLE_KEY_STATES: ReadonlySet<string> = new Set([
  'Enabled',
  'Disabled',
  'PendingImport',
]);

export const PENDING_DELETION_KEY_STATES: ReadonlySet<string> = new Set([
  'PendingDeletion',
  'PendingReplicaDeletion',
]);

export function isPendingDeletionKeyState(state: string | undefined): boolean {
  return state !== undefined && PENDING_DELETION_KEY_STATES.has(state);
}

export const MAX_ORPHAN_DESCRIBES = 200;

export const MAX_LIST_KEYS_PAGES = 20;

export const MAX_REPORTED_ORPHANS = 5;

export function resetKmsCreateRetryStateForTests(): void {
  createKeyLatch.resetForTests();
  keysCreatedByThisProcess.resetForTests();
  pendingKeys.clear();
  supersededAttempts.clear();
}

/** A String parameter's Ref arrives as a string: 'false' is false. */
export function templateBool(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value.toLowerCase() === 'true';
  return Boolean(value);
}

/** Must make no AWS call: it runs before a replacement deletes the old key. */
export function keyCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>
): { tags: CfnTagEntry[] } {
  const tags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  return { tags };
}

/** Must make no AWS call: it runs before a replacement deletes the old alias. */
export function aliasCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>
): { aliasName: string; targetKeyId: string } {
  const aliasName = properties['AliasName'] as string | undefined;
  if (!aliasName) {
    throw new ProvisioningError(
      `AliasName is required for KMS Alias ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const targetKeyId = properties['TargetKeyId'] as string | undefined;
  if (!targetKeyId) {
    throw new ProvisioningError(
      `TargetKeyId is required for KMS Alias ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  return { aliasName, targetKeyId };
}
