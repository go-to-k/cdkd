/**
 * The index is a derived perf hint rebuilt from state.json; strong-reference safety checks must
 * re-scan state.json, never trust it.
 */

import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { getLogger } from '../utils/logger.js';
import { exportIndexKey } from './state-key-layout.js';
import { maskCreateOnlyCredentialText } from '../deployment/secret-redaction/create-only-credential-copies.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { describeJsonParseFailure, utf8ByteLength } from '../utils/json-parse-failure.js';
import { displayIdent, displayStackName, safeMsg } from '../utils/display-safe.js';
import { expectedOwnerParam } from '../utils/expected-bucket-owner.js';
import { rebuildClientForBucketRegion } from '../utils/bucket-region-client.js';
import type { S3StateBackend } from './s3-state-backend.js';
import { hasReadableExportSet, importableOutputs, type StackState } from '../types/state.js';
import { isOwnText } from '../deployment/secret-redaction/user-asterisks.js';
import { malformedExportSourceWarning } from './malformed-resources-bag.js';
import { indexRemovalFailedWarning, type ExportsRemovalOptions } from './stack-record-removal.js';
import { credentialValueJudgeOf } from '../provisioning/nested-output-credentials.js';
import { sameRegion } from '../utils/aws-partition.js';

export const EXPORT_INDEX_VERSION = 1;

function mapsEqual(a: Map<string, ExportIndexEntry>, b: Map<string, ExportIndexEntry>): boolean {
  if (a.size !== b.size) return false;
  for (const [name, entry] of a) {
    const other = b.get(name);
    if (!other) return false;
    if (
      other.producerStack !== entry.producerStack ||
      other.producerRegion !== entry.producerRegion ||
      other.credential !== entry.credential ||
      other.ownText !== entry.ownText
    ) {
      return false;
    }
    if (other.value !== entry.value) {
      if (JSON.stringify(other.value) !== JSON.stringify(entry.value)) {
        return false;
      }
    }
  }
  return true;
}

/** indexVersion is body-controlled: never render a non-number verbatim, only its type. */
function describeIndexVersion(value: unknown): string {
  return typeof value === 'number' ? String(value) : `a non-numeric value (${typeof value})`;
}

export const NAME_WITHHELD_NON_ASCII =
  '(name withheld: it carries characters this line cannot print faithfully)';

export interface ExportIndexFile {
  indexVersion: number;
  region: string;
  exports: Record<string, ExportIndexEntry>;
  lastModified: number;
}

export interface ExportIndexEntry {
  value: unknown;
  producerStack: string;
  producerRegion: string;
  /**
   * Marks a value holding a producer credential, to mask it in consumer logs. Stays optional so
   * indexVersion need not be bumped.
   */
  credential?: true;
  /** The asterisks in the value are the user's own text, not a mask: a reader need not ask. */
  ownText?: true;
}

export function exportEntry(
  name: string,
  value: unknown,
  producerStack: string,
  producerRegion: string,
  holdsCredential: (value: unknown) => boolean,
  state: unknown
): ExportIndexEntry {
  return {
    value,
    producerStack,
    producerRegion,
    ...(holdsCredential(value) && { credential: true as const }),
    ...(isOwnText(state as StackState | undefined, name, value) && { ownText: true as const }),
  };
}

type LoadState =
  | { kind: 'unloaded' }
  | { kind: 'loading'; promise: Promise<void> }
  | { kind: 'loaded'; etag: string | undefined; entries: Map<string, ExportIndexEntry> };

export interface ExportIndexStoreOptions {
  maxWriteRetries?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  profile?: string | undefined;
  /** The stores of the other regions' index files; `removeStack` covers them too. */
  others?: () => Promise<ExportIndexStore[]>;
}

export interface IndexRemoval {
  ok: boolean;
  /** Export names dropped. */
  removed: string[];
  /** Regions of the index files that held one. */
  heldIn: string[];
}

type RetryOptions = Omit<ExportIndexStoreOptions, 'profile' | 'others'>;

