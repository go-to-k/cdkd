import readline from 'node:readline/promises';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../../utils/pasteable-command.js';
import {
  S3Client,
  HeadBucketCommand,
  ListObjectVersionsCommand,
  DeleteObjectsCommand,
  DeleteBucketCommand,
  type ObjectIdentifier,
} from '@aws-sdk/client-s3';
import { ECRClient, DeleteRepositoryCommand } from '@aws-sdk/client-ecr';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { getLogger } from '../../utils/logger.js';
import type { Logger } from '../../types/config.js';
import { CdkdError, normalizeAwsError } from '../../utils/error-handler.js';
import { setAwsClients, AwsClients } from '../../utils/aws-clients.js';
import { applyRoleArnIfSet } from '../../utils/role-arn.js';
import { rebuildClientForBucketRegion } from '../../utils/bucket-region-client.js';
import {
  assertAssetBucketRegion,
  assertAssetStorageOwned,
  isCrossRegionRedirect,
} from '../../assets/asset-storage.js';
import { getDefaultStateBucketName } from '../config-loader.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import {
  namedCliRegion,
  rawCliRegion,
  reconcileMarkerRegionWithLegacyDefault,
  regionNeedsReconciliation,
  resolveEffectiveRegion,
} from '../region-options.js';
import {
  BOOTSTRAP_MARKER_PREFIX,
  getBootstrapMarkerKey,
  parseBootstrapMarker,
  readBootstrapMarkerBody,
  type BootstrapMarker,
} from '../../assets/asset-storage.js';
import { S3StateBackend } from '../../state/s3-state-backend.js';
import {
  listAllStateKeys,
  assetSourceSuffixOf,
  unsettledDuringScan,
  listKeysForRefusal,
  LOCK_FILE_SUFFIX,
  describeStateKey,
  STATE_KEY_MAX_CODE_POINTS,
  STATE_FILE_SUFFIX,
  DEFAULT_STATE_PREFIX,
  forceUnlockHint,
  type ListedStateObject,
} from './state-file-keys.js';
import { askQuestion } from './confirm-prompt.js';
import { assertStateBucketHoldsOnlyCdkdObjects } from './state-bucket-ownership.js';
import { mentionsAssetStorage } from './gc/asset-references.js';
import { boundedClient, withDeletionWindow } from './gc/deletion-window.js';
import { displayIdent, safeMsg } from '../../utils/display-safe.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { awsClientDefaults } from '../../utils/aws-client-defaults.js';
import { LISTING_ENCODING_TYPE, decodeListingKey } from '../../utils/s3-listing-keys.js';
import { s3ClientDefaults } from '../../utils/s3-client-defaults.js';

export interface BootstrapDestroyOptions {
  stateBucket?: string;
  region?: string;
  profile?: string;
  roleArn?: string;
  force: boolean;
  includeStateBucket: boolean;
  /** `--include-foreign-objects`: the state bucket's teardown also deletes objects cdkd did not write. */
  includeForeignObjects?: boolean;
  /** The `--state-prefix` the stacks use: legacy files under it count as cdkd's. */
  statePrefix?: string;
  yes: boolean;
  verbose: boolean;
}

export async function promptBootstrapDestroyConfirm(input: {
  planLines: string[];
  yes: boolean;
}): Promise<boolean> {
  const logger = getLogger();
  logger.warn('');
  logger.warn('cdkd bootstrap --destroy will delete the following:');
  for (const line of input.planLines) {
    logger.warn(`  - ${line}`);
  }

  if (input.yes) return true;

  if (process.stdin.isTTY !== true) {
    throw new CdkdError(
      'The bootstrap --destroy confirmation prompt cannot run in a non-interactive ' +
        'environment. Pass --yes / -y to confirm the teardown, or run the command ' +
        'from a real terminal.',
      'NON_INTERACTIVE_CONFIRM'
    );
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await askQuestion(rl, '\nContinue? (y/N): ');
    const trimmed = answer.trim().toLowerCase();
    return trimmed === 'y' || trimmed === 'yes';
  } finally {
    rl.close();
  }
}

