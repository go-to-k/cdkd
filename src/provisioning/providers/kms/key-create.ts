import type { KMSProvider } from '../kms-provider.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import {
  createKeyLatch,
  keysCreatedByThisProcess,
  pendingKeys,
  supersededAttempts,
  RESUMABLE_KEY_STATES,
  MAX_ORPHAN_DESCRIBES,
  MAX_LIST_KEYS_PAGES,
  MAX_REPORTED_ORPHANS,
  templateBool,
  keyCreatePreflight,
  isPendingDeletionKeyState,
} from './shared.js';
import {
  CreateKeyCommand,
  DescribeKeyCommand,
  EnableKeyRotationCommand,
  DisableKeyCommand,
  ListKeysCommand,
  type CreateKeyCommandInput,
  type CreateKeyCommandOutput,
  type KeyMetadata,
  type KeyUsageType,
  type KeySpec,
  type OriginType,
} from '@aws-sdk/client-kms';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { ResourceCreateResult } from '../../../types/resource.js';
import {
  markAuxiliaryFailure,
  markCreatedBeforeFailure,
  markSupersedesEarlierCreate,
} from '../../auxiliary-failure.js';
import { reportCreatedResource } from '../../created-resource-sink.js';
import { createHash } from 'node:crypto';
import {
  AMBIGUOUS_LATCH_TTL_MS,
  ambiguousAttemptLead,
  createAttemptKey,
  isInsideWindow,
  replayedSendWindow,
  setBounded,
  type AmbiguousCreateWindow,
} from '../ambiguous-create.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { isThrottlingError, isTransientServerError } from '../../../deployment/retryable-errors.js';

