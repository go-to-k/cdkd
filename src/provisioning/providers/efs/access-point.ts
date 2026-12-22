import type { EFSProvider } from '../efs-provider.js';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import {
  CreateAccessPointCommand,
  DeleteAccessPointCommand,
  DescribeAccessPointsCommand,
  type DescribeAccessPointsCommandOutput,
  AccessPointNotFound,
  AccessPointAlreadyExists,
  type AccessPointDescription,
  type CreateAccessPointCommandInput,
  type PosixUser,
  type RootDirectory,
} from '@aws-sdk/client-efs';
import { isDeepStrictEqual } from 'node:util';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { holdsSecretDerivedEntry } from '../../iam-policy-targets.js';
import { acquireIdempotencyToken } from '../idempotency-token.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { withRetry } from '../../../deployment/retry.js';
import { isInterruptedWaitError, startInterruptWatch } from '../../interrupt-watch.js';
import {
  isThrottlingError,
  isTransientServerError,
  markNonRetryable,
} from '../../../deployment/retryable-errors.js';
import type { ResourceCreateResult, ResourceUpdateResult } from '../../../types/resource.js';
import { createMaskedLogSinks, type MaskedLogSinks } from '../../masked-retry-logger.js';
import { withPasteableAwsProfile } from '../../../utils/pasteable-aws-profile.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource } from '../../created-resource-sink.js';
import { waitForAccessPointAvailable } from './settle-waits.js';

/**
 * An unset PosixUser is described as null or absent, so either matches an absent request.
 * SecondaryGids is an unordered set; omitted equals empty.
 */
function samePosixUser(
  requested: PosixUser | undefined,
  described: PosixUser | null | undefined
): boolean {
  if (requested == null || described == null) return requested == null && described == null;
  const gids = (user: PosixUser): string =>
    JSON.stringify([...new Set(user.SecondaryGids ?? [])].sort((a, b) => a - b));
  return (
    requested.Uid === described.Uid &&
    requested.Gid === described.Gid &&
    gids(requested) === gids(described)
  );
}

/**
 * EFS reads an omitted RootDirectory back as `{ Path: "/" }`; Permissions is an octal string, so
 * `755` equals `0755`.
 */
function sameRootDirectory(
  requested: RootDirectory | undefined,
  described: RootDirectory | null | undefined
): boolean {
  if ((requested?.Path ?? '/') !== (described?.Path ?? '/')) return false;
  const want = requested?.CreationInfo ?? undefined;
  const have = described?.CreationInfo ?? undefined;
  if (want === undefined || have === undefined) return want === undefined && have === undefined;
  const mode = (p: string | undefined): number | string | undefined =>
    p !== undefined && /^[0-7]+$/.test(p) ? parseInt(p, 8) : p;
  return (
    want.OwnerUid === have.OwnerUid &&
    want.OwnerGid === have.OwnerGid &&
    mode(want.Permissions) === mode(have.Permissions)
  );
}

