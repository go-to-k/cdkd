import {
  DeleteRepositoryCommand,
  RepositoryDoesNotExistException,
  type RepositoryMetadata,
} from '@aws-sdk/client-codecommit';
import type { CodeCommitRepositoryProvider } from '../codecommit-repository-provider.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { markNameTaken } from '../../name-taken.js';
import { deniedIdentityReadRefusal } from '../../identity-read-denied.js';
import { recordNamesAnother } from '../../state-orphan-remedy.js';
import { markNotGone } from '../../not-gone.js';
import type { IndeterminateGuard, ResourceDeleteResult } from '../../../types/resource.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { withIndeterminateGuard } from '../../../deployment/delete-outcome.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import {
  RECORDED_IDENTITY_DELETE_GUARD,
  recordedRepositoryId,
  recordedRepositoryIdMasked,
} from './shared.js';

/**
 * `DeleteRepository` does not throw for a missing repository (null `repositoryId`), so check the
 * region before calling it success.
 */
export async function deleteImpl(
  this: CodeCommitRepositoryProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  this.logger.debug(`Deleting CodeCommit Repository ${logicalId}: ${physicalId}`);

  const recordedId = recordedRepositoryId(context?.recordedAttributes);
  let guard: IndeterminateGuard | undefined;
  if (recordedId !== undefined || recordedRepositoryIdMasked(context?.recordedAttributes)) {
    // Compare regions first: a same-named repository elsewhere would be refused as foreign, with a
    // remedy that drops the live record.
    assertRegionMatch(
      context?.expectedRegion ? await this.getClient().config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-delete'
    );
  }
  if (recordedId === undefined && recordedRepositoryIdMasked(context?.recordedAttributes)) {
    guard = this.proceedUnconfirmed(logicalId, 'the recorded repository id is masked');
  }
  let deletedRepositoryId: string | undefined;
  try {
    if (recordedId !== undefined) {
      guard = await this.confirmDeleteTarget(
        logicalId,
        resourceType,
        physicalId,
        recordedId,
        maskerOrIdentity(context?.maskSecrets),
        context
      );
    }
    const response = await this.getClient().send(
      new DeleteRepositoryCommand({ repositoryName: physicalId })
    );
    deletedRepositoryId = response.repositoryId;
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    if (error instanceof RepositoryDoesNotExistException) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`CodeCommit Repository ${physicalId} does not exist, skipping deletion`);
      return withIndeterminateGuard(undefined, guard);
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete CodeCommit Repository ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // `EncryptionKeyNotFoundException` contains `NotFound` but the repository still exists; delete
    // classifiers must not read it as gone.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }

  if (!deletedRepositoryId) {
    const clientRegion = await this.getClient().config.region();
    assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
    this.logger.debug(`CodeCommit Repository ${physicalId} does not exist, skipping deletion`);
    return withIndeterminateGuard(undefined, guard);
  }
  if (recordedId !== undefined && deletedRepositoryId !== recordedId) {
    this.logger.warn(
      safeMsg`CodeCommit Repository ${logicalId}: the repository deleted under the recorded name was not the one cdkd recorded (its repository id is not the recorded one).`
    );
  }
  this.logger.debug(`Successfully deleted CodeCommit Repository ${logicalId}`);
  return withIndeterminateGuard(undefined, guard);
}

/**
 * A failed read stops the delete: the name may be held by another repository. Only a KMS key
 * failure proceeds, since a broken key would keep the repository undeletable for good.
 */
export async function confirmDeleteTarget(
  this: CodeCommitRepositoryProvider,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  recordedId: string,
  mask: MaskerFn,
  context?: DeleteContext
): Promise<IndeterminateGuard | undefined> {
  let holder: RepositoryMetadata | undefined;
  try {
    holder = await this.getRepositoryMetadata(physicalId);
  } catch (error) {
    if (!isEncryptionKeyFailure(error)) {
      throw (
        deniedIdentityReadRefusal(error, {
          label: 'CodeCommit Repository',
          permission: 'codecommit:GetRepository',
          resourceType,
          logicalId,
          physicalId,
          context,
        }) ?? error
      );
    }
    const failure = describeAwsFailure(error);
    this.logger.debug(
      safeMsg`GetRepository failed while confirming CodeCommit Repository ${logicalId}: ${mask(failure.detail)}`
    );
    return this.proceedUnconfirmed(
      logicalId,
      `the repository could not be read to compare its id with the recorded one: ${mask(failure.summary)}`
    );
  }
  const liveId = holder?.repositoryId;
  if (liveId === undefined) {
    return this.proceedUnconfirmed(logicalId, 'GetRepository returned no repository id');
  }
  if (liveId === recordedId) return undefined;
  throw markNonRetryable(
    markNameTaken(
      new ProvisioningError(
        safeMsg`CodeCommit Repository ${logicalId}: the repository holding the name cdkd recorded for ` +
          `this resource is not this resource's (its repository id is not the one cdkd holds; ` +
          `the recorded repository was deleted or renamed outside cdkd) — cdkd did not delete ` +
          `it. Leave that repository alone.` +
          (recordNamesAnother(context)
            ? ''
            : ` If cdkd still records this resource under that ` +
              `name (a destroy, or a deploy removing the resource), drop that record and re-run; a ` +
              `later deploy that creates this resource again needs a RepositoryName no repository ` +
              `holds (fill in the resource's construct path):\n` +
              pasteableCommand('cdkd orphan', [{ hole: 'constructPath' }]).command),
        resourceType,
        logicalId,
        physicalId
      )
    )
  );
}

/** GetRepository declares one `EncryptionKey...Exception` per way the repository's key can fail. */
function isEncryptionKeyFailure(error: unknown): boolean {
  return error instanceof Error && /^EncryptionKey\w+Exception$/.test(error.name);
}

export function proceedUnconfirmed(
  this: CodeCommitRepositoryProvider,
  logicalId: string,
  reason: string
): IndeterminateGuard {
  this.logger.warn(
    safeMsg`Could not confirm that CodeCommit Repository ${logicalId} is the repository cdkd recorded: ${reason.replace(/[.\s]+$/, '')}. Proceeding with the delete.`
  );
  return { guard: RECORDED_IDENTITY_DELETE_GUARD, reason };
}
