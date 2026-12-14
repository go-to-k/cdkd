import { isDeepStrictEqual } from 'node:util';
import { mentionsMask } from '../deployment/secret-redaction/recorded-secrecy.js';
import picomatch from 'picomatch';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../types/state.js';
import { displayIdent, displaySafe } from '../utils/display-safe.js';
import { proseQuoted, shellQuote } from '../utils/pasteable-command.js';
import { CdkdError } from '../utils/error-handler.js';
import { defineOwnKey, hasPlainPrototype, ownValue } from '../utils/own-keys.js';
import {
  constructPathOf,
  findDestructiveChanges,
  shortConstructPath,
} from './destructive-changes.js';
import { isScrutinizedProperty, SecurityChanges } from './security-changes.js';
import { securityDiffTemplates } from './security-diff.js';
import { isCertainReplacement } from './replacement-certainty.js';
import {
  PROVIDER_REPLACEMENT_PLANNERS,
  providerReplacementReason,
} from './diff-calculator/provider-replacement.js';

const checks = ['any-change', 'broadening', 'destructive'] as const;
type Check = (typeof checks)[number];
type Records = Readonly<Record<string, ResourceState>>;
type Matcher = (value: string) => boolean;

interface Rule {
  text: string;
  checks: readonly string[];
  byType: boolean;
  resource: Matcher;
  property?: Matcher;
}

/** The receipt carries identifiers only. Never retain the compared property values here. */
export interface AllowedChange {
  stackName: string;
  logicalId: string;
  resourceType: string;
  constructPath?: string;
  property?: string;
  rule: string;
}

function parseRule(text: string): Rule {
  function invalid(reason: string): never {
    throw new CdkdError(
      `Invalid --allow-change / allowChange value ${displayIdent(text)}: ${reason}. Expected [CHECKS=]RESOURCE[#PROPERTY].`,
      'INVALID_ALLOW_CHANGE'
    );
  }
  if (!text || text.trim() !== text) invalid('empty value or surrounding whitespace');
  // An equals sign inside a construct path is literal. A lowercase check
  // prefix, including a typo, is reserved by aws/aws-cdk-cli#2217.
  const prefix = /^([a-z-]+(?:\s*,\s*[a-z-]+)*)\s*=\s*/.exec(text);
  if (prefix && /\s/.test(prefix[0])) invalid('remove whitespace around checks and "="');
  const selected = prefix ? prefix[1]!.split(',') : checks;
  if (selected.some((name) => !(checks as readonly string[]).includes(name))) {
    invalid(`unknown check, choose from ${checks.join(', ')}`);
  }
  const selector = text.slice(prefix?.[0].length ?? 0);
  const hash = selector.indexOf('#');
  const resource = (hash < 0 ? selector : selector.slice(0, hash)).replace(/^\/+|\/+$/g, '');
  const property = hash < 0 ? undefined : selector.slice(hash + 1);
  if (!resource || resource.startsWith('!'))
    invalid('select a resource type or construct path without negation');
  if (property !== undefined && (property.startsWith('!') || property.split('.').includes(''))) {
    invalid('select a nonempty property path without negation');
  }
  const glob = (pattern: string): Matcher => {
    try {
      return picomatch(pattern, { dot: true, nonegate: true });
    } catch {
      return invalid('invalid glob');
    }
  };
  return {
    text,
    checks: selected,
    byType: resource.includes('::'),
    resource: glob(resource),
    ...(property !== undefined && { property: glob(property.replaceAll('.', '/')) }),
  };
}

