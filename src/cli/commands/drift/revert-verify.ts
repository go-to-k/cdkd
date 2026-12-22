import { withoutEfsAddedResource } from '../../../provisioning/settle-after-own-write.js';
import { unknownListPaths, withoutUnreadWriteOnlyLeaves } from './write-only-gaps.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { type StackDriftReport, matchOutcome, type DriftOutcome } from './outcome.js';
import { displayDriftPath, reportPath } from './report.js';
import type { ResourceProvider } from '../../../types/resource.js';
import { calculateResourceDrift } from '../../../analyzer/drift-calculator.js';
import type { ScalarTypeTree } from '../../../provisioning/schema-scalar-coerce.js';
import { canonicalizeIpProtocols } from '../../../analyzer/drift-protocol-normalize.js';
import { verbatimEchoDriftKeys } from '../../../analyzer/drift-verbatim-paths.js';
import { defineOwnKey } from '../../../utils/own-keys.js';

export interface RevertedResource {
  stackName: string;
  region: string;
  logicalId: string;
  resourceType: string;
  paths: readonly string[];
  driftedBefore?: readonly string[];
  /** The sent bag holds resolved secrets: compare it, never print it. */
  differsFromSent: (live: Record<string, unknown>) => readonly string[];
  withheld?: ReadonlyArray<{ path: string; reason: string }>;
}

/**
 * Compare with the SENT bag, not state: a template-only baseline keeps AWS-authored values, so
 * state differs even after a good revert.
 */
export function sentDiffPaths(
  sent: Record<string, unknown>,
  live: Record<string, unknown>,
  paths: readonly string[],
  provider: Pick<
    ResourceProvider,
    | 'canonicalizeDriftProperties'
    | 'spellUnsetAsBaseline'
    | 'getDriftUnorderedPaths'
    | 'getDriftUnknownPaths'
  >,
  resourceType: string,
  recordedProperties: Record<string, unknown>,
  sentScalarTypes?: ScalarTypeTree,
  physicalId?: string
): string[] {
  const keys = new Set(paths.map((p) => p.split('.', 1)[0] ?? ''));
  const sentTargets: Record<string, unknown> = {};
  // Include unsent targeted keys as `undefined`: the comparator walks baseline keys and would
  // otherwise skip them.
  for (const key of keys) {
    defineOwnKey(
      sentTargets,
      key,
      Object.prototype.hasOwnProperty.call(sent, key) ? sent[key] : undefined
    );
  }
  const protocols = canonicalizeIpProtocols(sentTargets, live, resourceType);
  const perSide = provider.canonicalizeDriftProperties
    ? {
        baseline: provider.canonicalizeDriftProperties(resourceType, protocols.baseline),
        aws: provider.canonicalizeDriftProperties(resourceType, protocols.aws),
      }
    : protocols;
  const canonical = provider.spellUnsetAsBaseline
    ? {
        baseline: perSide.baseline,
        aws: provider.spellUnsetAsBaseline(resourceType, perSide.baseline, perSide.aws),
      }
    : perSide;
  const unknown = provider.getDriftUnknownPaths?.(resourceType, recordedProperties) ?? [];
  const listPaths = unknownListPaths(unknown);
  return calculateResourceDrift(
    withoutUnreadWriteOnlyLeaves(canonical.baseline, {}, listPaths),
    withoutUnreadWriteOnlyLeaves(
      withoutEfsAddedResource(resourceType, canonical.baseline, canonical.aws, physicalId),
      {},
      listPaths
    ),
    {
      ignorePaths: unknown,
      unionWalkObjects: true,
      unorderedPaths: provider.getDriftUnorderedPaths?.(resourceType) ?? [],
      unionWalkPaths: verbatimEchoDriftKeys(resourceType),
      resourceType,
      declaredProperties: recordedProperties,
      sentScalarTypes,
    }
  )
    .map((change) => change.path)
    .filter((path) => paths.some((target) => overlaps(path, target)));
}

export type RevertRedetect = (stackName: string, region: string) => Promise<StackDriftReport>;

export const REVERT_VERIFY_RETRY_DELAYS_MS: readonly number[] = [5_000, 8_000];

export interface RevertVerifyResult {
  notApplied: number;
  withheld: number;
  unverified: number;
  introduced: number;
}

function overlaps(path: string, target: string): boolean {
  return path === target || path.startsWith(`${target}.`) || target.startsWith(`${path}.`);
}

function unverifiableReason(outcome: DriftOutcome | undefined): string | undefined {
  if (outcome === undefined) return 'the re-read did not report it';
  return matchOutcome<string | undefined>(outcome, {
    drifted: () => undefined,
    clean: () => undefined,
    notCompared: (o) => `the re-read could not compare it (${o.notComparedCause})`,
    unsupported: () => 'no provider could read it back',
    skipped: () => 'the re-read skipped it',
    deleted: () => 'AWS reports it deleted',
  });
}

