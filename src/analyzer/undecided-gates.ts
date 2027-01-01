import type { CloudFormationTemplate } from '../types/resource.js';
import {
  shouldRetainResource,
  type ResourceChange,
  type ResourceState,
  type StackState,
} from '../types/state.js';
import { constructPathOf, type DestructiveChange } from './destructive-changes.js';
import { PROVIDER_REPLACEMENT_PLANNERS } from './diff-calculator/provider-replacement.js';
import { usedParts } from './diff-calculator/secret-echo.js';
import type { DiffCalculator } from './diff-calculator.js';
import type { ReplacementRulesRegistry } from './replacement-rules.js';
import type { ReplacementSiblings } from './replacement-rules/types.js';
import { securityDiffTemplates, mayBroaden, type UndecidedValue } from './security-diff.js';

/** The plan keeps each resource behind a `Condition` the diff cannot decide. This is the other way. */
export interface UndecidedGates {
  /** Each recorded one the plan keeps, as the deletion the other verdict makes. */
  readonly deletes: readonly ResourceChange[];
  /** The logical ids the deploy may leave without a resource. */
  readonly gated: ReadonlySet<string>;
}

export const NO_UNDECIDED_GATES: UndecidedGates = { deletes: [], gated: new Set() };

const IGNORED_TYPE = 'AWS::CDK::Metadata';

export function undecidedGatesOf(args: {
  /** As planned: it holds each undecided resource. */
  template: CloudFormationTemplate;
  changes: ReadonlyMap<string, ResourceChange>;
  records: Readonly<Record<string, ResourceState>>;
  undecided: ReadonlySet<string> | undefined;
  /** The stack itself stands behind an undecided condition of its parent. */
  wholeStack?: boolean | undefined;
}): UndecidedGates {
  const { template, changes, records, undecided, wholeStack } = args;
  if (wholeStack !== true && (undecided === undefined || undecided.size === 0)) {
    return NO_UNDECIDED_GATES;
  }
  const deletes: ResourceChange[] = [];
  const gated = new Set<string>();
  for (const [logicalId, resource] of Object.entries(template.Resources ?? {})) {
    const condition: unknown = resource?.Condition;
    if (wholeStack !== true && !(typeof condition === 'string' && undecided!.has(condition))) {
      continue;
    }
    if (resource.Type === IGNORED_TYPE) continue;
    gated.add(logicalId);
    const record = Object.hasOwn(records, logicalId) ? records[logicalId] : undefined;
    if (record === undefined || changes.get(logicalId)?.changeType === 'DELETE') continue;
    deletes.push({
      logicalId,
      changeType: 'DELETE',
      resourceType: record.resourceType,
      currentProperties: record.properties ?? {},
    });
  }
  return { deletes, gated };
}

/**
 * Counts a property as replacing where only its value, which this diff does not know, can tell: a
 * rule or a provider that judges the value takes an unresolved one for an in-place update.
 */
export function calculatorOverUndecided(
  calculator: DiffCalculator,
  reads: (value: unknown) => boolean,
  /** Also true for a value the run moves: a provider cannot judge one before it exists. */
  readsMoved: (value: unknown) => boolean
): DiffCalculator {
  const rules = calculator.replacementRules;
  const judge: ReplacementRulesRegistry['requiresReplacement'] = (type, path, was, will, others) =>
    rules.requiresReplacement(type, path, was, will, others) ||
    (reads(will) && rules.mayReplace(type, path, was)) ||
    judgesUnknown(rules, type, path, was, will, others, reads, readsMoved);
  const replacementRules: unknown = Object.create(rules, {
    requiresReplacement: { value: judge },
  });
  return Object.create(calculator, {
    replacementRules: { value: replacementRules },
  }) as DiffCalculator;
}

/** Whether the verdict on a property takes in some other value that only the deploy knows. */
function judgesUnknown(
  rules: ReplacementRulesRegistry,
  resourceType: string,
  path: string,
  was: unknown,
  will: unknown,
  siblings: ReplacementSiblings | undefined,
  reads: (value: unknown) => boolean,
  readsMoved: (value: unknown) => boolean
): boolean {
  if (siblings === undefined) return false;
  const planner = PROVIDER_REPLACEMENT_PLANNERS.get(resourceType);
  if (planner?.properties.includes(path) === true) {
    const { oldProperties, newProperties } = siblings;
    return planner.mayReplace({
      isUnknown: (key) => readsMoved(newProperties[key]),
      mayBeAbsent: (key) => reads(newProperties[key]),
      change: (key) => [oldProperties[key], newProperties[key]],
    });
  }
  let unknown = false;
  const newProperties = new Proxy(siblings.newProperties, {
    get: (properties, key) => {
      const value: unknown = Reflect.get(properties, key);
      unknown ||= readsMoved(value);
      return value;
    },
  });
  rules.conditionalReplacementVerdict(resourceType, path, was, will, {
    ...siblings,
    newProperties,
  });
  return unknown;
}