function matches(rule: Rule, type: string, path?: string, oldType?: string): boolean {
  if (rule.byType) return rule.resource(type) && (!oldType || rule.resource(oldType));
  return (
    !!path && (rule.resource(path.replace(/^\//, '')) || rule.resource(shortConstructPath(path)))
  );
}

function plain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && hasPlainPrototype(value);
}

/**
 * A rule for a parent covers all descendants. A more specific rule can
 * remove a top-level change only if every differing leaf is accounted for.
 * Array insertions and deletions cannot be attributed to a stable index.
 */
function allowedProperty(pc: PropertyChange, rules: Rule[]): Rule | undefined {
  let first: Rule | undefined;
  function covered(path: string, before: unknown, after: unknown): boolean {
    // A visible edit can share a property with a rotation whose leaves
    // both read as ***. Require coverage of those leaves too.
    if (isDeepStrictEqual(before, after) && !mentionsMask(before)) return true;
    const rule = rules.find((r) => r.property?.(path));
    if (rule) {
      first ??= rule;
      return true;
    }
    if (plain(before) && plain(after)) {
      for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        const a = ownValue(before, key);
        const b = ownValue(after, key);
        if (
          key.includes('/')
            ? !isDeepStrictEqual(a, b) || mentionsMask(a)
            : !covered(`${path}/${key}`, a, b)
        )
          return false;
      }
      return true;
    }
    return (
      Array.isArray(before) &&
      Array.isArray(after) &&
      before.length === after.length &&
      before.every((item, i) => covered(`${path}/${i}`, item, after[i]))
    );
  }
  // Synthetic and unresolved rows may represent more than the visible leaves.
  if (pc.path.includes('/')) return undefined;
  const whole = rules.find((r) => r.property?.(pc.path));
  if (
    whole ||
    pc.newValueKnownAfterDeploy ||
    pc.maskedExpressionChanged ||
    pc.unsettled ||
    pc.inPlacePropagated ||
    pc.replacementPropagated
  )
    return whole;
  return covered(pc.path, pc.oldValue, pc.newValue) ? first : undefined;
}

interface Plan {
  stackName?: string;
  check: Check;
  changes: Iterable<ResourceChange>;
  records: Records;
  template?: CloudFormationTemplate | undefined;
  recreateTargets?: ReadonlySet<string> | undefined;
}

/** Only a copy for the check. The engine still executes the entire plan. */
function withoutProperties(
  change: ResourceChange,
  remaining: PropertyChange[],
  record?: ResourceState
): ResourceChange | undefined {
  if (!remaining.length && !change.attributeChanges?.length) return undefined;
  const copy = { ...change, propertyChanges: remaining };
  // Some SDK update handlers replace internally. Re-run their planner on
  // the remaining properties in case the allowed property caused it.
  // A certain replacement in the original plan may have superseded the
  // provider's marker. It can become relevant again after filtering.
  if (
    record &&
    PROVIDER_REPLACEMENT_PLANNERS.has(change.resourceType) &&
    !remaining.some(isCertainReplacement)
  ) {
    const desired = { ...record.properties };
    for (const pc of remaining) {
      if (pc.newValue === undefined) delete desired[pc.path];
      else defineOwnKey(desired, pc.path, pc.newValue);
    }
    const reason = providerReplacementReason(change.resourceType, record, desired);
    if (reason === undefined) delete copy.providerReplacement;
    else copy.providerReplacement = reason;
  }
  return copy;
}

function relevant(plan: Plan, original: ResourceChange, filtered?: ResourceChange): boolean {
  if (plan.check === 'any-change') return true;
  if (plan.check === 'destructive') {
    const destructive = (change: ResourceChange) =>
      findDestructiveChanges('', [change], plan.records, plan.template, plan.recreateTargets)
        .length > 0;
    return destructive(original) && (!filtered || !destructive(filtered));
  }
  // An IAM role's Description, for example, has no place in a list of
  // allowed permission changes. Compare the original plan with the one
  // lacking the allowed properties, using the classifier's own templates.
  const before = securityDiffTemplates([original], plan.records);
  const after = filtered && securityDiffTemplates([filtered], plan.records);
  if (
    before.maskedChanges.some(
      (c) =>
        isScrutinizedProperty(c.resourceType, c.path) &&
        !after?.maskedChanges.some((other) => other.path === c.path)
    )
  )
    return true;
  const base =
    after && Object.hasOwn(after.newTemplate.Resources, original.logicalId)
      ? after.newTemplate
      : before.oldTemplate;
  return new SecurityChanges(structuredClone(base), structuredClone(before.newTemplate))
    .permissionsAnyChanges;
}

/** One instance per invocation. Only the diff command collects unmatched rules. */
export class ChangeAllowance {
  private readonly rules: Rule[];
  private readonly unmatched: Set<Rule>;

  constructor(values: readonly string[]) {
    this.rules = values.map(parseRule);
    this.unmatched = new Set(this.rules);
  }

  appliesTo(check: string): boolean {
    return this.rules.some((rule) => rule.checks.includes(check));
  }

  get unmatchedRules(): string[] {
    return [...this.unmatched].map((rule) => rule.text);
  }

  recordResources(records: Records, template?: CloudFormationTemplate): void {
    const visit = (type: string, path?: string) => {
      for (const rule of this.unmatched) if (matches(rule, type, path)) this.unmatched.delete(rule);
    };
    for (const [id, resource] of Object.entries(template?.Resources ?? {})) {
      visit(resource.Type, constructPathOf(template, id));
    }
    for (const record of Object.values(records)) {
      visit(
        record.resourceType,
        typeof record.constructPath === 'string' ? record.constructPath : undefined
      );
    }
  }

  filter(plan: Plan): { changes: ResourceChange[]; allowed: AllowedChange[] } {
    const rules = this.rules.filter((rule) => rule.checks.includes(plan.check));
    const changes: ResourceChange[] = [];
    const allowed: AllowedChange[] = [];
    for (const change of plan.changes) {
      if (change.changeType === 'NO_CHANGE') continue;
      const { logicalId, resourceType } = change;
      const record = Object.hasOwn(plan.records, logicalId) ? plan.records[logicalId] : undefined;
      const oldType = record?.resourceType;
      const path =
        constructPathOf(plan.template, logicalId) ??
        (typeof record?.constructPath === 'string' ? record.constructPath : undefined);
      const nested = [resourceType, oldType].some(
        (t) => t === 'AWS::CloudFormation::Stack' || t === 'AWS::Serverless::Application'
      );
      // A deleted or replaced child has no engine to ask about its contents.
      // Its parent row must therefore survive destructive checks as well.
      const matching =
        nested && (plan.check === 'any-change' || plan.check === 'destructive')
          ? []
          : rules.filter((rule) => matches(rule, resourceType, path, oldType));
      const receipt = (rule: Rule, property?: string): AllowedChange => ({
        stackName: plan.stackName ?? '',
        logicalId,
        resourceType,
        ...(path && { constructPath: shortConstructPath(path) }),
        ...(property && { property }),
        rule: rule.text,
      });
      const whole = matching.find((rule) => !rule.property);
      if (whole) {
        if (relevant(plan, change)) allowed.push(receipt(whole));
        continue;
      }
      if (
        !matching.length ||
        change.changeType !== 'UPDATE' ||
        (oldType && oldType !== resourceType) ||
        !change.propertyChanges?.length ||
        plan.recreateTargets?.has(logicalId) ||
        change.prefixRename
      ) {
        changes.push(change);
        continue;
      }
      const removed: AllowedChange[] = [];
      const remaining = change.propertyChanges.filter((pc) => {
        const rule = allowedProperty(pc, matching);
        if (!rule) return true;
        if (plan.check !== 'broadening' || isScrutinizedProperty(resourceType, pc.path)) {
          removed.push(receipt(rule, pc.path));
        }
        return false;
      });
      const filtered =
        remaining.length === change.propertyChanges.length
          ? change
          : withoutProperties(change, remaining, record);
      if (filtered) changes.push(filtered);
      if (removed.length && relevant(plan, change, filtered)) allowed.push(...removed);
    }
    return { changes, allowed };
  }
}

export function formatAllowedChanges(allowed: readonly AllowedChange[], flag: string): string {
  return [
    `${allowed.length} change(s) allowed by --allow-change (${flag}):`,
    ...allowed.map(
      (c) =>
        `  ${displaySafe(c.constructPath ?? `${c.stackName}: ${c.resourceType} ${c.logicalId}`)}${c.property ? '#' + displaySafe(c.property) : ''} (allowed by ${proseQuoted(shellQuote(displaySafe(c.rule)))})`
    ),
  ].join('\n');
}
