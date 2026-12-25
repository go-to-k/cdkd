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
import { type MovedGrantsInput, settleMovedGrants } from '../../../analyzer/moved-grants.js';
import { diffSecurity } from '../../../analyzer/security-diff.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange, StackState } from '../../../types/state.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { getLogger } from '../../../utils/logger.js';
import type { DiffFailOn } from '../diff.js';
import type { DiffTreeNode, StackDiffResult } from './types.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

export function changeChecks(
  stackName: string,
  changes: ReadonlyMap<string, ResourceChange>,
  state: StackState,
  template: CloudFormationTemplate,
  mask: (text: string) => string,
  resolved: { resolutionFailed: boolean; exportNames: ReadonlySet<string> },
  conditions: Readonly<Record<string, boolean>> | undefined,
  replaceResources?: ReadonlySet<string>,
  undecidedValue?: (value: unknown) => boolean,
  readsSecret?: (value: unknown) => boolean,
  movedGrants?: MovedGrantsInput
): Pick<StackDiffResult, 'securityDiff' | 'constructPath' | 'checkChanges'> {
  const { resources: records } = state;
  const securityInputs = {
    stackName,
    records,
    template,
    secretMask: () => mask,
    undecidedValue,
    readsSecret,
  };
  let settled: ReturnType<typeof settleMovedGrants> | undefined;
  const permissionPlan = (): ReturnType<typeof settleMovedGrants> =>
    (settled ??=
      movedGrants === undefined
        ? Promise.resolve({ changes: [...changes.values()], unjudged: new Map() })
        : settleMovedGrants(movedGrants));
  const project = (
    allowance: ChangeAllowance,
    check: Exclude<DiffFailOn, 'never'>,
    plan: Iterable<ResourceChange>
  ) =>
    allowance.filter({
      stackName,
      check,
      recreateTargets: replaceResources,
      changes: plan,
      records,
      template,
      undecidedValue,
    });
  const shownName = (text: string): string => mask(displaySafe(mask(text)));
  return {
    constructPath: (id) => {
      const recorded = Object.hasOwn(records, id) ? records[id]?.constructPath : undefined;
      const path = constructPathOf(template, id) ?? recorded;
      return typeof path === 'string' ? shownName(shortConstructPath(path)) : undefined;
    },
    securityDiff: async (allowance) => {
      const { changes: plan, unjudged } = await permissionPlan();
      const asked = allowance ? project(allowance, 'broadening', plan).changes : plan;
      const security = await diffSecurity({
        ...securityInputs,
        changes: asked,
        ...(allowance && { fullPlan: plan }),
      });
      const isAsked = (id: string, path: string): boolean =>
        asked.some(
          (change) =>
            change.logicalId === id && change.propertyChanges?.some((pc) => pc.path === path)
        );
      const notJudged = [...unjudged].flatMap(([id, grants]) =>
        grants
          .filter((grant) => grant.mayWiden && isAsked(id, grant.path))
          .map((grant) => safeMsg`${id} (${changes.get(id)?.resourceType ?? ''}): ${grant.path}`)
      );
      return notJudged.length > 0 ? { ...security, notJudged } : security;
    },
    checkChanges: async (allowance, check, checkedChildren) => {
      allowance.recordResources(records, template);
      const { changes: remaining, allowed } = project(
        allowance,
        check,
        check === 'broadening' ? (await permissionPlan()).changes : changes.values()
      );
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

function standsForCheckedChild(
  change: ResourceChange,
  checked: ReadonlySet<string>,
  records: StackState['resources']
): boolean {
  return (
    change.changeType === 'UPDATE' &&
    change.resourceType === NESTED_STACK_TYPE &&
    Object.hasOwn(records, change.logicalId) &&
    records[change.logicalId]?.resourceType === NESTED_STACK_TYPE &&
    !change.attributeChanges?.length &&
    checked.has(change.logicalId)
  );
}

function checkedChildrenOf(node: DiffTreeNode): Set<string> {
  const prefix = `${node.stackName}~`;
  return new Set(
    node.children
      .filter((child) => child.stackName.startsWith(prefix))
      .map((child) => child.stackName.slice(prefix.length))
  );
}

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
    const result = await node.checkChanges(allowance, failOn, checkedChildrenOf(node));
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
