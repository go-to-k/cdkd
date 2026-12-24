import { noteRedactedSiblings, withoutSeenRedactedSiblings } from './redacted-siblings-seen.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import {
  noteAndMaskCreateOnlyCredentials,
  noteCreateOnlyCredentials,
} from '../../deployment/secret-redaction/create-only-credential-copies.js';
import type { S3StateBackend } from '../s3-state-backend.js';
import { timePhase, timePhaseSync } from '../../utils/phase-timings.js';
import {
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
} from '@aws-sdk/client-s3';
import {
  readOnlyStateVersionOf,
  stackInstanceIdCarriedFrom,
  stateSchemaVersionFor,
  type StackState,
} from '../../types/state.js';
import type { StateReadOptions } from './legacy.js';
import { notifyStateSaved } from '../create-token-ledger.js';
import { stateBodyText } from '../state-body-text.js';
import {
  displayAwsMessage,
  displayIdent,
  displaySafe,
  displayStackName,
  safeMsg,
  STACK_REF_MAX_CODE_POINTS,
} from '../../utils/display-safe.js';
import { describeAwsFailure, verboseAwareText } from '../../utils/aws-failure-text.js';
import { UNRENDERABLE } from '../lock-contention-message.js';
import { keyMayHaveVersions, listVersionedSubdirectories } from '../earlier-state-versions.js';
import { StateError, normalizeAwsError } from '../../utils/error-handler.js';
import { ACCESS_KEY } from '../kept-access-keys.js';
import { keepKeyEntries, keptKeysOfFiles } from './kept-keys.js';
import { awsEndpointOverrideActive } from '../../utils/aws-client-defaults.js';
import { missingStateBucketRemedy } from '../../utils/missing-state-bucket-remedy.js';
import { bodyMayCarryReferences, markTokenFreeState } from '../token-free-state.js';
import {
  errorDetail,
  type VerifyBucketExistsOptions,
  legacyProbeBelongsTo,
  STACK_INSTANCE_OBJECT_DESCRIPTION,
  STATE_RECORD_OBJECT_DESCRIPTION,
  isNoSuchKey,
} from './shared.js';

export async function verifyBucketExists(
  this: S3StateBackend,
  options: VerifyBucketExistsOptions = {}
): Promise<void> {
  // Always run: later state operations need this region-correct client. Only HeadBucket is
  // skippable.
  await this.ensureClientForBucket();
  if (options.existenceAlreadyProbed) {
    this.logger.debug(
      `Skipping the redundant HeadBucket on '${this.config.bucket}' — the default-name ` +
        `resolution already confirmed it exists with these credentials.`
    );
    return;
  }
  try {
    await this.s3Client.send(
      new HeadBucketCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
      })
    );
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === 'NotFound' || name === 'NoSuchBucket') {
      throw new StateError(
        `State bucket '${this.config.bucket}' does not exist. ` +
          (awsEndpointOverrideActive()
            ? missingStateBucketRemedy('it')
            : `Run ${proseQuoted(cdkdRemedy('cdkd bootstrap'))} to create it, or specify an existing bucket via ` +
              `--state-bucket, CDKD_STATE_BUCKET, or cdk.json context.cdkd.stateBucket.`),
        error instanceof Error ? error : undefined
      );
    }
    const normalized = normalizeAwsError(error, {
      bucket: this.config.bucket,
      operation: 'HeadBucket',
    });
    throw this.wrapS3Failure(
      normalized,
      (text) =>
        new StateError(`Failed to verify state bucket '${this.config.bucket}': ${text}`, normalized)
    );
  }
}

export async function stateExists(
  this: S3StateBackend,
  stackName: string,
  region: string
): Promise<boolean> {
  await this.ensureClientForBucket();
  const newKey = this.getStateKey(stackName, region);

  if (await this.headObject(newKey)) {
    return true;
  }

  return this.legacyBelongsToRegion(stackName, region);
}

/**
 * Unlike stateExists, a region-less legacy record belongs only to regionlessOwner, not to every
 * region.
 */