const DEFAULT_OPTIONS: Required<RetryOptions> = {
  maxWriteRetries: 5,
  initialBackoffMs: 100,
  maxBackoffMs: 1000,
};

/**
 * What a patch rests on: the owner the entry must still have, or the `loadCount` from before the
 * state scan that found the value.
 */
export type PatchBasis =
  | { requireOwner: { producerStack: string; producerRegion: string } }
  | { scannedAt: number };

export class ExportIndexStore {
  private logger = getLogger().child('ExportIndexStore');
  private s3Client: S3Client;
  private bucket: string;
  private prefix: string;
  private region: string;
  private stateBackend: S3StateBackend;
  private loadState: LoadState = { kind: 'unloaded' };
  private opts: Required<RetryOptions>;
  private profile: string | undefined;
  /**
   * Serializes writes in this process so parallel stack deploys don't exhaust the If-Match retry
   * budget among themselves.
   */
  private writeChain: Promise<void> = Promise.resolve();
  private clientResolved = false;
  private resolveInFlight: Promise<void> | null = null;
  /** How often the file was read or rebuilt. */
  private loads = 0;
  private others: (() => Promise<ExportIndexStore[]>) | undefined;

  constructor(
    s3Client: S3Client,
    bucket: string,
    prefix: string,
    region: string,
    stateBackend: S3StateBackend,
    opts: ExportIndexStoreOptions = {}
  ) {
    this.s3Client = s3Client;
    this.bucket = bucket;
    this.prefix = prefix;
    this.region = region;
    this.stateBackend = stateBackend;
    const { profile, others, ...retry } = opts;
    this.profile = profile;
    this.others = others;
    this.opts = { ...DEFAULT_OPTIONS, ...retry };
  }

  private indexKey(): string {
    return exportIndexKey(this.prefix, this.region);
  }

  private async ownerParam(): Promise<{ ExpectedBucketOwner?: string }> {
    return expectedOwnerParam(this.s3Client);
  }

  private async ensureClientForBucket(): Promise<void> {
    if (this.clientResolved) return;
    if (this.resolveInFlight) return this.resolveInFlight;

    this.resolveInFlight = (async (): Promise<void> => {
      try {
        // Never destroy the original client: it is the shared AwsClients.s3.
        const replacement = await rebuildClientForBucketRegion(this.s3Client, this.bucket, {
          reuseClientCredentials: true,
          tolerateNonStandardClient: true,
          onRebuild: ({ bucketRegion, currentRegion }) => {
            this.logger.debug(
              `State bucket '${this.bucket}' is in '${bucketRegion}' (exports-index client was '${String(currentRegion)}'); building a region-corrected S3 client for index operations.`
            );
          },
        });
        if (replacement) {
          this.s3Client = replacement;
        }
        this.clientResolved = true;
      } finally {
        this.resolveInFlight = null;
      }
    })();

    return this.resolveInFlight;
  }

  async lookup(exportName: string): Promise<ExportIndexEntry | undefined> {
    await this.ensureLoaded();
    if (this.loadState.kind !== 'loaded') {
      return undefined;
    }
    return this.loadState.entries.get(exportName);
  }

  /** Take it before a state scan and hand it to `patchEntry` as `scannedAt`. */
  get loadCount(): number {
    return this.loads;
  }

  async prefetch(): Promise<void> {
    try {
      await this.ensureLoaded();
    } catch {
      // A failed load is retried by the next caller.
    }
  }

  async updateForStack(
    stackName: string,
    producerRegion: string,
    outputs: Record<string, unknown>,
    producerState?: unknown,
    importedCredentials: Iterable<string> = []
  ): Promise<void> {
    // Empty outputs must not return early: entries this stack published before still have to be
    // dropped.
    const holdsCredential = credentialValueJudgeOf(producerState, importedCredentials);
    await this.enqueueWrite('update', () =>
      this.applyStackUpdate(stackName, producerRegion, outputs, holdsCredential, producerState)
    );
  }