/** The whole bucket covers custom --state-prefix. */
export async function scanStateReferences(
  stateBackend: Pick<S3StateBackend, 'listRawObjects' | 'getRawObject'>,
  marker: BootstrapMarker,
  /** Receives the listing taken before the reads, for the re-list before deleting. */
  listing?: { before?: ListedStateObject[] }
): Promise<string[]> {
  const byStack = new Map<
    string,
    { label: string; state: boolean; other: boolean; unreadable: string[] }
  >();
  const before = await stateBackend.listRawObjects('');
  const heldLocks = before.map((o) => o.key).filter((k) => k.endsWith(LOCK_FILE_SUFFIX));
  if (heldLocks.length > 0) {
    throw new CdkdError(
      `Refusing to destroy the asset storage while ${heldLocks.length} stack(s) hold a lock ` +
        `(a deploy or rollback in flight can reference it before its state says so):\n` +
        `${listKeysForRefusal(heldLocks)}\n` +
        `Wait for the operation(s) to finish, or clear a stale lock with ` +
        `${forceUnlockHint(heldLocks)}; --force skips this check.`,
      'ASSET_STORAGE_LOCKED'
    );
  }
  for (const { key } of before) {
    const suffix = assetSourceSuffixOf(key);
    if (suffix === undefined) continue;
    const body = await stateBackend.getRawObject(key);
    if (body === null) continue;
    let unreadable = false;
    try {
      JSON.parse(body);
    } catch {
      unreadable = true;
    }
    if (!unreadable && !mentionsAssetStorage(body, marker)) continue;
    const stackKey = key.slice(0, -suffix.length);
    const entry = byStack.get(stackKey) ?? {
      label: describeStateKey(key, suffix, DEFAULT_STATE_PREFIX),
      state: false,
      other: false,
      unreadable: [],
    };
    if (unreadable) entry.unreadable.push(suffix.slice(1));
    if (suffix === STATE_FILE_SUFFIX) entry.state = true;
    else entry.other = true;
    byStack.set(stackKey, entry);
  }
  const { changed, locked } = unsettledDuringScan(before, await stateBackend.listRawObjects(''));
  if (changed.length > 0 || locked.length > 0) {
    throw new CdkdError(
      `A deploy or rollback ran while the state bucket was scanned for references to the asset ` +
        `storage (${locked.length} lock(s), ${changed.length} state file(s) or rollback ` +
        `journal(s) changed) — refusing to destroy it: the scan may have missed a reference. ` +
        `Re-run once it finished.\n${listKeysForRefusal([...changed, ...locked])}`,
      'ASSET_STORAGE_IN_USE'
    );
  }
  if (listing !== undefined) listing.before = before;
  return [...byStack.values()].map(({ label, state, other, unreadable }) => {
    const base = !other
      ? label
      : state
        ? `${label} (and its pending rollback)`
        : `${label} (pending rollback)`;
    return unreadable.length === 0
      ? base
      : `${base} (${unreadable.join(', ')} is not valid JSON; repair or remove it)`;
  });
}

/**
 * Pin ExpectedBucketOwner on every S3 call: never delete a foreign bucket squatting the
 * predictable name.
 */