export async function stateExistsOwnedBy(
  this: S3StateBackend,
  stackName: string,
  region: string,
  regionlessOwner: string
): Promise<boolean> {
  await this.ensureClientForBucket();
  if (await this.headObject(this.getStateKey(stackName, region))) return true;
  const probe = await this.probeLegacyState(stackName);
  if (probe.kind === 'no-region') return region === regionlessOwner;
  // Fail closed: an unreadable owner must not read as unowned, or the stack is re-created in
  // another region.
  if (probe.kind === 'unreadable') {
    throw new Error(
      `The legacy state record for ${this.displayName(stackName)} cannot be read ` +
        `(${probe.reason}), so cdkd cannot tell which region it belongs to. ` +
        `Name the region with AWS_REGION to proceed.`
    );
  }
  return legacyProbeBelongsTo(probe, region);
}

export async function rawObjectExists(this: S3StateBackend, key: string): Promise<boolean> {
  await this.ensureClientForBucket();
  return this.headObject(key);
}

/** ETags keep their surrounding quotes: IfMatch requires them. */
export async function getState(
  this: S3StateBackend,
  stackName: string,
  region: string,
  options: StateReadOptions = {}
): Promise<{
  state: StackState;
  etag: string;
  migrationPending?: boolean;
  /** Raw, unvalidated body value (may not be a string): sanitize with displaySafe before rendering. */
  divergentBodyRegion?: unknown;
  bodyText?: string;
} | null> {
  await this.ensureClientForBucket();
  const newKey = this.getStateKey(stackName, region);
  const readAt = this.bodyGeneration(newKey);

  const shownStackName = this.displayName(stackName);
  const shownRegionName = displayIdent(region);

  try {
    this.logger.debug(`Getting state for stack: ${shownStackName} (${shownRegionName})`);

    const response = await this.s3Client.send(
      new GetObjectCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Key: newKey,
      })
    );

    if (!response.Body) {
      throw new StateError(
        `State file for stack ${shownStackName} (${shownRegionName}) has no body`
      );
    }
    if (!response.ETag) {
      throw new StateError(
        `State file for stack ${shownStackName} (${shownRegionName}) has no ETag`
      );
    }

    const bodyString = await response.Body.transformToString();
    this.noteBody(newKey, bodyString, readAt);
    const parsed = this.parseStateBody(bodyString, stackName, options);
    const { state, divergentBodyRegion } = this.adoptKeyRegion(
      parsed,
      region,
      shownStackName,
      shownRegionName
    );
    if (!bodyMayCarryReferences(bodyString)) markTokenFreeState(state);
    noteCreateOnlyCredentials(state);
    noteRedactedSiblings(this.redactedSiblingsSeen, stackName, region, state);
    this.logger.debug(
      `Retrieved state: ${shownStackName} (${shownRegionName}), ETag: ${response.ETag}`
    );
    return {
      state,
      etag: response.ETag,
      ...(divergentBodyRegion !== undefined && { divergentBodyRegion }),
      ...(options.retainBodyText === true && state === parsed && { bodyText: bodyString }),
    };
  } catch (error) {
    if (!isNoSuchKey(error)) {
      if (error instanceof StateError) throw error;
      throw this.wrapS3Failure(
        error,
        (text) =>
          new StateError(
            `Failed to get state for stack ${shownStackName} (${shownRegionName}): ${text}`,
            error instanceof Error ? error : undefined
          )
      );
    }
    this.noteBody(newKey, null, readAt);
    this.logger.debug(`No state at new key for stack: ${shownStackName} (${shownRegionName})`);
  }

  const legacy = await this.tryGetLegacy(stackName, region, options);
  if (legacy) {
    // Build the key from the real name, then sanitize; building from a sanitized name yields a
    // wrong key.
    const shownKey = displayIdent(this.getLegacyStateKey(stackName), {
      maxCodePoints: STACK_REF_MAX_CODE_POINTS,
    });
    this.logger.warn(
      `Loaded legacy state for stack ${shownStackName} from ${shownKey}. ` +
        `It will be migrated to the region-scoped layout on next save.`
    );
    noteCreateOnlyCredentials(legacy.state);
    noteRedactedSiblings(this.redactedSiblingsSeen, stackName, region, legacy.state);
    return { ...legacy, migrationPending: true };
  }

  return null;
}

