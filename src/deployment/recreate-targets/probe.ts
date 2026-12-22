import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import {
  ListObjectVersionsCommand,
  NoSuchBucket,
  NotFound,
  type S3Client,
} from '@aws-sdk/client-s3';
import {
  DescribeLogStreamsCommand,
  ResourceNotFoundException as LogsResourceNotFoundException,
  type CloudWatchLogsClient,
} from '@aws-sdk/client-cloudwatch-logs';
import { type StatefulReason } from '../../provisioning/stateful-types.js';
import { assertRegionMatch } from '../../provisioning/region-check.js';
import { getLogger } from '../../utils/logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import type { Logger } from '../../types/config.js';
import { withRetry } from '../retry.js';
import { isThrottlingError } from '../retryable-errors.js';
import { type RecreateTarget, type RecreateTargetsValidation } from './validate.js';
import { foldRegion } from './render.js';

export interface StatefulProbeClients {
  s3: S3Client;
  cloudWatchLogs: CloudWatchLogsClient;
  sleep?: (ms: number) => Promise<void>;
  /** A not-found means gone only in this region; absent or blank skips the check. */
  expectedRegion?: string | undefined;

  /**
   * Fail closed on a diverged region. A boolean, so the writer-chosen region value is never
   * printed.
   */
  expectedRegionDiverged?: boolean;
}

/**
 * Async emptiness probes for the two conditionally stateful types
 * (issues [#648] / [#2558]).
 *
 * For every target whose sync {@link StatefulReason} is `null` — which for
 * these two types means DEFER, not "not stateful" (see
 * `isStatefulRecreateTargetSync` (`validate.ts`)) — issues one single-page listing and
 * promotes the reason when the resource is not provably empty:
 *
 *   - `AWS::S3::Bucket` → `ListObjectVersions(MaxKeys=1)` against the
 *     bucket's recorded physical id, promoting to `'has-objects'` when the
 *     bucket has at least one current object, prior version, OR
 *     delete-marker. `ListObjectVersions` rather than `ListObjectsV2` so the
 *     probe mirrors the s3-bucket-provider's `emptyBucket` view: a versioned
 *     bucket whose current keys have all been soft-deleted (so
 *     `ListObjectsV2.KeyCount === 0`) still holds prior versions +
 *     delete-markers that the destroy + recreate cycle would lose. Using the
 *     same listing API as the provider ensures the probe and the destroy path
 *     agree on "empty".
 *   - `AWS::Logs::LogGroup` → `DescribeLogStreams(limit=1)` against the log
 *     group's recorded name. Only ONE response shape leaves the target
 *     un-promoted: a PRESENT, zero-length `logStreams` with no `nextToken`.
 *     A page with a stream, an ABSENT `logStreams` (the SDK types it
 *     optional), and a zero-length page carrying a continuation token all
 *     promote to `'has-log-events'` — the last two are non-answers, and an
 *     unprovable emptiness must not read as empty. **Stream presence, not
 *     `storedBytes`,** and the choice is load-bearing in both directions:
 *       * Every log event belongs to a log stream, so ZERO streams is a
 *         structural proof that the group holds no events — the only kind of
 *         "empty" this guard may act on.
 *       * `LogStream.storedBytes` cannot be used at all: the SDK still
 *         declares the field, and the AWS API reference says "As of June 17,
 *         2019, this parameter is no longer supported for log streams, and is
 *         always reported as zero" (quoted verbatim in
 *         `@aws-sdk/client-cloudwatch-logs`'s own `LogStream.storedBytes`
 *         JSDoc, which also marks it `@deprecated`). A probe reading it would
 *         report EVERY log group empty.
 *       * The same SDK note says the log GROUP's own `storedBytes` is "not
 *         affected", so that field is not ruled out the way the stream's is —
 *         but cdkd does not read it either, and the ground is not a claim
 *         about how fresh it is (this repo has measured nothing about that).
 *         Stream presence needs no size semantics at all: zero streams is a
 *         STRUCTURAL proof, and it over-blocks rather than under-blocks (a
 *         group holding only empty streams counts as non-empty), which is the
 *         side this guard must err on.
 *
 * **Probe failures fail CLOSED for the log group, OPEN for the bucket**, and
 * the divergence is deliberate rather than an oversight. The bucket's
 * soft-fail is pre-existing shipped behaviour (issue [#648]) documented on
 * `docs/cli-deploy-safety.md`; the log group's arm is new with issue [#2558],
 * whose whole subject is that an unprovable emptiness must not read as empty.
 * So a failed `DescribeLogStreams` (permission denied, throttling) warns AND
 * promotes to `'has-log-events'`: the user gets a refusal naming the remedies,
 * not a silent recreate. The ONE carve-out is a typed
 * `ResourceNotFoundException`, which is an ANSWER rather than a failure to get
 * one — a log group AWS says does not exist provably holds no events.
 *
 * Returns a NEW array of targets; the input is not mutated. Targets of other
 * types, and targets whose sync reason is already non-null, are passed through
 * unchanged — including a `'has-retention'` log group, whose verdict the bag
 * already settled and no probe may weaken.
 */