  /**
   * Makes no PUT itself, but an in-flight doLoad it awaits may. undefined means missing only;
   * corrupt or unknown version throws, never reads as empty.
   */
  async readPersistedEntries(): Promise<ReadonlyMap<string, ExportIndexEntry> | undefined> {
    if (this.loadState.kind === 'loading') await this.loadState.promise;
    if (this.loadState.kind === 'loaded') return new Map(this.loadState.entries);
    const outcome = await this.loadPersisted();
    if (outcome.kind === 'missing') return undefined;
    if (outcome.kind === 'corrupt') {
      throw new Error(
        `Exports index at ${this.indexKey()} could not be parsed ` +
          `(${describeJsonParseFailure(outcome.error, outcome.bytes)}). ` +
          `Its contents were NOT examined.`
      );
    }
    return new Map(outcome.entries);
  }

  async patchEntry(
    exportName: string,
    entry: ExportIndexEntry,
    basis: PatchBasis
  ): Promise<boolean> {
    return this.enqueueWrite('patch', () => this.applyPatch(exportName, entry, basis));
  }

  /**
   * `producerRegion` undefined means every region. Never creates a missing file: that would change
   * which index file later commands pick. Never rejects; only a pass over a deleted or cleared
   * record warns, once.
   */
  async removeStack(
    stackName: string,
    producerRegion: string | undefined,
    opts: ExportsRemovalOptions = {}
  ): Promise<IndexRemoval> {
    const matches = (entry: ExportIndexEntry): boolean =>
      (producerRegion === undefined || entry.producerRegion === producerRegion) &&
      (entry.producerStack === stackName ||
        (typeof entry.producerStack === 'string' &&
          entry.producerStack.startsWith(`${stackName}~`) &&
          opts.childWithoutRecord?.(entry.producerStack, entry.producerRegion) === true));
    let failure: string | undefined;
    const onFailure = (cause: string): void => {
      failure ??= cause;
    };
    const dropFromOthers = async (): Promise<IndexRemoval[]> => {
      try {
        const stores = (await this.others?.()) ?? [];
        return await Promise.all(
          stores.map((store) => store.dropEntries(matches, opts, onFailure))
        );
      } catch (error) {
        onFailure(describeAwsFailure(error).detail);
        return [];
      }
    };
    const [own, others] = await Promise.all([
      this.dropEntries(matches, opts, onFailure),
      dropFromOthers(),
    ]);
    const all = [own, ...others];
    if (failure !== undefined) {
      this.logger.debug(safeMsg`Exports index removal failed: ${failure}`);
      if (opts.recordIs !== undefined) {
        this.logger.warn(
          indexRemovalFailedWarning(stackName, producerRegion, opts.recordIs, failure, {
            profile: this.profile,
            stateBucket: this.bucket,
            statePrefix: this.prefix,
          })
        );
      }
    }
    return {
      ok: failure === undefined,
      removed: [...new Set(all.flatMap((one) => one.removed))],
      heldIn: all.flatMap((one) => one.heldIn),
    };
  }

  private async dropEntries(
    matches: (entry: ExportIndexEntry) => boolean,
    opts: ExportsRemovalOptions,
    onFailure: (cause: string) => void
  ): Promise<IndexRemoval> {
    const removed = new Set<string>();
    let rewrite = opts.rewriteIn === 'every' || opts.rewriteIn?.includes(this.region) === true;
    const ok = await this.enqueueWrite(
      'remove',
      async () => {
        if (opts.recordIs !== undefined || this.loadState.kind !== 'loaded') {
          this.loadState = { kind: 'unloaded' };
          const outcome = await this.loadPersisted();
          if (outcome.kind !== 'loaded') return true;
        }
        // Once: a 412 means another writer has just changed the ETag, which is all a rewrite is for.
        const force = rewrite;
        rewrite = false;
        return this.applyRemoveStack(matches, force, removed);
      },
      onFailure
    );
    return {
      ok,
      removed: ok ? [...removed] : [],
      heldIn: removed.size > 0 ? [this.region] : [],
    };
  }

  private async enqueueWrite(
    label: string,
    op: () => Promise<boolean>,
    onFailure?: (cause: string) => void
  ): Promise<boolean> {
    const next = this.writeChain.then(() => this.runWithRetry(label, op, onFailure));
    this.writeChain = next.then(
      () => {},
      () => {}
    );
    return next;
  }

