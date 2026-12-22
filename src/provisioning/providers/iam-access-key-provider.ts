import {
  IAMClient,
  CreateAccessKeyCommand,
  UpdateAccessKeyCommand,
  DeleteAccessKeyCommand,
  ListAccessKeysCommand,
  GetAccessKeyLastUsedCommand,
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
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';
import { replayFollowedAmbiguousAttempt } from './ambiguous-create.js';
import { createOnlyCredentialAttributesOf } from '../create-only-credential-attributes.js';
import {
  continueAfterDeadline,
  throwIfDeadlineExpired,
} from '../../deployment/resource-deadline.js';

/**
 * The id form `CreateAccessKey` answers with: a long-term key's `AKIA` prefix
 * and 16 more characters. A temporary (`ASIA`) id is never a physical id here.
 */
const ACCESS_KEY_ID_PATTERN = /^AKIA[A-Z0-9]{16}$/;

/**
 * How far before an attempt's start a key's `CreateDate` may fall and still be
 * treated as minted by that attempt (issue #2039).
 *
 * IAM stamps `CreateDate` from its own clock while the floor comes from ours,
 * so some tolerance is needed or ordinary skew disarms the check entirely. It
 * is deliberately small: every millisecond of it is a millisecond in which a
 * key created by something else becomes deletable.
 */
const CREATE_DATE_SKEW_MARGIN_MS = 5_000;

/**
 * AWS IAM AccessKey Provider (issue #1323)
 *
 * Implements resource provisioning for AWS::IAM::AccessKey using the IAM SDK.
 * The type is NON_PROVISIONABLE in the CloudFormation registry (no Cloud
 * Control handlers), so without this provider cdkd's pre-flight rejects any
 * template that declares it — including the documented CDK pattern for CI
 * credentials (`iam.AccessKey` + piping `secretAccessKey` into a Secrets
 * Manager secret).
 *
 * `SecretAccessKey` is a CREATE-TIME-ONLY attribute: `CreateAccessKey` is the
 * only API call that ever returns the secret, and there is no read-back. The
 * provider returns it from the create response in `attributes` and declares it
 * in `noEchoAttributeNames` (go-to-k/cdkd#8832): a reader in the SAME deploy
 * resolves `Fn::GetAtt` to the real value, and state stores only `***`, here
 * and in every reader's property. A reader that needs the secret in a later
 * deploy is refused before any AWS write; the remedy is a rotation (change
 * `Serial`), which mints a new key in that deploy.
 * `update()` deliberately omits `attributes` so the recorded attributes (the
 * mask and its `noEchoAttributeNames` marker) survive: a partial attribute set
 * would REPLACE the stored attributes, not merge.
 *
 * `Serial` is a replacement trigger with no API counterpart: the registry
 * schema marks it createOnly, so the diff layer classifies any change as a
 * REPLACEMENT (a new key is minted); the integer itself is never sent to IAM
 * (see the `handledProperties` note for why it is still declared handled).
 */
export class IAMAccessKeyProvider implements ResourceProvider {
  private iamClient: IAMClient;
  /** `CreateAccessKey` goes through this client, which refuses the SDK retry of a 5xx (issue #4639). */
  private readonly createClient = new IamCreateClientCache(() => this.iamClient);
  private logger = getLogger().child('IAMAccessKeyProvider');

  /**
   * The failure wrap the `create()` / `update()` / `delete()` catches throw.
   *
   * An AWS-authored failure reaches `build` as its CLASS plus the `--verbose`
   * pointer (go-to-k/cdkd#2319): a thrown message is persisted to
   * `deployments/{runId}.jsonl`, and an `AccessDenied` names the caller's
   * assumed-role ARN. AWS's own text goes to `debug` through `log`, masked both
   * raw and as the finished line (issue #2177). The wrap is stamped
   * `markRedactedCause`, so the retry classifiers -- the IAM-propagation
   * cadence a denied call rides -- read the withheld text on the `cause` chain.
   * An "already exists" is restated ({@link relayedNameCollision}); a failure of
   * the `Inactive` wiring is marked auxiliary on the `cause`, which the
   * collision anchor still reads. A cdkd-authored or transport error keeps the
   * masked pass-through of `wrapMaskedAwsError`, which stamps when the mask
   * changed the text (issue #4244); a non-`Error` throw is withheld like an AWS
   * one, unstamped (it has no chain). The delete checks `NoSuchEntityException` by type before it
   * wraps. No message here carries the `SecretAccessKey`: only the key id.
   *
   * `build` must thread `error` as `cause`, and runs twice, so it must stay a
   * side-effect-free constructor call. A method, so `gen-update-wrap-coverage`
   * sees the catch that throws it as a wrap.
   */
  private wrapMaskedError(
    log: MaskedLogSinks,
    error: unknown,
    build: (maskedText: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(log.mask, error, build);
    log.debug(build(log.mask(failure.detail)).message);
    // Not from a post-create step (`markAuxiliaryFailure`), where "it" would
    // read as the resource just created.
    const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
    const wrapped = build(`${log.mask(failure.summary)}${relay}`);
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  /**
   * The failure sentence a default-verbosity warning quotes after `lead`, its
   * own already-masked opening (go-to-k/cdkd#2319): the class plus the
   * `--verbose` pointer for an AWS-authored failure or a non-`Error` throw,
   * with AWS's text sent to `debug` after `lead`, masked; otherwise the masked
   * text and a full stop. Always ends its sentence.
   */
  private warnFailureSentence(log: MaskedLogSinks, lead: string, error: unknown): string {
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return `${log.value(failure.detail)}.`;
    log.debug(`${lead}: ${log.value(failure.detail)}`);
    return log.value(failure.summary);
  }

  /**
   * NON_PROVISIONABLE type: Cloud Control has no handlers for it, so the
   * #614 unhandled-property auto-route must never send an AccessKey
   * template to the CC path (it would fail at deploy time with no handler).
   */
  readonly disableCcApiFallback = true;

  /**
   * `Serial` is listed as HANDLED even though it is never sent to IAM: its
   * entire CloudFormation semantic is "changing it forces a new key", which
   * the diff layer implements via the registry-schema createOnly
   * classification. Declaring it `unhandledByDesign` instead would put it in
   * the SDK-unwired set, and on a NON_PROVISIONABLE type with
   * `disableCcApiFallback` the #614 auto-route viability guard turns every
   * silent drop into a pre-flight HARD REJECT — wrongly refusing any
   * template that uses `serial`.
   */
  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::IAM::AccessKey', new Set(['UserName', 'Serial', 'Status'])],
  ]);

  /**
   * Serializes create attempts per IAM user, in this process (issue
   * [#2039](https://github.com/go-to-k/cdkd/issues/2039)).
   *
   * The orphan reconcile below identifies "a key that appeared since my
   * baseline". With two `AWS::IAM::AccessKey` resources on ONE user — the
   * ordinary two-key rotation shape — the deploy engine dispatches both
   * concurrently at the default `--concurrency 10`, and a key the SIBLING
   * legitimately created lands inside that window and matches the same
   * description. Deleting it destroys a live credential that is already in
   * cdkd state and may already be piped into a downstream Secrets Manager
   * secret via `Fn::GetAtt`, and `readCurrentState` returns `undefined` for a
   * deleted key, so `cdkd drift` reports UNKNOWN rather than drift and the
   * loss is invisible. That is strictly worse than the untracked-but-alive
   * credential this whole mechanism exists to prevent.
   *
   * This lock removes that race rather than narrowing it: the baseline read,
   * the create attempt, and the reconcile all happen under it, so no sibling
   * create on the same user can interleave with them.
   */
  private readonly userCreateLocks = new Map<string, Promise<void>>();

  /**
   * Access key ids THIS process created successfully.
   *
   * The complement of the baseline: a baseline can only say "this key is
   * newer than my snapshot", which is true both of the orphan left by my own
   * failed attempt AND of a key someone else minted in the same window. This
   * set names the keys cdkd itself owns and has already recorded, so they are
   * never deletable however the timing falls — including the case the lock
   * cannot cover, a second `cdkd` process sharing the user.
   */
  private readonly accessKeyIdsCreatedByThisProcess = new Set<string>();

  constructor() {
    const awsClients = getAwsClients();
    this.iamClient = awsClients.iam;
  }

  /**
   * Create an IAM access key via `CreateAccessKey`.
   *
   * `Status: Inactive` is applied with a follow-up `UpdateAccessKey` (the
   * create API always mints Active keys). If that follow-up fails, the
   * just-created key is deleted before rethrowing — otherwise the key would
   * exist on AWS without a cdkd state record, and the next deploy's re-CREATE
   * would burn the user's 2-keys-per-user quota.
   */
  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    // Issue #2177: ONE masked sink per operation (the `ssm-parameter-provider.ts`
    // shape), handed to every helper this create runs under the user lock.
    // `UserName` comes out of the resolved `properties` bag and reaches several
    // warnings, most of them carrying a paste-ready `aws iam` command. Absent
    // context means identity.
    const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
    log.debug(`Creating IAM access key ${logicalId}`);
    const { userName, status } = accessKeyCreatePreflight(
      logicalId,
      resourceType,
      properties,
      log,
      context
    );

    return this.withUserCreateLock(userName, () =>
      this.createAccessKeyUnderUserLock(logicalId, resourceType, userName, status, log)
    );
  }

  /** `create()`'s pre-flight, run before a destroy-then-create replacement's delete (go-to-k/cdkd#7627). */
  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
    accessKeyCreatePreflight(logicalId, resourceType, properties, log, context);
  }

  /**
   * The body of {@link IAMAccessKeyProvider.create}, running with this user's
   * create lock held so the baseline, the create, and the reconcile are atomic
   * against any sibling create on the same user.
   */
  private async createAccessKeyUnderUserLock(
    logicalId: string,
    resourceType: string,
    userName: string,
    status: string,
    log: MaskedLogSinks
  ): Promise<ResourceCreateResult> {
    const { value: v } = log;
    const aws = pasteableAwsCommand(log.mask);
    // The baseline is taken per ATTEMPT, immediately before the create, and is
    // consumed by the reconcile in this same attempt's catch. It deliberately
    // does NOT survive into the next attempt: a snapshot that spans the whole
    // retry schedule describes a window many seconds wide, and everything that
    // appears in it looks equally like my orphan.
    const attemptStartMs = Date.now() - CREATE_DATE_SKEW_MARGIN_MS;
    const baseline = await this.tryListAccessKeyIds(userName, logicalId, log);

    // go-to-k/cdkd#4583: the key id CreateAccessKey returned, while no cleanup
    // has deleted that key. Only the id is ever marked, never the secret.
    let leftBehindKeyId: string | undefined;
    try {
      const createClient = await this.createClient.get();
      const response = await createClient.send(new CreateAccessKeyCommand({ UserName: userName }));

      const accessKeyId = response.AccessKey?.AccessKeyId;
      const secretAccessKey = response.AccessKey?.SecretAccessKey;
      leftBehindKeyId = accessKeyId;
      reportCreatedResource(logicalId, resourceType, accessKeyId ?? ''); // go-to-k/cdkd#5511
      if (!accessKeyId || !secretAccessKey) {
        // A partial response with an AccessKeyId means a real key WAS minted —
        // clean it up best-effort before failing, or the retry / next deploy
        // hits the 2-keys-per-user quota with a key cdkd never recorded.
        if (accessKeyId) {
          try {
            // go-to-k/cdkd#8837: a failed create's cleanup runs on past the --resource-timeout.
            await continueAfterDeadline(async () => {
              await this.iamClient.send(
                new DeleteAccessKeyCommand({ UserName: userName, AccessKeyId: accessKeyId })
              );
              retractCreatedResource(logicalId, resourceType, accessKeyId);
              leftBehindKeyId = undefined;
            });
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
            // go-to-k/cdkd#8837: a failed create's cleanup runs on past the --resource-timeout.
            await continueAfterDeadline(async () => {
              await this.iamClient.send(
                new DeleteAccessKeyCommand({ UserName: userName, AccessKeyId: accessKeyId })
              );
              retractCreatedResource(logicalId, resourceType, accessKeyId);
              leftBehindKeyId = undefined;
              log.debug(
                `Cleaned up partially-created IAM access key ${logicalId} (${v(accessKeyId)}) after status wiring failure`
              );
            });
          } catch (cleanupError) {
            const lead = `Failed to clean up partially-created IAM access key ${logicalId} (${v(accessKeyId)})`;
            log.warn(
              `${lead}: ${this.warnFailureSentence(log, lead, cleanupError)} Manual deletion may be required before the next deploy: ${aws`aws iam delete-access-key --user-name ${userName} --access-key-id ${accessKeyId}`.render()}`
            );
          }
          // The resource itself was created: an "already exists" from its wiring
          // is an auxiliary object's, not this resource's name collision (#3826).
          throw markAuxiliaryFailure(innerError, logicalId);
        }
      }

      log.debug(`Successfully created IAM access key ${logicalId}: ${v(accessKeyId)}`);

      // Recorded before returning: from here on this key is cdkd's, and no
      // reconcile — this resource's or a sibling's — may delete it.
      this.accessKeyIdsCreatedByThisProcess.add(accessKeyId);

      // Issue #4687: the SDK replayed this CreateAccessKey inside its `send`
      // after an AMBIGUOUS attempt (a socket reset or timeout), so that attempt
      // may have minted a key whose secret left with the lost response. Same
      // reconcile, same three conditions, as a failed attempt: the key just
      // returned is in the set above and so is never a candidate. Still under
      // the user lock. It never fails the create: the key is recorded. NOT on
      // `replayedInSend` alone: a throttle or a refused connection the SDK
      // retried minted nothing, and every needless reconcile is one more chance
      // to delete another process's fresh key that passes all three checks.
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
          // Create-time-only: CreateAccessKey is the ONLY source of the
          // secret. It serves `Fn::GetAtt [<key>, SecretAccessKey]` in THIS
          // deploy; the declaration below makes the record persist the mask
          // (go-to-k/cdkd#8832), so a later reader is refused.
          SecretAccessKey: secretAccessKey,
          // Registry-schema read-only primaryIdentifier.
          Id: accessKeyId,
        },
        noEchoAttributeNames: createOnlyCredentialAttributesOf('AWS::IAM::AccessKey'),
      };
    } catch (error) {
      // Still under the user lock: whatever appeared since `baseline` did so
      // during THIS attempt, and no sibling create could have run inside it.
      // go-to-k/cdkd#8837: a failed create's cleanup runs on past the --resource-timeout.
      const reconciled = await continueAfterDeadline(() =>
        this.deleteOrphanFromFailedAttempt(userName, logicalId, baseline, attemptStartMs, log)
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
        // go-to-k/cdkd#4945: terminal. `CreateAccessKey` takes no name and no
        // token, so the engine's retry (a denied `UpdateAccessKey` reads like
        // IAM propagation) would mint a second key, filling the user's 2-key
        // quota while the journal names one of them.
        markNonRetryable(thrown);
      }
      throw thrown;
    }
  }

  /**
   * Run `fn` with this IAM user's create lock held.
   *
   * Queue rather than mutual exclusion: each caller waits on its predecessor
   * and publishes its own completion for the next one, so N concurrent creates
   * on one user run strictly in arrival order. The stored promise only ever
   * RESOLVES (the release is in a `finally`), so one create failing cannot
   * wedge the queue behind it.
   *
   * Process-scoped, like every other guard here. A second `cdkd` process on the
   * same user is out of its reach, which is why
   * {@link IAMAccessKeyProvider.accessKeyIdsCreatedByThisProcess} and the
   * `CreateDate` floor exist as well.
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
   * Delete the access key THIS attempt minted before losing its response
   * (issue [#2039](https://github.com/go-to-k/cdkd/issues/2039)).
   *
   * ## Why a reconcile rather than a token or an opt-out
   *
   * `CreateAccessKey` has no `ClientToken` / `ClientRequestToken` member, so
   * there is nothing to make the call itself idempotent. The other candidate
   * was `disableOuterRetry`, and it costs too much here: it would make the
   * provider single-shot for EVERY transient error, including the IAM
   * propagation window between a sibling `AWS::IAM::User` being created and
   * being visible to `CreateAccessKey`.
   *
   * The orphan cannot be ADOPTED — its secret was returned once, in the
   * response that was lost — so deleting it is the only remedy available.
   *
   * ## Three independent conditions, because deleting the wrong key is worse
   * than leaving an orphan
   *
   * A key is deleted only when ALL of these hold:
   *
   *  1. It is absent from the baseline taken moments earlier, under the lock.
   *  2. Its `CreateDate` is at or after this attempt started. IAM stamps that
   *     date from ITS clock and the floor comes from ours, so a margin absorbs
   *     ordinary skew; the residual risk is bounded by the length of ONE
   *     `CreateAccessKey` `send`, including the SDK's backoff between the
   *     attempts it replays inside it, rather than by the retry schedule.
   *  3. cdkd did not create it successfully in this process. This is the one
   *     the baseline structurally cannot express — "newer than my snapshot" is
   *     equally true of my orphan and of somebody else's key.
   *
   * Anything that fails 2 or 3 is reported and LEFT ALONE. That is the safe
   * direction: an untracked key costs a quota slot and a manual cleanup, while
   * a wrongly deleted one destroys a live credential that cdkd state still
   * advertises — and because `readCurrentState` returns `undefined` for a
   * deleted key, `cdkd drift` would report UNKNOWN rather than drift, so the
   * loss would not even be visible.
   *
   * It also runs after a SUCCESSFUL create whose `send` the SDK replayed
   * after an AMBIGUOUS attempt (issue #4687, `replayFollowedAmbiguousAttempt`):
   * that attempt may have reached IAM and minted a key whose secret no one
   * received. The conditions are the same; the returned key already satisfies
   * none of them (condition 3). A replay after a throttle does not run it.
   *
   * @param baseline `undefined` when the pre-create read failed, which disarms
   * the reconcile entirely — see {@link IAMAccessKeyProvider.tryListAccessKeyIds}.
   * @param cause `replayed` after a successful but replayed create: only the
   * wording differs.
   * @returns the key ids this reconcile deleted.
   */
  private async deleteOrphanFromFailedAttempt(
    userName: string,
    logicalId: string,
    baseline: ReadonlySet<string> | undefined,
    attemptStartMs: number,
    log: MaskedLogSinks,
    cause: 'failed' | 'replayed' = 'failed'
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
      if (baseline.has(accessKeyId) || this.accessKeyIdsCreatedByThisProcess.has(accessKeyId)) {
        continue;
      }
      if (key.createDateMs === undefined || key.createDateMs < attemptStartMs) {
        // Newer than the baseline but not attributable to this attempt. Say
        // exactly that -- claiming it as "created by an earlier attempt at
        // <logicalId>" would assert an attribution nothing here established.
        log.warn(
          `IAM access key ${v(accessKeyId)} appeared on user ${v(userName)} while creating ${logicalId}, but cdkd cannot attribute it to this attempt (created ${key.createDateMs === undefined ? 'at an unknown time' : new Date(key.createDateMs).toISOString()}, attempt started ${new Date(attemptStartMs).toISOString()}). Leaving it in place. If it is an orphan of a failed cdkd deploy, delete it with: ${aws`aws iam delete-access-key --user-name ${userName} --access-key-id ${accessKeyId}`.render()}`
        );
        continue;
      }
      log.warn(
        cause === 'replayed'
          ? `IAM access key ${v(accessKeyId)} was minted on user ${v(userName)} by the CreateAccessKey attempt for ${logicalId} that the AWS SDK then sent again, and its secret was lost with that attempt's response, so it is unusable and unrecorded; deleting it (the key the replay returned is recorded)`
          : `IAM access key ${v(accessKeyId)} was minted on user ${v(userName)} by this failed attempt at ${logicalId} and its secret was lost with the response, so it is unusable and unrecorded; deleting it before the retry`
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

  /**
   * The user's current access key ids, or `undefined` when the read failed.
   *
   * `undefined` disarms the reconcile rather than failing the create: a missing
   * `iam:ListAccessKeys` permission must not turn a working deploy into a
   * broken one over a safety net.
   */
  private async tryListAccessKeyIds(
    userName: string,
    logicalId: string,
    log: MaskedLogSinks
  ): Promise<ReadonlySet<string> | undefined> {
    const metadata = await this.tryListAccessKeyMetadata(userName, logicalId, log);
    return metadata && new Set(metadata.map((key) => key.accessKeyId));
  }

  /** `ListAccessKeys` with its `CreateDate`s, or `undefined` when the read failed. */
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
      // WARN, not debug (issue #2018's rule: a guard that gives up must say so
      // at default verbosity). Disarming this reconcile means a retried create
      // can leave an ACTIVE, untracked credential behind, which is exactly the
      // outcome a silent line would hide.
      const lead = `Could not list existing access keys for user ${v(userName)} while creating ${logicalId}`;
      log.warn(
        `${lead}: ${this.warnFailureSentence(log, lead, error)} Orphan detection is DISABLED for this create, so a retried attempt may leave an unusable but ACTIVE access key on the user. Grant iam:ListAccessKeys, or check the user's keys after the deploy: ${aws`aws iam list-access-keys --user-name ${userName}`.render()}`
      );
      return undefined;
    }
    return keys;
  }

  /**
   * Update an IAM access key.
   *
   * `UserName` / `Serial` are createOnly (replacement — this method never
   * sees them change), so the only in-place change is `Status`. A template
   * that REMOVES `Status` resets to the CFn default `Active` (absent-field
   * removal semantics), so the desired status is always sent explicitly.
   *
   * `context` is read for the ORIGIN of the desired bag only
   * (`replayingState` / `desiredFromAwsReadback`), which decides whether a
   * malformed `Status` refuses (a template-path update) or warns (a rollback
   * revert or `cdkd drift --revert`) — issue #3740.
   */
  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    // Issue #2177 -- see `create()`.
    const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
    const { value: v } = log;
    log.debug(`Updating IAM access key ${logicalId}: ${v(physicalId)}`);

    const userName = properties['UserName'] as string | undefined;
    // Split on the ORIGIN of the desired bag (issue #3740, the #3728 shape).
    // On a TEMPLATE-path update a malformed `Status` is template-borne, and
    // `Status` is the one in-place property (`UserName` / `Serial` are
    // createOnly), so the template is where it gets fixed: REFUSE, before the
    // only call, as `create()` does. NOT gated on the value having changed:
    // `UpdateAccessKey` sends the status on every update, so it is always
    // pending. The two state-borne callers keep the warning — the rollback
    // executor's revert arms (`replayingState`) and `cdkd drift --revert`
    // (`desiredFromAwsReadback`) — because refusing a bag the user cannot edit
    // from the template would leave the key un-rollbackable (issue #1513).
    //
    // The warn fallback is the PREVIOUS status, not the CFn default `Active`.
    // Defaulting to `Active` on an unusable value would ENABLE a credential the
    // template did not ask to enable — the opposite-of-declared-intent
    // substitution this whole guard exists to prevent, and a security-relevant
    // one. Leaving the key as it is, loudly, is the conservative answer; the
    // create path still refuses outright, where nothing exists to preserve.
    // (`previousProperties` is only a FALLBACK here — the desired side is still
    // the sole guarded value, per the desired-side-only rule.)
    // An ABSENT Status keeps resetting to the CFn default `Active` — that is
    // absent-field removal semantics, documented above and asserted by an
    // existing test. The previous-status fallback applies ONLY to a
    // present-but-unusable value, so the two cases are split rather than folded
    // into one `fallback` argument (the helper cannot tell them apart).
    // Gated to the ENUM, not merely to a non-blank string: the previous side is
    // a STATE record, so it can itself carry `'inactive'` / `'Deleted'` / a
    // stray-whitespace value. Passing that through would send AWS a
    // ValidationException on the very replay path this fallback exists to keep
    // alive — the old code always sent a valid `Active`.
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
      // Outside the `try` below, so the refusal is not re-labelled as an AWS
      // update failure.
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

      // No `attributes`: the recorded SecretAccessKey mask and its
      // noEchoAttributeNames marker must survive (a partial attribute set
      // would replace, not merge).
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

  /**
   * Delete an IAM access key via `DeleteAccessKey`.
   *
   * `UserName` comes from the state-recorded properties; when absent (e.g. a
   * hand-edited state record), it is recovered via `GetAccessKeyLastUsed`,
   * which resolves the owning user from the key id alone.
   * `NoSuchEntityException` is treated as idempotent success (after the
   * shared region check).
   */
  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(`Deleting IAM access key ${logicalId}: ${physicalId}`);

    try {
      // go-to-k/cdkd#3952: a redacted UserName names no user, so it takes the
      // same GetAccessKeyLastUsed lookup an absent one does.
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
        // Never send DeleteAccessKey without UserName — IAM would resolve it
        // against the CALLING identity's own keys, not this resource.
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
      // The wrap names an AWS failure by its CLASS, which the delete classifiers
      // read as "already deleted" on a `NotFound` needle: only the typed
      // not-found above means this one is gone (go-to-k/cdkd#2319).
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

  /**
   * Resolve a `Fn::GetAtt` attribute.
   *
   * `Id` is the physical id. `SecretAccessKey` can NEVER be re-fetched from
   * AWS (create-time-only): only the deploy that creates the key holds it, in
   * memory, and state keeps `***` (go-to-k/cdkd#8832). A live fetch (e.g.
   * `cdkd orphan` reference rewriting) fails with an explicit error naming
   * the rotation remedy instead of a silent wrong answer.
   */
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

  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return ACCESS_KEY_READBACK_KEYS;
  }

  /**
   * Read the AWS-current access key configuration in CFn-property shape.
   *
   * Resolves the owning user via `GetAccessKeyLastUsed(AccessKeyId)`, then
   * finds the key's `Status` in `ListAccessKeys(UserName)`. Returns
   * `RESOURCE_NOT_FOUND` when the key is gone.
   */
  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const found = await this.findAccessKey(physicalId);
    if (found === undefined || found === RESOURCE_NOT_FOUND) return found;
    const result: Record<string, unknown> = { UserName: found.userName };
    if (found.status !== undefined) result['Status'] = found.status;
    return result;
  }

  /**
   * The owning user and `Status` of access key `accessKeyId`:
   * `GetAccessKeyLastUsed` names the owner, and the key must then appear in
   * that user's `ListAccessKeys`. `RESOURCE_NOT_FOUND` on IAM's
   * `NoSuchEntityException` from either call, or when the owner lists no such
   * key (go-to-k/cdkd#4283); `undefined` when IAM names no owner. Any other
   * failure throws.
   */
  private async findAccessKey(
    accessKeyId: string
  ): Promise<{ userName: string; status: string | undefined } | ResourceNotFound | undefined> {
    let userName: string | undefined;
    try {
      const lastUsed = await this.iamClient.send(
        new GetAccessKeyLastUsedCommand({ AccessKeyId: accessKeyId })
      );
      userName = lastUsed.UserName;
    } catch (err) {
      if (err instanceof NoSuchEntityException) return RESOURCE_NOT_FOUND;
      throw err;
    }
    if (!userName) return undefined;

    let marker: string | undefined;
    do {
      let page;
      try {
        page = await this.iamClient.send(
          new ListAccessKeysCommand({ UserName: userName, ...(marker && { Marker: marker }) })
        );
      } catch (err) {
        if (err instanceof NoSuchEntityException) return RESOURCE_NOT_FOUND;
        throw err;
      }
      for (const key of page.AccessKeyMetadata ?? []) {
        if (key.AccessKeyId === accessKeyId) return { userName, status: key.Status };
      }
      marker = page.IsTruncated ? page.Marker : undefined;
    } while (marker);
    return RESOURCE_NOT_FOUND;
  }

  // ─── Identity (go-to-k/cdkd#4606) ────────────────────────────────

  /**
   * go-to-k/cdkd#4606: whether the access key a failed CREATE journaled (one
   * whose `Status: Inactive` wiring failed and whose cleanup delete failed
   * too) is the one the record under the same logical id holds (a fix-forward
   * that minted a new key there).
   *
   * The identity is the `AccessKeyId` IAM generates: the physical id the
   * create and the import record, unique and never reassigned, so two
   * distinct ids name two distinct keys. Both ids must have the
   * `CreateAccessKey` form (`AKIA` and 16 more characters), else `'unknown'`.
   * Equal ids are `'same'` without a read. After the region check (IAM is
   * global, but every identity read stays on the stack's own client), the
   * record's key must read back, listed by its owner, else `'unknown'`; the
   * journaled one is then `'different'` whether it reads back or IAM reports
   * it gone. A key IAM names no owner for, and any other read failure, is
   * `'unknown'` (a failure throws, which the caller reads as `'unknown'`).
   *
   * The type is never Cloud Control-routed (`disableCcApiFallback`), so every
   * journaled key reaches this method.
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
    const recordKey = await this.findAccessKey(record.physicalId);
    if (recordKey === undefined || recordKey === RESOURCE_NOT_FOUND) return 'unknown';
    // Gone (RESOURCE_NOT_FOUND) or listed by its owner: either way another key.
    const journaledKey = await this.findAccessKey(journaledPhysicalId);
    return journaledKey === undefined ? 'unknown' : 'different';
  }

  /**
   * `Serial` has no read API (it is a template-side replacement trigger, never
   * stored by IAM), so it can never be verified against AWS.
   */
  getDriftUnknownPaths(resourceType: string): string[] {
    if (resourceType === 'AWS::IAM::AccessKey') return ['Serial'];
    return [];
  }

  /**
   * Adopt an existing IAM access key into cdkd state.
   *
   * **Explicit override only** (`--resource <logicalId>=<AccessKeyId>`): the
   * template carries no property equal to the key id, and IAM access keys
   * support no tags. The override is verified via `GetAccessKeyLastUsed`.
   *
   * The imported record has NO cached `SecretAccessKey` (IAM never returns it
   * again), so `Fn::GetAtt [<key>, SecretAccessKey]` cannot resolve for an
   * imported key — mint a new key via replacement if the secret is needed.
   */
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (!input.knownPhysicalId) return null;
    try {
      await this.iamClient.send(
        new GetAccessKeyLastUsedCommand({ AccessKeyId: input.knownPhysicalId })
      );
      return {
        physicalId: input.knownPhysicalId,
        attributes: { Id: input.knownPhysicalId },
      };
    } catch (err) {
      if (err instanceof NoSuchEntityException) return null;
      throw err;
    }
  }
}

/** go-to-k/cdkd#8234: top-level keys readCurrentState reports whenever set. */
const ACCESS_KEY_READBACK_KEYS = ['Status', 'UserName'] as const;
