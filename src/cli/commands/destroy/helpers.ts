/**
 * `cdkd destroy`: stack ordering, the planned destroy region and the
 * `--purge-events` purge. Split out of `../destroy.ts`, which re-exports the
 * public names.
 */
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import {
  pasteableCommand,
  plainOrDescribed,
  quotedOrDescribed,
  withheldTargetClause,
  type CommandArg,
} from '../../../utils/pasteable-command.js';
import type { EffectiveRegion } from '../../region-options.js';
import { describeStack } from '../../stack-matcher.js';
import type { AppStack } from './select-targets.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { DeploymentRunResult } from '../../../types/deployment-events.js';
import type {
  DeploymentEventsReader,
  DeploymentEventsPruneResult,
} from '../../../state/deployment-events-store.js';

/**
 * Topologically order `stackNames` so that every consumer is destroyed BEFORE
 * its producers. `consumerToProducers` maps consumer → set of producer stack
 * names (the deploy-direction edges from `inferCrossStackStackDeps`); destroy
 * is the reverse, so a stack must appear before all of its producers.
 *
 * Kahn-style with a deterministic tie-break: among nodes currently free to be
 * emitted (no remaining unemitted consumer pointing at them), pick the one
 * earliest in the original `stackNames` order so the output is stable and the
 * original order is preserved whenever there are no cross-stack edges. A cycle
 * (should not happen for valid templates) degrades gracefully — any leftover
 * nodes are appended in original order rather than dropped.
 */
export function orderConsumersBeforeProducers(
  stackNames: string[],
  consumerToProducers: Map<string, Set<string>>
): string[] {
  // Build producer -> consumers (reverse edges). For destroy we emit a node
  // only once every consumer that imports from it has already been emitted.
  const pendingConsumers = new Map<string, Set<string>>();
  for (const name of stackNames) {
    pendingConsumers.set(name, new Set());
  }
  for (const [consumer, producers] of consumerToProducers) {
    for (const producer of producers) {
      pendingConsumers.get(producer)?.add(consumer);
    }
  }

  const emitted = new Set<string>();
  const ordered: string[] = [];
  while (ordered.length < stackNames.length) {
    // Earliest-in-original-order node whose consumers are all emitted.
    const next = stackNames.find(
      (name) =>
        !emitted.has(name) && [...(pendingConsumers.get(name) ?? [])].every((c) => emitted.has(c))
    );
    if (!next) {
      // Cycle / unresolvable remainder: append the rest in original order.
      for (const name of stackNames) {
        if (!emitted.has(name)) {
          emitted.add(name);
          ordered.push(name);
        }
      }
      break;
    }
    emitted.add(next);
    ordered.push(next);
  }
  return ordered;
}

/**
 * Issue [#885] — apply `cdkd destroy --purge-events` for one stack.
 *
 * Purges the stack's deployment-event history (the post-mortem `deployments/`
 * store cdkd keeps by default) ONLY after a clean, non-interrupted destroy,
 * earlier versions included. Deliberately
 * skipped on a failed / interrupted destroy — those events ARE the post-mortem
 * the user wants on the retry — and a no-op when `--purge-events` was not
 * passed.
 *
 * On the versioned state bucket a delete by key only writes DELETE MARKERS,
 * so `DeploymentEventsReader.pruneRuns({ all: true })` also purges every
 * noncurrent version under the stack's `deployments/` prefix (issue
 * [#2624](https://github.com/go-to-k/cdkd/issues/2624)). That reaches a
 * stream already behind a delete marker (pruned before this purge existed, or
 * by a purge that warned) as well as the keys this run deletes. The purge is
 * fail-soft and prints its own warning before the log line below when it
 * cannot finish or the bucket is replicated, which is why the line defers to
 * "a warning above".
 *
 * MUST be called AFTER the run's `eventRecorder.finalize()` (which writes this
 * run's own events + index): purging first would just be re-created by the
 * finalize. Best-effort — a purge failure warns but never fails the
 * already-successful destroy (the resources are gone regardless). The
 * equivalent for an already-destroyed stack is `cdkd events prune <stack> --all`.
 *
 * Returns the prune result when a purge ran, or `null` when it was skipped
 * (flag off / failed / interrupted) or the purge itself errored. Extracted
 * from the destroy loop so the gating is unit-testable without the full
 * synth / AWS-client harness.
 */
