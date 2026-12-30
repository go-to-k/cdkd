import { S3Client, ListObjectsV2Command } from '@aws-sdk/client-s3';
import type { ResourceState, StackState } from '../types/state.js';
import type { StateBackendConfig } from '../types/config.js';
import type {
  ImportedResourceMark,
  RollbackJournal,
  RollbackJournalSegment,
  RestoredMoves,
  HeldCopies,
  RestoredRecords,
} from '../types/rollback-journal.js';
import type { CreateTokenLedgerDoc } from './create-token-ledger.js';
import { bodyVerdict, type BodyVerdict } from './kept-access-keys.js';
import { stackLockEpoch } from './stack-lock-epochs.js';
import type { StackInstanceIdentity } from './stack-instance-id.js';
import type { CompletedOperation, FailedOperation } from '../deployment/rollback-executor.js';
import { getLogger } from '../utils/logger.js';
import {
  createTokenLedgerKey,
  legacyStateKey,
  refactorMarkerKey,
  registryMarkerKey,
  retainedKey,
  rollbackJournalKey,
  stackInstanceKey,
  stateKey,
} from './state-key-layout.js';
import { expectedOwnerParam } from '../utils/expected-bucket-owner.js';
import { LISTING_ENCODING_TYPE } from '../utils/s3-listing-keys.js';
import {
  CrossPrefixReadError,
  recordCanOwnResources,
  type RecordUnderPrefix,
} from './cross-prefix-stack-scan.js';
import {
  displayIdent,
  displaySafe,
  displayStackName,
  safeMsg,
  STACK_REF_MAX_CODE_POINTS,
} from '../utils/display-safe.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { markRedactedCause } from '../deployment/retryable-errors/marks.js';
import { currentLogLineMasker } from '../utils/log-line-masker.js';
import { describeJsonParseFailure, utf8ByteLength } from '../utils/json-parse-failure.js';
import { UNRENDERABLE } from './lock-contention-message.js';
import type { EarlierStateRecord } from './earlier-state-versions.js';
import { StateError } from '../utils/error-handler.js';
import {
  purgeNoncurrentVersionsUnderPrefix,
  type NoncurrentVersionPurgeOptions,
  type PrefixPurgeResult,
} from './s3-noncurrent-version-purge.js';
import {
  errorDetail,
  type StackStateRef,
  type S3ClientOptions,
  type VerifyBucketExistsOptions,
  type LegacyStateProbe,
  ROLLBACK_JOURNAL_OBJECT_DESCRIPTION,
  type RetainedResource,
} from './s3-state-backend/shared.js';
import {
  clientForScan,
  warmConnections,
  ensureClientForBucket,
  headObject,
} from './s3-state-backend/client.js';
import {
  verifyBucketExists,
  stateExists,
  stateExistsOwnedBy,
  rawObjectExists,
  getState,
  saveState,
  readOwnStateWrite,
  type OwnStateWriteRead,
  deleteState,
  purgeDeletedStateHistory,
  otherRegionHistoryState,
  deleteLegacyState,
} from './s3-state-backend/state-record.js';
import {
  listNestedStackNames,
  listStacks,
  listTopLevelPrefixes,
  putRawObject,
  rewriteRawObjectIfUnchanged,
  earlierStateResources,
  stateVersionsBefore,
  lockUnderPrefix,
  getRawObject,
  listRawKeys,
  listRawObjects,
  deleteRawObjects,
  purgeNoncurrentVersions,
} from './s3-state-backend/listing.js';
import type { ListRawObjectsOptions } from './s3-state-backend/listing.js';
import {
  loadRetainedResources,
  loadRetainedRecord,
  ensureRetainedTombstone,
  saveRetainedResources,
  getRefactorMarker,
  saveRefactorMarker,
  getRegistryMarker,
  claimRegistryMarker,
  releaseRegistryMarker,
} from './s3-state-backend/markers.js';
import {
  loadCreateTokenLedger,
  saveCreateTokenLedger,
  rotateCreateTokenNonce,
  deleteCreateTokenLedger,
  stackInstanceIdForFirstWrite,
  stackInstanceSiblingError,
  prefetchStackInstanceSibling,
  peekStackInstanceSibling,
  readSiblingId,
  readSiblingIdentity,
  readStackInstanceSibling,
  deleteStackInstanceSibling,
  dropStackInstanceSiblingAfterSave,
} from './s3-state-backend/sidecars.js';
import {
  loadRollbackJournal,
  appendRollbackJournalSegment,
  setRollbackJournalFailedOperations,
  dropRollbackJournalFailedOperations,
  rewriteRollbackJournalFailedOperations,
  rewriteRollbackJournalOperations,
  reduceRollbackJournalToFailedOperations,
  popRollbackJournalSegment,
  addRollbackJournalEvidence,
  markRollbackJournalSuperseded,
  markRollbackJournalImported,
  dropRollbackJournalSegments,
  deleteRollbackJournal,
} from './s3-state-backend/rollback-journal.js';
import { keepLostKeysOfState } from './s3-state-backend/kept-keys.js';
import {
  adoptKeyRegion,
  probeLegacyState,
  readLegacyRegion,
  legacyBelongsToRegion,
  tryGetLegacy,
  parseStateBody,
  type StateReadOptions,
} from './s3-state-backend/legacy.js';
import type { RedactedSiblingsSeen } from './s3-state-backend/redacted-siblings-seen.js';
export {
  LEGACY_KEY_DEPTH,
  parseRetainedResources,
  REGISTRY_ROOT,
  registryMarkerPrefix,
} from './s3-state-backend/shared.js';
export type {
  StackStateRef,
  S3ClientOptions,
  VerifyBucketExistsOptions,
  RetainedResource,
} from './s3-state-backend/shared.js';

