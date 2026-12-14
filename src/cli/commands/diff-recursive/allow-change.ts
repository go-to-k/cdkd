import {
  exportNamesChanged,
  outputsDependOnPendingChanges,
} from '../../../deployment/export-change-guard.js';
import { type ChangeAllowance, formatAllowedChanges } from '../../../analyzer/allow-change.js';
import {
  constructPathOf,
  findDestructiveChanges,
  shortConstructPath,
} from '../../../analyzer/destructive-changes.js';
import { diffSecurity } from '../../../analyzer/security-diff.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange, StackState } from '../../../types/state.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { getLogger } from '../../../utils/logger.js';
import type { DiffFailOn } from '../diff.js';
import type { DiffTreeNode, StackDiffResult } from './types.js';

/** Keep the original changes inside the same closure for both security and allowance checks. */
export function changeChecks(
  stackName: string,
  changes: ReadonlyMap<string, ResourceChange>,
  state: StackState,
  template: CloudFormationTemplate,
  mask: (text: string) => string,
  resolved: { resolutionFailed: boolean; exportNames: ReadonlySet<string> },
  conditions: Readonly<Record<string, boolean>> | undefined,
  replaceResources?: ReadonlySet<string>
): Pick<StackDiffResult, 'securityDiff' | 'constructPath' | 'checkChanges'> {
  const { resources: records } = state;
  const securityInputs = { stackName, records, template, secretMask: () => mask };
  const shownName = (text: string): string => mask(displaySafe(mask(text)));
  return {
    constructPath: (id) => {
      const recorded = Object.hasOwn(records, id) ? records[id]?.constructPath : undefined;
      const path = constructPathOf(template, id) ?? recorded;
      return typeof path === 'string' ? shownName(shortConstructPath(path)) : undefined;
    },
    securityDiff: () => diffSecurity({ ...securityInputs, changes: changes.values() }),
    checkChanges: async (allowance, check) => {
      allowance.recordResources(records, template);
      const { changes: remaining, allowed } = allowance.filter({
        stackName,
        check,
        recreateTargets: replaceResources,
        changes: changes.values(),
        records,
        template,
      });
      // Only decisions and display labels leave this closure. In particular,
      // a nested stack can withhold the original security table by provenance:
      // never substitute a table computed here for the one on the tree.
      return {
        allowed: allowed.map((row) => ({
          logicalId: shownName(row.logicalId),
          stackName: shownName(row.stackName),
          resourceType: shownName(row.resourceType),
          rule: shownName(row.rule),
          ...(row.constructPath !== undefined && { constructPath: shownName(row.constructPath) }),
          ...(row.property !== undefined && { property: shownName(row.property) }),
        })),
        hasResourceChanges: remaining.length > 0,
        // A failed Outputs preview can omit a whole section when the raw
        // plan already contains a change. Keep that signal after filtering.
        outputsUncertain:
          check === 'any-change' &&
          allowed.length > 0 &&
          (resolved.resolutionFailed ||
            exportNamesChanged(state, resolved.exportNames) ||
            outputsDependOnPendingChanges(template, changes, state, conditions, replaceResources)),
        destructiveChanges:
          check === 'destructive'
            ? findDestructiveChanges(stackName, remaining, records, template)
            : [],
        broadening:
          check === 'broadening' && allowance.appliesTo(check)
            ? (await diffSecurity({ ...securityInputs, changes: remaining })).broadening
            : undefined,
      };
    },
  };
}

/** Visit every selected node before warning about unmatched CLI rules. */
export async function checkAllowedChanges(
  nodes: DiffTreeNode[],
  allowance: ChangeAllowance,
  failOn: Exclude<DiffFailOn, 'never'>,
  options: { allowChange?: string[]; json?: boolean }
) {
  const logger = getLogger();
  const checked = new Map<DiffTreeNode, Awaited<ReturnType<StackDiffResult['checkChanges']>>>();
  for (const node of nodes) {
    if (!node.checkChanges) {
      throw new CdkdError(
        safeMsg`Cannot check --allow-change for stack ${node.displayName}. Run without --allow-change.`,
        'ALLOW_CHANGE_FAILED'
      );
    }
    checked.set(node, await node.checkChanges(allowance, failOn));
  }
  const allowed = [...checked.values()].flatMap((result) => result.allowed);
  if (allowed.length > 0) {
    const report = formatAllowedChanges(allowed, `--fail-on=${failOn}`);
    if (options.json) logger.warn(report);
    else logger.info(report);
  }
  if (options.allowChange?.length) {
    for (const rule of allowance.unmatchedRules) {
      const hint = rule.includes('::')
        ? ''
        : " Construct paths start with the stack, as in 'MyStack/MyBucket'.";
      logger.warn(
        safeMsg`--allow-change '${rule}' does not select any resource of the selected stacks.${hint}`
      );
    }
  }
  return checked;
}