/**
 * Bodies this process may have written; a 412 retry may overwrite only these. Module-level to span
 * backends; dropping old ones is safe.
 */
const ownStateWrites = new Map<string, { landed?: string; mayHaveLanded: string[] }>();
const MAX_MAY_HAVE_LANDED = 4;

function putMayHaveLanded(error: unknown): boolean {
  const { name, $metadata } = (error ?? {}) as {
    name?: unknown;
    $metadata?: { attempts?: unknown };
  };
  if (name !== 'PreconditionFailed') return true;
  // A 412 may still follow an applied write if the SDK retried internally.
  return typeof $metadata?.attempts !== 'number' || $metadata.attempts > 1;
}

function ownStateWriteSlot(bucket: string, key: string): string {
  return `${bucket}/${key}`;
}

export type OwnStateWriteRead =
  | { kind: 'own'; etag: string }
  | { kind: 'foreign' }
  | { kind: 'absent' }
  | { kind: 'unreadable'; error: unknown };

export async function readOwnStateWrite(
  this: S3StateBackend,
  stackName: string,
  region: string
): Promise<OwnStateWriteRead> {
  try {
    await this.ensureClientForBucket();
    const key = this.getStateKey(stackName, region);
    const sent = ownStateWrites.get(ownStateWriteSlot(this.config.bucket, key));
    if (sent === undefined) return { kind: 'foreign' };
    const response = await this.s3Client.send(
      new GetObjectCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Key: key,
      })
    );
    if (!response.Body || !response.ETag) {
      return { kind: 'unreadable', error: new Error('the state record has no body or ETag') };
    }
    const body = await response.Body.transformToString();
    return body === sent.landed || sent.mayHaveLanded.includes(body)
      ? { kind: 'own', etag: response.ETag }
      : { kind: 'foreign' };
  } catch (error) {
    if (isNoSuchKey(error)) return { kind: 'absent' };
    return { kind: 'unreadable', error };
  }
}