export class S3StateBackend {
  /** @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835). */
  logger = getLogger().child('S3StateBackend');
  /** @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835). */
  s3Client: S3Client;
  /** @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835). */
  config: StateBackendConfig;
  /** @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835). */
  clientOpts: S3ClientOptions;
  /** @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835). */
  clientResolved = false;
  /** @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835). */
  scanClient: S3Client | undefined;
  /** @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835). */
  resolveInFlight: Promise<void> | null = null;
  /** @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835). */
  readonly journalsReadAbsent = new Set<string>();
  /** @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835). */
  readonly journalTouches = new Map<string, number>();
  /**
   * Per stack file this process last read or wrote through its own stack's methods, whether that
   * body could record an access key; no body is kept. An unknown write outcome forgets it.
   *
   * @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835).
   */
  readonly bodyVerdicts = new Map<string, { verdict: BodyVerdict; lockEpoch: number }>();
  /** Bumped by every change of a key's verdict, so a read never overwrites a later change. */
  private readonly bodyGenerations = new Map<string, number>();

  /** @internal The generation a read of `key` passes back to {@link noteBody}. */
  bodyGeneration(key: string): number {
    return this.bodyGenerations.get(key) ?? 0;
  }

  /**
   * @internal Records `body`'s verdict at `key` (`undefined` forgets it). A read passes the
   * generation it began at and is dropped when anything changed the key since.
   */
  noteBody(key: string, body: string | null | undefined, readAt?: number): void {
    if (readAt !== undefined && readAt !== this.bodyGeneration(key)) return;
    this.bodyGenerations.set(key, this.bodyGeneration(key) + 1);
    if (body === undefined) this.bodyVerdicts.delete(key);
    else {
      const lockEpoch = stackLockEpoch(this.config.bucket, key);
      this.bodyVerdicts.set(key, { verdict: bodyVerdict(body), lockEpoch });
    }
  }

  /** @internal One GET of a stack file, noting its verdict. */
  async readStackFile(key: string): Promise<string | null> {
    const readAt = this.bodyGeneration(key);
    const body = await this.getRawObject(key);
    this.noteBody(key, body, readAt);
    return body;
  }

  /**
   * @internal The body to read kept keys from: none when the last body this process saw there
   * named no access key (or was absent), else a fresh GET.
   */
  async keyBearingBody(key: string): Promise<string | null> {
    const known = this.bodyVerdicts.get(key);
    // Recorded before this process last took the stack's lock: another writer may have run since.
    const current = known?.lockEpoch === stackLockEpoch(this.config.bucket, key);
    if (current && (known.verdict === 'absent' || known.verdict === 'keyless')) return null;
    return this.readStackFile(key);
  }
  /**
   * go-to-k/cdkd#5064: by sibling key, the id a `stack-instance.json` this
   * process read or wrote holds, until a state save carrying it deletes it.
   *
   * @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835).
   */
  readonly pendingStackInstanceSiblings = new Map<string, string>();
  /** @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835). */
  readonly siblingPrefetches = new Map<string, Promise<StackInstanceIdentity | null>>();
  /** @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835). */
  readonly siblingVersionsWritten = new Map<string, string>();
  /** @internal Not `private` only because `./s3-state-backend/*.ts` reads it. */
  readonly redactedSiblingsSeen: RedactedSiblingsSeen = new Map();

