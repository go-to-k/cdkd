import { withoutEfsAddedResource } from '../../../provisioning/settle-after-own-write.js';
import { unknownListPaths, withoutUnreadWriteOnlyLeaves } from './write-only-gaps.js';
import { resentRemovalLeftReason } from './revert-resend-removal.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { type StackDriftReport, matchOutcome, type DriftOutcome } from './outcome.js';
import { displayDriftPath, reportPath } from './report.js';
import type { ResourceProvider } from '../../../types/resource.js';
import { calculateResourceDrift } from '../../../analyzer/drift-calculator.js';
import type { ScalarTypeTree } from '../../../provisioning/schema-scalar-coerce.js';
import { canonicalizeIpProtocols } from '../../../analyzer/drift-protocol-normalize.js';
import { emptyListsAsRead } from '../../../provisioning/refused-empty-lists.js';
import { verbatimEchoDriftKeys } from '../../../analyzer/drift-verbatim-paths.js';
import { defineOwnKey } from '../../../utils/own-keys.js';
import { inSentOrder } from '../../../deployment/aws-own-order.js';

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
  /** What AWS held before the revert, for the keys whose baseline can take AWS's order. */
  before?: Readonly<Record<string, unknown>>;
  /** Keys this revert removed again instead of sending the baseline's value. */
  resentRemovals?: readonly string[];
  /** This revert can move `key` of another resource of the stack too. */
  moves?: { logicalId: string; key: string };
  /** The reverts of `logicalIds` can move this one's `key`. */
  movedBy?: { logicalIds: readonly string[]; key: string };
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
  physicalId?: string,
  ownArns?: readonly string[],
  /** What AWS held before the revert, where the baseline can take AWS's order after it. */
  before?: Record<string, unknown>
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
  const protocols = canonicalizeIpProtocols(
    emptyListsAsRead(resourceType, sentTargets, live),
    live,
    resourceType
  );
  const perSide = provider.canonicalizeDriftProperties
    ? {
        baseline: provider.canonicalizeDriftProperties(resourceType, protocols.baseline),
        aws: provider.canonicalizeDriftProperties(resourceType, protocols.aws),
      }
    : protocols;
  if (before !== undefined) {
    const held = provider.canonicalizeDriftProperties?.(resourceType, before) ?? before;
    perSide.aws = inOrderOfSent(resourceType, perSide.baseline, perSide.aws, held);
  }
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
      ...(ownArns && { ownArns }),
    }
  )
    .map((change) => change.path)
    .filter((path) => paths.some((target) => overlaps(path, target)));
}

/** `live` with the lists AWS answered in an order of its own put in the order sent. */
export function inOrderOfSent(
  resourceType: string,
  sent: Readonly<Record<string, unknown>>,
  live: Readonly<Record<string, unknown>>,
  before: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const out = { ...live };
  for (const name of Object.keys(sent)) {
    // A key `before` leaves out has an earlier value nothing can be compared with.
    if (!Object.hasOwn(live, name) || !Object.hasOwn(before, name)) continue;
    const earlier = [before[name]];
    const args = { resourceType, name, sent: sent[name], shown: live[name], earlier };
    defineOwnKey(out, name, inSentOrder(args));
  }
  return out;
}

interface AsSentResource {
  resource: RevertedResource;
  live: Record<string, unknown>;
}
type AsSent = Map<RevertedResource, AsSentResource>;

const asSentResult = (asSent: AsSent): Pick<RevertVerifyResult, 'asSent'> =>
  asSent.size === 0 ? {} : { asSent: [...asSent.values()] };

export type RevertRedetect = (stackName: string, region: string) => Promise<StackDriftReport>;

export const REVERT_VERIFY_RETRY_DELAYS_MS: readonly number[] = [5_000, 8_000];