export async function saveState(
  this: S3StateBackend,
  stackName: string,
  region: string,
  state: StackState,
  options: {
    expectedEtag?: string;
    migrateLegacy?: boolean;
    /** Await the promise before releasing the stack lock: it deletes a sibling key. */
    deferCleanup?: (cleanup: Promise<void>) => void;
  } = {}
): Promise<string> {
  const newerVersion = readOnlyStateVersionOf(state);
  if (newerVersion !== undefined) {
    throw new StateError(
      `Refusing to save state for stack ${this.displayName(stackName)}: it was read from a record ` +
        `written by a newer cdkd (state schema version ${newerVersion}), ` +
        `which this cdkd binary can read but must not write. ` +
        `Upgrade cdkd to a version that supports schema ${newerVersion}.`
    );
  }
  await this.ensureClientForBucket();
  const newKey = this.getStateKey(stackName, region);
  const { expectedEtag, migrateLegacy } = options;

  // minReaderVersion is dropped on purpose: absent means the stamped version is the oldest reader.
  const { minReaderVersion: _minReaderVersion, ...stateFields } = state;
  const unmasked: StackState = {
    ...stateFields,
    ...stackInstanceIdCarriedFrom(state),
    version: stateSchemaVersionFor(state),
    stackName,
    region,
  };
  const body = noteAndMaskCreateOnlyCredentials(
    withoutSeenRedactedSiblings(this.redactedSiblingsSeen, stackName, region, unmasked)
  );
  const ownWriteSlot = ownStateWriteSlot(this.config.bucket, newKey);
  let bodySent: string | undefined;

  try {
    this.logger.debug(
      `Saving state: ${this.stackRef(stackName, region)}${expectedEtag ? `, expected ETag: ${expectedEtag}` : ''}`
    );

    const bodyString = timePhaseSync('state saves (every stack)', 'serialize', () =>
      stateBodyText(body)
    );
    bodySent = bodyString;
    const response = await timePhase('state saves (every stack)', 'put state.json', async () =>
      this.s3Client.send(
        new PutObjectCommand({
          Bucket: this.config.bucket,
          ...(await this.ownerParam()),
          Key: newKey,
          Body: bodyString,
          ContentLength: Buffer.byteLength(bodyString),
          ContentType: 'application/json',
          // The legacy ETag belongs to a different key.
          ...(!migrateLegacy && expectedEtag && { IfMatch: expectedEtag }),
        })
      )
    );

    if (!response.ETag) {
      throw new StateError(
        `No ETag returned after saving state for stack ${this.stackRef(stackName, region)}`
      );
    }
    ownStateWrites.set(ownWriteSlot, { landed: bodyString, mayHaveLanded: [] });
    this.noteBody(newKey, bodyString);
    this.logger.debug(
      `State saved: ${this.stackRef(stackName, region)}, new ETag: ${response.ETag}`
    );

    if (migrateLegacy) {
      try {
        await this.s3Client.send(
          new DeleteObjectCommand({
            Bucket: this.config.bucket,
            ...(await this.ownerParam()),
            Key: this.getLegacyStateKey(stackName),
          })
        );
        this.logger.info(
          `Migrated state for stack ${this.displayName(stackName)} to region-scoped layout (${displayIdent(region)})`
        );
      } catch (deleteError) {
        this.logger.warn(
          `Migrated stack ${this.displayName(stackName)} to new key, but failed to delete legacy key: ` +
            `${errorDetail(deleteError)}`
        );
      }
    }

    // Delete the sibling only if the saved body carries its id; otherwise a re-run still needs it.
    // Never rejects.
    const siblingKey = this.getStackInstanceKey(stackName, region);
    const pendingId = this.pendingStackInstanceSiblings.get(siblingKey);
    let siblingCleanup: Promise<void> | undefined;
    if (pendingId !== undefined && body.stackInstanceId === pendingId) {
      this.pendingStackInstanceSiblings.delete(siblingKey);
      siblingCleanup = timePhase(
        'state saves (every stack)',
        'after save: drop instance-id sibling',
        () => this.dropStackInstanceSiblingAfterSave(stackName, region)
      );
      if (options.deferCleanup !== undefined) options.deferCleanup(siblingCleanup);
    }
    await timePhase('state saves (every stack)', 'after save: ledger mark', () =>
      notifyStateSaved(stackName, region)
    );
    if (options.deferCleanup === undefined) await siblingCleanup;
    return response.ETag;
  } catch (error) {
    this.noteBody(newKey, undefined);
    const sent = ownStateWrites.get(ownWriteSlot) ?? { mayHaveLanded: [] };
    if (
      bodySent !== undefined &&
      putMayHaveLanded(error) &&
      sent.landed !== bodySent &&
      !sent.mayHaveLanded.includes(bodySent)
    ) {
      sent.mayHaveLanded.push(bodySent);
      if (sent.mayHaveLanded.length > MAX_MAY_HAVE_LANDED) sent.mayHaveLanded.shift();
      ownStateWrites.set(ownWriteSlot, sent);
    }
    if ((error as { name: string }).name === 'PreconditionFailed') {
      throw new StateError(
        `State has been modified by another process. Expected ETag: ${expectedEtag}, but state has changed.`,
        error instanceof Error ? error : undefined
      );
    }

    const normalized = normalizeAwsError(error, {
      bucket: this.config.bucket,
      operation: 'PutObject',
    });
    throw this.wrapS3Failure(
      normalized,
      (text) =>
        new StateError(
          `Failed to save state for stack ${this.stackRef(stackName, region)}: ${text}`,
          normalized
        )
    );
  }
}

async function forgetDeletedKeys(
  backend: S3StateBackend,
  stackName: string,
  region: string,
  deleted: ReadonlySet<string>
): Promise<void> {
  try {
    const entries = (await backend.loadRetainedRecord(stackName, region)) ?? [];
    const left = entries.filter((e) => e.resourceType !== ACCESS_KEY || !deleted.has(e.physicalId));
    if (left.length === entries.length) return;
    await backend.saveRetainedResources(stackName, region, left, { forgetKeptKeys: true });
  } catch (error) {
    // A leftover entry names a key that no longer exists; it must not stop the destroy.
    backend.logger.debug(
      safeMsg`Could not drop deleted keys from retained.json: ${displayAwsMessage(describeAwsFailure(error).detail)}`
    );
  }
}