export async function verifyRevertedStack(
  stackName: string,
  region: string,
  reverted: readonly RevertedResource[],
  redetect: RevertRedetect,
  logger: ConsoleLogger,
  delays: readonly number[] = REVERT_VERIFY_RETRY_DELAYS_MS,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))
): Promise<RevertVerifyResult> {
  let pending = [...reverted];
  let stillDiffering = new Map<RevertedResource, string[]>();
  let unverified = 0;
  const introducedPaths = new Map<RevertedResource, string[]>();
  for (let attempt = 0; attempt <= delays.length && pending.length > 0; attempt++) {
    if (attempt > 0) await sleep(delays[attempt - 1]!);
    const level = logger.getLevel();
    if (level !== 'debug') logger.setLevel('error');
    let fresh: StackDriftReport | undefined;
    let failure: unknown;
    try {
      fresh = await redetect(stackName, region);
    } catch (err) {
      failure = err;
    } finally {
      logger.setLevel(level);
    }
    if (fresh === undefined) {
      for (const r of pending) {
        logger.warn(
          safeMsg`  ? ${stackName}/${r.logicalId} (${r.resourceType}): reverted, but cdkd could not verify it: the re-read failed (${describeAwsFailure(failure).detail}).`
        );
      }
      return { notApplied: 0, withheld: 0, unverified: unverified + pending.length, introduced: 0 };
    }
    const byId = new Map(fresh.outcomes.map((o) => [o.logicalId, o]));
    const next: RevertedResource[] = [];
    stillDiffering = new Map();
    for (const r of pending) {
      const outcome = byId.get(r.logicalId);
      const reason = unverifiableReason(outcome);
      if (reason !== undefined) {
        introducedPaths.delete(r);
        unverified++;
        logger.warn(
          safeMsg`  ? ${stackName}/${r.logicalId} (${r.resourceType}): reverted, but cdkd could not verify it: ${reason}.`
        );
        continue;
      }
      if (outcome?.kind !== 'drifted') {
        introducedPaths.delete(r);
        continue;
      }
      const before = r.driftedBefore;
      const introduced =
        before === undefined
          ? []
          : outcome.changes
              .map((c) => c.path)
              .filter((p) => !before.some((target) => overlaps(p, target)));
      if (introduced.length > 0) {
        introducedPaths.set(
          r,
          introduced.map((p) => reportPath(displayDriftPath(outcome, p)))
        );
      } else {
        introducedPaths.delete(r);
      }
      // Print only the re-detection's paths: they are redacted, while the raw bags compared here
      // are not.
      let notAsSent: readonly string[];
      try {
        notAsSent = r.differsFromSent(outcome.awsProperties);
      } catch {
        // Do not print the error text: the bags the canonicalizer read hold resolved secrets.
        introducedPaths.delete(r);
        unverified++;
        logger.warn(
          safeMsg`  ? ${stackName}/${r.logicalId} (${r.resourceType}): reverted, but cdkd could not verify it: comparing the re-read with the value sent failed.`
        );
        continue;
      }
      const differing = outcome.changes
        .map((c) => c.path)
        .filter((p) => r.paths.some((target) => overlaps(p, target)))
        .filter((p) => notAsSent.some((q) => overlaps(p, q)));
      if (differing.length === 0) {
        if (introduced.length > 0) next.push(r);
        continue;
      }
      next.push(r);
      stillDiffering.set(
        r,
        differing.map((p) => reportPath(displayDriftPath(outcome, p)))
      );
    }
    pending = next;
  }
  let withheldCount = 0;
  pending = pending.filter((r) => stillDiffering.has(r));
  for (const r of pending) {
    const differing = stillDiffering.get(r) ?? [];
    const paths = differing.join(', ');
    const withheld = (r.withheld ?? []).filter((w) => differing.some((p) => overlaps(p, w.path)));
    if (withheld.length > 0 && differing.every((p) => withheld.some((w) => overlaps(p, w.path)))) {
      logger.error(
        safeMsg`  ✗ ${stackName}/${r.logicalId} (${r.resourceType}): not reverted — cdkd withheld it: ${withheld.map((w) => w.reason).join(' ')} A re-read still differs from cdkd state at ${paths}.`
      );
      withheldCount++;
      continue;
    }
    logger.error(
      safeMsg`  ✗ ${stackName}/${r.logicalId} (${r.resourceType}): not applied by AWS — AWS accepted the update without applying the reverted value; a re-read still differs from cdkd state at ${paths}.`
    );
  }
  for (const [r, paths] of introducedPaths) {
    logger.warn(
      safeMsg`  ! ${stackName}/${r.logicalId} (${r.resourceType}): reverted, but a re-read now differs from cdkd state at ${paths.join(', ')}, which did not drift before the revert. Unless it was changed outside cdkd meanwhile, the revert sent a value there that AWS stores differently (re-running --revert sends it again); please report it.`
    );
  }
  return {
    notApplied: pending.length - withheldCount,
    withheld: withheldCount,
    unverified,
    introduced: introducedPaths.size,
  };
}