export interface RevertVerifyResult {
  notApplied: number;
  withheld: number;
  unverified: number;
  introduced: number;
  /** What the last read showed of the resources AWS holds as sent, while drift still differs. */
  asSent?: readonly AsSentResource[];
  /** Resources whose resent removal left another value than the baseline's. */
  removalLeft?: number;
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

function reasonsOf(withheld: ReadonlyArray<{ reason: string }>): string {
  return [...new Set(withheld.map((w) => w.reason))].join(' ');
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
  const movedOnly = (r: RevertedResource): boolean =>
    r.movedBy !== undefined && r.paths.length === 0;
  let pending = [...reverted];
  let stillDiffering = new Map<RevertedResource, string[]>();
  let uncompared = new Map<RevertedResource, string[]>();
  let unverified = 0;
  let withheldCount = 0;
  // A withheld member is known not to be reverted, so a failed re-read must not hide it.
  const reportUnverified = (r: RevertedResource, why: string): void => {
    const row = safeMsg`${stackName}/${r.logicalId} (${r.resourceType})`;
    const withheld = r.withheld ?? [];
    if (withheld.length === 0) {
      unverified++;
      logger.warn(
        movedOnly(r)
          ? safeMsg`  ? ${row}: cdkd could not check whether the revert of ${r.movedBy!.logicalIds.join(', ')} changed it: ${why}.`
          : safeMsg`  ? ${row}: reverted, but cdkd could not verify it: ${why}.`
      );
      return;
    }
    withheldCount++;
    logger.error(
      safeMsg`  ✗ ${row}: not reverted at ${withheld.map((w) => reportPath(w.path)).join(', ')} — cdkd withheld it: ${reasonsOf(withheld)} cdkd could not verify the rest: ${why}.`
    );
  };
  const asSent: AsSent = new Map();
  /** Notes the keys AWS holds as sent, whatever else of the resource differs. */
  const noteAsSent = (
    r: RevertedResource,
    live: Record<string, unknown>,
    differing: readonly string[]
  ): void => {
    const held = Object.entries(r.before ?? {}).filter(
      ([key]) => !differing.some((path) => overlaps(path, key))
    );
    if (held.length === 0) return;
    asSent.set(r, { resource: { ...r, before: Object.fromEntries(held) }, live });
  };
  const introducedPaths = new Map<RevertedResource, Array<{ path: string; moved: boolean }>>();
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
        reportUnverified(r, `the re-read failed (${describeAwsFailure(failure).detail})`);
      }
      return {
        notApplied: 0,
        withheld: withheldCount,
        unverified,
        introduced: 0,
        ...asSentResult(asSent),
      };
    }
    const byId = new Map(fresh.outcomes.map((o) => [o.logicalId, o]));
    const next: RevertedResource[] = [];
    stillDiffering = new Map();
    uncompared = new Map();
    // A resource settled by an earlier read is read again beside the ones still pending.
    for (const [r, seen] of asSent) {
      const again = byId.get(r.logicalId);
      if (again?.kind === 'clean') asSent.delete(r);
      else if (again?.kind === 'drifted') asSent.set(r, { ...seen, live: again.awsProperties });
    }
    for (const r of pending) {
      const outcome = byId.get(r.logicalId);
      const reason = unverifiableReason(outcome);
      if (reason !== undefined) {
        introducedPaths.delete(r);
        reportUnverified(r, reason);
        continue;
      }
      asSent.delete(r);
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
              .filter((p) => !before.some((target) => overlaps(p, target)))
              .filter((p) => !movedOnly(r) || overlaps(p, r.movedBy!.key));
      if (introduced.length > 0) {
        introducedPaths.set(
          r,
          introduced.map((p) => ({
            path: reportPath(displayDriftPath(outcome, p)),
            moved: r.movedBy !== undefined && overlaps(p, r.movedBy.key),
          }))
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
        introducedPaths.delete(r);
        // A resent removal is judged against the baseline alone, so its difference stands.
        const removalDiffers = outcome.changes.some((c) =>
          r.resentRemovals?.some((key) => overlaps(c.path, key))
        );
        if (!removalDiffers) {
          // Do not print the error text: the bags the canonicalizer read hold resolved secrets.
          reportUnverified(r, 'comparing the re-read with the value sent failed');
          continue;
        }
        notAsSent = [];
        const reported = [...(r.resentRemovals ?? []), ...(r.withheld ?? []).map((w) => w.path)];
        uncompared.set(
          r,
          outcome.changes
            .map((c) => c.path)
            .filter((p) => r.paths.some((target) => overlaps(p, target)))
            .filter((p) => !reported.some((q) => overlaps(p, q)))
            .map((p) => reportPath(displayDriftPath(outcome, p)))
        );
      }
      const differing = outcome.changes
        .map((c) => c.path)
        .filter((p) => r.paths.some((target) => overlaps(p, target)))
        // A withheld member can go out as the live value, which then reads back as sent. A removal
        // that landed reads back as sent too, even where the baseline holds another value.
        .filter((p) =>
          [
            ...notAsSent,
            ...(r.resentRemovals ?? []),
            ...(r.withheld ?? []).map((w) => w.path),
          ].some((q) => overlaps(p, q))
        );
      if (differing.length === 0) {
        noteAsSent(r, outcome.awsProperties, []);
        if (introduced.length > 0) next.push(r);
        continue;
      }
      next.push(r);
      if (!uncompared.has(r)) noteAsSent(r, outcome.awsProperties, differing);
      stillDiffering.set(
        r,
        differing.map((p) => reportPath(displayDriftPath(outcome, p)))
      );
    }
    pending = next;
  }
  pending = pending.filter((r) => stillDiffering.has(r));
  let notApplied = 0;
  let removalLeft = 0;
  for (const r of pending) {
    const all = stillDiffering.get(r) ?? [];
    const unread = uncompared.get(r) ?? [];
    if (unread.length > 0) {
      logger.warn(
        safeMsg`  ? ${stackName}/${r.logicalId} (${r.resourceType}): cdkd could not verify the revert of ${unread.join(', ')}: comparing the re-read with the value sent failed.`
      );
    }
    const left = (r.resentRemovals ?? []).filter(
      (key) => all.some((p) => overlaps(p, key)) && !r.withheld?.some((w) => overlaps(w.path, key))
    );
    if (left.length > 0) {
      logger.error(
        safeMsg`  ✗ ${stackName}/${r.logicalId} (${r.resourceType}): ${resentRemovalLeftReason(left)}`
      );
    }
    const differing = all.filter((p) => !left.some((key) => overlaps(p, key)));
    if (differing.length === 0) {
      removalLeft++;
      continue;
    }
    const paths = differing.join(', ');
    const withheld = (r.withheld ?? []).filter((w) => differing.some((p) => overlaps(p, w.path)));
    if (withheld.length > 0 && differing.every((p) => withheld.some((w) => overlaps(p, w.path)))) {
      logger.error(
        safeMsg`  ✗ ${stackName}/${r.logicalId} (${r.resourceType}): not reverted — cdkd withheld it: ${reasonsOf(withheld)} A re-read still differs from cdkd state at ${paths}.`
      );
      withheldCount++;
      continue;
    }
    notApplied++;
    const alsoWithheld =
      withheld.length > 0 ? ` cdkd withheld part of it: ${reasonsOf(withheld)}` : '';
    logger.error(
      safeMsg`  ✗ ${stackName}/${r.logicalId} (${r.resourceType}): not applied by AWS — AWS accepted the update without applying the reverted value; a re-read still differs from cdkd state at ${paths}.${alsoWithheld}`
    );
  }
  for (const [r, introduced] of introducedPaths) {
    const pathsOf = (moved: boolean): string[] =>
      introduced.filter((i) => i.moved === moved).map((i) => i.path);
    const movedPaths = pathsOf(true);
    if (movedPaths.length > 0) {
      logger.warn(
        safeMsg`  ! ${stackName}/${r.logicalId} (${r.resourceType}): now differs from cdkd state at ${movedPaths.join(', ')}, because AWS sets it from its members and cdkd reverted ${r.movedBy!.logicalIds.join(', ')}. Give them the same value in the template and deploy.`
      );
    }
    const paths = pathsOf(false);
    if (paths.length === 0) continue;
    logger.warn(
      safeMsg`  ! ${stackName}/${r.logicalId} (${r.resourceType}): reverted, but a re-read now differs from cdkd state at ${paths.join(', ')}, which did not drift before the revert. Unless it was changed outside cdkd meanwhile, the revert sent a value there that AWS stores differently (re-running --revert sends it again); please report it.`
    );
  }
  return {
    notApplied,
    withheld: withheldCount,
    unverified,
    introduced: introducedPaths.size,
    ...asSentResult(asSent),
    ...(removalLeft > 0 && { removalLeft }),
  };
}
