import {
  IAMClient,
  CreateAccessKeyCommand,
  UpdateAccessKeyCommand,
  DeleteAccessKeyCommand,
  ListAccessKeysCommand,
  GetAccessKeyLastUsedCommand,
  GetUserCommand,
  NoSuchEntityException,
  type StatusType,
} from '@aws-sdk/client-iam';
import { getLogger } from '../../utils/logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { IamCreateClientCache } from './iam-create-client.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import {
  markNonRetryable,
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { markNotGone } from '../not-gone.js';
import { requireConfigString } from '../config-shape.js';
import { createMaskedLogSinks, type MaskedLogSinks } from '../masked-retry-logger.js';
import { accessKeyCreatePreflight } from './iam-access-key-preflight.js';
import { pasteableAwsCommand } from '../replacement-protection-advice.js';
import type { CreateContext, UpdateContext } from '../../types/resource.js';
import {
  isAuxiliaryFailure,
  markAuxiliaryFailure,
  markCreatedBeforeFailure,
} from '../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../created-resource-sink.js';

import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  ResourceIdentityVerdict,
  ResourceDeleteResult,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';
import { replayFollowedAmbiguousAttempt } from './ambiguous-create.js';
import { createOnlyCredentialAttributesOf } from '../create-only-credential-attributes.js';
import { heldAccessKeyDeleteSkip } from '../held-key-delete-guard.js';
import {
  currentReplaySegmentStart,
  stackRecordsAccessKey,
} from '../../deployment/stack-access-keys.js';
import {
  continueAfterDeadline,
  throwIfDeadlineExpired,
} from '../../deployment/resource-deadline.js';

/** The listed user does not exist: the key may live on under a renamed user. */
const USER_GONE = Symbol('user gone');

/** A temporary (`ASIA`) key id is never a physical id here. */
const ACCESS_KEY_ID_PATTERN = /^AKIA[A-Z0-9]{16}$/;

/**
 * Clock-skew allowance (ms) on a key's `CreateDate`; keep it small, as each ms widens which
 * foreign keys become deletable.
 */
const CREATE_DATE_SKEW_MARGIN_MS = 5_000;

export class IAMAccessKeyProvider implements ResourceProvider {
  private iamClient: IAMClient;
  /** `CreateAccessKey` must use this client, which refuses the SDK retry of a 5xx. */
  private readonly createClient = new IamCreateClientCache(() => this.iamClient);
  private logger = getLogger().child('IAMAccessKeyProvider');

  /**
   * For AWS failures persist only the class, never AWS text, which can name the caller ARN.
   * `build` must pass `error` as `cause` and be pure: it runs twice.
   */
  private wrapMaskedError(
    log: MaskedLogSinks,
    error: unknown,
    build: (maskedText: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(log.mask, error, build);
    log.debug(build(log.mask(failure.detail)).message);
    // No "already exists" relay for post-create steps: it would read as the resource just created.
    const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
    const wrapped = build(`${log.mask(failure.summary)}${relay}`);
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  private warnFailureSentence(log: MaskedLogSinks, lead: string, error: unknown): string {
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return `${log.value(failure.detail)}.`;
    log.debug(`${lead}: ${log.value(failure.detail)}`);
    return log.value(failure.summary);
  }

  /** Cloud Control has no handlers for this type, so it must never be auto-routed there. */
  readonly disableCcApiFallback = true;

  /**
   * `Serial` stays in handled though never sent: as unhandled, `disableCcApiFallback` would reject
   * any template using it.
   */
  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::IAM::AccessKey', new Set(['UserName', 'Serial', 'Status'])],
  ]);

  /**
   * Per-user create lock: a concurrent sibling's key would look like this attempt's orphan and be
   * deleted.
   */
  private readonly userCreateLocks = new Map<string, Promise<void>>();

  /** Keys this process created: the orphan reconcile must never delete them. */
  private readonly accessKeyIdsCreatedByThisProcess = new Set<string>();

  constructor() {
    const awsClients = getAwsClients();
    this.iamClient = awsClients.iam;
  }

  /**
   * A failed `Inactive` follow-up must delete the new key, or it is untracked and uses the
   * 2-keys-per-user quota.
   */
  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
    log.debug(`Creating IAM access key ${logicalId}`);
    const { userName, status } = accessKeyCreatePreflight(
      logicalId,
      resourceType,
      properties,
      log,
      context
    );

    return this.withUserCreateLock(userName, async () => {
      if (context?.replayingState === true) {
        await this.refuseUnrecordedReplayKeys(logicalId, userName, log);
      }
      return this.createAccessKeyUnderUserLock(logicalId, resourceType, userName, status, log);
    });
  }

  /**
   * A rollback re-create refuses while the user holds a key newer than the reverted segment that no
   * state records: an earlier attempt of this rollback made it, then failed to save it.
   */
  private async refuseUnrecordedReplayKeys(
    logicalId: string,
    userName: string,
    log: MaskedLogSinks
  ): Promise<void> {
    const since = currentReplaySegmentStart();
    if (since === undefined) return;
    const { value: v } = log;
    const aws = pasteableAwsCommand(log.mask);
    const keys = await this.tryListAccessKeyMetadata(userName, logicalId, log);
    if (keys === undefined) {
      throw markNonRetryable(
        new ProvisioningError(
          `Refusing to re-create IAM access key ${logicalId}: cdkd could not list the keys of user ${v(userName)}, so it cannot tell whether an earlier attempt of this rollback already created one it failed to record. ` +
            `Grant iam:ListAccessKeys and re-run the rollback.`,
          'AWS::IAM::AccessKey',
          logicalId
        )
      );
    }
    const leftovers = keys.filter(
      (key) =>
        !this.accessKeyIdsCreatedByThisProcess.has(key.accessKeyId) &&
        !stackRecordsAccessKey(key.accessKeyId) &&
        (key.createDateMs === undefined || key.createDateMs >= since - CREATE_DATE_SKEW_MARGIN_MS)
    );
    if (leftovers.length === 0) return;
    const steps = leftovers
      .map(
        (key) =>
          `${v(key.accessKeyId)} (created ${key.createDateMs === undefined ? 'at an unknown time' : new Date(key.createDateMs).toISOString()}): ` +
          aws`aws iam delete-access-key --user-name ${userName} --access-key-id ${key.accessKeyId}`.render()
      )
      .join('; ');
    throw markNonRetryable(
      new ProvisioningError(
        `Refusing to re-create IAM access key ${logicalId}: user ${v(userName)} holds ${leftovers.length === 1 ? 'a key' : 'keys'} created since the deploy this rollback reverts that no state records. ` +
          `An earlier attempt of this rollback may have created it and then failed to save state (cdkd cannot recover its secret, and a reader that attempt reverted may use it), or another process may have created it. ` +
          `List the user's keys and confirm the key is not in use elsewhere: ${aws`aws iam list-access-keys --user-name ${userName}`.render()}. ` +
          `Then move every reader off it, delete it, and re-run the rollback: ${steps}`,
        'AWS::IAM::AccessKey',
        logicalId
      )
    );
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
    accessKeyCreatePreflight(logicalId, resourceType, properties, log, context);
  }

  private async createAccessKeyUnderUserLock(
    logicalId: string,
    resourceType: string,
    userName: string,
    status: string,
    log: MaskedLogSinks
  ): Promise<ResourceCreateResult> {
    const { value: v } = log;
    const aws = pasteableAwsCommand(log.mask);
    // Take the baseline per attempt, right before the create; it must not carry over to the next
    // attempt.
    const attemptStartMs = Date.now() - CREATE_DATE_SKEW_MARGIN_MS;
    const baseline = await this.tryListAccessKeyIds(userName, logicalId, log);

    // The created key id while no cleanup has deleted it. Only the id is ever marked, never the
    // secret.
    let leftBehindKeyId: string | undefined;
    const deleteMintedKey = (id: string): Promise<void> =>
      continueAfterDeadline(async () => {
        await this.iamClient.send(
          new DeleteAccessKeyCommand({ UserName: userName, AccessKeyId: id })
        );
        retractCreatedResource(logicalId, resourceType, id);
        leftBehindKeyId = undefined;
      });
    try {
      const createClient = await this.createClient.get();
      const response = await createClient.send(new CreateAccessKeyCommand({ UserName: userName }));

      const accessKeyId = response.AccessKey?.AccessKeyId;
      const secretAccessKey = response.AccessKey?.SecretAccessKey;
      leftBehindKeyId = accessKeyId;
      reportCreatedResource(logicalId, resourceType, accessKeyId ?? '');
      if (!accessKeyId || !secretAccessKey) {
        if (accessKeyId) {
          try {
            await deleteMintedKey(accessKeyId);
          } catch (cleanupError) {
            const lead = `Failed to clean up IAM access key ${logicalId} (${v(accessKeyId)}) minted by a partial CreateAccessKey response`;
            log.warn(
              `${lead}: ${this.warnFailureSentence(log, lead, cleanupError)} Manual deletion may be required: ${aws`aws iam delete-access-key --user-name ${userName} --access-key-id ${accessKeyId}`.render()}`
            );
          }
        }
        throw new Error('CreateAccessKey returned no AccessKeyId/SecretAccessKey');
      }

      if (status === 'Inactive') {
        try {
          await this.iamClient.send(
            new UpdateAccessKeyCommand({
              UserName: userName,
              AccessKeyId: accessKeyId,
              Status: 'Inactive' as StatusType,
            })
          );
        } catch (innerError) {
          try {
            await deleteMintedKey(accessKeyId);
            log.debug(
              `Cleaned up partially-created IAM access key ${logicalId} (${v(accessKeyId)}) after status wiring failure`
            );
          } catch (cleanupError) {
            const lead = `Failed to clean up partially-created IAM access key ${logicalId} (${v(accessKeyId)})`;
            log.warn(
              `${lead}: ${this.warnFailureSentence(log, lead, cleanupError)} Manual deletion may be required before the next deploy: ${aws`aws iam delete-access-key --user-name ${userName} --access-key-id ${accessKeyId}`.render()}`
            );
          }
          throw markAuxiliaryFailure(innerError, logicalId);
        }
      }

      log.debug(`Successfully created IAM access key ${logicalId}: ${v(accessKeyId)}`);

      // Record before returning: from here on no reconcile may delete this key.
      this.accessKeyIdsCreatedByThisProcess.add(accessKeyId);

      // Reconcile only after an ambiguous replay, not any `replayedInSend`: needless reconciles
      // risk deleting another's key. Never fails create.
      if (replayFollowedAmbiguousAttempt(response)) {
        try {
          await this.deleteOrphanFromFailedAttempt(
            userName,
            logicalId,
            baseline,
            attemptStartMs,
            log,
            'replayed'
          );
        } catch (reconcileError) {
          const lead = `Could not check user ${v(userName)} for an access key left by the replayed CreateAccessKey for ${logicalId}`;
          log.warn(
            `${lead}: ${this.warnFailureSentence(log, lead, reconcileError)} List the user's keys and delete any that no deploy records: ${aws`aws iam list-access-keys --user-name ${userName}`.render()}`
          );
        }
      }

      return {
        physicalId: accessKeyId,
        attributes: {
          // Only CreateAccessKey returns the secret; noEchoAttributeNames keeps it masked in
          // state.
          SecretAccessKey: secretAccessKey,
          Id: accessKeyId,
        },
        noEchoAttributeNames: createOnlyCredentialAttributesOf('AWS::IAM::AccessKey'),
      };
    } catch (error) {
      const reconciled = await continueAfterDeadline(() =>
        this.deleteOrphanFromFailedAttempt(
          userName,
          logicalId,
          baseline,
          attemptStartMs,
          log,
          'failed',
          leftBehindKeyId
        )
      );
      if (leftBehindKeyId !== undefined && reconciled.has(leftBehindKeyId)) {
        retractCreatedResource(logicalId, resourceType, leftBehindKeyId);
        leftBehindKeyId = undefined;
      }
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapMaskedError(
        log,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create IAM access key ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            undefined,
            cause
          )
      );
      if (leftBehindKeyId !== undefined) {
        markCreatedBeforeFailure(thrown, logicalId, resourceType, leftBehindKeyId);
        // Terminal: CreateAccessKey has no name or token, so a retry mints a second key.
        markNonRetryable(thrown);
      }
      throw thrown;
    }
  }

  /**
   * Process-scoped FIFO lock; the stored promise only ever resolves, so one failed create cannot
   * wedge the queue.
   */
  private async withUserCreateLock<T>(userName: string, fn: () => Promise<T>): Promise<T> {
    const predecessor = this.userCreateLocks.get(userName) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.userCreateLocks.set(
      userName,
      predecessor.then(() => held)
    );
    await predecessor;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Deletes only `minted`, the key this attempt's own response named; any other new key may be
   * another process's, so it is reported, never deleted.
   */
  private async deleteOrphanFromFailedAttempt(
    userName: string,
    logicalId: string,
    baseline: ReadonlySet<string> | undefined,
    attemptStartMs: number,
    log: MaskedLogSinks,
    cause: 'failed' | 'replayed' = 'failed',
    minted?: string
  ): Promise<ReadonlySet<string>> {
    const { value: v } = log;
    const aws = pasteableAwsCommand(log.mask);
    const deleted = new Set<string>();
    if (baseline === undefined) {
      return deleted;
    }
    const current = await this.tryListAccessKeyMetadata(userName, logicalId, log);
    if (!current) {
      return deleted;
    }
    for (const key of current) {
      throwIfDeadlineExpired();
      const accessKeyId = key.accessKeyId;
      // A key the operating stack records (one it keeps for readers included) is no orphan.
      const known = this.accessKeyIdsCreatedByThisProcess.has(accessKeyId);
      if (baseline.has(accessKeyId) || known || stackRecordsAccessKey(accessKeyId)) continue;
      if (key.createDateMs === undefined || key.createDateMs < attemptStartMs) {
        log.warn(
          `IAM access key ${v(accessKeyId)} appeared on user ${v(userName)} while creating ${logicalId}, but cdkd cannot attribute it to this attempt (created ${key.createDateMs === undefined ? 'at an unknown time' : new Date(key.createDateMs).toISOString()}, attempt started ${new Date(attemptStartMs).toISOString()}). Leaving it in place. If it is an orphan of a failed cdkd deploy, delete it with: ${aws`aws iam delete-access-key --user-name ${userName} --access-key-id ${accessKeyId}`.render()}`
        );
        continue;
      }
      if (accessKeyId !== minted) {
        log.warn(
          `IAM access key ${v(accessKeyId)} appeared on user ${v(userName)} while creating ${logicalId}${cause === 'replayed' ? ' (the AWS SDK sent CreateAccessKey again)' : ''}, but cdkd cannot prove this attempt created it: another process may have. Leaving it in place. If it is an orphan of this deploy, its secret is lost; delete it with: ${aws`aws iam delete-access-key --user-name ${userName} --access-key-id ${accessKeyId}`.render()}`
        );
        continue;
      }
      log.warn(
        `IAM access key ${v(accessKeyId)} was minted on user ${v(userName)} by this failed attempt at ${logicalId} and its secret was lost with the response, so it is unusable and unrecorded; deleting it before the retry`
      );
      try {
        throwIfDeadlineExpired();
        await this.iamClient.send(
          new DeleteAccessKeyCommand({ UserName: userName, AccessKeyId: accessKeyId })
        );
        deleted.add(accessKeyId);
      } catch (error) {
        const lead = `Failed to delete the orphaned IAM access key ${v(accessKeyId)} for user ${v(userName)}`;
        log.warn(
          `${lead}: ${this.warnFailureSentence(log, lead, error)} Manual deletion may be required: ${aws`aws iam delete-access-key --user-name ${userName} --access-key-id ${accessKeyId}`.render()}`
        );
      }
    }
    return deleted;
  }

  private async tryListAccessKeyIds(
    userName: string,
    logicalId: string,
    log: MaskedLogSinks
  ): Promise<ReadonlySet<string> | undefined> {
    const metadata = await this.tryListAccessKeyMetadata(userName, logicalId, log);
    return metadata && new Set(metadata.map((key) => key.accessKeyId));
  }

  private async tryListAccessKeyMetadata(
    userName: string,
    logicalId: string,
    log: MaskedLogSinks
  ): Promise<{ accessKeyId: string; createDateMs: number | undefined }[] | undefined> {
    const { value: v } = log;
    const aws = pasteableAwsCommand(log.mask);
    const keys: { accessKeyId: string; createDateMs: number | undefined }[] = [];
    let marker: string | undefined;
    try {
      do {
        const page = await this.iamClient.send(
          new ListAccessKeysCommand({ UserName: userName, ...(marker && { Marker: marker }) })
        );
        for (const key of page.AccessKeyMetadata ?? []) {
          if (key.AccessKeyId) {
            keys.push({
              accessKeyId: key.AccessKeyId,
              createDateMs: key.CreateDate ? key.CreateDate.getTime() : undefined,
            });
          }
        }
        marker = page.IsTruncated ? page.Marker : undefined;
      } while (marker);
    } catch (error) {
      // Warn, not debug: disabled orphan detection can leave an active, untracked credential.
      const lead = `Could not list existing access keys for user ${v(userName)} while creating ${logicalId}`;
      log.warn(
        `${lead}: ${this.warnFailureSentence(log, lead, error)} Orphan detection is DISABLED for this create, so a retried attempt may leave an unusable but ACTIVE access key on the user. Grant iam:ListAccessKeys, or check the user's keys after the deploy: ${aws`aws iam list-access-keys --user-name ${userName}`.render()}`
      );
      return undefined;
    }
    return keys;
  }

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
    const { value: v } = log;
    log.debug(`Updating IAM access key ${logicalId}: ${v(physicalId)}`);

    const userName = properties['UserName'] as string | undefined;
    // Unusable Status: refuse on template updates, but on replay/drift revert warn and keep the
    // previous status, so an Inactive key never turns Active.
    const previousStatus = previousProperties['Status'] === 'Inactive' ? 'Inactive' : 'Active';
    const stateBorneDesired =
      context?.replayingState === true || context?.desiredFromAwsReadback === true;
    let status: StatusType;
    try {
      status = (
        properties['Status'] === undefined
          ? 'Active'
          : requireConfigString(
              properties['Status'],
              previousStatus,
              'AWS::IAM::AccessKey Status',
              stateBorneDesired ? { onUnusable: (message) => log.warn(message) } : {}
            )
      ) as StatusType;
    } catch (error) {
      // Outside the `try` below, so the refusal is not re-labelled as an AWS update failure.
      throw new ProvisioningError(
        `${v(describeAwsFailure(error).detail)}. Nothing was applied to ` +
          `access key ${logicalId}; fix the template value`,
        resourceType,
        logicalId,
        physicalId,
        error instanceof Error ? error : undefined
      );
    }

    try {
      await this.iamClient.send(
        new UpdateAccessKeyCommand({
          UserName: userName,
          AccessKeyId: physicalId,
          Status: status,
        })
      );

      log.debug(`Successfully updated IAM access key ${logicalId}`);

      // No `attributes`: a partial set would replace the recorded SecretAccessKey mask and its
      // marker.
      return {
        physicalId,
        wasReplaced: false,
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapMaskedError(
        log,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update IAM access key ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    const held = heldAccessKeyDeleteSkip(resourceType, physicalId, properties, this.logger);
    if (held !== undefined) return held;
    this.logger.debug(`Deleting IAM access key ${logicalId}: ${physicalId}`);

    try {
      // A redacted UserName names no user, so look it up with GetAccessKeyLastUsed, as for an
      // absent one.
      const recordedUserName = properties?.['UserName'];
      let userName =
        typeof recordedUserName === 'string' && !isRedactedRecordedValue(recordedUserName)
          ? recordedUserName
          : undefined;
      if (!userName) {
        const lastUsed = await this.iamClient.send(
          new GetAccessKeyLastUsedCommand({ AccessKeyId: physicalId })
        );
        userName = lastUsed.UserName;
      }
      if (!userName) {
        // Never send DeleteAccessKey without UserName: IAM would resolve it against the calling
        // identity's own keys.
        throw new Error(`cannot resolve the owning user for access key ${physicalId}`);
      }

      await this.iamClient.send(
        new DeleteAccessKeyCommand({ UserName: userName, AccessKeyId: physicalId })
      );

      this.logger.debug(`Successfully deleted IAM access key ${logicalId}`);
    } catch (error) {
      if (error instanceof NoSuchEntityException) {
        const clientRegion = await this.iamClient.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(`Access key ${physicalId} does not exist, skipping deletion`);
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapMaskedError(
        createMaskedLogSinks(this.logger, context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete IAM access key ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      // The wrap names AWS errors by class, and a `NotFound` name reads as already deleted; only
      // the typed not-found above means gone.
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- Id is local; SecretAccessKey is unreadable by design
  async getAttribute(
    physicalId: string,
    resourceType: string,
    attributeName: string,
    logicalId: string
  ): Promise<unknown> {
    if (attributeName === 'Id') return physicalId;
    if (attributeName === 'SecretAccessKey') {
      throw new ProvisioningError(
        `SecretAccessKey for ${physicalId} cannot be read back from AWS — IAM returns it only from CreateAccessKey, ` +
          `and cdkd does not store it (state keeps ***). Rotate the key to hand the reader a new secret: ` +
          `change ${logicalId}'s Serial property (for example, increment it) and deploy; the old key is deleted.`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    throw new ProvisioningError(
      `Unknown attribute ${attributeName} for ${resourceType} (only 'Id' and 'SecretAccessKey' are defined)`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return ACCESS_KEY_READBACK_KEYS;
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const found = await this.findAccessKey(physicalId, recordedOwner(properties), true);
    if (found === undefined || found === RESOURCE_NOT_FOUND) return found;
    const result: Record<string, unknown> = { UserName: found.userName };
    if (found.status !== undefined) result['Status'] = found.status;
    return result;
  }

  /**
   * A held key outlives deploys while its user's name can be reused: a listing miss proves it gone
   * only on the owner (its recorded UserId, else a user created no later than the hold). A present
   * key on the recorded user returns that user's UserId when none is recorded yet.
   */
  async readHeldKey(
    accessKeyId: string,
    properties: Record<string, unknown> | undefined,
    owner: { ownerUserId?: string; heldSinceMs?: number }
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const recordedUserName = recordedOwner(properties);
    if (recordedUserName === undefined) {
      return heldReadOf(await this.findAccessKey(accessKeyId, undefined, false));
    }
    const listed = await this.listUserForKey(recordedUserName, accessKeyId);
    if (listed !== RESOURCE_NOT_FOUND && listed !== USER_GONE && listed !== undefined) {
      if (owner.ownerUserId !== undefined) return { UserName: listed.userName };
      const user = await this.readUser(recordedUserName);
      return { UserName: listed.userName, ...(user && { ownerUserId: user.userId }) };
    }
    if (listed !== RESOURCE_NOT_FOUND) {
      return heldReadOf(await this.findAccessKey(accessKeyId, recordedUserName, false));
    }
    const user = await this.readUser(recordedUserName);
    if (user === undefined) return undefined;
    if (owner.ownerUserId !== undefined) {
      return user.userId === owner.ownerUserId ? RESOURCE_NOT_FOUND : undefined;
    }
    if (
      owner.heldSinceMs === undefined ||
      user.createDateMs === undefined ||
      user.createDateMs > owner.heldSinceMs
    ) {
      return undefined;
    }
    return heldReadOf(await this.findAccessKey(accessKeyId, recordedUserName, true));
  }

  /** The user's IAM UserId and creation time, the identity a reused name does not share. */
  private async readUser(
    userName: string
  ): Promise<{ userId: string; createDateMs: number | undefined } | undefined> {
    try {
      const { User: user } = await this.iamClient.send(new GetUserCommand({ UserName: userName }));
      if (!user?.UserId) return undefined;
      return { userId: user.UserId, createDateMs: user.CreateDate?.getTime() };
    } catch {
      return undefined;
    }
  }

  /** The IAM UserId of `userName`. */
  async readUserId(userName: string): Promise<string | undefined> {
    return (await this.readUser(userName))?.userId;
  }

  /**
   * Present only where a full listing of its user holds it. Absent from the existing recorded
   * user's full listing is gone unless the id names another owner; `deniedIdIsAbsent` lets IAM's
   * AccessDenied for the id (its answer for a deleted one) confirm that.
   */
  private async findAccessKey(
    accessKeyId: string,
    recordedUserName: string | undefined,
    deniedIdIsAbsent: boolean
  ): Promise<{ userName: string; status: string | undefined } | ResourceNotFound | undefined> {
    let listedAbsent = false;
    if (recordedUserName !== undefined) {
      const listed = await this.listUserForKey(recordedUserName, accessKeyId);
      listedAbsent = listed === RESOURCE_NOT_FOUND;
      if (listed !== RESOURCE_NOT_FOUND && listed !== USER_GONE) return listed;
    }
    const owner = await this.ownerById(accessKeyId, deniedIdIsAbsent && listedAbsent);
    if (owner === RESOURCE_NOT_FOUND || owner === undefined) return owner;
    if (recordedUserName === undefined) {
      const listed = await this.listUserForKey(owner, accessKeyId);
      return listed === USER_GONE ? RESOURCE_NOT_FOUND : listed;
    }
    // Two reads disagree (the recorded user lacks it, the id names an owner): unknown, never gone.
    if (owner.toLowerCase() === recordedUserName.toLowerCase()) return undefined;
    const listed = await this.listUserForKey(owner, accessKeyId);
    return listed === RESOURCE_NOT_FOUND || listed === USER_GONE ? undefined : listed;
  }

  /** GetAccessKeyLastUsed answers AccessDenied for a deleted key id as for a denied read. */
  private async ownerById(
    accessKeyId: string,
    deniedIsAbsent: boolean
  ): Promise<string | ResourceNotFound | undefined> {
    try {
      const lastUsed = await this.iamClient.send(
        new GetAccessKeyLastUsedCommand({ AccessKeyId: accessKeyId })
      );
      return lastUsed.UserName ? lastUsed.UserName : undefined;
    } catch (err) {
      if (err instanceof NoSuchEntityException) return RESOURCE_NOT_FOUND;
      if (deniedIsAbsent && (err as { name?: unknown } | null)?.name === 'AccessDenied') {
        return RESOURCE_NOT_FOUND;
      }
      throw err;
    }
  }

  private async listUserForKey(
    userName: string,
    accessKeyId: string
  ): Promise<
    | { userName: string; status: string | undefined }
    | ResourceNotFound
    | typeof USER_GONE
    | undefined
  > {
    let marker: string | undefined;
    let firstPage = true;
    do {
      let page;
      try {
        page = await this.iamClient.send(
          new ListAccessKeysCommand({ UserName: userName, ...(marker && { Marker: marker }) })
        );
      } catch (err) {
        // A user gone after the first page leaves the listing incomplete.
        if (firstPage && err instanceof NoSuchEntityException) return USER_GONE;
        throw err;
      }
      firstPage = false;
      for (const key of page.AccessKeyMetadata ?? []) {
        if (key.AccessKeyId === accessKeyId) return { userName, status: key.Status };
      }
      marker = page.IsTruncated ? page.Marker : undefined;
      if (page.IsTruncated && !marker) return undefined;
    } while (marker);
    return RESOURCE_NOT_FOUND;
  }

  /**
   * 'same' on equal ids; 'different' only if the record's key reads back; a missing owner or read
   * failure is 'unknown'.
   */
  async isSameResource(
    journaledPhysicalId: string,
    record: { physicalId: string },
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<ResourceIdentityVerdict> {
    if (resourceType !== 'AWS::IAM::AccessKey') return 'unknown';
    if (
      !ACCESS_KEY_ID_PATTERN.test(journaledPhysicalId) ||
      !ACCESS_KEY_ID_PATTERN.test(record.physicalId)
    ) {
      return 'unknown';
    }
    if (journaledPhysicalId === record.physicalId) return 'same';
    const clientRegion = await this.iamClient.config.region();
    if (clientRegion !== context.expectedRegion) return 'unknown';
    const recordKey = await this.findAccessKey(record.physicalId, undefined, false);
    if (recordKey === undefined || recordKey === RESOURCE_NOT_FOUND) return 'unknown';
    const journaledKey = await this.findAccessKey(journaledPhysicalId, undefined, false);
    return journaledKey === undefined ? 'unknown' : 'different';
  }

  getDriftUnknownPaths(resourceType: string): string[] {
    if (resourceType === 'AWS::IAM::AccessKey') return ['Serial'];
    return [];
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (!input.knownPhysicalId) return null;
    // Nothing is recorded on a miss, so an id IAM denies beside the recorded user's full listing is absent.
    const found = await this.findAccessKey(
      input.knownPhysicalId,
      recordedOwner(input.properties),
      true
    );
    if (found === RESOURCE_NOT_FOUND || found === undefined) return null;
    return {
      physicalId: input.knownPhysicalId,
      attributes: { Id: input.knownPhysicalId },
    };
  }
}

/** IAM user names are 1-64 of [\w+=,.@-]; a redaction or an intrinsic names no user. */
function recordedOwner(properties: Record<string, unknown> | undefined): string | undefined {
  const userName = properties?.['UserName'];
  return typeof userName === 'string' && /^[\w+=,.@-]{1,64}$/.test(userName) ? userName : undefined;
}

const ACCESS_KEY_READBACK_KEYS = ['Status', 'UserName'] as const;

function heldReadOf(
  found: { userName: string } | ResourceNotFound | undefined
): Record<string, unknown> | ResourceNotFound | undefined {
  return found === undefined || found === RESOURCE_NOT_FOUND ? found : { UserName: found.userName };
}
