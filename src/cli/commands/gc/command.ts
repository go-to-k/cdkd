import { S3Client } from '@aws-sdk/client-s3';
import { ECRClient } from '@aws-sdk/client-ecr';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { getLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { setAwsClients, AwsClients } from '../../../utils/aws-clients.js';
import { applyRoleArnIfSet } from '../../../utils/role-arn.js';
import {
  namedCliRegion,
  rawCliRegion,
  reconcileMarkerRegionWithLegacyDefault,
  regionNeedsReconciliation,
  resolveEffectiveRegion,
} from '../../region-options.js';
import { getDefaultStateBucketName } from '../../config-loader.js';
import {
  assertAssetStorageOwned,
  getBootstrapMarkerKey,
  parseBootstrapMarker,
  readBootstrapMarkerBody,
} from '../../../assets/asset-storage.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import { CUSTOM_RESOURCE_RESPONSE_OBJECT_DESCRIPTION } from '../../../state/s3-noncurrent-version-purge.js';
import {
  listAllLockKeys,
  describeStateKey,
  STATE_KEY_MAX_CODE_POINTS,
  LOCK_FILE_SUFFIX,
  DEFAULT_STATE_PREFIX,
  CUSTOM_RESOURCE_RESPONSE_PREFIX,
  forceUnlockHint,
} from '../state-file-keys.js';
import { displayIdent, safeMsg } from '../../../utils/display-safe.js';
import { awsClientDefaults } from '../../../utils/aws-client-defaults.js';
import { s3ClientDefaults } from '../../../utils/s3-client-defaults.js';
import { scanReferencedAssets } from './scan.js';
import { boundedClient, withDeletionWindow } from './deletion-window.js';
import type { ListedStateObject } from '../state-file-keys.js';
import type { AssetReferences } from './asset-references.js';
import {
  listAgedSignalObjects,
  deleteWaitConditionSignalCandidates,
} from './wait-condition-signals.js';
import { WaitConditionSignalStore } from '../../../provisioning/wait-condition-signal-store.js';
import {
  listS3Candidates,
  listResponsePlaceholderCandidates,
  listEcrCandidates,
  formatBytes,
  formatAge,
  promptGcConfirm,
  deleteS3Candidates,
  deleteEcrCandidates,
  stillCandidates,
  type S3Candidate,
  type EcrCandidate,
} from './candidates.js';

export interface GcOptions {
  stateBucket?: string;
  region?: string;
  profile?: string;
  roleArn?: string;
  olderThan: number;
  dryRun: boolean;
  yes: boolean;
  verbose: boolean;
}

export async function gcCommand(options: GcOptions): Promise<void> {
  const logger = getLogger();

  if (options.verbose) {
    logger.setLevel('debug');
  }

  logger.info('Starting cdkd gc...');
  logger.debug('Options:', options);

  // namedCliRegion also folds the env region; options.region stays raw for the marker's second
  // probe.
  await applyRoleArnIfSet({
    roleArn: options.roleArn,
    region: namedCliRegion(options.region),
  });

  // Clients need the canonical region (endpoint resolution is case-sensitive); the marker is
  // probed under both the canonical and the raw spelling.
  const effective = await resolveEffectiveRegion(options);

  const accountClients = new AwsClients({
    region: effective.region,
    ...(options.profile && { profile: options.profile }),
  });

  const identity = await accountClients.sts.send(new GetCallerIdentityCommand({}));
  const accountId = identity.Account!;
  const bucketName = options.stateBucket ?? getDefaultStateBucketName(accountId);

  const markerS3Client = new S3Client({
    ...awsClientDefaults({ profile: options.profile }),
    ...s3ClientDefaults(),
    region: effective.region,
    ...(options.profile && { profile: options.profile }),
  });
  const stateBackend = new S3StateBackend(
    markerS3Client,
    { bucket: bucketName, prefix: DEFAULT_STATE_PREFIX },
    { region: effective.region, ...(options.profile && { profile: options.profile }) }
  );

  const region = regionNeedsReconciliation(effective)
    ? await reconcileMarkerRegionWithLegacyDefault({
        effective,
        probe: stateBackend,
        markerKeyFor: getBootstrapMarkerKey,
        logger,
      })
    : effective.region;
  const rawRegion = rawCliRegion(options.region) ?? region;

  const awsClients =
    region === effective.region
      ? accountClients
      : new AwsClients({ region, ...(options.profile && { profile: options.profile }) });
  if (awsClients !== accountClients) accountClients.destroy();
  setAwsClients(awsClients);

  const ecrClient = new ECRClient({
    ...awsClientDefaults({ profile: options.profile }),
    region,
    ...(options.profile && { profile: options.profile }),
  });

  try {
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
          `State bucket '${bucketName}' does not exist — this account was never ` +
            `bootstrapped; nothing to garbage-collect.`
        );
        return;
      }
      throw error;
    }
    // The lock guard must precede the no-marker return: state-bucket sweeps run without a marker.
    await refuseWhileLocked(stateBackend);

    const cutoffMs = Date.now() - options.olderThan;
    const responseCandidates = await listResponsePlaceholderCandidates(
      stateBackend,
      cutoffMs,
      logger
    );

    // List signal objects BEFORE reading state files, to avoid a race.
    const agedSignals = await listAgedSignalObjects(stateBackend, cutoffMs, logger);
    const marker = markerBody === null ? null : parseBootstrapMarker(markerBody, resolvedMarkerKey);
    // Before the scan and the plan, so nothing is listed for deletion in storage cdkd does not own.
    const ownership =
      marker === null
        ? null
        : await assertAssetStorageOwned({
            marker,
            markerKey: resolvedMarkerKey,
            stateBucket: bucketName,
            accountId,
            s3: awsClients.s3,
            ecr: ecrClient,
            cloudFormation: () =>
              new CloudFormationClient({
                ...awsClientDefaults({ profile: options.profile }),
                region,
                ...(options.profile && { profile: options.profile }),
              }),
            command: 'cdkd gc',
          });

    const referencedSignals = new Set<string>();
    let refs: AssetReferences | null = null;
    const scanListing: { before?: ListedStateObject[] } = {};
    if (marker !== null || agedSignals.length > 0) {
      refs = await scanReferencedAssets(
        stateBackend,
        marker,
        logger,
        { profile: options.profile, stateBucket: bucketName },
        agedSignals.length > 0 ? { referenced: referencedSignals } : undefined,
        scanListing
      );
    }
    const signalCandidates = agedSignals.filter((c) => !referencedSignals.has(c.key));
    if (signalCandidates.length > 0) {
      // A record can move between state files mid-scan (always under a lock), so check locks
      // again.
      await refuseWhileLocked(stateBackend);
    }

    if (markerBody === null) {
      const probed = rawMarkerKey === markerKey ? markerKey : `${markerKey}, ${rawMarkerKey}`;
      if (responseCandidates.length === 0 && signalCandidates.length === 0) {
        logger.info(
          `No bootstrap marker for region '${region}' (${probed}) — the region is not ` +
            `opted in to cdkd asset storage; nothing to garbage-collect. ` +
            `(CDK bootstrap storage is 'cdk gc' territory.)`
        );
        return;
      }
      logger.info(
        `No bootstrap marker for region '${region}' (${probed}) — the region is not ` +
          `opted in to cdkd asset storage, so no assets are in scope. ` +
          `(CDK bootstrap storage is 'cdk gc' territory.) Continuing with the ` +
          `state bucket's ${stateBucketArmsNoun(responseCandidates.length, signalCandidates.length)}.`
      );
    }

    let s3Candidates: S3Candidate[] = [];
    let ecrCandidates: EcrCandidate[] = [];
    if (marker !== null && refs !== null) {
      s3Candidates = ownership?.bucketAbsent
        ? []
        : await listS3Candidates(
            awsClients.s3,
            marker.assetBucket,
            accountId,
            refs,
            cutoffMs,
            logger
          );
      ecrCandidates = ownership?.repoAbsent
        ? []
        : await listEcrCandidates(ecrClient, marker.containerRepo, refs, cutoffMs, logger);
    }

    if (
      marker !== null &&
      s3Candidates.length === 0 &&
      ecrCandidates.length === 0 &&
      responseCandidates.length === 0 &&
      signalCandidates.length === 0
    ) {
      logger.info(
        `Nothing to garbage-collect in region '${region}': every object in ` +
          `${marker.assetBucket} / image in ${marker.containerRepo} is either ` +
          `referenced by a deployed stack or newer than the --older-than cutoff, ` +
          `and no abandoned custom-resource response placeholder or orphaned wait ` +
          `condition signal object is older than it either.`
      );
      return;
    }

    const s3Bytes = s3Candidates.reduce((sum, c) => sum + c.size, 0);
    const ecrBytes = ecrCandidates.reduce((sum, c) => sum + c.size, 0);
    const responseBytes = responseCandidates.reduce((sum, c) => sum + c.size, 0);
    const signalBytes = signalCandidates.reduce((sum, c) => sum + c.size, 0);
    const reclaimBytes = s3Bytes + ecrBytes + responseBytes + signalBytes;
    const assetBucket = marker !== null ? marker.assetBucket : '';
    const containerRepo = marker !== null ? marker.containerRepo : '';
    const planLines: string[] = [
      ...s3Candidates.map(
        (c) => `s3://${assetBucket}/${c.key} (${formatBytes(c.size)}, ${formatAge(c.lastModified)})`
      ),
      ...ecrCandidates.map(
        (c) =>
          `${containerRepo}${c.tags.length > 0 ? `:${c.tags.join(',')}` : ''}` +
          `@${c.digest} (${formatBytes(c.size)}, ${formatAge(c.pushedAt)})`
      ),
      ...responseCandidates.map(
        (c) =>
          `s3://${bucketName}/${c.key} (${formatBytes(c.size)}, ${formatAge(c.lastModified)}) ` +
          `[abandoned custom-resource response]`
      ),
      ...signalCandidates.map(
        (c) =>
          `s3://${bucketName}/${c.key} (${formatBytes(c.size)}, ${formatAge(c.lastModified)}) ` +
          `[orphaned wait condition signal, all versions]`
      ),
    ];
    const totals =
      `Total: ${s3Candidates.length} S3 object(s) (${formatBytes(s3Bytes)}) + ` +
      `${ecrCandidates.length} ECR image(s) (${formatBytes(ecrBytes)}) + ` +
      `${responseCandidates.length} custom-resource response placeholder(s) ` +
      `(${formatBytes(responseBytes)})` +
      (signalCandidates.length > 0
        ? ` + ${signalCandidates.length} wait condition signal object(s) ` +
          `(${formatBytes(signalBytes)}, current versions)`
        : '') +
      ` = ${formatBytes(reclaimBytes)} reclaimable`;

    if (options.dryRun) {
      logger.info('');
      logger.info(`Dry run — the following would be deleted in ${region}:`);
      for (const line of planLines) {
        logger.info(`  - ${line}`);
      }
      logger.info(totals);
      logger.info('Dry run: nothing deleted. Re-run without --dry-run to delete.');
      return;
    }

    const confirmed = await promptGcConfirm({
      planLines: [...planLines, totals],
      yes: options.yes,
      region,
    });
    if (!confirmed) {
      logger.info('gc cancelled — nothing deleted.');
      return;
    }

    let keptBytes = 0;
    if (marker !== null && refs !== null && (s3Candidates.length > 0 || ecrCandidates.length > 0)) {
      await withDeletionWindow(
        {
          backend: stateBackend,
          region,
          scanListing: scanListing.before ?? [],
          rerun: cdkdRemedy('cdkd gc'),
          logger,
        },
        async (window) => {
          const s3 = boundedClient(awsClients.s3);
          const ecr = boundedClient(ecrClient);
          // Re-list under `running`: an asset uploaded again since the plan (newer than the cutoff)
          // is kept, rather than deleted under a deploy that would then refuse.
          const s3Now =
            s3Candidates.length === 0
              ? []
              : stillCandidates(
                  s3Candidates,
                  await listS3Candidates(
                    s3,
                    marker.assetBucket,
                    accountId,
                    refs,
                    cutoffMs,
                    logger,
                    window.assertAlive
                  ),
                  (c) => c.key
                );
          const ecrNow =
            ecrCandidates.length === 0
              ? []
              : stillCandidates(
                  ecrCandidates,
                  await listEcrCandidates(
                    ecr,
                    marker.containerRepo,
                    refs,
                    cutoffMs,
                    logger,
                    window.assertAlive
                  ),
                  (c) => c.digest
                );
          if (s3Now.length > 0) {
            await deleteS3Candidates(s3, marker.assetBucket, accountId, s3Now, window.heartbeat);
            logger.info(
              `✓ Deleted ${s3Now.length} object(s) ` +
                `(${formatBytes(s3Now.reduce((sum, c) => sum + c.size, 0))}) from ` +
                `${marker.assetBucket}`
            );
          }
          if (ecrNow.length > 0) {
            await deleteEcrCandidates(ecr, marker.containerRepo, ecrNow, window.heartbeat);
            logger.info(
              `✓ Deleted ${ecrNow.length} image(s) ` +
                `(${formatBytes(ecrNow.reduce((sum, c) => sum + c.size, 0))}) from ` +
                `${marker.containerRepo}`
            );
          }
          keptBytes =
            s3Bytes + ecrBytes - [...s3Now, ...ecrNow].reduce((sum, c) => sum + c.size, 0);
          const kept = s3Candidates.length - s3Now.length + ecrCandidates.length - ecrNow.length;
          if (kept > 0) {
            logger.info(
              safeMsg`Kept ${kept} planned object(s) / image(s): uploaded again since the plan was listed.`
            );
          }
        }
      );
    }
    if (responseCandidates.length > 0) {
      // The state bucket is versioned, so purge versions too, in `finally` since a delete can
      // partially fail.
      try {
        await stateBackend.deleteRawObjects(responseCandidates.map((c) => c.key));
      } catch (deleteError) {
        throw new CdkdError(
          `Failed to delete abandoned custom-resource response placeholder(s) ` +
            `from ${bucketName}: ` +
            `${describeAwsFailure(deleteError).detail}`,
          'GC_DELETE_FAILED'
        );
      } finally {
        await stateBackend
          .purgeNoncurrentVersions(
            responseCandidates.map((c) => c.key),
            {
              listPrefix: `${CUSTOM_RESOURCE_RESPONSE_PREFIX}/`,
              objectDescription: CUSTOM_RESOURCE_RESPONSE_OBJECT_DESCRIPTION,
            }
          )
          // Catch so a failing purge cannot replace the delete's error in the `finally`.
          .catch((purgeError) =>
            logger.warn(
              `Could not purge noncurrent versions of the collected custom-resource ` +
                `response placeholder(s) in ${bucketName}; their previous versions survive ` +
                `and remain readable via GetObject with a VersionId. Underlying error: ` +
                `${describeAwsFailure(purgeError).detail}`
            )
          );
      }
      logger.info(
        `✓ Deleted ${responseCandidates.length} abandoned custom-resource response ` +
          `placeholder(s) (${formatBytes(responseBytes)}) from ${bucketName}`
      );
    }
    if (signalCandidates.length > 0) {
      // Re-check locks: a record may have moved while the confirmation prompt waited.
      await refuseWhileLocked(stateBackend);
      const store = new WaitConditionSignalStore();
      store.setBucket(bucketName);
      await deleteWaitConditionSignalCandidates(
        signalCandidates,
        (key) => store.removeSignalObjects(key),
        bucketName
      );
      logger.info(
        safeMsg`✓ Deleted ${signalCandidates.length} orphaned wait condition signal object(s) (${formatBytes(signalBytes)}) from ${bucketName}`
      );
    }
    logger.info(`\n✓ gc completed: ${formatBytes(reclaimBytes - keptBytes)} reclaimed`);
  } finally {
    ecrClient.destroy();
    markerS3Client.destroy();
    awsClients.destroy();
  }
}

async function refuseWhileLocked(stateBackend: S3StateBackend): Promise<void> {
  const lockKeys = await listAllLockKeys(stateBackend);
  if (lockKeys.length === 0) return;
  const listing = lockKeys
    .map(
      (k) =>
        `  - ${describeStateKey(k, LOCK_FILE_SUFFIX, DEFAULT_STATE_PREFIX)}  [${displayIdent(k, { maxCodePoints: STATE_KEY_MAX_CODE_POINTS })}]`
    )
    .join('\n');
  throw new CdkdError(
    `Refusing to gc while ${lockKeys.length} stack(s) hold an active lock ` +
      `(a deploy in flight may have published assets whose state write has not ` +
      `landed yet):\n${listing}\n` +
      `Wait for the operation(s) to finish — or clear a stale lock with ` +
      `${forceUnlockHint(lockKeys)} — then re-run ${proseQuoted(cdkdRemedy('cdkd gc'))}.`,
    'GC_LOCKED'
  );
}

function stateBucketArmsNoun(responses: number, signals: number): string {
  if (signals === 0) return 'abandoned custom-resource response placeholders';
  if (responses === 0) return 'orphaned wait condition signal objects';
  return 'abandoned custom-resource response placeholders and orphaned wait condition signal objects';
}