  async rebuild(): Promise<void> {
    const entries = await this.rebuildFromStateBackend();
    const next: ExportIndexFile = {
      indexVersion: EXPORT_INDEX_VERSION,
      region: this.region,
      exports: Object.fromEntries(entries),
      lastModified: Date.now(),
    };
    const etag = await this.writeIndex(next, undefined);
    this.loads++;
    this.loadState = { kind: 'loaded', etag, entries };
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loadState.kind === 'loaded') return;
    if (this.loadState.kind === 'loading') {
      await this.loadState.promise;
      return;
    }
    const promise = this.doLoad();
    this.loadState = { kind: 'loading', promise };
    await promise;
  }

  /**
   * Must not PUT. A newer indexVersion throws rather than reading as corrupt, so a rebuild never
   * overwrites a newer binary's index.
   */
  private async loadPersisted(): Promise<
    | { kind: 'loaded'; entries: Map<string, ExportIndexEntry> }
    | { kind: 'missing' }
    | { kind: 'corrupt'; error: unknown; bytes: number }
  > {
    const raw = await this.readIndexRaw();
    if (raw === null) return { kind: 'missing' };
    const { body, etag } = raw;
    let parsed: ExportIndexFile;
    try {
      parsed = JSON.parse(body) as ExportIndexFile;
    } catch (err) {
      return { kind: 'corrupt', error: err, bytes: utf8ByteLength(body) };
    }
    if (typeof parsed.indexVersion !== 'number' || parsed.indexVersion > EXPORT_INDEX_VERSION) {
      throw new Error(
        `Exports index uses indexVersion ${describeIndexVersion(parsed.indexVersion)} which is newer than this cdkd binary supports (max ${EXPORT_INDEX_VERSION}). Upgrade cdkd.`
      );
    }
    const entries = new Map<string, ExportIndexEntry>();
    for (const [name, entry] of Object.entries(parsed.exports ?? {})) {
      entries.set(name, entry);
    }
    this.loads++;
    this.loadState = { kind: 'loaded', etag, entries };
    return { kind: 'loaded', entries };
  }

  private async doLoad(): Promise<void> {
    try {
      const outcome = await this.loadPersisted();
      if (outcome.kind === 'missing') {
        this.logger.info('Exports index missing; rebuilding from state.json files');
        await this.rebuild();
        return;
      }
      if (outcome.kind === 'corrupt') {
        this.logger.warn(
          `Exports index corrupt (${describeJsonParseFailure(outcome.error, outcome.bytes)}); rebuilding from state.json files`
        );
        await this.rebuild();
        return;
      }
    } catch (err) {
      this.loadState = { kind: 'unloaded' };
      throw err;
    }
  }

  private async readIndexRaw(): Promise<{ body: string; etag: string | undefined } | null> {
    await this.ensureClientForBucket();
    try {
      const response = await this.s3Client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          ...(await this.ownerParam()),
          Key: this.indexKey(),
        })
      );
      const body = (await response.Body?.transformToString()) ?? '';
      return { body, etag: response.ETag };
    } catch (err) {
      if (this.isNoSuchKey(err)) return null;
      throw err;
    }
  }

  private async writeIndex(
    next: ExportIndexFile,
    expectedEtag: string | undefined
  ): Promise<string | undefined> {
    await this.ensureClientForBucket();
    const body = maskCreateOnlyCredentialText(JSON.stringify(next, null, 2));
    const response = await this.s3Client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        ...(await this.ownerParam()),
        Key: this.indexKey(),
        Body: body,
        ContentLength: Buffer.byteLength(body),
        ContentType: 'application/json',
        ...(expectedEtag && { IfMatch: expectedEtag }),
      })
    );
    return response.ETag;
  }

  private async rebuildFromStateBackend(): Promise<Map<string, ExportIndexEntry>> {
    const refs = await this.stateBackend.listStacks();
    const inRegion = refs.filter((ref) => ref.region === this.region);
    this.logger.debug(
      `Rebuilding exports index for region '${this.region}' from ${inRegion.length} stack state file(s)`
    );

    const entries = new Map<string, ExportIndexEntry>();
    const results = await Promise.all(
      inRegion.map(async (ref) => {
        try {
          const got = await this.stateBackend.getState(ref.stackName, ref.region ?? this.region, {
            readOnly: true,
          });
          return { ref, state: got?.state };
        } catch (err) {
          this.logger.warn(
            `Failed to read state for ${ref.stackName} (${ref.region ?? ''}) during index rebuild: ${describeAwsFailure(err).detail}`
          );
          return { ref, state: null };
        }
      })
    );
    const survivorModifiedAt = new Map<string, number>();
    for (const { ref, state } of results) {
      if (!state) continue;
      // Skip only undefined silently: null and other falsy damaged `outputs` must reach the
      // warning below.
      if (state.outputs === undefined) continue;
      const region = ref.region ?? this.region;
      // Warn, don't throw: one damaged record must not abort the rebuild for the whole region.
      if (!hasReadableExportSet(state)) {
        this.logger.warn(
          malformedExportSourceWarning(ref.stackName, region, {
            profile: this.profile,
            stateBucket: this.bucket,
            statePrefix: this.prefix,
          })
        );
        continue;
      }
      const stateModified = state.lastModified ?? 0;
      const holdsCredential = credentialValueJudgeOf(state);
      for (const [name, value] of Object.entries(importableOutputs(state))) {
        const existing = entries.get(name);
        if (existing && existing.producerStack !== ref.stackName) {
          this.warnOnForeignOverwrite(existing, name, ref.stackName, region);
          if (stateModified < (survivorModifiedAt.get(name) ?? 0)) continue;
        }
        entries.set(name, exportEntry(name, value, ref.stackName, region, holdsCredential, state));
        survivorModifiedAt.set(name, stateModified);
      }
    }
    return entries;
  }

  private async applyStackUpdate(
    stackName: string,
    producerRegion: string,
    outputs: Record<string, unknown>,
    holdsCredential: (value: unknown) => boolean,
    producerState: unknown
  ): Promise<boolean> {
    await this.ensureLoaded();
    if (this.loadState.kind !== 'loaded') return false;
    const next = new Map(this.loadState.entries);
    for (const [name, entry] of next) {
      if (entry.producerStack === stackName && entry.producerRegion === producerRegion) {
        next.delete(name);
      }
    }
    for (const [name, value] of Object.entries(outputs)) {
      this.warnOnForeignOverwrite(next.get(name), name, stackName, producerRegion);
      next.set(
        name,
        exportEntry(name, value, stackName, producerRegion, holdsCredential, producerState)
      );
    }
    if (mapsEqual(this.loadState.entries, next)) {
      return true;
    }
    return this.persist(next);
  }

  private warnOnForeignOverwrite(
    existing: ExportIndexEntry | undefined,
    exportName: string,
    stackName: string,
    producerRegion: string
  ): void {
    if (!existing || existing.producerStack === stackName) return;
    // CloudFormation scopes an export to its region, and Fn::ImportValue prefers its own region's
    // producer over this entry, so only a same-region pair is a conflict.
    if (!sameRegion(existing.producerRegion, producerRegion)) return;
    // All operands are untrusted. Withhold non-ASCII export names: blanking characters could print
    // a secret verbatim.
    const theirs = displayStackName(existing.producerStack);
    const shownName = /[^ -~]/.test(exportName)
      ? NAME_WITHHELD_NON_ASCII
      : displayIdent(exportName);
    this.logger.warn(
      `Export ${shownName} is published by both ${theirs} ` +
        `(${displayIdent(existing.producerRegion)}) and ${displayStackName(stackName)} ` +
        `(${displayIdent(producerRegion)}); the exports ` +
        `index keeps the latest writer, so an Fn::ImportValue on it binds to whichever ` +
        `deployed last. CloudFormation refuses a second producer of the same export ` +
        `name in one region — rename one of the two exports. (If ${theirs} predates ` +
        `cdkd's state schema v9, this is its stale entry for a plain output of that name, ` +
        `and its next deploy clears it.)`
    );
  }

  private async applyPatch(
    exportName: string,
    entry: ExportIndexEntry,
    basis: PatchBasis
  ): Promise<boolean> {
    await this.ensureLoaded();
    if (this.loadState.kind !== 'loaded') return false;
    // Check inside the retried op: an If-Match retry reloads the index, where a concurrent deploy
    // may now own the name.
    if ('requireOwner' in basis) {
      const { requireOwner } = basis;
      const current = this.loadState.entries.get(exportName);
      if (
        !current ||
        current.producerStack !== requireOwner.producerStack ||
        current.producerRegion !== requireOwner.producerRegion
      ) {
        this.logger.warn(
          `Exports index entry ownership changed under a patch; refusing to write it. ` +
            `Expected producer ${displayStackName(requireOwner.producerStack)} ` +
            `(${displayIdent(requireOwner.producerRegion)}), found ` +
            `${current ? `${displayStackName(current.producerStack)} (${displayIdent(current.producerRegion)})` : 'no entry'}.`
        );
        return false;
      }
    } else if (basis.scannedAt !== this.loads) {
      // The file changed under the scan, so the record it read may be gone: writing the value would
      // bring back an entry a removal dropped. The next import scans again.
      return true;
    }
    const next = new Map(this.loadState.entries);
    next.set(exportName, entry);
    return this.persist(next);
  }

  private async applyRemoveStack(
    matches: (entry: ExportIndexEntry) => boolean,
    rewrite: boolean,
    removed: Set<string>
  ): Promise<boolean> {
    await this.ensureLoaded();
    if (this.loadState.kind !== 'loaded') return false;
    const next = new Map(this.loadState.entries);
    let changed = rewrite;
    for (const [name, entry] of next) {
      if (matches(entry)) {
        next.delete(name);
        removed.add(name);
        changed = true;
      }
    }
    if (!changed) return true;
    return this.persist(next);
  }

  private async persist(entries: Map<string, ExportIndexEntry>): Promise<boolean> {
    if (this.loadState.kind !== 'loaded') return false;
    const file: ExportIndexFile = {
      indexVersion: EXPORT_INDEX_VERSION,
      region: this.region,
      exports: Object.fromEntries(entries),
      lastModified: Date.now(),
    };
    const etag = await this.writeIndex(file, this.loadState.etag);
    this.loadState = { kind: 'loaded', etag, entries };
    return true;
  }

  /** false means the write was abandoned, and logged unless `onFailure` takes it; never throws. */
  private async runWithRetry(
    label: string,
    op: () => Promise<boolean>,
    onFailure?: (cause: string) => void
  ): Promise<boolean> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < this.opts.maxWriteRetries; attempt++) {
      try {
        return await op();
      } catch (err) {
        lastErr = err;
        if (this.isPreconditionFailed(err)) {
          this.loadState = { kind: 'unloaded' };
          const backoff = Math.min(
            this.opts.initialBackoffMs * 2 ** attempt,
            this.opts.maxBackoffMs
          );
          await new Promise((resolve) => setTimeout(resolve, backoff));
          continue;
        }
        if (onFailure) {
          onFailure(describeAwsFailure(err).detail);
          return false;
        }
        this.logger.warn(
          `Exports index ${label} failed (non-retryable): ${describeAwsFailure(err).detail}; continuing without index update`
        );
        return false;
      }
    }
    if (onFailure) {
      onFailure(describeAwsFailure(lastErr).detail);
      return false;
    }
    this.logger.warn(
      `Exports index ${label} exhausted ${this.opts.maxWriteRetries} retries due to concurrent writers; continuing without index update. Last error: ${describeAwsFailure(lastErr).detail}`
    );
    return false;
  }

  private isNoSuchKey(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
    return e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404;
  }

  private isPreconditionFailed(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as S3ServiceException;
    return (
      e.name === 'PreconditionFailed' ||
      (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 412
    );
  }
}