async function emptyAndDeleteBucket(
  s3Client: Pick<S3Client, 'send'>,
  bucket: string,
  accountId: string,
  label: string,
  logger: Logger,
  /**
   * Set expectedRegion only for the per-region asset bucket; the state bucket may live in any
   * region.
   */
  expectedRegion: string | undefined,
  beforeChunk?: () => Promise<void>,
  /** Throws to stop before a page holding a version this teardown must not delete. */
  checkPage?: (versionKeys: readonly string[]) => void
): Promise<boolean> {
  try {
    await s3Client.send(new HeadBucketCommand({ Bucket: bucket, ExpectedBucketOwner: accountId }));
  } catch (error) {
    const err = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (err.name === 'NotFound' || err.name === 'NoSuchBucket') {
      logger.info(`${label} ${bucket} does not exist — skipping`);
      return false;
    }
    if (err.$metadata?.httpStatusCode === 403) {
      throw new CdkdError(
        `${label} '${bucket}' exists but is not owned by account ${accountId} ` +
          `(or access is denied). Refusing to delete it.`,
        'ASSET_STORAGE_FOREIGN_BUCKET',
        error as Error
      );
    }
    if (expectedRegion !== undefined && isCrossRegionRedirect(error)) {
      await assertAssetBucketRegion(s3Client, bucket, expectedRegion, accountId, error as Error);
    }
    throw normalizeAwsError(error, { bucket, operation: 'HeadBucket' });
  }

  logger.info(`Emptying ${label.toLowerCase()}: ${bucket}`);
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  do {
    const page = await s3Client.send(
      new ListObjectVersionsCommand({
        // Without EncodingType, a CR in a key becomes an LF.
        EncodingType: LISTING_ENCODING_TYPE,
        Bucket: bucket,
        ExpectedBucketOwner: accountId,
        ...(keyMarker && { KeyMarker: keyMarker }),
        ...(versionIdMarker && { VersionIdMarker: versionIdMarker }),
      })
    );
    const entries: ObjectIdentifier[] = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]
      .map((v) => ({ ...v, Key: decodeListingKey(v.Key) }))
      .filter((v) => v.Key)
      // listing-key-raw-ok: `v.Key` here is the DECODED value the `.map` above
      // already produced, not a raw listing key.
      .map((v) => ({ Key: v.Key!, ...(v.VersionId && { VersionId: v.VersionId }) }));
    checkPage?.(
      (page.Versions ?? []).map((v) => decodeListingKey(v.Key)).filter((k): k is string => !!k)
    );
    // After the page arrived and before its delete: a slow page must not outlive the lease.
    await beforeChunk?.();
    if (entries.length > 0) {
      const response = await s3Client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          ExpectedBucketOwner: accountId,
          Delete: { Objects: entries, Quiet: true },
        })
      );
      const failures = (response.Errors ?? []).map(
        (e) => `${e.Key ?? '<unknown>'} (${e.Code ?? 'Error'}: ${e.Message ?? ''})`
      );
      if (failures.length > 0) {
        throw new CdkdError(
          `Failed to delete ${failures.length} object(s) from ${label.toLowerCase()} ` +
            `'${bucket}': ${failures.join('; ')}`,
          'BUCKET_EMPTY_FAILED'
        );
      }
    }
    // Decode the key marker: the next request sends it raw.
    keyMarker = page.IsTruncated ? decodeListingKey(page.NextKeyMarker) : undefined;
    versionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
  } while (keyMarker || versionIdMarker);

  await s3Client.send(new DeleteBucketCommand({ Bucket: bucket, ExpectedBucketOwner: accountId }));
  logger.info(`✓ Deleted ${label.toLowerCase()}: ${bucket}`);
  return true;
}

async function deleteContainerRepo(
  containerRepo: string,
  region: string,
  profile: string | undefined,
  logger: Logger,
  bounded = false
): Promise<void> {
  const client = new ECRClient({
    ...awsClientDefaults({ profile }),
    region,
    ...(profile && { profile }),
  });
  const ecrClient = bounded ? boundedClient(client) : client;
  try {
    await ecrClient.send(
      new DeleteRepositoryCommand({ repositoryName: containerRepo, force: true })
    );
    logger.info(`✓ Deleted container-asset ECR repository: ${containerRepo}`);
  } catch (error) {
    const err = error as { name?: string };
    if (err.name === 'RepositoryNotFoundException') {
      logger.info(`Container-asset repository ${containerRepo} does not exist — skipping`);
    } else {
      throw normalizeAwsError(error, { operation: 'DeleteRepository' });
    }
  } finally {
    client.destroy();
  }
}

function markerRegionOfKey(markerKey: string): string {
  return markerKey.slice(BOOTSTRAP_MARKER_PREFIX.length, -'.json'.length);
}

/**
 * Compare regions case-folded but report the raw spelling: only that reaches the marker via
 * --region.
 */
async function listBootstrapMarkerSiblings(
  stateBackend: Pick<S3StateBackend, 'listRawKeys'>,
  region: string,
  resolvedMarkerKey: string
): Promise<{ otherRegions: string[]; sameRegionKeys: string[] }> {
  const keys = await stateBackend.listRawKeys(BOOTSTRAP_MARKER_PREFIX);
  const segments = keys
    .filter((k) => k.endsWith('.json'))
    .map((k) => {
      const raw = k.slice(BOOTSTRAP_MARKER_PREFIX.length, -'.json'.length);
      return { key: k, raw, folded: canonicalizeRegion(raw) };
    })
    .filter((e) => e.raw.length > 0);

  const byCanonical = new Map<string, string>();
  for (const { raw, folded } of segments) {
    if (folded === region) continue;
    if (!byCanonical.has(folded)) byCanonical.set(folded, raw);
  }

  // sameRegionKeys may be printed unsanitized: each differs from the typed --region by case alone.
  const sameRegionKeys = segments
    .filter((e) => e.folded === region && e.key !== resolvedMarkerKey)
    .map((e) => e.key);

  return { otherRegions: [...byCanonical.values()], sameRegionKeys };
}