  constructor(s3Client: S3Client, config: StateBackendConfig, clientOpts: S3ClientOptions = {}) {
    this.s3Client = s3Client;
    this.config = config;
    this.clientOpts = clientOpts;
  }

  /**
   * The backend may replace its client, so callers must destroy through this, not their own
   * reference.
   */
  destroyClient(): void {
    this.s3Client.destroy();
    this.scanClient?.destroy();
  }

  /** @internal Body in `./s3-state-backend/`; formerly `private` (go-to-k/cdkd#5835). */
  clientForScan(): Promise<S3Client> {
    return clientForScan.call(this);
  }

  get prefix(): string {
    return this.config.prefix;
  }

  /**
   * Get the new (region-scoped) S3 key for a stack's state file.
   *
   * @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835).
   */
  getStateKey(stackName: string, region: string): string {
    return stateKey(this.config.prefix, stackName, region);
  }

  /**
   * Get the legacy (pre-region-prefix) S3 key for a stack's state file.
   * Used for backwards-compatible reads and for the migration delete.
   *
   * @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835).
   */
  getLegacyStateKey(stackName: string): string {
    return legacyStateKey(this.config.prefix, stackName);
  }

  /**
   * Get the rollback-journal S3 key — a sibling of `state.json` (issue
   * #1183). Only the region-scoped layout is used: journals are new objects
   * only ever written by journal-aware binaries, and the deploy failure path
   * migrates legacy-layout state before the journal write, so a legacy-key
   * journal can never exist.
   *
   * @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835).
   */
  getRollbackJournalKey(stackName: string, region: string): string {
    // All journal access except `loadRollbackJournal` must go through here, which voids the "read
    // absent" fact.
    const key = this.rollbackJournalKey(stackName, region);
    this.journalsReadAbsent.delete(key);
    this.journalTouches.set(key, (this.journalTouches.get(key) ?? 0) + 1);
    return key;
  }

  /** @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835). */
  rollbackJournalKey(stackName: string, region: string): string {
    return rollbackJournalKey(this.config.prefix, stackName, region);
  }

  rollbackJournalReadAbsent(stackName: string, region: string): boolean {
    return this.journalsReadAbsent.has(this.rollbackJournalKey(stackName, region));
  }

  warmConnections(stackName: string, region: string, count: number): Promise<void> {
    return warmConnections.call(this, stackName, region, count);
  }

  async purgeRollbackJournalVersions(stackName: string, region: string): Promise<void> {
    await this.purgeNoncurrentVersions([this.rollbackJournalKey(stackName, region)], {
      objectDescription: ROLLBACK_JOURNAL_OBJECT_DESCRIPTION,
    });
  }

  /**
   * Get the create-token ledger S3 key -- a sibling of `state.json`
   * (go-to-k/cdkd#4438, `src/state/create-token-ledger.ts`).
   *
   * @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835).
   */
  getStackInstanceKey(stackName: string, region: string): string {
    return stackInstanceKey(this.config.prefix, stackName, region);
  }

  /** @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835). */
  getCreateTokenLedgerKey(stackName: string, region: string): string {
    return createTokenLedgerKey(this.config.prefix, stackName, region);
  }

  /** @internal Body in `./s3-state-backend/`; formerly `private` (go-to-k/cdkd#5835). */
  ensureClientForBucket(): Promise<void> {
    return ensureClientForBucket.call(this);
  }

  /**
   * `ExpectedBucketOwner` spread for every state-bucket S3 call — S3 itself
   * rejects the call (403) when the bucket is owned by another account,
   * closing the predictable-name squatting hole (a foreign bucket that
   * ALLOWS this account would otherwise silently receive state
   * reads/writes). Best-effort: resolves to an empty object for
   * non-standard clients (test doubles) — see expected-bucket-owner.ts.
   *
   * @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835).
   */
  async ownerParam(): Promise<{ ExpectedBucketOwner?: string }> {
    return expectedOwnerParam(this.s3Client);
  }

  verifyBucketExists(options: VerifyBucketExistsOptions = {}): Promise<void> {
    return verifyBucketExists.call(this, options);
  }

  stateExists(stackName: string, region: string): Promise<boolean> {
    return stateExists.call(this, stackName, region);
  }

  stateExistsOwnedBy(stackName: string, region: string, regionlessOwner: string): Promise<boolean> {
    return stateExistsOwnedBy.call(this, stackName, region, regionlessOwner);
  }

