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

export function orderConsumersBeforeProducers(
  stackNames: string[],
  consumerToProducers: Map<string, Set<string>>
): string[] {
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
    const next = stackNames.find(
      (name) =>
        !emitted.has(name) && [...(pendingConsumers.get(name) ?? [])].every((c) => emitted.has(c))
    );
    if (!next) {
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
 * Records in other regions are other deployments': never destroy them in place of a targeted
 * region.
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

export function targetedDestroyRegion(
  synthRegion: string | undefined,
  namedRegion: string | undefined
): string | undefined {
  return synthRegion || namedRegion || undefined;
}

export function namedDestroyRegion(effective: EffectiveRegion): string | undefined {
  return effective.source === 'flag' || effective.source === 'env' ? effective.region : undefined;
}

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

export function protectionNotNamed(dependsOn: AppStack): string {
  return safeMsg`    --remove-protection applies only to the stacks you name; this stack was added because it depends on ${describeStack(dependsOn)}. Name it to remove its protection too.`;
}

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