/** Keeps earlier record versions for recovery; only `cdkd state destroy` purges them. */
export async function deleteState(
  this: S3StateBackend,
  stackName: string,
  region: string,
  /** `forgetKeptKeys`: drop the stack's kept access keys with it (whole-stack `state orphan`). */
  options: {
    forgetKeptKeys?: boolean;
    /** Key ids this run deleted: the stored record may still name them. */
    deletedKeys?: ReadonlySet<string>;
  } = {}
): Promise<void> {
  await this.ensureClientForBucket();
  // First, fail-closed: the record and journal may be the last record of a key cdkd kept.
  if (options.forgetKeptKeys !== true) {
    const kept = await keptKeysOfFiles(this, stackName, region, [
      { key: this.getStateKey(stackName, region), kind: 'state' },
      { key: this.rollbackJournalKey(stackName, region), kind: 'journal' },
    ]);
    const live = kept.filter((entry) => options.deletedKeys?.has(entry.physicalId) !== true);
    await keepKeyEntries(this, stackName, region, live);
    if (options.deletedKeys?.size) {
      await forgetDeletedKeys(this, stackName, region, options.deletedKeys);
    }
  }
  // Ledger first, fail-closed: one outliving its record would hand kept resources' create tokens
  // to the next deploy.
  await this.deleteCreateTokenLedger(stackName, region);
  // Fail-closed: a surviving write-ahead id would make a recreated stack ask for its predecessor's
  // names.
  await this.deleteStackInstanceSibling(stackName, region);
  try {
    this.logger.debug(`Deleting state: ${this.stackRef(stackName, region)}`);

    await this.s3Client.send(
      new DeleteObjectCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Key: this.getStateKey(stackName, region),
      })
    );

    const legacyProbe = await this.probeLegacyState(stackName);
    if (legacyProbe.kind === 'unreadable') {
      // Keep this warning to the bare fact: an S3 key or pasteable command would embed an unsafe
      // or altered stack name.
      const safeName = this.displayName(stackName);
      this.logger.warn(
        `Could not read the legacy state record for ${safeName} while cleaning up ` +
          `(${legacyProbe.reason}). If one exists it was left in place.` +
          safeMsg`${verboseAwareText(' Re-run with --verbose for the details.', ' The details are in the debug output.')}`
      );
    }
    if (legacyProbeBelongsTo(legacyProbe, region)) {
      await this.s3Client.send(
        new DeleteObjectCommand({
          Bucket: this.config.bucket,
          ...(await this.ownerParam()),
          Key: this.getLegacyStateKey(stackName),
        })
      );
      this.logger.debug(`Deleted legacy state for stack: ${this.displayName(stackName)}`);
    }

    this.logger.debug(`State deleted: ${this.stackRef(stackName, region)}`);
  } catch (error) {
    const normalized = normalizeAwsError(error, {
      bucket: this.config.bucket,
      operation: 'DeleteObject',
    });
    throw this.wrapS3Failure(
      normalized,
      (text) =>
        new StateError(
          `Failed to delete state for stack ${this.stackRef(stackName, region)}: ${text}`,
          normalized
        )
    );
  } finally {
    // finally: the journal (may hold secrets) is swept even if a state delete throws. Not earlier,
    // or state could outlive its journal. Its kept keys were kept (or forgotten) above.
    this.noteBody(this.getStateKey(stackName, region), undefined);
    await Promise.all([
      this.deleteRollbackJournal(stackName, region, { keysKept: true }),
      this.purgeNoncurrentVersions([this.getStackInstanceKey(stackName, region)], {
        objectDescription: STACK_INSTANCE_OBJECT_DESCRIPTION,
      }),
    ]);
  }
}

/**
 * Call only after the kept-resource record is written: the name guard reads old versions until
 * then. Never throws.
 */
