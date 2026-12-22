import { valueMentionsDynamicReference } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { producerCoordinateKey } from '../../../state/malformed-resources-bag.js';

export interface SecretExpressionVerdict {
  kind: 'declared' | 'widened' | 'chained' | 'no';
  via: readonly string[];
}

const NO_SECRET_EXPRESSION: SecretExpressionVerdict = { kind: 'no', via: [] };

/**
 * Numbers and booleans cannot be a resolved reference; objects and arrays return false because
 * they can nest a plaintext string.
 */
export function storedValueCarriesNoPlaintext(stored: unknown): boolean {
  if (stored === null || stored === undefined) return true;
  if (typeof stored === 'string') return stored === '';
  return typeof stored !== 'object';
}

/**
 * Terminate by visited `(stack, key)` set, not a hop cap: a capped chain would falsely report
 * clean. Widen to all outputs only at the root.
 */
export function producerPublishesSecretExpression(
  templates: ReadonlyMap<string, CloudFormationTemplate>,
  exportOwners: ReadonlyMap<string, readonly string[]>,
  producerStack: string,
  key: string
): SecretExpressionVerdict {
  interface Frame {
    stack: string;
    key: string;
    via: readonly string[];
  }
  const seen = new Set<string>([producerCoordinateKey(producerStack, key)]);
  const queue: Frame[] = [{ stack: producerStack, key, via: [] }];
  let widened = false;
  while (queue.length > 0) {
    const frame = queue.shift();
    if (!frame) break;
    const template = templates.get(frame.stack);
    if (!template) continue;
    const outputs = (template.Outputs ?? {}) as Record<
      string,
      { Value?: unknown; Export?: { Name?: unknown } }
    >;
    const matched: unknown[] = [];
    for (const [name, output] of Object.entries(outputs)) {
      const exportName = output?.Export?.Name;
      if (name === frame.key || (typeof exportName === 'string' && exportName === frame.key)) {
        matched.push(output?.Value);
      }
    }
    const isRoot = frame.via.length === 0;
    let subjects: unknown[];
    if (matched.length > 0) {
      subjects = matched;
    } else if (isRoot) {
      widened = true;
      subjects = Object.values(outputs).map((o) => o?.Value);
    } else {
      continue;
    }
    for (const rawSubject of subjects) {
      const subject = selectTakenConditionalBranches(rawSubject);
      if (valueMentionsDynamicReference(subject ?? null)) {
        if (widened) return { kind: 'widened', via: frame.via };
        return isRoot ? { kind: 'declared', via: [] } : { kind: 'chained', via: frame.via };
      }
      for (const hop of collectReExportHops(subject, templates, exportOwners)) {
        const id = producerCoordinateKey(hop.stack, hop.key);
        if (seen.has(id)) continue;
        seen.add(id);
        queue.push({ stack: hop.stack, key: hop.key, via: [...frame.via, hop.stack] });
      }
    }
  }
  return NO_SECRET_EXPRESSION;
}

/**
 * Take only the FALSE `Fn::If` branch, as `resolveIf` does for unknown conditions; scanning both
 * can cause an unclearable refusal.
 */
function selectTakenConditionalBranches(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(selectTakenConditionalBranches);
  if (node === null || typeof node !== 'object') return node;
  const obj = node as Record<string, unknown>;
  if ('Fn::If' in obj) {
    const args = obj['Fn::If'];
    return Array.isArray(args) && args.length === 3
      ? selectTakenConditionalBranches(args[2])
      : null;
  }
  // Null prototype: assigning an own `__proto__` key to an object literal would lose it and its
  // `{{resolve:` text.
  const out = Object.create(null) as Record<string, unknown>;
  for (const [key, child] of Object.entries(obj)) out[key] = selectTakenConditionalBranches(child);
  return out;
}

interface ReExportHop {
  stack: string;
  key: string;
}

/**
 * Expects `Fn::If` already pruned by `selectTakenConditionalBranches`; follow every owner of a
 * duplicated export name.
 */
function collectReExportHops(
  selectedValue: unknown,
  templates: ReadonlyMap<string, CloudFormationTemplate>,
  exportOwners: ReadonlyMap<string, readonly string[]>
): ReExportHop[] {
  const hops: ReExportHop[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    const imported = obj['Fn::ImportValue'];
    if (typeof imported === 'string') {
      for (const owner of exportOwners.get(imported) ?? []) {
        hops.push({ stack: owner, key: imported });
      }
    }
    const read = obj['Fn::GetStackOutput'];
    if (read !== null && typeof read === 'object' && !Array.isArray(read)) {
      const args = read as Record<string, unknown>;
      const stack = args['StackName'];
      const outputName = args['OutputName'];
      if (typeof stack === 'string' && typeof outputName === 'string' && templates.has(stack)) {
        hops.push({ stack, key: outputName });
      }
    }
    for (const child of Object.values(obj)) walk(child);
  };
  walk(selectedValue);
  return hops;
}

export function buildExportOwnerIndex(
  templates: ReadonlyMap<string, CloudFormationTemplate>
): ReadonlyMap<string, readonly string[]> {
  const owners = new Map<string, string[]>();
  for (const [stackName, template] of templates) {
    const outputs = (template.Outputs ?? {}) as Record<string, { Export?: { Name?: unknown } }>;
    for (const output of Object.values(outputs)) {
      const name = output?.Export?.Name;
      if (typeof name !== 'string' || name === '') continue;
      const existing = owners.get(name);
      if (existing) {
        if (!existing.includes(stackName)) existing.push(stackName);
      } else {
        owners.set(name, [stackName]);
      }
    }
  }
  return owners;
}