export async function createKey(
  this: KMSProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  mask: ((text: string) => string) | undefined
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating KMS Key ${logicalId}`);
  const { tags } = keyCreatePreflight(logicalId, resourceType, properties);

  const description = properties['Description'] as string | undefined;
  const keyPolicy = properties['KeyPolicy'];
  const keySpec = properties['KeySpec'] as string | undefined;
  const keyUsage = properties['KeyUsage'] as string | undefined;
  const enableKeyRotation = templateBool(properties['EnableKeyRotation']);
  const multiRegion = templateBool(properties['MultiRegion']);
  const origin = properties['Origin'] as string | undefined;
  const bypassPolicyLockoutSafetyCheck = templateBool(properties['BypassPolicyLockoutSafetyCheck']);

  const input: CreateKeyCommandInput = {
    Description: description,
    KeySpec: keySpec as KeySpec,
    KeyUsage: keyUsage as KeyUsageType,
    Policy: keyPolicy
      ? typeof keyPolicy === 'string'
        ? keyPolicy
        : JSON.stringify(keyPolicy)
      : undefined,
    Tags:
      properties['Tags'] !== undefined && properties['Tags'] !== null
        ? tags.map((t) => ({ TagKey: t.Key, TagValue: t.Value }))
        : undefined,
    MultiRegion: multiRegion,
    Origin: origin as OriginType | undefined,
    BypassPolicyLockoutSafetyCheck: bypassPolicyLockoutSafetyCheck,
  };
  const attemptKey = createAttemptKey('CreateKey', logicalId);
  // Hash, don't store, the input (secrets). Include follow-up switches, since resume never undoes
  // them; omit the rotation period, which resume re-sends.
  const inputDigest = createHash('sha256')
    .update(
      JSON.stringify({
        input,
        enableKeyRotation: enableKeyRotation === true,
        enabled: templateBool(properties['Enabled']) !== false,
      })
    )
    .digest('hex');

  let createdKeyId: string | undefined;
  let supersededPending = false;
  try {
    const resumed = await this.resumeKeyFromFailedAttempt(logicalId, attemptKey, inputDigest);
    let keyId: string;
    let keyArn: string;
    if (resumed && resumed !== 'superseded') {
      ({ keyId, keyArn } = resumed);
    } else {
      const orphanWindow = createKeyLatch.take(logicalId);
      if (orphanWindow !== undefined) {
        await this.reportPossibleOrphanKeys(logicalId, input, orphanWindow);
      }
      const attemptStartMs = Date.now();
      let result: CreateKeyCommandOutput;
      try {
        result = await this.getCreateClient().send(new CreateKeyCommand(input));
      } catch (error) {
        createKeyLatch.noteFailure(logicalId, error, attemptStartMs, orphanWindow);
        throw error;
      }
      keyId = result.KeyMetadata!.KeyId!;
      keyArn = result.KeyMetadata!.Arn!;
      // Remember the key BEFORE the follow-up calls, so a retry resumes it instead of creating a
      // second one.
      setBounded(pendingKeys, attemptKey, { keyId, keyArn, inputDigest, heldAtMs: Date.now() });
      // Set before the lookup below, so a throw there still marks the key created.
      createdKeyId = keyId;
      reportCreatedResource(logicalId, resourceType, keyId);
      const declinedAtMs = supersededAttempts.get(attemptKey);
      supersededAttempts.delete(attemptKey);
      supersededPending =
        declinedAtMs !== undefined && Date.now() - declinedAtMs <= AMBIGUOUS_LATCH_TTL_MS;
      const replayWindow = replayedSendWindow(result, attemptStartMs);
      if (replayWindow !== undefined) {
        await this.reportPossibleOrphanKeys(logicalId, input, replayWindow);
      }
    }

    createdKeyId = keyId;
    reportCreatedResource(logicalId, resourceType, keyId);

    if (enableKeyRotation === true) {
      const rotationPeriodInDays = properties['RotationPeriodInDays'] as number | undefined;
      this.logger.debug(`Enabling key rotation for KMS Key ${logicalId}`);
      await this.getClient().send(
        new EnableKeyRotationCommand({
          KeyId: keyId,
          ...(rotationPeriodInDays !== undefined && {
            RotationPeriodInDays: rotationPeriodInDays,
          }),
        })
      );
    }

    const enabled = templateBool(properties['Enabled']);
    if (enabled === false) {
      this.logger.debug(`Disabling KMS Key ${logicalId}`);
      await this.getClient().send(new DisableKeyCommand({ KeyId: keyId }));
    }

    this.logger.debug(`Successfully created KMS Key ${logicalId}: ${keyId}`);
    pendingKeys.delete(attemptKey);
    keysCreatedByThisProcess.add(keyId);

    return {
      physicalId: keyId,
      attributes: {
        Arn: keyArn,
        KeyId: keyId,
      },
    };
  } catch (error) {
    if (createdKeyId !== undefined) {
      markAuxiliaryFailure(error, logicalId);
      const aws = pasteableAwsCommand();
      const region = await this.regionArg(aws);
      this.logger.warn(
        safeMsg`KMS key ${createdKeyId} was created for ${logicalId}, but a follow-up call failed. A retry of this create reuses that key instead of creating another, so do not delete it while the deploy is still retrying. If the deploy then FAILS (outside a rollback's re-create), its rollback journal records the key for ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')} to schedule its deletion; otherwise schedule it yourself with: ${aws`aws kms schedule-key-deletion --key-id ${createdKeyId}${region} --pending-window-in-days 7`.render()}`
      );
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create KMS Key ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
    if (createdKeyId !== undefined) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, createdKeyId);
      if (supersededPending) markSupersedesEarlierCreate(thrown);
    }
    throw thrown;
  }
}

/**
 * Without --region a pasted command reports a false "no orphan". Use the caller's `aws` tag, or
 * the command is withheld.
 */
export async function regionArg(
  this: KMSProvider,
  aws: ReturnType<typeof pasteableAwsCommand>
): Promise<ReturnType<ReturnType<typeof pasteableAwsCommand>>> {
  let region: string | undefined;
  try {
    region = await this.getClient().config.region();
  } catch {
    region = undefined;
  }
  return region ? aws` --region ${region}` : aws``;
}

/**
 * A transient DescribeKey failure must rethrow with the key still pending, so the next retry
 * resumes it.
 */
export async function resumeKeyFromFailedAttempt(
  this: KMSProvider,
  logicalId: string,
  attemptKey: string,
  inputDigest: string
): Promise<{ keyId: string; keyArn: string } | 'superseded' | undefined> {
  const pending = pendingKeys.get(attemptKey);
  if (!pending) return undefined;
  pendingKeys.delete(attemptKey);
  if (Date.now() - pending.heldAtMs > AMBIGUOUS_LATCH_TTL_MS) return undefined;
  const aws = pasteableAwsCommand();
  const region = await this.regionArg(aws);
  const deletion =
    aws`aws kms schedule-key-deletion --key-id ${pending.keyId}${region} --pending-window-in-days 7`.render();
  const notReused = (reason: string): 'superseded' => {
    this.logger.warn(
      safeMsg`KMS key ${pending.keyId} was created for ${logicalId} by an earlier attempt of this deploy, but ${reason}, so this attempt creates a new key and that one is not recorded in cdkd state. If it is unused, schedule its deletion with: ${deletion}`
    );
    setBounded(supersededAttempts, attemptKey, Date.now());
    return 'superseded';
  };
  if (pending.inputDigest !== inputDigest) {
    return notReused('this attempt was asked for a key with different inputs');
  }
  let metadata: KeyMetadata | undefined;
  try {
    metadata = (await this.getClient().send(new DescribeKeyCommand({ KeyId: pending.keyId })))
      .KeyMetadata;
  } catch (error) {
    if (isTransientServerError(error) || isThrottlingError(error)) {
      setBounded(pendingKeys, attemptKey, pending);
      throw error;
    }
    const failure = describeAwsFailure(error);
    this.logger.debug(safeMsg`DescribeKey ${pending.keyId} failed with: ${failure.detail}`);
    return notReused(`reading it back failed (${failure.summary})`);
  }
  if (!metadata?.KeyState || !RESUMABLE_KEY_STATES.has(metadata.KeyState)) {
    return notReused(`it is ${metadata?.KeyState ?? 'in an unreadable state'}`);
  }
  setBounded(pendingKeys, attemptKey, pending);
  this.logger.debug(
    safeMsg`Reusing KMS key ${pending.keyId}, which an earlier attempt at ${logicalId} created before a follow-up call failed`
  );
  return { keyId: pending.keyId, keyArn: metadata.Arn ?? pending.keyArn };
}

/**
 * Detection only: never adopt or delete a candidate key, as a wrong match would schedule another
 * key's deletion.
 */
export async function reportPossibleOrphanKeys(
  this: KMSProvider,
  logicalId: string,
  input: CreateKeyCommandInput,
  window: AmbiguousCreateWindow
): Promise<void> {
  const since = new Date(window.floorMs).toISOString();
  const until = new Date(window.ceilingMs).toISOString();
  const lead = ambiguousAttemptLead('CreateKey', logicalId, window);
  const pendingIds = new Set([...pendingKeys.values()].map((entry) => entry.keyId));
  const ids: string[] = [];
  let listTruncated = false;
  try {
    let marker: string | undefined;
    let pages = 0;
    do {
      const page = await this.getClient().send(
        new ListKeysCommand({ Limit: 1000, ...(marker && { Marker: marker }) })
      );
      for (const key of page.Keys ?? []) {
        if (key.KeyId && !keysCreatedByThisProcess.has(key.KeyId) && !pendingIds.has(key.KeyId)) {
          ids.push(key.KeyId);
        }
      }
      marker = page.Truncated ? page.NextMarker : undefined;
      pages++;
    } while (marker && pages < MAX_LIST_KEYS_PAGES);
    listTruncated = marker !== undefined;
  } catch (error) {
    const failure = describeAwsFailure(error);
    this.logger.debug(safeMsg`ListKeys failed with: ${failure.detail}`);
    this.logger.warn(
      safeMsg`${lead}, so KMS may have created a key that no cdkd state records, and cdkd could not list keys to look for it (${failure.summary}). Check the account's customer managed keys created between ${since} and ${until}.`
    );
    return;
  }

  const describable = ids.slice(-MAX_ORPHAN_DESCRIBES).reverse();
  let unreadable = 0;
  const candidates: string[] = [];
  const wanted = {
    keySpec: input.KeySpec ?? 'SYMMETRIC_DEFAULT',
    keyUsage: input.KeyUsage ?? 'ENCRYPT_DECRYPT',
    origin: input.Origin ?? 'AWS_KMS',
    multiRegion: input.MultiRegion === true,
    description: input.Description ?? '',
  };
  for (let i = 0; i < describable.length; i += 10) {
    const batch = describable.slice(i, i + 10);
    const results = await Promise.all(
      batch.map(async (keyId) => {
        try {
          return (await this.getClient().send(new DescribeKeyCommand({ KeyId: keyId })))
            .KeyMetadata;
        } catch {
          unreadable++;
          return undefined;
        }
      })
    );
    for (const md of results) {
      if (
        md?.KeyId &&
        md.KeyManager === 'CUSTOMER' &&
        isInsideWindow(md.CreationDate, window) &&
        !isPendingDeletionKeyState(md.KeyState) &&
        (md.KeySpec ?? 'SYMMETRIC_DEFAULT') === wanted.keySpec &&
        (md.KeyUsage ?? 'ENCRYPT_DECRYPT') === wanted.keyUsage &&
        (md.Origin ?? 'AWS_KMS') === wanted.origin &&
        (md.MultiRegion === true) === wanted.multiRegion &&
        (md.Description ?? '') === wanted.description
      ) {
        candidates.push(md.KeyId);
      }
    }
  }

  const gaps = [
    ...(listTruncated ? [`the key list was cut at ${MAX_LIST_KEYS_PAGES} pages`] : []),
    ...(ids.length > describable.length
      ? [
          `${ids.length - describable.length} key(s) were beyond its ${MAX_ORPHAN_DESCRIBES}-key limit`,
        ]
      : []),
    ...(unreadable > 0 ? [`${unreadable} could not be read`] : []),
  ];
  const incomplete = gaps.length > 0 ? ` The search was incomplete: ${gaps.join(', ')}.` : '';
  if (candidates.length === 0) {
    // ListKeys is eventually consistent: claim only that no LISTED key matched.
    const line = safeMsg`${lead}; no listed customer managed key matching it was created between ${since} and ${until}.${incomplete}`;
    if (incomplete) {
      this.logger.warn(line);
    } else {
      this.logger.debug(line);
    }
    return;
  }
  const aws = pasteableAwsCommand();
  const region = await this.regionArg(aws);
  const shown = candidates.slice(0, MAX_REPORTED_ORPHANS);
  // Put the read commands before the deletion commands: a candidate may be another stack's key
  // with the same settings.
  const inspect = shown
    .map((keyId) => aws`aws kms describe-key --key-id ${keyId}${region}`.render())
    .join(' ; ');
  const deletion = shown
    .map((keyId) =>
      aws`aws kms schedule-key-deletion --key-id ${keyId}${region} --pending-window-in-days 7`.render()
    )
    .join(' ; ');
  this.logger.warn(
    safeMsg`${lead}, and KMS may have created a key then that no cdkd state records. ${candidates.length} customer managed key(s) created between ${since} and ${until} match this key's settings: ${shown.join(', ')}${candidates.length > shown.length ? ', ...' : ''}. cdkd does not adopt or delete them, because a key has no name or token that ties it to ${logicalId} -- another key with the same settings is indistinguishable. ${window.replayedInSend === true ? 'cdkd recorded the key the create returned, so the orphan (if any) and that key both exist.' : 'Creating a new key now, so the orphan (if any) and the new key will both exist.'} First inspect each candidate: ${inspect}. Only after confirming a key is this deploy's orphan and no other deploy uses it, schedule its deletion: ${deletion}.${incomplete}`
  );
}