export async function bootstrapDestroyCommand(options: BootstrapDestroyOptions): Promise<void> {
  const logger = getLogger();

  if (options.verbose) {
    logger.setLevel('debug');
  }

  logger.info('Starting cdkd bootstrap --destroy...');
  logger.debug('Options:', options);

  // Use namedCliRegion: canonicalizeRegion(options.region) is undefined when only AWS_REGION names
  // the region.
  await applyRoleArnIfSet({
    roleArn: options.roleArn,
    region: namedCliRegion(options.region),
  });

  // Clients need the canonical region; the marker key may be raw (bootstrap writes it verbatim),
  // so probe both.
  const effective = await resolveEffectiveRegion(options);

  const accountClients = new AwsClients({
    region: effective.region,
    ...(options.profile && { profile: options.profile }),
  });

  const identity = await accountClients.sts.send(new GetCallerIdentityCommand({}));
  const accountId = identity.Account!;
  const bucketName = options.stateBucket ?? getDefaultStateBucketName(accountId);

  // Release via destroyClient(): the backend may replace its client on a cross-region rebuild.
  let region = effective.region;
  if (regionNeedsReconciliation(effective)) {
    const probeBackend = new S3StateBackend(
      new S3Client({
        ...awsClientDefaults({ profile: options.profile }),
        ...s3ClientDefaults(),
        region: effective.region,
        ...(options.profile && { profile: options.profile }),
      }),
      { bucket: bucketName, prefix: DEFAULT_STATE_PREFIX },
      { region: effective.region, ...(options.profile && { profile: options.profile }) }
    );
    try {
      region = await reconcileMarkerRegionWithLegacyDefault({
        effective,
        probe: probeBackend,
        markerKeyFor: getBootstrapMarkerKey,
        logger,
      });
    } finally {
      probeBackend.destroyClient();
    }
  }
  const rawRegion = rawCliRegion(options.region) ?? region;

  const awsClients =
    region === effective.region
      ? accountClients
      : new AwsClients({ region, ...(options.profile && { profile: options.profile }) });
  if (awsClients !== accountClients) accountClients.destroy();
  setAwsClients(awsClients);

  const markerS3Client = new S3Client({
    ...awsClientDefaults({ profile: options.profile }),
    ...s3ClientDefaults(),
    region,
    ...(options.profile && { profile: options.profile }),
  });
  const stateBackend = new S3StateBackend(
    markerS3Client,
    { bucket: bucketName, prefix: DEFAULT_STATE_PREFIX },
    { region, ...(options.profile && { profile: options.profile }) }
  );

  let rebuiltStateBucketClient: S3Client | undefined;
  try {
    // Asset bucket and repo names come from the marker, never the naming convention (custom
    // names).
    const markerKey = getBootstrapMarkerKey(region);
    const rawMarkerKey = getBootstrapMarkerKey(rawRegion);
    let markerBody: string | null;
    let resolvedMarkerKey = markerKey;
    try {
      const read = await readBootstrapMarkerBody(stateBackend, rawRegion);
      markerBody = read.body;
      resolvedMarkerKey = read.resolvedKey;
    } catch (error) {
      if ((error as { name?: string }).name === 'NoSuchBucket') {
        logger.info(
          `State bucket '${bucketName}' does not exist — this account/region was ` +
            `never bootstrapped; nothing to delete.`
        );
        return;
      }
      throw error;
    }
    // A corrupt marker must abort, not fall through; list before the no-marker return. List errors
    // are fatal only with --include-state-bucket.
    let markerSiblings: { otherRegions: string[]; sameRegionKeys: string[] } = {
      otherRegions: [],
      sameRegionKeys: [],
    };
    // False means the listing failed, so empty sibling lists do not prove there are no siblings.
    let markerListingSucceeded = true;
    try {
      markerSiblings = await listBootstrapMarkerSiblings(stateBackend, region, resolvedMarkerKey);
    } catch (error) {
      markerListingSucceeded = false;
      if (options.includeStateBucket) {
        throw new CdkdError(
          `Cannot verify which bootstrap markers the state bucket '${bucketName}' still ` +
            `holds (listing '${BOOTSTRAP_MARKER_PREFIX}' failed), and --include-state-bucket ` +
            `deletes every one of them. Grant s3:ListBucket on this bucket and re-run.`,
          'STATE_BUCKET_MARKER_SCAN_FAILED',
          error as Error
        );
      }
      logger.warn(
        `Could not list bootstrap markers under '${BOOTSTRAP_MARKER_PREFIX}' ` +
          `(${describeAwsFailure(error).detail}). Continuing — this ` +
          `only means a marker for this region under another spelling of its name would ` +
          `not be reported.`
      );
    }

    let marker: BootstrapMarker | undefined;
    if (markerBody === null) {
      const probed = rawMarkerKey === markerKey ? markerKey : `${markerKey}, ${rawMarkerKey}`;
      logger.info(
        `No bootstrap marker for region '${region}' (${probed}) — asset storage ` +
          `is not opted in for this region (or was already destroyed); nothing to delete.`
      );
      if (markerSiblings.sameRegionKeys.length > 0) {
        for (const siblingKey of markerSiblings.sameRegionKeys) {
          logger.warn(
            `A bootstrap marker for this region DOES exist at '${siblingKey}', under a ` +
              `different spelling of the region name — its asset bucket and ECR ` +
              `repository are still alive.` +
              `\nTear it down with: ${
                pasteableCommand('cdkd bootstrap', [
                  { literal: '--destroy' },
                  { flag: '--region', value: markerRegionOfKey(siblingKey), hole: 'region' },
                ]).command
              }`
          );
        }
      }
      if (!options.includeStateBucket) {
        if (!markerListingSucceeded) {
          logger.warn(
            `The bootstrap-marker listing could not be made, so it is NOT known whether ` +
              `this region has a marker under another spelling of its name. Check ` +
              `'s3://${bucketName}/${BOOTSTRAP_MARKER_PREFIX}' before re-bootstrapping — ` +
              `re-running 'cdkd bootstrap' while one exists writes a SECOND marker with ` +
              `DEFAULT names, and the next destroy would then tear down that storage ` +
              `while the storage the existing marker names survives.`
          );
        } else if (markerSiblings.sameRegionKeys.length === 0) {
          logger.info(
            `If the asset bucket / ECR repo still exist without a marker, recreate the ` +
              `marker and destroy again.` +
              `\nRecreate it with: ${
                pasteableCommand('cdkd bootstrap', [
                  { flag: '--region', value: region, hole: 'region' },
                ]).command
              }`
          );
        }
        return;
      }
    } else {
      marker = parseBootstrapMarker(markerBody, resolvedMarkerKey);
    }

    // Before the scan, the plan and the prompt: nothing is offered for deletion that cdkd does not
    // own.
    let ownership = { bucketAbsent: false, repoAbsent: false };
    if (marker) {
      const ownershipEcr = new ECRClient({
        ...awsClientDefaults({ profile: options.profile }),
        region,
        ...(options.profile && { profile: options.profile }),
      });
      try {
        ownership = await assertAssetStorageOwned({
          marker,
          markerKey: resolvedMarkerKey,
          stateBucket: bucketName,
          accountId,
          s3: awsClients.s3,
          ecr: ownershipEcr,
          cloudFormation: () =>
            new CloudFormationClient({
              ...awsClientDefaults({ profile: options.profile }),
              region,
              ...(options.profile && { profile: options.profile }),
            }),
          command: 'cdkd bootstrap --destroy',
        });
      } finally {
        ownershipEcr.destroy();
      }
    }

    const scanListing: { before?: ListedStateObject[] } = {};
    if (marker && !options.force) {
      logger.info('Scanning stack state for references to the asset storage...');
      const referencing = await scanStateReferences(stateBackend, marker, scanListing);
      if (referencing.length > 0) {
        throw new CdkdError(
          `Refusing to destroy asset storage for region '${region}': ` +
            `${referencing.length} deployed stack(s) still reference ` +
            `'${marker.assetBucket}' / '${marker.containerRepo}':\n` +
            referencing.map((s) => `  - ${s}`).join('\n') +
            `\nDestroy (or re-deploy off the storage) these stacks first, ` +
            `or pass --force to delete anyway.`,
          'ASSET_STORAGE_IN_USE'
        );
      }
    }

    // No --force override. List the whole bucket so stacks under a custom --state-prefix are
    // caught.
    if (options.includeStateBucket) {
      const stateKeys = await listAllStateKeys(stateBackend);
      if (stateKeys.length > 0) {
        const listing = stateKeys
          .map(
            (k) =>
              `  - ${describeStateKey(k, STATE_FILE_SUFFIX, DEFAULT_STATE_PREFIX)}  [${displayIdent(k, { maxCodePoints: STATE_KEY_MAX_CODE_POINTS })}]`
          )
          .join('\n');
        throw new CdkdError(
          `Refusing to delete state bucket '${bucketName}': ${stateKeys.length} stack(s) ` +
            `still have state in it:\n${listing}\n` +
            `Destroy every stack (${proseQuoted(cdkdRemedy('cdkd destroy'))} / ${proseQuoted(cdkdRemedy('cdkd state destroy'))}) before ` +
            `deleting the state bucket.`,
          'STATE_BUCKET_NOT_EMPTY'
        );
      }
      if (markerSiblings.otherRegions.length > 0) {
        throw new CdkdError(
          `Refusing to delete state bucket '${bucketName}': region(s) ` +
            `${markerSiblings.otherRegions.map((r) => displayIdent(r)).join(', ')} are still opted in to cdkd asset ` +
            `storage (their bootstrap markers live in this bucket). Run ` +
            `${pasteableCommand('cdkd bootstrap', [{ literal: '--destroy' }, { flag: '--region', hole: 'r' }]).command} for each first.`,
          'STATE_BUCKET_HOLDS_MARKERS'
        );
      }
      if (markerSiblings.sameRegionKeys.length > 0) {
        // While the canonical marker exists, `--region <spelling>` resolves it first and tears
        // down the wrong storage.
        const canonicalStillPresent = markerBody !== null && resolvedMarkerKey === markerKey;
        const listing = markerSiblings.sameRegionKeys.map((k, i) => `  ${i + 1}. ${k}`).join('\n');
        // Commands trail the whole message: prose after a command gets copied along with it.
        const teardownCommands = canonicalStillPresent
          ? ''
          : markerSiblings.sameRegionKeys
              .map(
                (k, i) =>
                  `\n${i + 1}. Tear it down with: ${
                    pasteableCommand('cdkd bootstrap', [
                      { literal: '--destroy' },
                      { flag: '--region', value: markerRegionOfKey(k), hole: 'region' },
                    ]).command
                  }`
              )
              .join('');
        const remedy = canonicalStillPresent
          ? `Re-run the destroy for this region WITHOUT ` +
            `--include-state-bucket ONCE: it tears down '${resolvedMarkerKey}' and then ` +
            `prints the exact --region spelling for each marker still standing. Follow ` +
            `those, then re-run with --include-state-bucket. (No per-marker spelling is ` +
            `given here because '${resolvedMarkerKey}' still exists and would be resolved ` +
            `first — and simply repeating this same command would not clear the rest, ` +
            `since once it is gone this region's canonical key no longer resolves ` +
            `anything.)`
          : `Run each command below, then re-run with --include-state-bucket.`;
        throw new CdkdError(
          `Refusing to delete state bucket '${bucketName}': region '${region}' has ` +
            `${markerSiblings.sameRegionKeys.length} further bootstrap marker(s) under a ` +
            `different spelling of its name, which this teardown does not delete:\n` +
            `${listing}\n${remedy}\n` +
            `Destroy each one first — deleting the state bucket now would remove those ` +
            `markers while the asset storage they name survives, with no record of its ` +
            `names.` +
            teardownCommands,
          'STATE_BUCKET_HOLDS_SIBLING_MARKERS'
        );
      }
    }

    // Before the prompt and any delete: the state bucket's teardown deletes every version in it, so
    // it may hold only what cdkd wrote. The returned check repeats per page while emptying.
    let checkStateBucketPage: ((keys: readonly string[]) => void) | undefined;
    if (options.includeStateBucket) {
      rebuiltStateBucketClient =
        (await rebuildClientForBucketRegion(awsClients.s3, bucketName, {
          ...(options.profile && { profile: options.profile }),
        })) ?? undefined;
      checkStateBucketPage = await assertStateBucketHoldsOnlyCdkdObjects({
        s3: rebuiltStateBucketClient ?? awsClients.s3,
        bucket: bucketName,
        accountId,
        action: '--include-state-bucket',
        remedy:
          'Move or delete those objects first, or keep the state bucket by running the ' +
          'teardown without --include-state-bucket.',
        ...(options.includeForeignObjects === true && { includeForeign: true }),
        ...(options.statePrefix !== undefined && { statePrefix: options.statePrefix }),
      });
    }

    const planLines: string[] = [];
    if (marker) {
      planLines.push(`Asset bucket: s3://${marker.assetBucket} (region ${region}, all contents)`);
      planLines.push(
        `Container-asset ECR repository: ${marker.containerRepo} (region ${region}, all images)`
      );
      // Use resolvedMarkerKey: the marker may be under the raw key, and deleting the canonical one
      // is a silent no-op.
      planLines.push(`Bootstrap marker: s3://${bucketName}/${resolvedMarkerKey} (deleted last)`);
    }
    if (options.includeStateBucket) {
      planLines.push(`State bucket: s3://${bucketName} (ALL contents, including all versions)`);
    }
    const confirmed = await promptBootstrapDestroyConfirm({ planLines, yes: options.yes });
    if (!confirmed) {
      logger.info('Bootstrap teardown cancelled — nothing deleted.');
      return;
    }

    // Delete the marker LAST so a crash mid-teardown leaves the region still opted in.
    if (marker) {
      const storage = marker;
      await withDeletionWindow(
        {
          backend: stateBackend,
          region,
          // --force skipped the scan, so there is no listing to compare against.
          scanListing: options.force ? undefined : (scanListing.before ?? []),
          rerun: cdkdRemedy('cdkd bootstrap', '--destroy'),
          logger,
        },
        async (window) => {
          if (ownership.bucketAbsent) {
            logger.info(safeMsg`Asset bucket ${storage.assetBucket} does not exist — skipping`);
          } else {
            await emptyAndDeleteBucket(
              boundedClient(awsClients.s3),
              storage.assetBucket,
              accountId,
              'Asset bucket',
              logger,
              region,
              window.heartbeat
            );
          }
          await window.heartbeat();
          if (ownership.repoAbsent) {
            logger.info(
              safeMsg`Container-asset repository ${storage.containerRepo} does not exist — skipping`
            );
          } else {
            await deleteContainerRepo(storage.containerRepo, region, options.profile, logger, true);
          }
          // The bucket is versioned: purge old marker versions, even when the delete partly fails.
          try {
            await stateBackend.deleteRawObjects([resolvedMarkerKey]);
          } finally {
            await stateBackend.purgeNoncurrentVersions([resolvedMarkerKey], {
              objectDescription:
                "the bootstrap marker, which names this region's asset bucket and container-asset ECR repository",
            });
          }
        }
      );
      logger.info(`✓ Deleted bootstrap marker (${resolvedMarkerKey})`);

      // Warn, never delete: an unread sibling marker may be the only record of differently named
      // asset storage.
      for (const siblingKey of markerSiblings.sameRegionKeys) {
        logger.warn(
          `A further bootstrap marker for this region remains at '${siblingKey}' ` +
            `(this region was bootstrapped under more than one spelling of its name). ` +
            `It names asset storage that was NOT destroyed by this run.` +
            `\nTear it down with: ${
              pasteableCommand('cdkd bootstrap', [
                { literal: '--destroy' },
                { flag: '--region', value: markerRegionOfKey(siblingKey), hole: 'region' },
              ]).command
            }`
        );
      }
      if (!markerListingSucceeded) {
        logger.warn(
          `The bootstrap-marker listing could not be made, so a marker under another ` +
            `spelling of this region may still be live. Check ` +
            `'s3://${bucketName}/${BOOTSTRAP_MARKER_PREFIX}'.`
        );
      }
      logger.info(
        `\ncdkd asset storage is now OFF for region ${region}: future deploys in this ` +
          `region fall back to legacy mode (CDK bootstrap destinations) unless the ` +
          `region is bootstrapped again.`
      );
    }

    if (options.includeStateBucket) {
      await emptyAndDeleteBucket(
        rebuiltStateBucketClient ?? awsClients.s3,
        bucketName,
        accountId,
        'State bucket',
        logger,
        undefined,
        undefined,
        checkStateBucketPage
      );
    }

    logger.info('\n✓ Bootstrap teardown completed');
  } finally {
    rebuiltStateBucketClient?.destroy();
    markerS3Client.destroy();
    awsClients.destroy();
  }
}
