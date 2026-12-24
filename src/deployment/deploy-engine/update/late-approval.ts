import { type DeployEngine } from '../../deploy-engine.js';
import type { ProvisionCounts } from '../../deploy-engine.js';
import { CdkdError } from '../../../utils/error-handler.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../types/state.js';
import { approveLateReplacement } from '../../deployment-approval.js';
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
          onAsked: () => engine.generatedNameGuard?.noteApprovalPrompted(),
        });
      })();
      return lateApproval;
    },
  };
  return state;
}
