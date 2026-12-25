import { type DeployEngine } from '../../deploy-engine.js';
import type { ProvisionCounts } from '../../deploy-engine.js';
import { CdkdError } from '../../../utils/error-handler.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../types/state.js';
import { approveLateGrants, approveLateReplacement } from '../../deployment-approval.js';
import { grantsBeyondPlan } from '../../../analyzer/moved-grants.js';
import { findDestructiveChanges } from '../../../analyzer/destructive-changes.js';
import { markNonRetryable } from '../../retryable-errors.js';
import { markRefusedBeforeApplying } from '../../prior-attempt-scope.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { STACK_UNDER_OTHER_PREFIX } from '../../../state/cross-prefix-stack-scan.js';

export interface LateReplacementApproval {
  approve(
    rows: PropertyChange | readonly PropertyChange[],
    alsoReplaced?: () => Promise<readonly ResourceChange[]>
  ): Promise<boolean>;
  replacedAnyway: boolean;
  readonly crossPrefixRefused: boolean;
  readonly declined: Set<string>;
  /** The resources the question named. */
  readonly named: readonly string[];
  declinedWhy(): string;
  /** Going on would record the new readable value over the one AWS still holds. */
  declinedError(paths: string): CdkdError;
  differsWhy(key: string): string;
}

export function lateReplacementApproval(
  engine: DeployEngine,
  ctx: {
    stackName: string;
    change: ResourceChange;
    stateResources: Record<string, ResourceState>;
    template: CloudFormationTemplate | undefined;
    counts: ProvisionCounts | undefined;
  }
): LateReplacementApproval {
  const { stackName, change, stateResources, template, counts } = ctx;
  let lateApproval: Promise<boolean> | undefined;
  let crossPrefixRefused = false;
  let named: readonly string[] = [change.logicalId];
  const declinedWhy = (): string =>
    crossPrefixRefused
      ? 'the replacement was refused: see the state-prefix warning above'
      : `the replacement was not approved (--require-approval=${engine.options.requireApproval ?? 'never'})`;
  const state: LateReplacementApproval = {
    replacedAnyway: false,
    get crossPrefixRefused() {
      return crossPrefixRefused;
    },
    declined: new Set<string>(),
    get named() {
      return named;
    },
    declinedWhy,
    declinedError: (paths) => {
      const remedy = crossPrefixRefused
        ? safeMsg`Follow that warning, or change ${paths} back.`
        : safeMsg`Deploy again and approve the replacement, or change ${paths} back.`;
      return markRefusedBeforeApplying(
        markNonRetryable(
          new CdkdError(
            safeMsg`${change.logicalId}: the create-only ${paths} moved once resolved, and ${declinedWhy()}. ${change.logicalId} was not changed. ${remedy}`,
            'LATE_REPLACEMENT_NOT_APPROVED'
          )
        )
      );
    },
    differsWhy: (key) =>
      !state.declined.has(key)
        ? 'differs; the provider is not known to report this property exactly, so the difference may be its normalization'
        : `differs; ${declinedWhy()}`,
    approve: (rows, alsoReplaced) => {
      if (state.replacedAnyway) return Promise.resolve(true);
      const asChange: ResourceChange = {
        ...change,
        changeType: 'UPDATE',
        propertyChanges: (Array.isArray(rows) ? rows : [rows]).map(
          ({ noEchoPromoted: _promoted, ...asReplacement }: PropertyChange) => ({
            ...asReplacement,
            requiresReplacement: true,
          })
        ),
      };
      lateApproval ??= (async () => {
        const crossPrefixGate = engine.options.onDestructivePlan;
        if (crossPrefixGate !== undefined) {
          try {
            await crossPrefixGate(
              stackName,
              findDestructiveChanges(
                stackName,
                [asChange],
                stateResources,
                template,
                new Set(asChange.propertyChanges?.length ? [] : [asChange.logicalId])
              ),
              'late'
            );
          } catch (error) {
            if (!(error instanceof CdkdError) || error.code !== STACK_UNDER_OTHER_PREFIX) {
              throw error;
            }
            crossPrefixRefused = true;
            if (counts) counts.crossPrefixKept = (counts.crossPrefixKept ?? 0) + 1;
            engine.logger.warn(error.message);
            return false;
          }
        }
        return approveLateReplacement({
          options: engine.options,
          stackName,
          change: asChange,
          ...(alsoReplaced !== undefined && { alsoReplaced }),
          records: stateResources,
          template,
          onAsked: () => engine.generatedNameGuard?.noteApprovalPrompted(),
          reportAllowed: (message) => engine.logger.info(message),
          noteOpen: (ids) => {
            named = ids;
          },
        });
      })();
      return lateApproval;
    },
  };
  return state;
}

