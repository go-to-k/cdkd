import type { CloudFormationTemplate, TemplateResource } from '../types/resource.js';
import { conditionsAssumedFalse } from './assumed-conditions.js';
import { displayIdent, displaySafe } from '../utils/display-safe.js';
import { IntrinsicResolutionRefusalError } from '../utils/error-handler.js';
import { defineOwnKey } from '../utils/own-keys.js';

const POLICY_ATTRIBUTES = ['DeletionPolicy', 'UpdateReplacePolicy'] as const;
type PolicyAttribute = (typeof POLICY_ATTRIBUTES)[number];

const POLICIES: ReadonlySet<unknown> = new Set([
  'Delete',
  'Retain',
  'RetainExceptOnCreate',
  'Snapshot',
]);

/** CloudFormation settles a policy before it touches a resource, so it refuses what reads one. */
function readsDeployedValue(node: unknown, template: CloudFormationTemplate): boolean {
  if (Array.isArray(node)) return node.some((n) => readsDeployedValue(n, template));
  if (node === null || typeof node !== 'object') return false;
  return Object.entries(node).some(([key, value]) => {
    if (['Fn::GetAtt', 'Fn::ImportValue', 'Fn::GetStackOutput', 'Fn::Transform'].includes(key)) {
      return true;
    }
    if (key === 'Ref') {
      return typeof value === 'string' && Object.hasOwn(template.Resources, value);
    }
    if (key === 'Fn::Sub') {
      const text: unknown = Array.isArray(value) ? value[0] : value;
      const own: unknown = Array.isArray(value) ? value[1] : undefined;
      const names = [...String(text).matchAll(/\$\{([^!}][^}]*)\}/g)].map((m) => m[1]!.trim());
      const read = names.filter((n) => !Object.hasOwn((own ?? {}) as object, n));
      if (read.some((n) => Object.hasOwn(template.Resources, n.split('.')[0]!))) return true;
    }
    return readsDeployedValue(value, template);
  });
}

/** The parameters, pseudo parameters and conditions a node reads itself. */
export function namesReadBy(node: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(node)) node.forEach((n) => namesReadBy(n, found));
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return found;
  for (const [key, value] of Object.entries(node)) {
    if ((key === 'Ref' || key === 'Condition') && typeof value === 'string') found.add(value);
    if (key === 'Fn::If' && Array.isArray(value)) found.add(String(value[0]));
    if (key === 'Fn::Sub') {
      const text = String(Array.isArray(value) ? value[0] : value);
      for (const m of text.matchAll(/\$\{([^!}][^}]*)\}/g)) found.add(m[1]!.trim());
    }
    namesReadBy(value, found);
  }
  return found;
}

/** Every parameter, pseudo parameter and condition a policy reads, those of its conditions included. */
export function policyInputs(
  policy: unknown,
  template: Pick<CloudFormationTemplate, 'Conditions'>
): Set<string> {
  const conditions = (template.Conditions ?? {}) as Record<string, unknown>;
  const found = namesReadBy(policy);
  // A Set visits what is added while it is walked.
  for (const name of found) {
    if (Object.hasOwn(conditions, name)) namesReadBy(conditions[name], found);
  }
  return found;
}

/**
 * The template with every `DeletionPolicy` / `UpdateReplacePolicy` intrinsic settled. All later
 * readers compare these with a literal, so an unsettled one would read as "delete". Returns the
 * same object when there is nothing to settle.
 */
export async function withResolvedPolicies(
  template: CloudFormationTemplate,
  resolve: (value: unknown) => Promise<unknown>,
  options: {
    conditions: Readonly<Record<string, boolean>>;
    /** Conditions cdkd could not evaluate; those recorded for `conditions` when absent. */
    assumedFalse?: ReadonlySet<string>;
    /** Called instead of throwing; returns what to record. */
    onUnsettled?: (logicalId: string, attribute: PolicyAttribute, error: Error) => unknown;
  }
): Promise<CloudFormationTemplate> {
  let resources: Record<string, TemplateResource> | undefined;
  for (const [logicalId, resource] of Object.entries(template.Resources ?? {})) {
    if (resource === null || typeof resource !== 'object') continue;
    const condition = resource.Condition;
    if (
      condition !== undefined &&
      Object.hasOwn(options.conditions, condition) &&
      options.conditions[condition] === false
    ) {
      continue;
    }
    for (const attribute of POLICY_ATTRIBUTES) {
      const declared: unknown = resource[attribute];
      if (declared === undefined || typeof declared === 'string') continue;
      let settled: unknown;
      try {
        const assumed = options.assumedFalse ?? conditionsAssumedFalse(options.conditions);
        const unknown = [...policyInputs(declared, template)].find((name) => assumed.has(name));
        if (unknown !== undefined) {
          throw new IntrinsicResolutionRefusalError(
            `The ${attribute} of ${displayIdent(logicalId)} reads condition ` +
              `${displayIdent(unknown)}, which cdkd could not evaluate, so it cannot tell whether ` +
              `to keep the resource. Fix what the condition reads, then run the command again.`
          );
        }
        settled = readsDeployedValue(declared, template) ? undefined : await resolve(declared);
        if (!POLICIES.has(settled)) {
          // cfn-verdict: policy-intrinsic-refusals
          throw new IntrinsicResolutionRefusalError(
            `The ${attribute} of ${displayIdent(logicalId)} does not resolve to Delete, Retain, ` +
              `RetainExceptOnCreate or Snapshot, so cdkd cannot tell whether to keep the resource. ` +
              `CloudFormation refuses it too: use one of those values, or a function of parameters, ` +
              `conditions and mappings that gives one.`
          );
        }
      } catch (error) {
        if (options.onUnsettled === undefined) throw error;
        settled = options.onUnsettled(
          logicalId,
          attribute,
          error instanceof Error ? error : new Error(displaySafe(String(error)))
        );
      }
      if (resources === undefined) {
        resources = {};
        for (const [id, row] of Object.entries(template.Resources))
          defineOwnKey(resources, id, row);
      }
      defineOwnKey(resources, logicalId, {
        ...resources[logicalId]!,
        [attribute]: settled,
      } as TemplateResource);
    }
  }
  return resources === undefined ? template : { ...template, Resources: resources };
}