  rawObjectExists(key: string): Promise<boolean> {
    return rawObjectExists.call(this, key);
  }

  getState(
    stackName: string,
    region: string,
    options: StateReadOptions = {}
  ): Promise<{
    state: StackState;
    etag: string;
    migrationPending?: boolean;
    /** Raw, unvalidated body value: sanitize with `displaySafe` before rendering. */
    divergentBodyRegion?: unknown;
    bodyText?: string;
  } | null> {
    return getState.call(this, stackName, region, options);
  }

  saveState(
    stackName: string,
    region: string,
    state: StackState,
    options: {
      expectedEtag?: string;
      mustNotExist?: boolean;
      migrateLegacy?: boolean;
      deferCleanup?: (cleanup: Promise<void>) => void;
    } = {}
  ): Promise<string> {
    return saveState.call(this, stackName, region, state, options);
  }

  readOwnStateWrite(stackName: string, region: string): Promise<OwnStateWriteRead> {
    return readOwnStateWrite.call(this, stackName, region);
  }

  deleteState(
    stackName: string,
    region: string,
    options?: { forgetKeptKeys?: boolean; deletedKeys?: ReadonlySet<string> }
  ): Promise<void> {
    return deleteState.call(this, stackName, region, options);
  }

  purgeDeletedStateHistory(stackName: string, region: string): Promise<void> {
    return purgeDeletedStateHistory.call(this, stackName, region);
  }

  /** @internal Body in `./s3-state-backend/`; formerly `private` (go-to-k/cdkd#5835). */
  otherRegionHistoryState(
    stackName: string,
    region: string,
    mayHave: (key: string) => Promise<boolean>
  ): Promise<'none' | 'exists' | 'unknown'> {
    return otherRegionHistoryState.call(this, stackName, region, mayHave);
  }

  deleteLegacyState(stackName: string): Promise<void> {
    return deleteLegacyState.call(this, stackName);
  }

  listStacks(namePrefix?: string): Promise<StackStateRef[]> {
    return listStacks.call(this, namePrefix);
  }

  listNestedStackNames(stackName: string, region: string): Promise<string[]> {
    return listNestedStackNames.call(this, stackName, region);
  }

  listTopLevelPrefixes(): Promise<string[]> {
    return listTopLevelPrefixes.call(this);
  }