export async function probeStatefulRecreateTargetsAsync(
  targets: ReadonlyArray<RecreateTarget>,
  clients: StatefulProbeClients,
  logger: Logger = getLogger().child('recreate-targets')
): Promise<RecreateTarget[]> {
  const promoted: RecreateTarget[] = [];
  const probeRetryOptions = {
    maxRetries: 3,
    initialDelayMs: 500,
    logger,
    isRetryable: (_message: string, error: unknown) => isThrottlingError(error),
    ...(clients.sleep && { sleep: clients.sleep }),
  };
  for (const target of targets) {
    if (target.statefulReason !== null) {
      promoted.push({ ...target });
      continue;
    }
    if (target.resourceType === 'AWS::S3::Bucket') {
      try {
        const result = await withRetry(
          () =>
            clients.s3.send(
              new ListObjectVersionsCommand({
                Bucket: target.physicalId,
                MaxKeys: 1,
              })
            ),
          target.logicalId,
          probeRetryOptions
        );
        // S3 omits empty Versions/DeleteMarkers, so absence means zero; a continuation marker
        // means not proven empty.
        const hasVersions = (result.Versions?.length ?? 0) > 0;
        const hasDeleteMarkers = (result.DeleteMarkers?.length ?? 0) > 0;
        const truncated =
          result.IsTruncated === true || !!result.NextKeyMarker || !!result.NextVersionIdMarker;
        if (hasVersions || hasDeleteMarkers) {
          promoted.push({ ...target, statefulReason: 'has-objects' });
        } else if (truncated) {
          logger.warn(
            `--recreate-via-cc-api / --recreate-via-sdk-provider: S3 answered the emptiness probe ` +
              `for ${target.logicalId} (bucket ${displayPhysicalId(target.resourceType, target.physicalId)}) without settling it (an empty ` +
              `page carrying a continuation marker); treating the bucket as NOT provably empty. ` +
              `Re-run to retry the probe, or — only if the bucket really is disposable — re-run ` +
              `with --force-stateful-recreation (that flag has NO per-resource granularity and ` +
              `clears the guard for every target in the run).`
          );
          promoted.push({ ...target, statefulReason: 'has-objects' });
        } else {
          promoted.push({ ...target });
        }
      } catch (e) {
        if (e instanceof NoSuchBucket || e instanceof NotFound) {
          promoted.push({ ...target });
          continue;
        }
        logger.warn(
          `--recreate-via-cc-api / --recreate-via-sdk-provider: live S3 probe failed for ${target.logicalId} ` +
            `(bucket ${displayPhysicalId(target.resourceType, target.physicalId)}); leaving stateful guard at the sync ` +
            `result. If the bucket might be non-empty, re-run with ` +
            `--force-stateful-recreation. Underlying error: ` +
            `${describeAwsFailure(e).detail}`
        );
        promoted.push({ ...target, probeUnresolved: true });
      }
      continue;
    }
    if (target.resourceType === 'AWS::Logs::LogGroup') {
      try {
        const result = await withRetry(
          () =>
            clients.cloudWatchLogs.send(
              new DescribeLogStreamsCommand({
                logGroupName: target.physicalId,
                limit: 1,
              })
            ),
          target.logicalId,
          probeRetryOptions
        );
        // Only a present, empty logStreams with no nextToken proves the group empty.
        const streams = result.logStreams;
        const provablyEmpty = streams !== undefined && streams.length === 0 && !result.nextToken;
        if (provablyEmpty) {
          promoted.push({ ...target });
        } else if (streams !== undefined && streams.length > 0) {
          promoted.push({ ...target, statefulReason: 'has-log-events' });
        } else {
          logger.warn(
            `--recreate-via-cc-api / --recreate-via-sdk-provider: CloudWatch Logs answered the ` +
              `emptiness probe for ${target.logicalId} (log group ${displayPhysicalId(target.resourceType, target.physicalId)}) without ` +
              `settling it (${streams === undefined ? 'no logStreams field in the response' : 'an empty page carrying a continuation token'}); ` +
              `treating the log group as NOT provably empty. An unset or zero RetentionInDays is ` +
              `CloudWatch Logs' "never expire", so an unprovable emptiness must not read as empty. ` +
              `Re-run to retry the probe, or — only if the log group really is disposable — re-run ` +
              `with --force-stateful-recreation (that flag has NO per-resource granularity and ` +
              `clears the guard for every target in the run).`
          );
          promoted.push({ ...target, statefulReason: 'has-log-events' });
        }
      } catch (e) {
        if (e instanceof LogsResourceNotFoundException) {
          // Trust a not-found only when the client region matches the recorded one; this probe
          // must never throw.
          let regionVerified = true;
          if (clients.expectedRegionDiverged) {
            regionVerified = false;
            logger.warn(
              `--recreate-via-cc-api / --recreate-via-sdk-provider: CloudWatch Logs reported ` +
                `${target.logicalId} (log group ${displayPhysicalId(target.resourceType, target.physicalId)}) missing, but this stack's ` +
                `state record names a region that is not the one its S3 key holds, so cdkd ` +
                `cannot attribute that not-found to any region — run ${proseQuoted(cdkdRemedy('cdkd state show'))} with ` +
                `--verbose to see what the record claims, and repair it. Re-run with ` +
                `--force-stateful-recreation if the log group really is disposable (that flag ` +
                `clears the data guard for every target in the run). Until then it is treated ` +
                `as NOT provably empty.`
            );
          }
          const recordedRegion = clients.expectedRegionDiverged
            ? undefined
            : foldRegion(clients.expectedRegion);
          if (recordedRegion) {
            let clientRegion: string | undefined;
            try {
              clientRegion = foldRegion(await clients.cloudWatchLogs.config.region());
              assertRegionMatch(
                clientRegion,
                recordedRegion,
                target.resourceType,
                target.logicalId,
                target.physicalId
              );
            } catch {
              regionVerified = false;
              const cause = clientRegion
                ? `the client region (${clientRegion}) does not match the region cdkd state ` +
                  `records for it (${recordedRegion}) — a not-found from the wrong ` +
                  `region says nothing about the log group. Fix the region mismatch, or`
                : `the CloudWatch Logs client's own region could not be resolved, so the ` +
                  `not-found cannot be attributed to the region cdkd state records ` +
                  `(${recordedRegion}). Fix the client's region configuration, or`;
              logger.warn(
                `--recreate-via-cc-api / --recreate-via-sdk-provider: CloudWatch Logs reported ` +
                  `${target.logicalId} (log group ${displayPhysicalId(target.resourceType, target.physicalId)}) missing, but ${cause} ` +
                  `re-run with --force-stateful-recreation if the log group really is disposable ` +
                  `(that flag clears the data guard for every target in the run). Until then it ` +
                  `is treated as NOT provably empty.`
              );
            }
          }
          if (regionVerified) {
            logger.debug(
              `--recreate-via-cc-api / --recreate-via-sdk-provider: log group ${displayPhysicalId(target.resourceType, target.physicalId)} ` +
                `(${target.logicalId}) does not exist, so it holds no events — not stateful.`
            );
            promoted.push({ ...target });
            continue;
          }
          promoted.push({ ...target, statefulReason: 'has-log-events' });
          continue;
        }
        logger.warn(
          `--recreate-via-cc-api / --recreate-via-sdk-provider: live CloudWatch Logs probe failed for ` +
            `${target.logicalId} (log group ${displayPhysicalId(target.resourceType, target.physicalId)}); treating the log group as ` +
            `NOT provably empty. An unset or zero RetentionInDays is CloudWatch Logs' ` +
            `"never expire", so an unprovable emptiness must not read as empty. Fixes, cheapest ` +
            `first: grant logs:DescribeLogStreams and re-run, or re-run as-is if this was ` +
            `transient (CloudWatch Logs throttles this API aggressively). Only if the log group ` +
            `really is disposable, re-run with --force-stateful-recreation — that flag has NO ` +
            `per-resource granularity and clears the guard for every target in the run. ` +
            `Underlying error: ${describeAwsFailure(e).detail}`
        );
        promoted.push({ ...target, statefulReason: 'has-log-events' });
      }
      continue;
    }
    promoted.push({ ...target });
  }
  return promoted;
}

export async function probeAndRevalidateStateful(input: {
  validation: RecreateTargetsValidation;
  clients: StatefulProbeClients;
  forceStatefulRecreation: boolean;
}): Promise<RecreateTargetsValidation> {
  if (input.forceStatefulRecreation) return input.validation;
  const promoted = await probeStatefulRecreateTargetsAsync(input.validation.targets, input.clients);
  const blockedStatefulTargets = promoted.filter(
    (t): t is RecreateTarget & { statefulReason: Exclude<StatefulReason, null> } =>
      t.statefulReason !== null
  );
  return {
    ...input.validation,
    targets: promoted,
    blockedStatefulTargets,
  };
}
