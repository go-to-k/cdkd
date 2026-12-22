import type { CloudFormationTemplate } from '../types/resource.js';

export interface CrossStackScanStack {
  stackName: string;
  template: CloudFormationTemplate;
}

/**
 * ImportValue is a strong reference (a deploy dependency); GetStackOutput is weak and must not
 * pull its producer into a deploy.
 */
export type CrossStackRefKind = 'ImportValue' | 'GetStackOutput';

export interface InferCrossStackStackDepsOptions {
  kinds?: readonly CrossStackRefKind[];
  onRoleArnReference?: (consumerStackName: string, args: Record<string, unknown>) => void;
}

export function inferCrossStackStackDeps(
  stacks: readonly CrossStackScanStack[],
  opts?: InferCrossStackStackDepsOptions
): Map<string, Set<string>> {
  // Stacks can share a name (one Stage per region): union their producers.
  const result = new Map<string, Set<string>>();
  for (const [consumer, producers] of inferCrossStackDepsByStack(stacks, opts)) {
    const names = result.get(consumer.stackName) ?? new Set<string>();
    for (const producer of producers) {
      if (producer.stackName !== consumer.stackName) names.add(producer.stackName);
    }
    result.set(consumer.stackName, names);
  }
  return result;
}

/**
 * Regions are synthesized ones (undefined if env-agnostic). Exports: same region wins, else all
 * exporters, since an extra edge is safe.
 */
export function inferCrossStackDepsByStack<
  T extends CrossStackScanStack & { region?: string | undefined; stagePath?: string | undefined },
>(stacks: readonly T[], opts?: InferCrossStackStackDepsOptions): Map<T, Set<T>> {
  const kinds = opts?.kinds ?? (['ImportValue', 'GetStackOutput'] as const);
  const wantImportValue = kinds.includes('ImportValue');
  const wantGetStackOutput = kinds.includes('GetStackOutput');
  const exporters = new Map<string, T[]>();
  for (const stack of stacks) {
    const outputs = stack.template.Outputs;
    if (!outputs) continue;
    for (const output of Object.values(outputs)) {
      const name = output?.Export?.Name;
      if (typeof name === 'string' && name !== '') {
        const list = exporters.get(name) ?? [];
        if (!list.includes(stack)) list.push(stack);
        exporters.set(name, list);
      }
    }
  }
  const preferRegion = (candidates: T[], region: string | undefined): T[] => {
    const same = candidates.filter((c) => c.region === region);
    return same.length > 0 ? same : candidates;
  };

  const result = new Map<T, Set<T>>();
  for (const stack of stacks) {
    const producers = new Set<T>();

    collectTemplateCrossStackRefs(stack.template, (kind, value, unconditional) => {
      let found: T[] = [];
      if (kind === 'ImportValue') {
        if (!wantImportValue) return;
        if (typeof value === 'string') {
          const owners = (exporters.get(value) ?? []).filter((s) => s !== stack);
          found = preferRegion(owners, stack.region);
        }
      } else {
        if (
          opts?.onRoleArnReference &&
          unconditional &&
          value &&
          typeof value === 'object' &&
          !Array.isArray(value) &&
          Object.hasOwn(value, 'RoleArn')
        ) {
          opts.onRoleArnReference(stack.stackName, value as Record<string, unknown>);
        }
        if (!wantGetStackOutput) return;
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          const args = value as Record<string, unknown>;
          const sn = args['StackName'];
          if (typeof sn === 'string') {
            let named = stacks.filter((s) => s.stackName === sn && s !== stack);
            const region = args['Region'];
            if (typeof region === 'string') {
              named = named.filter((s) => s.region === region || s.region === undefined);
            } else {
              named = preferRegion(named, stack.region);
            }
            const sameStage = named.filter((s) => s.stagePath === stack.stagePath);
            found = sameStage.length > 0 ? sameStage : named;
          }
        }
      }
      for (const producer of found) producers.add(producer);
    });

    result.set(stack, producers);
  }

  return result;
}

type OnCrossStackRef = (
  kind: 'ImportValue' | 'GetStackOutput',
  value: unknown,
  unconditional: boolean
) => void;

function collectTemplateCrossStackRefs(template: unknown, onRef: OnCrossStackRef): void {
  if (!template || typeof template !== 'object' || Array.isArray(template)) {
    collectCrossStackRefs(template, onRef, false);
    return;
  }
  for (const [section, body] of Object.entries(template as Record<string, unknown>)) {
    if (section !== 'Resources' || !body || typeof body !== 'object' || Array.isArray(body)) {
      collectCrossStackRefs(body, onRef, false);
      continue;
    }
    for (const resource of Object.values(body as Record<string, unknown>)) {
      if (!resource || typeof resource !== 'object' || Array.isArray(resource)) {
        collectCrossStackRefs(resource, onRef, false);
        continue;
      }
      const record = resource as Record<string, unknown>;
      const always = !Object.hasOwn(record, 'Condition');
      for (const [key, value] of Object.entries(record)) {
        collectCrossStackRefs(value, onRef, always && key === 'Properties');
      }
    }
  }
}

function collectCrossStackRefs(
  node: unknown,
  onRef: OnCrossStackRef,
  unconditional: boolean
): void {
  if (!node || typeof node !== 'object') return;

  if (Array.isArray(node)) {
    for (const item of node) {
      collectCrossStackRefs(item, onRef, unconditional);
    }
    return;
  }

  const obj = node as Record<string, unknown>;

  if ('Fn::ImportValue' in obj) {
    onRef('ImportValue', obj['Fn::ImportValue'], unconditional);
  }
  if ('Fn::GetStackOutput' in obj) {
    onRef('GetStackOutput', obj['Fn::GetStackOutput'], unconditional);
  }

  const below = unconditional && !('Fn::If' in obj);
  for (const value of Object.values(obj)) {
    collectCrossStackRefs(value, onRef, below);
  }
}