/**
 * The region `cdkd destroy` destroys a stack in, from its state records.
 *
 * A TARGETED region -- the synthesized `env.region`, else a region the user
 * named (`--region` / `AWS_REGION`) -- is the only one destroyed, as in
 * CloudFormation: a record of the name in ANOTHER region is another
 * deployment's (another app sharing the bucket, or the same app deployed per
 * region), so it is never taken in its place (go-to-k/cdkd#7430). A legacy
 * record with no region still falls back to the CLI region. With no targeted
 * region (an env-agnostic stack, region inferred), the only record is taken
 * whatever its region (go-to-k/cdkd#2100's hold), and several decide nothing.
 *
 * `undefined` when no record is taken; the loop skips a targeted stack and
 * refuses an untargeted one. The cross-prefix pre-start (go-to-k/cdkd#4705)
 * and the loop share it, so a scan never runs for a region the run will not
 * destroy.
 */
export function plannedDestroyRegion(
  refs: ReadonlyArray<{ region?: string | undefined }>,
  targetedRegion: string | undefined,
  cliRegion: string
): string | undefined {
  if (targetedRegion !== undefined) {
    if (refs.some((r) => r.region === targetedRegion)) return targetedRegion;
    return refs.length === 1 && !refs[0]?.region ? cliRegion : undefined;
  }
  return refs.length === 1 ? refs[0]?.region || cliRegion : undefined;
}

/**
 * The region a destroy target is pinned to: its synthesized `env.region`, else
 * a region the user NAMED. An inferred region (profile, `AWS_DEFAULT_REGION`)
 * targets nothing, so it yields to the stack's records (go-to-k/cdkd#2100).
 */
export function targetedDestroyRegion(
  synthRegion: string | undefined,
  namedRegion: string | undefined
): string | undefined {
  return synthRegion || namedRegion || undefined;
}

/**
 * The region the user NAMED (`--region` or `AWS_REGION`), read off the
 * resolution: `exportInferredRegionForSdk` has since copied an inferred one
 * into `AWS_REGION`, so the environment can no longer tell them apart.
 */
export function namedDestroyRegion(effective: EffectiveRegion): string | undefined {
  return effective.source === 'flag' || effective.source === 'env' ? effective.region : undefined;
}

/**
 * The warning for a targeted stack whose name has state only in OTHER regions
 * (go-to-k/cdkd#7430): those are other deployments', skipped untouched. The
 * remedy names the record to destroy, its region left as a hole to fill.
 */
export function otherRegionSkipWarning(input: {
  target: string;
  stackName: string;
  targeted: string;
  pinned: boolean;
  regions: readonly string[];
  accountArgs: readonly CommandArg[];
  accountClause: string;
}): string {
  const elsewhere = input.regions.map((r) => plainOrDescribed(r, 'region')).join(', ');
  const basis = input.pinned ? "the app's env.region" : 'the region you named';
  const remedy = pasteableCommand('cdkd state destroy', [
    { value: input.stackName, hole: 'stack', opts: { plainIdent: true } },
    { flag: '--stack-region', hole: 'region' },
    ...input.accountArgs,
  ]);
  return (
    safeMsg`No state found for stack ${input.target} in ${input.targeted} (${basis}), skipping. Its name has state in ${elsewhere}, another deployment this run does not target, and nothing there was touched. To destroy that one, run destroy with its region (an app pinned to it, or --region for an env-agnostic stack), or destroy its record by region.` +
    withheldTargetClause(remedy, 'stack', 'cdkd state destroy', "This stack's name") +
    (input.accountClause.trimEnd() === '' ? '' : ` ${input.accountClause.trimEnd()}`) +
    `\nDestroy it by region with: ${remedy.command}`
  );
}

