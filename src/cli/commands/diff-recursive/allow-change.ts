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

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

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
  const project = (allowance: ChangeAllowance, check: Exclude<DiffFailOn, 'never'>) =>
    allowance.filter({
      stackName,
      check,
      recreateTargets: replaceResources,
      changes: changes.values(),
      records,
      template,
    });
  const shownName = (text: string): string => mask(displaySafe(mask(text)));
  return {
    constructPath: (id) => {
      const recorded = Object.hasOwn(records, id) ? records[id]?.constructPath : undefined;
      const path = constructPathOf(template, id) ?? recorded;
      return typeof path === 'string' ? shownName(shortConstructPath(path)) : undefined;
    },
    // Both tables pass through the node's provenance checks. References
    // in a remaining row still have to account for pre-approved updates.
    securityDiff: (allowance) =>
      allowance
        ? diffSecurity({
            ...securityInputs,
            changes: project(allowance, 'broadening').changes,
            fullPlan: [...changes.values()],
          })
        : diffSecurity({ ...securityInputs, changes: changes.values() }),
    checkChanges: (allowance, check, checkedChildren) => {
      allowance.recordResources(records, template);
      const { changes: remaining, allowed } = project(allowance, check);
      // go-to-k/cdkd#8589: as the deploy's approval does, an update of a
      // nested-stack row stands for its child's changes, which the child's
      // own node checks. Its Outputs may still read the child's.
      const counted =
        check === 'any-change' && checkedChildren?.size
          ? remaining.filter((change) => !standsForCheckedChild(change, checkedChildren, records))
          : remaining;
      return {
        allowed: allowed.map((row) => ({
          logicalId: shownName(row.logicalId),
          stackName: shownName(row.stackName),
          resourceType: shownName(row.resourceType),
          rule: shownName(row.rule),
          ...(row.constructPath !== undefined && { constructPath: shownName(row.constructPath) }),
          ...(row.property !== undefined && { property: shownName(row.property) }),
        })),
        hasResourceChanges: counted.length > 0,
        // A failed Outputs preview can omit a whole section when the raw
        // plan already contains a change. Keep that signal after filtering.
        outputsUncertain:
          check === 'any-change' &&
          (allowed.length > 0 || counted.length < remaining.length) &&
          (resolved.resolutionFailed ||
            exportNamesChanged(state, resolved.exportNames) ||
            outputsDependOnPendingChanges(template, changes, state, conditions, replaceResources)),
        destructiveChanges:
          check === 'destructive'
            ? findDestructiveChanges(stackName, remaining, records, template)
            : [],
      };
    },
  };
}

/** The deploy asks a nested child about the changes of a row like this one. */
function standsForCheckedChild(
  change: ResourceChange,
  checked: ReadonlySet<string>,
  records: StackState['resources']
): boolean {
  return (
    change.changeType === 'UPDATE' &&
    change.resourceType === NESTED_STACK_TYPE &&
    // A row whose recorded type differs replaces another resource.
    Object.hasOwn(records, change.logicalId) &&
    records[change.logicalId]?.resourceType === NESTED_STACK_TYPE &&
    !change.attributeChanges?.length &&
    checked.has(change.logicalId)
  );
}

/** The nested-stack rows whose child is a node of this diff tree. */
function checkedChildrenOf(node: DiffTreeNode): Set<string> {
  const prefix = `${node.stackName}~`;
  return new Set(
    node.children
      .filter((child) => child.stackName.startsWith(prefix))
      .map((child) => child.stackName.slice(prefix.length))
  );
}

/** Visit every selected node before warning about unmatched CLI rules. */
export function checkAllowedChanges(
  nodes: DiffTreeNode[],
  allowance: ChangeAllowance,
  failOn: Exclude<DiffFailOn, 'never'>,
  options: { allowChange?: string[]; json?: boolean }
) {
  const logger = getLogger();
  const checked = new Map<DiffTreeNode, ReturnType<StackDiffResult['checkChanges']>>();
  for (const node of nodes) {
    if (!node.checkChanges) {
      throw new CdkdError(
        safeMsg`Cannot check --allow-change for stack ${node.displayName}. Run without --allow-change.`,
        'ALLOW_CHANGE_FAILED'
      );
    }
    const result = node.checkChanges(allowance, failOn, checkedChildrenOf(node));
    checked.set(node, result);
    if (result.outputsUncertain && node.outputChanges.length === 0) {
      logger.error(
        safeMsg`Stack ${node.displayName}: Outputs or exports changed or could not be confirmed unchanged (--fail-on=any-change).`
      );
    }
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
