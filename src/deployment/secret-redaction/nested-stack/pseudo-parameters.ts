import type { RecordedSecretValues } from '../pairs.js';
import { crossStackSourceKey } from '../cross-stack.js';
import { inheritedParameterReads } from './inherited-parameters.js';

export type ParameterBinding = (name: string) => { readonly value: unknown } | undefined;

/**
 * Only region-derived values (and AccountId, always fetched when needed) are bound, so every pass
 * over a child reaches the same verdict.
 */
const REREAD_PSEUDO_PARAMETERS: ReadonlySet<string> = new Set([
  'AWS::Region',
  'AWS::Partition',
  'AWS::URLSuffix',
  'AWS::AccountId',
]);

export function templateRereadsAccountId(
  template: { Resources?: unknown; Outputs?: unknown } | undefined
): boolean {
  if (template === undefined) return false;
  const resources =
    template.Resources !== null && typeof template.Resources === 'object'
      ? (template.Resources as Record<string, unknown>)
      : undefined;
  const cached = resources && accountRereadVerdicts.get(resources);
  if (cached !== undefined && cached.outputs === template.Outputs) return cached.verdict;
  const parts: unknown[] = resources ? Object.values(resources) : [];
  if (template.Outputs !== undefined) parts.push(template.Outputs);
  const verdict = parts.some(partRereadsAccountId);
  if (resources) accountRereadVerdicts.set(resources, { outputs: template.Outputs, verdict });
  return verdict;
}

const accountRereadVerdicts = new WeakMap<object, { outputs: unknown; verdict: boolean }>();

function partRereadsAccountId(part: unknown): boolean {
  let trigger = false;
  let account = false;
  const pending: unknown[] = [part];
  while (pending.length > 0 && !(trigger && account)) {
    const node = pending.pop();
    if (Array.isArray(node)) {
      pending.push(...node);
      continue;
    }
    if (node === null || typeof node !== 'object') continue;
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (REREAD_TRIGGERS.has(key)) trigger = true;
      if (key === 'Ref' && value === 'AWS::AccountId') account = true;
      if (key === 'Fn::Sub') {
        const text = Array.isArray(value) ? value[0] : value;
        if (typeof text === 'string' && text.includes('${AWS::AccountId}')) account = true;
      }
      pending.push(value);
    }
  }
  return trigger && account;
}

const inheritedPseudoParameters = new WeakMap<
  RecordedSecretValues,
  Map<string, string> | typeof POISONED_PSEUDO_PARAMETERS
>();
const POISONED_PSEUDO_PARAMETERS: unique symbol = Symbol(
  'cdkd.inherited-pseudo-parameters.poisoned'
);

export function recordInheritedPseudoParameters(
  inheritedSecrets: RecordedSecretValues,
  values: ReadonlyMap<string, unknown>
): void {
  let table = inheritedPseudoParameters.get(inheritedSecrets);
  if (table === POISONED_PSEUDO_PARAMETERS) return;
  if (table === undefined) {
    table = new Map();
    inheritedPseudoParameters.set(inheritedSecrets, table);
  }
  for (const [name, value] of values) {
    if (!REREAD_PSEUDO_PARAMETERS.has(name) || typeof value !== 'string') continue;
    const known = table.get(name);
    if (known !== undefined && known !== value) {
      inheritedPseudoParameters.set(inheritedSecrets, POISONED_PSEUDO_PARAMETERS);
      return;
    }
    table.set(name, value);
  }
}

export function pseudoBindingOf(parentSecrets: RecordedSecretValues): ParameterBinding {
  const table = inheritedPseudoParameters.get(parentSecrets);
  return (name) =>
    table instanceof Map && table.has(name) ? { value: table.get(name) } : undefined;
}

export function inheritedPseudoValue(
  parentSecrets: RecordedSecretValues,
  name: string
): string | undefined {
  const bound = pseudoBindingOf(parentSecrets)(name)?.value;
  return typeof bound === 'string' ? bound : undefined;
}

export function inheritedPseudoSpan(
  childSecrets: RecordedSecretValues,
  key: string
): string | undefined {
  const reads = inheritedParameterReads.get(childSecrets);
  if (reads === undefined || typeof reads === 'symbol') return undefined;
  for (const name of REREAD_PSEUDO_PARAMETERS) {
    if (crossStackSourceKey({ Ref: name }) === key) return inheritedPseudoValue(reads.parent, name);
  }
  return undefined;
}

export const REREAD_TRIGGERS: ReadonlySet<string> = new Set(['Fn::Select', 'Fn::Split', 'Fn::If']);