/** A value behind an unread parameter or an undecided condition may turn out as it is in AWS. */
export function markUndecidedReplacements(
  changes: ReadonlyMap<string, ResourceChange>,
  template: CloudFormationTemplate,
  rules: ReplacementRulesRegistry,
  reads: (value: unknown) => boolean,
  readsMoved: (value: unknown) => boolean,
  forced: ReadonlySet<string> | undefined
): void {
  for (const [logicalId, change] of changes) {
    if (change.changeType !== 'UPDATE' || forced?.has(logicalId) === true) continue;
    const newProperties = template.Resources[logicalId]?.Properties ?? {};
    const siblings = { oldProperties: change.currentProperties ?? {}, newProperties };
    for (const row of change.propertyChanges ?? []) {
      if (!row.requiresReplacement) continue;
      const { path, oldValue, newValue } = row;
      if (
        reads(newProperties[path]) ||
        judgesUnknown(
          rules,
          change.resourceType,
          path,
          oldValue,
          newValue,
          siblings,
          reads,
          readsMoved
        )
      ) {
        row.provisionalReplacement = true;
      }
    }
  }
}

/** The planner cannot compare a value that another resource of the deploy has yet to give. */
export function markMovedProviderReplacements(
  changes: ReadonlyMap<string, ResourceChange>,
  template: CloudFormationTemplate,
  /** Whether the deploy of `changes` moves what a template value reads. */
  readsMoved: (value: unknown) => boolean
): void {
  for (const [logicalId, change] of changes) {
    const planner = PROVIDER_REPLACEMENT_PLANNERS.get(change.resourceType);
    if (planner === undefined || change.changeType !== 'UPDATE') continue;
    const desired = template.Resources[logicalId]?.Properties ?? {};
    const rows = new Map((change.propertyChanges ?? []).map((row) => [row.path, row]));
    const isUnknown = (key: string): boolean =>
      rows.has(key) && readsMoved(usedParts(desired[key]));
    const may = planner.mayReplace({
      isUnknown,
      mayBeAbsent: () => false,
      change: (key) => {
        const row = rows.get(key);
        // An `Fn::If` arm the deploy does not take marks the row too.
        const marked = row?.replacementPropagated === true || row?.inPlacePropagated === true;
        return row === undefined || marked ? undefined : [row.oldValue, row.newValue];
      },
    });
    if (!may) continue;
    for (const path of planner.properties) {
      const row = rows.get(path);
      if (row === undefined || row.requiresReplacement || !isUnknown(path)) continue;
      row.requiresReplacement = true;
      row.provisionalReplacement = true;
    }
  }
}

/** `found` with each deletion an undecided condition may cause; a certain loss keeps its row. */
export function withUndecidedDeletes(
  stackName: string,
  found: readonly DestructiveChange[],
  deletes: readonly ResourceChange[],
  records: Readonly<Record<string, ResourceState>>,
  template?: CloudFormationTemplate
): DestructiveChange[] {
  if (deletes.length === 0) return [...found];
  const certain = new Set(
    found.filter(({ impact }) => impact.startsWith('WILL_')).map(({ logicalId }) => logicalId)
  );
  const rows = deletes
    .filter(({ logicalId }) => !certain.has(logicalId))
    .map(({ logicalId, resourceType }): DestructiveChange => {
      const record = records[logicalId];
      const recorded = typeof record?.constructPath === 'string' ? record.constructPath : undefined;
      const constructPath = constructPathOf(template, logicalId) ?? recorded;
      return {
        stackName,
        logicalId,
        resourceType,
        ...(constructPath !== undefined && { constructPath }),
        impact: shouldRetainResource(record?.deletionPolicy) ? 'MAY_ORPHAN' : 'MAY_DESTROY',
      };
    });
  const replaced = new Set(rows.map(({ logicalId }) => logicalId));
  return [...found.filter((row) => row.oldCopy === true || !replaced.has(row.logicalId)), ...rows];
}

export function dependsOnUndecidedCondition(change: DestructiveChange): boolean {
  return change.impact === 'MAY_DESTROY' || change.impact === 'MAY_ORPHAN';
}

/**
 * The gated resources whose absence may broaden permissions, judged beside the rest of the plan: a
 * removed Deny no longer cancels against one that only a gated resource states.
 */
export function broadeningByAbsence(
  plan: readonly ResourceChange[],
  deletes: readonly ResourceChange[],
  gated: ReadonlySet<string>,
  records: Readonly<Record<string, ResourceState>>,
  undecidedValue?: UndecidedValue
): ResourceChange[] {
  const leftOut = plan.filter(({ logicalId }) => gated.has(logicalId));
  if (leftOut.length === 0 && deletes.length === 0) return [];
  const broadens = (changes: readonly ResourceChange[]): boolean =>
    mayBroaden(securityDiffTemplates(changes, records), undecidedValue);
  const rest = plan.filter(
    ({ logicalId, changeType }) => changeType === 'DELETE' || !gated.has(logicalId)
  );
  if (!broadens([...rest, ...deletes])) return [];
  const absent = [
    ...deletes,
    ...leftOut
      .filter(({ changeType }) => changeType !== 'DELETE')
      .map(({ logicalId, resourceType, desiredProperties }) => ({
        logicalId,
        resourceType,
        changeType: 'DELETE' as const,
        currentProperties: desiredProperties ?? {},
      })),
  ];
  const granting = absent.filter((change) => broadens([change]));
  const named = granting.length > 0 || broadens(plan) ? granting : absent;
  return [...new Map(named.map((change) => [change.logicalId, change])).values()];
}

/** A retained nested stack keeps its resources when its row goes. */
export function mayLeaveWith(logicalId: string, gates: UndecidedGates, state: StackState): boolean {
  const record = Object.hasOwn(state.resources, logicalId) ? state.resources[logicalId] : undefined;
  return gates.gated.has(logicalId) && !shouldRetainResource(record?.deletionPolicy);
}