export async function purgeDeletedStateHistory(
  this: S3StateBackend,
  stackName: string,
  region: string
): Promise<void> {
  try {
    await this.ensureClientForBucket();
    const stateKey = this.getStateKey(stackName, region);
    const shown = displayStackName(stackName);
    let recordBack: boolean;
    try {
      recordBack = await this.headObject(stateKey);
    } catch {
      recordBack = true;
    }
    if (recordBack) {
      this.logger.warn(
        safeMsg`Kept the earlier versions of the state record for ${shown}: the record exists again, or its absence could not be confirmed, so they may belong to a live record.`
      );
      return;
    }
    const keys = [stateKey];
    const legacyKey = this.getLegacyStateKey(stackName);
    const mayHave = (key: string): Promise<boolean> =>
      keyMayHaveVersions(this.s3Client, this.config.bucket, () => this.ownerParam(), key);
    if (await mayHave(legacyKey)) {
      const legacyProbe = await this.probeLegacyState(stackName);
      const keptBecause =
        legacyProbe.kind === 'unreadable'
          ? `the legacy record could not be read (${legacyProbe.reason})`
          : legacyProbe.kind !== 'absent'
            ? 'its current body belongs to another record of the stack'
            : await this.otherRegionHistoryState(stackName, region, mayHave);
      if (keptBecause === 'none') {
        keys.push(legacyKey);
      } else {
        const why =
          keptBecause === 'exists'
            ? "another region of the stack still has state record versions, current or earlier, and the legacy versions may be that region's"
            : keptBecause === 'unknown'
              ? "could not list the stack's other regions to confirm none of them still owns that history"
              : keptBecause;
        this.logger.warn(
          safeMsg`Kept the earlier versions of the legacy state record for ${shown}: ${why}. cdkd state destroy purges them only once no other region of the stack has state record versions and the legacy record can be read; otherwise delete them by hand.`
        );
      }
    }
    await this.purgeNoncurrentVersions(keys, {
      objectDescription: STATE_RECORD_OBJECT_DESCRIPTION,
    });
  } catch (error) {
    this.logger.warn(
      safeMsg`Could not purge the earlier versions of the state record for ${displayStackName(stackName)}: ${describeAwsFailure(error).summary}. They remain readable via GetObject with a VersionId.`
    );
  }
}

export async function otherRegionHistoryState(
  this: S3StateBackend,
  stackName: string,
  region: string,
  mayHave: (key: string) => Promise<boolean>
): Promise<'none' | 'exists' | 'unknown'> {
  const stackPrefix = `${this.config.prefix}/${stackName}/`;
  try {
    // Must be a VERSION listing: a region whose keys are all behind delete markers has no current
    // object.
    const regions = (
      await listVersionedSubdirectories(
        this.s3Client,
        this.config.bucket,
        () => this.ownerParam(),
        stackPrefix
      )
    ).filter((segment) => segment !== region);
    for (const other of regions) {
      if (await mayHave(this.getStateKey(stackName, other))) return 'exists';
    }
    return 'none';
  } catch (error) {
    this.logger.debug(
      safeMsg`Could not list the other regions of ${displayStackName(stackName)}: ${displaySafe(describeAwsFailure(error).detail, { asciiOnly: true }) || UNRENDERABLE}`
    );
    return 'unknown';
  }
}

/**
 * Unconditional: a region-less ref may still name a region (unreadable body). Only for callers
 * removing every record of the name.
 */
export async function deleteLegacyState(this: S3StateBackend, stackName: string): Promise<void> {
  await this.ensureClientForBucket();
  const key = this.getLegacyStateKey(stackName);
  try {
    const safeStack = displayStackName(stackName);
    this.logger.debug(
      `Deleting legacy state: ${safeStack} (${displayIdent(key, { maxCodePoints: STACK_REF_MAX_CODE_POINTS })})`
    );
    await this.s3Client.send(
      new DeleteObjectCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Key: key,
      })
    );
    this.logger.debug(`Legacy state deleted: ${safeStack}`);
  } catch (error) {
    const normalized = normalizeAwsError(error, {
      bucket: this.config.bucket,
      operation: 'DeleteObject',
    });
    throw this.wrapS3Failure(
      normalized,
      (text) =>
        new StateError(
          `Failed to delete legacy state for stack ${displayStackName(stackName)}: ${text}`,
          normalized
        )
    );
  }
}