/** Asks about a replacement the plan's question did not name, and about its readers. */
export async function askUnaskedReplacement(input: {
  engine: DeployEngine;
  change: ResourceChange;
  late: LateReplacementApproval;
  readers: (rows: readonly PropertyChange[]) => Promise<readonly ResourceChange[]>;
  /** The provider replaces it only because AWS cannot make the change in place. */
  notUpdatable?: boolean;
  /** AWS holds nothing of this update yet. */
  nothingSent?: boolean;
}): Promise<void> {
  const { engine, change, late, readers, notUpdatable, nothingSent } = input;
  const { unaskedReplacements: unasked, listedReplacements, plan } = engine.replacementRun;
  const own = unasked.get(change.logicalId);
  const notReplaced = (): CdkdError => {
    const remedy = late.crossPrefixRefused
      ? 'Follow that warning, or change it back.'
      : safeMsg`Deploy again and approve the replacement, or change it back. Without a terminal, approve ${late.named.join(', ')} with "${engine.options.requireApproval ?? 'never'}=<construct path>" in allowChange.`;
    const error = markNonRetryable(
      new CdkdError(
        safeMsg`${change.logicalId}: AWS cannot make this change in place, and ${late.declinedWhy()}. ${change.logicalId} was not replaced. ${remedy}`,
        'LATE_REPLACEMENT_NOT_APPROVED'
      )
    );
    return nothingSent === true ? markRefusedBeforeApplying(error) : error;
  };
  // A replacement already declined in this deploy must not come back as the fallback.
  if (notUpdatable === true && late.declined.size > 0) throw notReplaced();
  if (notUpdatable === true ? listedReplacements.has(change.logicalId) : own === undefined) return;
  const covered = new Set([change.logicalId]);
  // A `Set` visits what is added while it is walked, so this follows readers of readers.
  for (const id of covered) {
    for (const [reader, { reads }] of unasked) if (reads.has(id)) covered.add(reader);
  }
  const rows = (change.propertyChanges ?? []).filter(
    (pc) => notUpdatable === true || pc.requiresReplacement
  );
  if (notUpdatable !== true && rows.every((pc) => own?.allowedPaths.has(pc.path))) return;
  late.replacedAnyway = false;
  let named: Map<string, ResourceChange> | undefined;
  const approved = await late.approve(rows, async () => {
    named = new Map((await readers(rows)).map((reader) => [reader.logicalId, reader]));
    for (const id of covered) {
      const reader = plan?.get(id);
      if (id !== change.logicalId && reader !== undefined) named.set(id, shownAsReplaced(reader));
    }
    return [...named.values()];
  });
  if (!approved) {
    throw notUpdatable === true
      ? notReplaced()
      : late.declinedError(rows.map((pc) => pc.path).join(', '));
  }
  unasked.delete(change.logicalId);
  if (unasked.size === 0) return;
  // An earlier question this deploy may have answered already, naming only the previewed readers.
  const shown = named?.keys() ?? (await readers(rows)).map((reader) => reader.logicalId);
  for (const id of shown) unasked.delete(id);
}

/** The destructive listing drops a `noEchoPromoted` row, so the question would not name it. */
function shownAsReplaced(reader: ResourceChange): ResourceChange {
  return {
    ...reader,
    propertyChanges: (reader.propertyChanges ?? []).map(
      ({ noEchoPromoted: _promoted, ...pc }) => pc
    ),
  };
}

/** Must run before anything of the update is sent, and after the no-change skip. */
export async function askGrantsBeyondPlan(
  engine: DeployEngine,
  ctx: {
    stackName: string;
    change: ResourceChange;
    resourceType: string;
    currentProps: Record<string, unknown>;
    resolvedProps: Record<string, unknown>;
    stateResources: Record<string, ResourceState>;
    template: CloudFormationTemplate | undefined;
  }
): Promise<void> {
  const { stackName, change, resourceType, currentProps, resolvedProps } = ctx;
  const unjudged = engine.replacementRun.unjudgedGrants.get(change.logicalId);
  if (unjudged === undefined) return;
  const paths = grantsBeyondPlan(resourceType, currentProps, resolvedProps, unjudged);
  if (paths.length === 0) return;
  const approved = await approveLateGrants({
    options: engine.options,
    stackName,
    change: {
      ...change,
      propertyChanges: paths.map((path) => ({
        path,
        oldValue: currentProps[path],
        newValue: resolvedProps[path],
        requiresReplacement: false,
        newValueKnownAfterDeploy: true,
      })),
    },
    records: ctx.stateResources,
    template: ctx.template,
    onAsked: () => engine.generatedNameGuard?.noteApprovalPrompted(),
    reportAllowed: (message) => engine.logger.info(message),
  });
  if (approved) {
    // A retried update must not ask again.
    engine.replacementRun.unjudgedGrants.delete(change.logicalId);
    return;
  }
  throw markRefusedBeforeApplying(
    markNonRetryable(
      new CdkdError(
        safeMsg`${change.logicalId}: ${paths.join(', ')} reads a value this deploy changed and grants more than the plan showed, and that was not approved (--require-approval=broadening). ${change.logicalId} was not changed. Deploy again and approve it, or change the value back. Without a terminal, approve it with "broadening=<construct path>" in allowChange.`,
        'LATE_GRANT_NOT_APPROVED'
      )
    )
  );
}