export async function purgeEventsAfterDestroy(
  reader: Pick<DeploymentEventsReader, 'pruneRuns'>,
  stackName: string,
  region: string,
  opts: { purgeEvents: boolean | undefined; runResult: DeploymentRunResult; interrupted: boolean },
  logger: { info: (message: string) => void; warn: (message: string) => void }
): Promise<DeploymentEventsPruneResult | null> {
  if (opts.purgeEvents !== true || opts.runResult !== 'SUCCEEDED' || opts.interrupted) {
    return null;
  }
  try {
    const purge = await reader.pruneRuns(stackName, region, { all: true });
    // `indexDeleted` is true only when an index EXISTED in the prune's listing
    // (issue #2624) — not merely because the idempotent `DeleteObjects`
    // succeeded — so a prefix with no history prints nothing here. In a live
    // destroy that is rare: `eventRecorder.finalize()` runs first and writes
    // this run's record plus `index.json`, so the prefix is empty only when
    // those writes did not land.
    //
    // The prefix sweep counts what it deleted (issue #2624), and that count
    // is the same evidence `cdkd events prune --all` reports on: a prefix with
    // nothing current but earlier versions left by an earlier delete still
    // gets a line, scoped to those versions, and an empty one gets none.
    if (purge.deletedRunIds.length > 0 || purge.indexDeleted) {
      logger.info(
        `  Purged deployment-event history for ${displaySafe(stackName)} (${displaySafe(region)}) ` +
          `and every earlier version under its deployments/ prefix, unless a warning above says otherwise.`
      );
    } else if ((purge.earlierVersions?.deletedBodies ?? 0) > 0) {
      logger.info(
        safeMsg`  Purged earlier deployment-event versions left under the deployments/ prefix of ${displaySafe(stackName)} (${displaySafe(region)}), unless a warning above says otherwise.`
      );
    }
    return purge;
  } catch (purgeError) {
    logger.warn(
      `  Failed to purge deployment-event history for ${displaySafe(stackName)}: ` +
        `${displaySafe(describeAwsFailure(purgeError).detail)}`
    );
    return null;
  }
}

/**
 * go-to-k/cdkd#6115: the line under a termination-protection refusal of a
 * stack the run ADDED, when `--remove-protection` was passed: the flag reaches
 * only the stacks the user named.
 */
export function protectionNotNamed(dependsOn: AppStack): string {
  return safeMsg`    --remove-protection applies only to the stacks you name; this stack was added because it depends on ${describeStack(dependsOn)}. Name it to remove its protection too.`;
}

/**
 * The refusal for a stack whose name has state in several regions, none of
 * them chosen. Regions come from S3 KEY segments and sit beside a labelled
 * line, so each is named only when it is a plain identifier (go-to-k/cdkd#3759).
 * Both the name AND the `<region>` hole are quoted on the trailing labelled
 * line: bare, `<region>` reads stdin from a file `region` and truncates the
 * next word (go-to-k/cdkd#3436). A withheld name is explained in the prose
 * before it (go-to-k/cdkd#3759).
 */
export function multiRegionRefusal(input: {
  stackName: string;
  regions: ReadonlyArray<string | undefined>;
  accountArgs: readonly CommandArg[];
  accountClause: string;
}): string {
  const regions = input.regions
    .map((r) => (r === undefined ? '(legacy)' : plainOrDescribed(r, 'region')))
    .join(', ');
  const orphanOneClause = input.accountClause.trimEnd();
  const orphanOne = pasteableCommand('cdkd state orphan', [
    { value: input.stackName, hole: 'stack', opts: { plainIdent: true } },
    { flag: '--stack-region', hole: 'region' },
    ...input.accountArgs,
  ]);
  return (
    `Stack ${quotedOrDescribed(input.stackName, 'stack name')} has state in multiple regions: ${regions}. ` +
    `Remove cdkd's record for ONE region with the command below (fill in the ` +
    `region), or run destroy from a CDK app whose env.region matches one of them.` +
    withheldTargetClause(orphanOne, 'stack', 'cdkd state orphan', "This stack's name") +
    (orphanOneClause === '' ? '' : ` ${orphanOneClause}`) +
    `\nRemove one record with: ${orphanOne.command}`
  );
}