export async function updateAccessPoint(
  this: EFSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceUpdateResult> {
  // A recorded dynamic reference or mask never equals the resolved value, so skip that leaf only;
  // still compare its siblings.
  const isPlainObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  const sameExceptSecretLeaves = (desired: unknown, recorded: unknown): boolean => {
    if (
      desired !== undefined &&
      typeof recorded === 'string' &&
      holdsSecretDerivedEntry(recorded)
    ) {
      return true;
    }
    if (Array.isArray(desired) && Array.isArray(recorded)) {
      return (
        desired.length === recorded.length &&
        desired.every((d, i) => sameExceptSecretLeaves(d, recorded[i]))
      );
    }
    if (isPlainObject(desired) && isPlainObject(recorded)) {
      const ks = new Set([...Object.keys(desired), ...Object.keys(recorded)]);
      return [...ks].every((k) => sameExceptSecretLeaves(desired[k], recorded[k]));
    }
    return isDeepStrictEqual(desired, recorded);
  };
  const keys = new Set([...Object.keys(properties), ...Object.keys(previousProperties)]);
  for (const key of keys) {
    if (key === 'AccessPointTags') continue;
    if (!sameExceptSecretLeaves(properties[key], previousProperties[key])) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `AWS EFS AccessPoint ${key} changed or was removed, and it is immutable on AWS — there is no UpdateAccessPoint command, and only AccessPointTags can change in place; any other property change requires DeleteAccessPoint + CreateAccessPoint. Re-deploy with ${deployReplaceCommand()}, or destroy + redeploy the stack.`
      );
    }
  }

  refuseMalformedDesiredTags(
    properties['AccessPointTags'],
    resourceType,
    logicalId,
    physicalId,
    'AccessPointTags'
  );

  try {
    await this.applyTagDiff(
      physicalId,
      resourceType,
      logicalId,
      previousProperties['AccessPointTags'],
      properties['AccessPointTags'],
      log
    );
    return { physicalId, wasReplaced: false };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update EFS AccessPoint ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export function accessPointCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>
): { fileSystemId: string } {
  const fileSystemId = properties['FileSystemId'] as string | undefined;
  if (!fileSystemId) {
    throw new ProvisioningError(
      `FileSystemId is required for EFS AccessPoint ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  return { fileSystemId };
}

export async function createAccessPoint(
  this: EFSProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceCreateResult> {
  log.debug(`Creating EFS AccessPoint ${logicalId}`);

  const { fileSystemId } = accessPointCreatePreflight(logicalId, resourceType, properties);

  const posixUser = properties['PosixUser'] as
    | { Uid: number; Gid: number; SecondaryGids?: number[] }
    | undefined;

  const rootDirectory = properties['RootDirectory'] as
    | {
        Path?: string;
        CreationInfo?: {
          OwnerUid: number;
          OwnerGid: number;
          Permissions: string;
        };
      }
    | undefined;

  const tags = properties['AccessPointTags'] as Array<{ Key: string; Value: string }> | undefined;

  // The SDK auto-fills a fresh ClientToken per request, so pass one stable across retries of this
  // create, not a hash that outlives it.
  const clientToken = acquireIdempotencyToken({
    scope: 'CreateAccessPoint',
    logicalId,
    maxLength: 64,
  });

  let createdAccessPointId: string | undefined;
  try {
    const response = await this.createOrAdoptAccessPoint(logicalId, resourceType, log, {
      ClientToken: clientToken.value,
      FileSystemId: fileSystemId,
      PosixUser: posixUser
        ? {
            Uid: Number(posixUser.Uid),
            Gid: Number(posixUser.Gid),
            SecondaryGids: posixUser.SecondaryGids?.map(Number),
          }
        : undefined,
      RootDirectory: rootDirectory
        ? {
            Path: rootDirectory.Path,
            CreationInfo: rootDirectory.CreationInfo
              ? {
                  OwnerUid: Number(rootDirectory.CreationInfo.OwnerUid),
                  OwnerGid: Number(rootDirectory.CreationInfo.OwnerGid),
                  Permissions: rootDirectory.CreationInfo.Permissions,
                }
              : undefined,
          }
        : undefined,
      Tags: tags?.map((t) => ({ Key: t.Key, Value: t.Value })),
    });

    const accessPointId = response.AccessPointId!;
    const arn = response.AccessPointArn!;
    createdAccessPointId = accessPointId;
    reportCreatedResource(logicalId, resourceType, accessPointId);
    await waitForAccessPointAvailable(this.getClient(), logicalId, accessPointId, log);

    log.debug(`Successfully created EFS AccessPoint ${logicalId}: ${accessPointId}`);

    // Release the token on success only: a retry after a failure must reuse it.
    clientToken.release();

    return {
      physicalId: accessPointId,
      attributes: {
        Arn: arn,
        AccessPointId: accessPointId,
      },
    };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapMaskedError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create EFS AccessPoint ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
    if (createdAccessPointId !== undefined) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, createdAccessPointId);
    }
    throw thrown;
  }
}

/**
 * EFS refuses a repeated ClientToken: adopt only once confirmed, and never rethrow bare, or it
 * reads as a name collision and can trigger a delete.
 */
export async function createOrAdoptAccessPoint(
  this: EFSProvider,
  logicalId: string,
  resourceType: string,
  log: MaskedLogSinks,
  input: CreateAccessPointCommandInput & { ClientToken: string }
): Promise<Pick<AccessPointDescription, 'AccessPointId' | 'AccessPointArn'>> {
  try {
    return await this.getClient().send(new CreateAccessPointCommand(input));
  } catch (error) {
    const alreadyExists =
      error instanceof AccessPointAlreadyExists ||
      (error as { name?: string } | undefined)?.name === 'AccessPointAlreadyExists';
    if (!alreadyExists) {
      throw error;
    }
    // The thrown message is persisted: no property values or AWS text. AWS's AccessDenied wording
    // would also match the IAM-propagation retry.
    const decline = (reason: string): never => {
      log.warn(
        `CreateAccessPoint for ${logicalId} was refused because the idempotency token cdkd sent is already bound to an access point, and cdkd declined to adopt it: ${reason}.`
      );
      // markNonRetryable because a user-chosen logicalId in the message could match a retryable
      // pattern.
      throw markNonRetryable(
        new ProvisioningError(
          `EFS refused CreateAccessPoint for ${logicalId}: the idempotency token cdkd sent is already bound to an access point, and cdkd could not confirm that access point is the one this deploy created (${reason}). That access point is NOT recorded in cdkd state -- find it with: ${withPasteableAwsProfile('aws efs describe-access-points')} --query "AccessPoints[?ClientToken=='${input.ClientToken}']"`,
          resourceType,
          logicalId,
          undefined,
          error instanceof Error ? error : undefined
        )
      );
    };

    const existingId = (error as { AccessPointId?: string } | undefined)?.AccessPointId;
    if (!existingId) {
      return decline('the conflict named no AccessPointId to read back');
    }

    let existing: AccessPointDescription | undefined;
    try {
      // Retry 5xx and throttles here: declining on one leaves the first access point live and
      // unrecorded.
      const watch = startInterruptWatch(`EFS AccessPoint ${logicalId} (adoption read-back)`);
      let described: DescribeAccessPointsCommandOutput;
      try {
        described = await withRetry(
          () =>
            this.getClient().send(new DescribeAccessPointsCommand({ AccessPointId: existingId })),
          logicalId,
          {
            stopAtResourceDeadline: true,
            maxRetries: 3,
            isRetryable: (_text, err) => isThrottlingError(err) || isTransientServerError(err),
            logger: log,
            isInterrupted: watch.isInterrupted,
            onInterrupted: watch.onInterrupted,
          }
        );
      } finally {
        watch.dispose();
      }
      existing = described.AccessPoints?.[0];
    } catch (lookupError) {
      // Rethrow an interrupt before `decline`, which would replace the cause and make the engine
      // roll back the stack.
      if (isInterruptedWaitError(lookupError)) throw lookupError;
      const failure = describeAwsFailure(lookupError);
      log.debug(`Read-back of access point ${existingId} failed with: ${failure.detail}`);
      return decline(`reading access point ${existingId} back failed: ${failure.summary}`);
    }

    if (existing === undefined) {
      return decline(`access point ${existingId} could not be read back`);
    }
    if (existing.ClientToken !== input.ClientToken) {
      return decline(`access point ${existingId} carries a different ClientToken`);
    }
    if (existing.FileSystemId !== input.FileSystemId) {
      return decline(`access point ${existingId} belongs to a different file system`);
    }
    if (!samePosixUser(input.PosixUser, existing.PosixUser)) {
      return decline(`access point ${existingId} has a different PosixUser`);
    }
    if (!sameRootDirectory(input.RootDirectory, existing.RootDirectory)) {
      return decline(`access point ${existingId} has a different RootDirectory`);
    }
    if (!existing.AccessPointId) {
      return decline(`access point ${existingId} was read back without an id`);
    }
    if (!existing.AccessPointArn) {
      return decline(`access point ${existingId} was read back without an ARN`);
    }
    if (
      existing.LifeCycleState === 'deleting' ||
      existing.LifeCycleState === 'deleted' ||
      existing.LifeCycleState === 'error'
    ) {
      return decline(`access point ${existingId} is ${existing.LifeCycleState} rather than usable`);
    }

    log.warn(
      `CreateAccessPoint was replayed after a lost response; adopting the access point ${existing.AccessPointId} the previous attempt already created instead of creating a second one`
    );
    return existing;
  }
}

export async function deleteAccessPoint(
  this: EFSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting EFS AccessPoint ${logicalId}: ${physicalId}`);

  try {
    await this.getClient().send(
      new DeleteAccessPointCommand({
        AccessPointId: physicalId,
      })
    );
    this.logger.debug(`Successfully deleted EFS AccessPoint ${logicalId}`);
  } catch (error) {
    if (error instanceof AccessPointNotFound) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`EFS AccessPoint ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
    throw this.wrapDeleteError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete EFS AccessPoint ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
