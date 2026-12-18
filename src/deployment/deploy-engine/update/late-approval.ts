import { type DeployEngine } from '../../deploy-engine.js';
import type { ProvisionCounts } from '../../deploy-engine.js';
import { CdkdError } from '../../../utils/error-handler.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../types/state.js';
import { approveLateReplacement } from '../../deployment-approval.js';
import { findDestructiveChanges } from '../../../analyzer/destructive-changes.js';
import { STACK_UNDER_OTHER_PREFIX } from '../../../state/cross-prefix-stack-scan.js';

/** One resource's late replacement question, built by {@link lateReplacementApproval}. */
export interface LateReplacementApproval {
  /**
   * Ask (once per resource) whether to replace it for `rows` (one or all of
   * its moved paths), naming `alsoReplaced`, the readers it then replaces:
   * a thunk run only when the question is asked (never under `never`, nor for
   * a resource replaced anyway or already answered).
   */
  approve(
    rows: PropertyChange | readonly PropertyChange[],
    alsoReplaced?: () => Promise<readonly ResourceChange[]>
  ): Promise<boolean>;
  /** A resource another path replaces anyway: nothing is asked. */
  replacedAnyway: boolean;
  /** The cross-prefix check refused the replacement (`crossPrefixKept` counted). */
  readonly crossPrefixRefused: boolean;
  /** Paths whose proven `differs` was not acted on because the answer was no. */
  readonly declined: Set<string>;
  /** Why a declined replacement was kept: the warning names it. */
  declinedWhy(): string;
  /** Why a `differs` on a create-only `NoEcho` path is not acted on. */
  differsWhy(key: string): string;
}

/**
 * A replacement `provisionUpdate` decides after `--require-approval` asked
 * about the diff, which could not see it: one a readback proves (#4656), or a
 * create-only value that moved only once resolved (go-to-k/cdkd#8609). It is
 * asked about then (`approveLateReplacement`), ONCE for the resource,
 * whichever of its paths proved it: one answer replaces the resource or keeps
 * it. A kept one warns why; the rest of the deploy goes on. A resource another
 * path replaces anyway (a create-only template edit, a `--recreate-via-*`
 * target), the up-front prompt already asked about: it is replaced without a
 * second question, and nothing says it is kept. go-to-k/cdkd#4705: the
 * plan-time cross-prefix check never saw this replacement either, so it is
 * asked first (`stage` 'late'). Its refusal (another prefix records the
 * stack, or the check failed) is warned in full and keeps the resource, as a
 * "no" does, but counts as unaddressed (`crossPrefixKept`): the deploy exits
 * 2 unless --allow-unaddressed. A 403 warns and proceeds.
 */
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
    declinedWhy,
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
              findDestructiveChanges(stackName, [asChange], stateResources, template),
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
          // go-to-k/cdkd#4705: the prompt may have waited, as the up-front one.
          onAsked: () => engine.generatedNameGuard?.noteApprovalPrompted(),
        });
      })();
      return lateApproval;
    },
  };
  return state;
}
