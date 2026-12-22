import { CdkdError } from '../../../utils/error-handler.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../../../utils/pasteable-command.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import {
  refuseMalformedOrphanRecords,
  refuseMalformedOrphans,
} from '../../../state/malformed-resources-bag.js';
import { applyLogicalIdRenames, type LogicalIdRename } from '../../../state/logical-id-rename.js';
import {
  changedReferenceInDiff,
  changedReferencePath,
  changedReferenceReason,
  propertiesChangedReason,
  proposeRenames,
  referencedLogicalIds,
  type AmbiguousGroup,
  type ProposedRename,
  type RefactorCreateSide,
  type RefactorDeleteSide,
  type RefusedOverride,
} from '../../../analyzer/refactor-pairing.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange, StackState } from '../../../types/state.js';

export { referencedLogicalIds };

export type RefactorDiffFn = (state: StackState) => Promise<{
  changes: Map<string, ResourceChange>;
  blocking: string[];
}>;

export interface DifferingRename {
  rename: ProposedRename;
  paths: string[];
}

export interface SkippedRename {
  rename: ProposedRename;
  reason: string;
}

export interface StackRefactorPlan {
  stackName: string;
  region: string;
  etag: string;
  renames: ProposedRename[];
  differing: DifferingRename[];
  skipped: SkippedRename[];
  ambiguous: AmbiguousGroup[];
  refusedOverrides: RefusedOverride[];
  stillChanging: string[];
  template: CloudFormationTemplate;
  /** Differing look-alikes stay move candidates: their match may be in another stack. */
  unpaired: { creates: RefactorCreateSide[]; deletes: RefactorDeleteSide[] };
  movesOut: ProposedMove[];
  movesIn: ProposedMove[];
  /** The record the plan read, for move confirmation; never save it. */
  state: StackState;
  diff: RefactorDiffFn;
}

export interface ProposedMove {
  fromStack: string;
  fromRegion: string;
  from: string;
  toStack: string;
  toRegion: string;
  to: string;
  resourceType: string;
  source: 'detected' | 'override';
}

function changedPaths(change: ResourceChange | undefined): string[] {
  if (change === undefined) return ['(not in the diff)'];
  const paths = (change.propertyChanges ?? []).map((p) => p.path);
  for (const a of change.attributeChanges ?? []) paths.push(a.attribute);
  return paths.length > 0 ? paths : [`(${change.changeType})`];
}