  /**
   * Strict reads: only 404 means absent; any other failure must throw, never read as "nothing
   * there".
   */
  async recordUnderPrefix(
    prefix: string,
    stackName: string,
    region: string
  ): Promise<RecordUnderPrefix> {
    const client = await this.clientForScan();
    const sibling = new S3StateBackend(client, { ...this.config, prefix }, this.clientOpts);
    sibling.clientResolved = true;
    const stackDir = `${prefix}/${stackName}/`;
    let listed: { KeyCount?: number | undefined; Contents?: unknown[] | undefined };
    try {
      listed = await client.send(
        new ListObjectsV2Command({
          Bucket: this.config.bucket,
          ...(await this.ownerParam()),
          Prefix: stackDir,
          MaxKeys: 1,
          EncodingType: LISTING_ENCODING_TYPE,
        })
      );
    } catch (error) {
      throw new CrossPrefixReadError(stackDir, error);
    }
    if ((listed.KeyCount ?? listed.Contents?.length ?? 0) === 0) return 'absent';
    const read = async (key: string): Promise<Record<string, unknown> | null> => {
      let body: string | null;
      try {
        body = await sibling.getRawObject(key);
      } catch (error) {
        throw new CrossPrefixReadError(key, error);
      }
      if (body === null) return null;
      // cdkd never writes an empty object, so one is a failure, not an empty record.
      if (body.trim() === '') {
        throw new CrossPrefixReadError(
          key,
          Object.assign(new Error('empty object'), { name: 'EmptyObject' })
        );
      }
      let value: unknown;
      try {
        value = JSON.parse(body);
      } catch (error) {
        // Do not pass the raw `SyntaxError` on: its message quotes the body, which may hold
        // secrets.
        const standIn = new Error(describeJsonParseFailure(error, utf8ByteLength(body)));
        standIn.name = error instanceof Error && error.name ? error.name : 'SyntaxError';
        throw new CrossPrefixReadError(key, standIn);
      }
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new CrossPrefixReadError(key, new TypeError('not a JSON object'));
      }
      return value as Record<string, unknown>;
    };
    const [scoped, legacy, journal] = await Promise.all([
      read(sibling.getStateKey(stackName, region)),
      read(sibling.getLegacyStateKey(stackName)),
      read(sibling.getRollbackJournalKey(stackName, region)),
    ]);
    let record: Record<string, unknown> | undefined;
    if (scoped !== null) {
      record = scoped;
    } else if (legacy !== null) {
      const bodyRegion = legacy['region'];
      if (!bodyRegion || bodyRegion === region) record = legacy;
    }
    if (record === undefined && journal === null) return 'absent';
    return recordCanOwnResources(record ?? { resources: {} }, journal) ? 'holder' : 'empty';
  }

  putRawObject(key: string, body: string, contentType = 'application/json'): Promise<void> {
    return putRawObject.call(this, key, body, contentType);
  }

  rewriteRawObjectIfUnchanged(
    key: string,
    rewrite: (body: string) => string | undefined
  ): Promise<'written' | 'unchanged'> {
    return rewriteRawObjectIfUnchanged.call(this, key, rewrite);
  }

  earlierStateResources(
    stackName: string,
    region: string,
    max = 10
  ): Promise<EarlierStateRecord[]> {
    return earlierStateResources.call(this, stackName, region, max);
  }

  stateVersionsBefore(
    stackName: string,
    region: string,
    etag: string
  ): AsyncGenerator<unknown, void, undefined> {
    return stateVersionsBefore.call(this, stackName, region, etag);
  }

  /** @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835). */
  getRetainedKey(stackName: string, region: string): string {
    return retainedKey(this.config.prefix, stackName, region);
  }

  loadRetainedResources(stackName: string, region: string): Promise<RetainedResource[]> {
    return loadRetainedResources.call(this, stackName, region);
  }

  loadRetainedRecord(stackName: string, region: string): Promise<RetainedResource[] | null> {
    return loadRetainedRecord.call(this, stackName, region);
  }

  ensureRetainedTombstone(stackName: string, region: string): Promise<void> {
    return ensureRetainedTombstone.call(this, stackName, region);
  }

  saveRetainedResources(
    stackName: string,
    region: string,
    entries: readonly RetainedResource[],
    options?: { forgetKeptKeys?: boolean }
  ): Promise<void> {
    return saveRetainedResources.call(this, stackName, region, entries, options);
  }

  /**
   * Written before a refactor's first state write and removed after its last. Not named
   * `state.json`, so listings and gc skip it.
   */
  refactorMarkerKey(): string {
    return refactorMarkerKey(this.config.prefix);
  }

  getRefactorMarker(): Promise<{ body: unknown; etag: string } | null> {
    return getRefactorMarker.call(this);
  }

  saveRefactorMarker(
    body: { moves: unknown[] },
    etag: string | null
  ): Promise<'saved' | 'conflict'> {
    return saveRefactorMarker.call(this, body, etag);
  }

  registryMarkerKey(stackName: string, region: string): string {
    return registryMarkerKey(stackName, region);
  }

  getRegistryMarker(
    stackName: string,
    region: string
  ): Promise<{ prefix: string; etag: string } | null> {
    return getRegistryMarker.call(this, stackName, region);
  }

  claimRegistryMarker(
    stackName: string,
    region: string,
    ifMatch?: string
  ): Promise<'claimed' | 'conflict'> {
    return claimRegistryMarker.call(this, stackName, region, ifMatch);
  }

  releaseRegistryMarker(
    stackName: string,
    region: string,
    known?: { prefix: string; etag: string } | null
  ): Promise<'released' | 'absent' | 'elsewhere'> {
    return releaseRegistryMarker.call(this, stackName, region, known);
  }

  lockUnderPrefix(prefix: string, stackName: string, region: string): Promise<boolean> {
    return lockUnderPrefix.call(this, prefix, stackName, region);
  }

  getRawObject(key: string): Promise<string | null> {
    return getRawObject.call(this, key);
  }

  listRawKeys(keyPrefix: string, complete?: boolean): Promise<string[]> {
    return listRawKeys.call(this, keyPrefix, complete);
  }

  listRawObjects(
    keyPrefix: string,
    options?: ListRawObjectsOptions
  ): Promise<Array<{ key: string; lastModified: Date; size: number; etag?: string }>> {
    return listRawObjects.call(this, keyPrefix, options);
  }

  deleteRawObjects(keys: string[]): Promise<void> {
    return deleteRawObjects.call(this, keys);
  }

  purgeNoncurrentVersions(
    keys: string[],
    options: Omit<NoncurrentVersionPurgeOptions, 'requestFields' | 'logger'> = {}
  ): Promise<void> {
    return purgeNoncurrentVersions.call(this, keys, options);
  }

  /**
   * Only for a prefix the caller solely owns, never a shared one: other owners' history would be
   * deleted.
   */
  async purgeNoncurrentVersionsUnderPrefix(
    keyPrefix: string,
    options: Pick<NoncurrentVersionPurgeOptions, 'objectDescription'> = {}
  ): Promise<PrefixPurgeResult> {
    try {
      await this.ensureClientForBucket();
      return await purgeNoncurrentVersionsUnderPrefix(
        this.s3Client,
        this.config.bucket,
        keyPrefix,
        {
          ...options,
          requestFields: await this.ownerParam(),
          logger: this.logger,
        }
      );
    } catch (error) {
      const prefixShown = displayIdent(keyPrefix, { maxCodePoints: STACK_REF_MAX_CODE_POINTS });
      const describing = options.objectDescription ? ` (${options.objectDescription})` : '';
      this.logger.warn(
        safeMsg`Could not purge noncurrent versions under the prefix ${prefixShown} in bucket ${this.config.bucket}: the purge could not be started. Their previous versions survive and remain readable via GetObject with a VersionId${describing}. Grant s3:ListBucketVersions and s3:DeleteObjectVersion on the state bucket, or purge the prefix by hand. Underlying error: ${errorDetail(error)}`
      );
      return { deletedBodies: 0, complete: false };
    }
  }

  loadCreateTokenLedger(stackName: string, region: string): Promise<CreateTokenLedgerDoc | null> {
    return loadCreateTokenLedger.call(this, stackName, region);
  }

  saveCreateTokenLedger(
    stackName: string,
    region: string,
    ledger: CreateTokenLedgerDoc
  ): Promise<void> {
    return saveCreateTokenLedger.call(this, stackName, region, ledger);
  }

  keepLostKeysOfState(stackName: string, region: string, state: StackState): Promise<void> {
    return keepLostKeysOfState.call(this, stackName, region, state);
  }

  rotateCreateTokenNonce(
    stackName: string,
    region: string,
    logicalIds: readonly string[]
  ): Promise<void> {
    return rotateCreateTokenNonce.call(this, stackName, region, logicalIds);
  }

  deleteCreateTokenLedger(stackName: string, region: string): Promise<void> {
    return deleteCreateTokenLedger.call(this, stackName, region);
  }

  stackInstanceIdForFirstWrite(
    stackName: string,
    region: string,
    options: { writeAhead: boolean; candidate?: StackInstanceIdentity }
  ): Promise<string> {
    return stackInstanceIdForFirstWrite.call(this, stackName, region, options);
  }

  /** @internal Body in `./s3-state-backend/`; formerly `private` (go-to-k/cdkd#5835). */
  stackInstanceSiblingError(
    stackName: string,
    region: string,
    error: unknown,
    access: 'read' | 'write'
  ): StateError {
    return stackInstanceSiblingError.call(this, stackName, region, error, access);
  }

  prefetchStackInstanceSibling(stackName: string, region: string): void {
    return prefetchStackInstanceSibling.call(this, stackName, region);
  }

  peekStackInstanceSibling(
    stackName: string,
    region: string
  ): Promise<StackInstanceIdentity | null> {
    return peekStackInstanceSibling.call(this, stackName, region);
  }

  /** @internal Body in `./s3-state-backend/`; formerly `private` (go-to-k/cdkd#5835). */
  readSiblingId(key: string, stackName: string, region: string): Promise<string | null> {
    return readSiblingId.call(this, key, stackName, region);
  }

  /** @internal Body in `./s3-state-backend/`. */
  readSiblingIdentity(
    key: string,
    stackName: string,
    region: string
  ): Promise<StackInstanceIdentity | null> {
    return readSiblingIdentity.call(this, key, stackName, region);
  }

  readStackInstanceSibling(stackName: string, region: string): Promise<string | undefined> {
    return readStackInstanceSibling.call(this, stackName, region);
  }

  deleteStackInstanceSibling(stackName: string, region: string): Promise<void> {
    return deleteStackInstanceSibling.call(this, stackName, region);
  }

  /** @internal Body in `./s3-state-backend/`; formerly `private` (go-to-k/cdkd#5835). */
  dropStackInstanceSiblingAfterSave(stackName: string, region: string): Promise<void> {
    return dropStackInstanceSiblingAfterSave.call(this, stackName, region);
  }

  loadRollbackJournal(stackName: string, region: string): Promise<RollbackJournal | null> {
    return loadRollbackJournal.call(this, stackName, region);
  }

  appendRollbackJournalSegment(
    stackName: string,
    region: string,
    segment: RollbackJournalSegment,
    settled?: (op: FailedOperation, segment: RollbackJournalSegment) => boolean,
    saved?: () => Readonly<Record<string, ResourceState>>
  ): Promise<void> {
    return appendRollbackJournalSegment.call(this, stackName, region, segment, settled, saved);
  }

  setRollbackJournalFailedOperations(
    stackName: string,
    region: string,
    remaining: FailedOperation[],
    match?: (segment: RollbackJournalSegment) => boolean,
    regenerated?: Iterable<string>
  ): Promise<void> {
    return setRollbackJournalFailedOperations.call(
      this,
      stackName,
      region,
      remaining,
      match,
      regenerated
    );
  }

  dropRollbackJournalFailedOperations(
    stackName: string,
    region: string,
    drop: (op: FailedOperation, segment: RollbackJournalSegment) => boolean,
    regenerated?: Iterable<string>
  ): Promise<number> {
    return dropRollbackJournalFailedOperations.call(this, stackName, region, drop, regenerated);
  }

  rewriteRollbackJournalFailedOperations(
    stackName: string,
    region: string,
    rewrite: (op: FailedOperation, segment: RollbackJournalSegment) => FailedOperation | null
  ): Promise<number> {
    return rewriteRollbackJournalFailedOperations.call(this, stackName, region, rewrite);
  }

  rewriteRollbackJournalOperations(
    stackName: string,
    region: string,
    rewrite: (op: CompletedOperation, segment: RollbackJournalSegment) => CompletedOperation
  ): Promise<number> {
    return rewriteRollbackJournalOperations.call(this, stackName, region, rewrite);
  }

  reduceRollbackJournalToFailedOperations(
    stackName: string,
    region: string,
    keep: (op: FailedOperation, segment: RollbackJournalSegment) => boolean,
    supersededLogicalIds: readonly string[] = [],
    demote: (op: FailedOperation, segment: RollbackJournalSegment) => boolean = () => false
  ): Promise<number> {
    return reduceRollbackJournalToFailedOperations.call(
      this,
      stackName,
      region,
      keep,
      supersededLogicalIds,
      demote
    );
  }

  addRollbackJournalEvidence(
    stack: string,
    region: string,
    evidence: Parameters<typeof addRollbackJournalEvidence>[2],
    at?: { timestamp: number; runId?: string }
  ): Promise<boolean | void> {
    return addRollbackJournalEvidence.call(this, stack, region, evidence, at);
  }

  popRollbackJournalSegment(
    stack: string,
    region: string,
    moves?: RestoredMoves,
    secrets?: Iterable<string>,
    held?: HeldCopies,
    restored?: RestoredRecords,
    copies?: Parameters<typeof popRollbackJournalSegment>[6],
    leftFailed?: Parameters<typeof popRollbackJournalSegment>[7]
  ): Promise<number> {
    const left = [held, restored, copies, leftFailed] as const;
    return popRollbackJournalSegment.call(this, stack, region, moves, secrets, ...left);
  }

  markRollbackJournalSuperseded(
    stackName: string,
    region: string,
    logicalIds: readonly string[]
  ): Promise<void> {
    return markRollbackJournalSuperseded.call(this, stackName, region, logicalIds);
  }

  markRollbackJournalImported(
    stackName: string,
    region: string,
    marks: readonly ImportedResourceMark[],
    replaced?: StackState
  ): Promise<string[]> {
    return markRollbackJournalImported.call(this, stackName, region, marks, replaced);
  }

  dropRollbackJournalSegments(
    stackName: string,
    region: string,
    drop: (segment: RollbackJournalSegment) => boolean
  ): Promise<number> {
    return dropRollbackJournalSegments.call(this, stackName, region, drop);
  }

  deleteRollbackJournal(
    stackName: string,
    region: string,
    options?: { keysKept?: boolean }
  ): Promise<boolean> {
    return deleteRollbackJournal.call(this, stackName, region, options);
  }

  /** @internal Body in `./s3-state-backend/`; formerly `private` (go-to-k/cdkd#5835). */
  headObject(key: string): Promise<boolean> {
    return headObject.call(this, key);
  }

  /**
   * The `StateError` a failed S3 call throws, with the failure named by its
   * CLASS (go-to-k/cdkd#2319).
   *
   * A thrown state message is persisted: a `listStacks` failure inside the
   * `Fn::ImportValue` fallback scan, or a `saveState` failure, ends the deploy
   * and reaches `deployments/{runId}.jsonl` through
   * `extractDeploymentEventError`, which keeps a cdkd-authored message whole.
   * On an `AccessDenied` S3's text names the caller's assumed-role ARN and
   * account id. So an AWS-authored failure reaches `build` as
   * `<Class>. Re-run with --verbose for AWS's own message.`; AWS's own text
   * goes to `debug` (the ASCII allowlist, and the logger's bound-secret mask);
   * the wrap is stamped `markRedactedCause` so a retry classifier reads the
   * withheld text on the `cause` chain. The class is AWS-authored text too, so
   * it takes the same two guards: the allowlist, and the secret mask bound for
   * the current async context (a deploy binds one around each resource, whose
   * resolution is what calls `listStacks`). `build` must thread `error` as
   * `cause`, and runs twice, so it must stay a side-effect-free constructor.
   *
   * Anything else -- `normalizeAwsError`'s rewrite of S3's body-less
   * `Unknown`, a transport error -- is cdkd- or Node-authored, and keeps its
   * text exactly as before.
   *
   * @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835).
   */
  wrapS3Failure(error: unknown, build: (text: string) => StateError): StateError {
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return build(errorDetail(error));
    this.logger.debug(
      build(displaySafe(failure.detail, { asciiOnly: true }) || UNRENDERABLE).message
    );
    const mask = currentLogLineMasker();
    const summary = mask ? mask(failure.summary) : failure.summary;
    const wrapped = build(displaySafe(summary, { asciiOnly: true }) || UNRENDERABLE);
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  /**
   * A stack name safe to put in a log line. Names reach this class from S3
   * key segments, which anyone able to write the bucket controls, so every
   * message that renders one goes through here (issue #2170's class).
   *
   * @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835).
   */
  displayName(stackName: string): string {
    return displayStackName(stackName);
  }

  /**
   * The `stack (region)` descriptor, both halves guarded. The write and delete
   * paths (`saveState`, `deleteState`, the rollback journal) take it as well as
   * the read paths: `cdkd state destroy` hands `deleteState` a pair
   * `listStacks` read out of S3 key segments, and nothing here can tell that
   * caller from one passing a name the user typed (issue #3027).
   *
   * @internal Not `private` only because `./s3-state-backend/*.ts` reads it (go-to-k/cdkd#5835).
   */
  stackRef(stackName: string, region: string): string {
    return `${this.displayName(stackName)} (${displayIdent(region)})`;
  }

  /** @internal Body in `./s3-state-backend/`; formerly `private` (go-to-k/cdkd#5835). */
  adoptKeyRegion(
    state: StackState,
    region: string,
    shownStackName: string,
    shownRegionName: string
  ): { state: StackState; divergentBodyRegion?: unknown } {
    return adoptKeyRegion.call(this, state, region, shownStackName, shownRegionName);
  }

  /** @internal Body in `./s3-state-backend/`; formerly `private` (go-to-k/cdkd#5835). */
  probeLegacyState(stackName: string): Promise<LegacyStateProbe> {
    return probeLegacyState.call(this, stackName);
  }

  /** @internal Body in `./s3-state-backend/`; formerly `private` (go-to-k/cdkd#5835). */
  readLegacyRegion(stackName: string): Promise<string | undefined> {
    return readLegacyRegion.call(this, stackName);
  }

  /** @internal Body in `./s3-state-backend/`; formerly `private` (go-to-k/cdkd#5835). */
  legacyBelongsToRegion(stackName: string, region: string): Promise<boolean> {
    return legacyBelongsToRegion.call(this, stackName, region);
  }

  /** @internal Body in `./s3-state-backend/`; formerly `private` (go-to-k/cdkd#5835). */
  tryGetLegacy(
    stackName: string,
    region: string,
    options: StateReadOptions = {}
  ): Promise<{ state: StackState; etag: string } | null> {
    return tryGetLegacy.call(this, stackName, region, options);
  }

  /** @internal Body in `./s3-state-backend/`; formerly `private` (go-to-k/cdkd#5835). */
  parseStateBody(
    bodyString: string,
    stackName: string,
    options: StateReadOptions = {}
  ): StackState {
    return parseStateBody.call(this, bodyString, stackName, options);
  }
}