export async function planStackRefactor(input: {
  stackName: string;
  region: string;
  state: StackState;
  etag: string;
  template: CloudFormationTemplate;
  overrides: ReadonlyArray<{ from: string; to: string }>;
  diff: RefactorDiffFn;
  recovery?: LockRecoveryContext;
}): Promise<StackRefactorPlan> {
  const { stackName, region, state, etag, template, overrides, diff, recovery } = input;
  refuseMalformedOrphans(state, stackName, region, recovery);
  refuseMalformedOrphanRecords(state, stackName, region, recovery);

  const base = await diff(state);
  if (base.blocking.length > 0) {
    throw new CdkdError(
      safeMsg`cdkd refactor refused stack ${stackName} (${region}): ` +
        `'cdkd diff' reports a condition 'cdkd deploy' refuses to start on. ` +
        `Resolve what ${proseQuoted(pasteableCommand('cdkd diff', [{ value: stackName, hole: 'stack', opts: { patternMatched: true } }]).command)} reports, then re-run ${cdkdRemedy('cdkd refactor')}.`,
      'REFACTOR_REFUSED'
    );
  }

  const orphanIds = new Set(
    (Array.isArray(state.orphans) ? state.orphans : [])
      .map((o) => (o !== null && typeof o === 'object' ? o.logicalId : undefined))
      .filter((id): id is string => typeof id === 'string')
  );
  const creates: RefactorCreateSide[] = [];
  const deletes: RefactorDeleteSide[] = [];
  for (const change of base.changes.values()) {
    if (change.changeType === 'CREATE' && !orphanIds.has(change.logicalId)) {
      creates.push({
        logicalId: change.logicalId,
        resourceType: change.resourceType,
        properties: change.desiredProperties ?? {},
      });
    } else if (change.changeType === 'DELETE') {
      const record = state.resources[change.logicalId];
      deletes.push({
        logicalId: change.logicalId,
        resourceType: change.resourceType,
        properties:
          record !== undefined &&
          record.properties !== null &&
          typeof record.properties === 'object'
            ? record.properties
            : {},
      });
    }
  }

  const proposal = proposeRenames(creates, deletes, overrides);
  const refusedOverrides = [...proposal.refusedOverrides];
  const differing: DifferingRename[] = [];
  const skipped: SkippedRename[] = [];
  const candidates = proposal.renames.filter((r) => {
    if (!orphanIds.has(r.from)) return true;
    const reason = `a rollback-orphan record also names ${r.from}; run ${proseQuoted(cdkdRemedy('cdkd deploy'))} first to settle it`;
    if (r.source === 'override') refusedOverrides.push({ from: r.from, to: r.to, reason });
    else skipped.push({ rename: r, reason });
    return false;
  });

  // `checkReferences` only after all pairs are settled: a look-alike not yet split still reads as
  // a CREATE.
  const confirm = async (
    proposed: readonly ProposedRename[],
    checkReferences = false
  ): Promise<{ kept: ProposedRename[]; changes: Map<string, ResourceChange> | undefined }> => {
    let kept = [...proposed];
    while (kept.length > 0) {
      const renamed = applyLogicalIdRenames(state, toLogicalIdRenames(kept), template);
      const { changes } = await diff(renamed);
      const refOf = new Map<ProposedRename, string>();
      const failed = kept.filter((r) => {
        if (changes.get(r.to)?.changeType !== 'NO_CHANGE') return true;
        const ref = checkReferences ? changedReferenceInDiff(template, r.to, changes) : undefined;
        if (ref !== undefined) refOf.set(r, ref);
        return ref !== undefined;
      });
      if (failed.length === 0) return { kept, changes };
      for (const rename of failed) {
        const ref = refOf.get(rename);
        const paths =
          ref === undefined ? changedPaths(changes.get(rename.to)) : [changedReferencePath(ref)];
        if (rename.source === 'override') {
          refusedOverrides.push({
            from: rename.from,
            to: rename.to,
            reason:
              ref === undefined ? propertiesChangedReason(paths) : changedReferenceReason(ref),
          });
        } else {
          differing.push({ rename, paths });
        }
      }
      kept = kept.filter((r) => !failed.includes(r));
    }
    return { kept, changes: undefined };
  };

  let { kept: renames, changes: confirmed } = await confirm(candidates);

  let ambiguous = proposal.ambiguous;
  let budget = MAX_TRIAL_DIFFS;
  for (;;) {
    const takenFrom = new Set(renames.map((r) => r.from));
    const takenTo = new Set(renames.map((r) => r.to));
    const accepted: ProposedRename[] = [];
    const remaining: AmbiguousGroup[] = [];
    for (const group of ambiguous) {
      const froms = group.from.filter((id) => !takenFrom.has(id));
      const tos = group.to.filter((id) => !takenTo.has(id));
      if (froms.length === 0 || tos.length === 0) continue;
      if (froms.length * tos.length > budget) {
        remaining.push({ resourceType: group.resourceType, from: froms, to: tos });
        continue;
      }
      const passing = new Map<string, string[]>();
      for (const to of tos) {
        const matches: string[] = [];
        for (const from of froms) {
          budget -= 1;
          const trial = applyLogicalIdRenames(
            state,
            [...toLogicalIdRenames(renames), { from, to }],
            template
          );
          const { changes } = await diff(trial);
          if (changes.get(to)?.changeType === 'NO_CHANGE') matches.push(from);
        }
        passing.set(to, matches);
      }
      const claims = new Map<string, number>();
      for (const matches of passing.values()) {
        for (const from of matches) claims.set(from, (claims.get(from) ?? 0) + 1);
      }
      const leftFrom = new Set<string>();
      const leftTo: string[] = [];
      for (const [to, matches] of passing) {
        if (matches.length === 0) continue;
        if (matches.length === 1 && claims.get(matches[0]!) === 1) {
          accepted.push({
            from: matches[0]!,
            to,
            resourceType: group.resourceType,
            source: 'detected',
          });
          continue;
        }
        leftTo.push(to);
        for (const from of matches) leftFrom.add(from);
      }
      if (leftTo.length > 0) {
        remaining.push({
          resourceType: group.resourceType,
          from: [...leftFrom].sort(),
          to: leftTo.sort(),
        });
      }
    }
    ambiguous = remaining;
    if (accepted.length === 0) break;
    ({ kept: renames, changes: confirmed } = await confirm([...renames, ...accepted]));
  }
  const settled = confirmed;
  if (settled && renames.some((r) => changedReferenceInDiff(template, r.to, settled))) {
    ({ kept: renames, changes: confirmed } = await confirm(renames, true));
  }

  const renamedTo = new Set(renames.map((r) => r.to));
  const stillChanging =
    confirmed === undefined
      ? []
      : [...confirmed.values()]
          .filter(
            (change) =>
              (change.changeType === 'UPDATE' || change.changeType === 'CREATE') &&
              !renamedTo.has(change.logicalId) &&
              [...referencedLogicalIds(template, change.logicalId)].some((id) => renamedTo.has(id))
          )
          .map((change) => change.logicalId)
          .sort();

  const takenTo = new Set([
    ...renames.map((r) => r.to),
    ...skipped.map((x) => x.rename.to),
    ...ambiguous.flatMap((g) => g.to),
    ...overrides.map((o) => o.to),
  ]);
  const takenFrom = new Set([
    ...renames.map((r) => r.from),
    ...skipped.map((x) => x.rename.from),
    ...ambiguous.flatMap((g) => g.from),
    ...overrides.map((o) => o.from),
    ...orphanIds,
  ]);

  return {
    stackName,
    region,
    etag,
    renames,
    differing,
    skipped,
    ambiguous,
    refusedOverrides,
    stillChanging,
    template,
    unpaired: {
      creates: creates.filter((c) => !takenTo.has(c.logicalId)),
      deletes: deletes.filter((d) => !takenFrom.has(d.logicalId)),
    },
    movesOut: [],
    movesIn: [],
    state,
    diff,
  };
}

const MAX_TRIAL_DIFFS = 64;

export function toLogicalIdRenames(renames: readonly ProposedRename[]): LogicalIdRename[] {
  return renames.map(({ from, to }) => ({ from, to }));
}
