import { canonicalizeRegion } from '../utils/aws-partition.js';
import { declaresNoEcho } from '../deployment/noecho-declared.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { pseudoParameterValue } from '../deployment/intrinsic-resolver/pseudo-parameter-values.js';
import { boundParameterText } from '../utils/parameter-types.js';

export interface CrossStackScanStack {
  stackName: string;
  template: CloudFormationTemplate;
}

/**
 * ImportValue is a strong reference (a deploy dependency); GetStackOutput is weak and must not
 * pull its producer into a deploy.
 */
export type CrossStackRefKind = 'ImportValue' | 'GetStackOutput';

export interface InferCrossStackStackDepsOptions<T> {
  kinds?: readonly CrossStackRefKind[];
  onRoleArnReference?: (consumer: T, args: Record<string, unknown>) => void;
  /** What the order already holds. With it, a read that would close a cycle is left out. */
  declared?: (stack: T) => Iterable<T>;
  /** Whether the run's order follows this edge (default: every edge). */
  follows?: (from: T, to: T) => boolean;
}

/**
 * Regions are synthesized ones (undefined if env-agnostic). Exports: same region wins, else all
 * exporters, since an extra edge is safe.
 */
export function inferCrossStackDepsByStack<
  T extends CrossStackScanStack & { region?: string | undefined; stagePath?: string | undefined },
>(stacks: readonly T[], opts?: InferCrossStackStackDepsOptions<T>): Map<T, Set<T>> {
  const kinds = opts?.kinds ?? (['ImportValue', 'GetStackOutput'] as const);
  const wantImportValue = kinds.includes('ImportValue');
  const wantGetStackOutput = kinds.includes('GetStackOutput');
  const exporters = new Map<string, T[]>();
  // Per name: who exports it under a literal spelling, and who exports it from an output with no
  // Condition (a conditional output may publish nothing).
  const literalExports = new Map<string, Set<T>>();
  const alwaysExports = new Map<string, Set<T>>();
  const mark = (index: Map<string, Set<T>>, name: string, stack: T): void => {
    const set = index.get(name) ?? new Set<T>();
    set.add(stack);
    index.set(name, set);
  };
  for (const stack of stacks) {
    const outputs = stack.template.Outputs;
    if (!outputs) continue;
    for (const output of Object.values(outputs)) {
      const raw = output?.Export?.Name;
      const name = staticCrossStackName(raw, stack);
      if (name !== undefined && name !== '') {
        const list = exporters.get(name) ?? [];
        if (!list.includes(stack)) list.push(stack);
        exporters.set(name, list);
        if (typeof raw === 'string') mark(literalExports, name, stack);
        if (output?.Condition === undefined) mark(alwaysExports, name, stack);
      }
    }
  }
  const preferRegion = (candidates: T[], region: string | undefined): T[] => {
    const same = candidates.filter((c) => c.region === region);
    return same.length > 0 ? same : candidates;
  };
  const preferStage = (candidates: T[], stack: T): T[] => {
    const same = candidates.filter((c) => c.stagePath === stack.stagePath);
    return same.length > 0 ? same : candidates;
  };

  // By how sure the producer is. An earlier edge wins where two exclude each other, so one that is
  // only possible never displaces a better one.
  const certain: [T, T][] = [];
  const inBranch: [T, T][] = []; // certain, in an Fn::If branch the deploy may not take
  const beside: [T, T][] = []; // a region-agnostic stack the read fits
  const likely: [T, T][] = []; // a computed Region: its parameters' Defaults, else the reader's own
  const possible: [T, T][] = []; // every other candidate
  for (const stack of stacks) {
    collectTemplateCrossStackRefs(stack.template, (kind, value, unconditional, taken) => {
      let found: T[] = [];
      if (kind === 'ImportValue') {
        if (!wantImportValue) return;
        const literal = typeof value === 'string';
        const name = literal || unconditional ? staticCrossStackName(value, stack) : undefined;
        if (name !== undefined) {
          const literalOwners = literalExports.get(name);
          const always = alwaysExports.get(name);
          // A match through a computed name adds an edge only between a reference and an export the
          // deploy always takes (else it can close a cycle with a declared dependency), and only to
          // one producer. Literal to literal keeps the older, wider rule.
          const owners = (exporters.get(name) ?? []).filter(
            (s) =>
              s !== stack &&
              ((literal && literalOwners?.has(s) === true) ||
                (unconditional && always?.has(s) === true))
          );
          found = preferRegion(owners, stack.region);
          if (found.length > 1) {
            found = literal ? found.filter((s) => literalOwners?.has(s) === true) : [];
          }
          if (found.some((s) => s.region !== stack.region)) {
            for (const s of found) (s.region === undefined ? beside : likely).push([stack, s]);
            found = [];
          }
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
          opts.onRoleArnReference(stack, value as Record<string, unknown>);
        }
        if (!wantGetStackOutput) return;
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          const args = value as Record<string, unknown>;
          const sn = args['StackName'];
          if (typeof sn === 'string') {
            const named = stacks.filter((s) => s.stackName === sn && s !== stack);
            const ownRegion = args['Region'] === undefined || isRegionRef(args['Region']);
            // Without the parameters: a deploy can give one another value than its Default.
            const region = ownRegion
              ? stack.region
              : staticRegion(args['Region'], { ...stack, template: { Resources: {} } });
            const there = named.filter((s) => s.region === region);
            const agnostic = named.filter((s) => s.region === undefined);
            if (typeof region === 'string' && there.length > 0) {
              found = preferStage(there, stack);
            } else if (typeof region === 'string' && agnostic.length < named.length) {
              // A literal Region rules out the namesakes pinned elsewhere before the Stage counts.
              const first = preferStage(
                typeof args['Region'] === 'string' ? agnostic : named,
                stack
              );
              for (const s of agnostic) (first.includes(s) ? beside : possible).push([stack, s]);
            } else if (named.every((s) => s.region === named[0]!.region)) {
              found = preferStage(named, stack);
            } else {
              const assumed = staticRegion(args['Region'], stack);
              const fit = named.filter((s) => s.region === assumed);
              const first = preferStage(
                assumed === undefined || fit.length === 0 ? preferRegion(named, stack.region) : fit,
                stack
              );
              const list = ownRegion && first[0]!.region === undefined ? beside : likely;
              list.push(...first.map((s): [T, T] => [stack, s]));
              possible.push(
                ...named.filter((s) => !first.includes(s)).map((s): [T, T] => [stack, s])
              );
            }
          }
        }
      }
      for (const producer of found) (taken ? certain : inBranch).push([stack, producer]);
    });
  }

  const follows = opts?.follows ?? (() => true);
  const result = new Map(stacks.map((s) => [s, new Set<T>()] as const));
  const edges = new Map(
    stacks.map(
      (s) => [s, new Set([...(opts?.declared?.(s) ?? [])].filter((to) => follows(s, to)))] as const
    )
  );
  for (const [reader, producer] of [...certain, ...inBranch, ...beside, ...likely, ...possible]) {
    if (result.get(reader)!.has(producer)) continue;
    if (opts?.declared && reaches(edges, producer, reader)) continue;
    result.get(reader)!.add(producer);
    if (follows(reader, producer)) edges.get(reader)!.add(producer);
  }
  return result;
}

function staticRegion(value: unknown, scope: CrossStackNameScope): string | undefined {
  const region = staticCrossStackName(value, scope);
  return region === undefined ? undefined : canonicalizeRegion(region);
}

function isRegionRef(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>)['Ref'] === 'AWS::Region'
  );
}

/** Whether `to` is `from` or one of the stacks `from` runs after. */
function reaches<T>(edges: ReadonlyMap<T, ReadonlySet<T>>, from: T, to: T): boolean {
  const seen = new Set<T>([from]);
  for (const at of seen) {
    if (at === to) return true;
    for (const next of edges.get(at) ?? []) seen.add(next);
  }
  return false;
}

export interface CrossStackNameScope extends CrossStackScanStack {
  region?: string | undefined;
}

/** The export names the template's Fn::ImportValue reads; `unresolved` when one is not static. */
export function importedExportNames(stack: CrossStackNameScope): {
  names: Set<string>;
  unresolved: boolean;
} {
  const names = new Set<string>();
  let unresolved = false;
  collectTemplateCrossStackRefs(stack.template, (kind, value) => {
    if (kind !== 'ImportValue') return;
    const name = staticCrossStackName(value, stack);
    if (name === undefined) unresolved = true;
    else names.add(name);
  });
  return { names, unresolved };
}

/**
 * The name an Export.Name or Fn::ImportValue argument takes at deploy, or undefined when it needs
 * a value only the deploy knows (an attribute, an env-agnostic region, an SSM parameter).
 */
export function staticCrossStackName(
  value: unknown,
  scope: CrossStackNameScope
): string | undefined {
  const name = staticString(value, scope, 0);
  // A dynamic reference resolves to the referenced value at deploy, not to its own text.
  return name === undefined || name.includes('{{resolve:') ? undefined : name;
}

function staticString(
  value: unknown,
  scope: CrossStackNameScope,
  depth: number
): string | undefined {
  if (depth > 16) return undefined;
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length !== 1) return undefined;
  const [fn, arg] = entries[0]!;
  if (fn === 'Ref') {
    if (typeof arg !== 'string') return undefined;
    return staticRef(arg, scope);
  }
  if (fn === 'Fn::Join') {
    if (!Array.isArray(arg) || arg.length !== 2 || typeof arg[0] !== 'string') return undefined;
    if (!Array.isArray(arg[1])) return undefined;
    const parts = arg[1].map((part) => staticString(part, scope, depth + 1));
    return parts.every((p) => p !== undefined) ? parts.join(arg[0]) : undefined;
  }
  if (fn === 'Fn::Sub') {
    const [body, rawVars] = Array.isArray(arg) ? arg : [arg, undefined];
    if (typeof body !== 'string') return undefined;
    if (Array.isArray(arg) && (arg.length !== 2 || !rawVars || typeof rawVars !== 'object')) {
      return undefined;
    }
    const subVars = new Map(Object.entries((rawVars ?? {}) as Record<string, unknown>));
    let failed = false;
    const out = body.replace(/\$\{([^}]*)\}/g, (_whole, inner: string) => {
      if (inner.startsWith('!')) return `\${${inner.slice(1)}}`;
      const resolved = subVars.has(inner)
        ? staticString(subVars.get(inner), scope, depth + 1)
        : inner.includes('.')
          ? undefined
          : staticRef(inner, scope);
      if (resolved === undefined) failed = true;
      return resolved ?? '';
    });
    return failed ? undefined : out;
  }
  return undefined;
}

function staticRef(name: string, scope: CrossStackNameScope): string | undefined {
  if (name.startsWith('AWS::')) {
    // No account: the deploy answers AWS::AccountId with the caller's, not the synthesized env's.
    const value = pseudoParameterValue(name, {
      stackName: scope.stackName,
      region: scope.region || undefined,
    });
    return typeof value === 'string' ? value : undefined;
  }
  const parameters = scope.template.Parameters as Record<string, unknown> | undefined;
  const definition = parameters && Object.hasOwn(parameters, name) ? parameters[name] : undefined;
  if (!definition || typeof definition !== 'object') return undefined;
  // cdkd publishes and reads no export under a NoEcho parameter's value.
  if (declaresNoEcho(definition)) return undefined;
  const { Type: type, Default: fallback } = definition as Record<string, unknown>;
  // An SSM-typed parameter's Default is a parameter name, not the value the deploy reads.
  if (type !== 'String' && type !== 'Number') return undefined;
  if (typeof fallback !== 'string' && typeof fallback !== 'number') return undefined;
  if (type === 'String') return boundParameterText(String(fallback));
  if (typeof fallback === 'number') return String(fallback);
  const given = boundParameterText(fallback);
  return given.trim() !== '' && Number.isFinite(Number(given)) ? given : undefined;
}

type OnCrossStackRef = (
  kind: 'ImportValue' | 'GetStackOutput',
  value: unknown,
  unconditional: boolean,
  /** As `unconditional`, in every field of a resource and in an output too. */
  taken: boolean
) => void;

function collectTemplateCrossStackRefs(template: unknown, onRef: OnCrossStackRef): void {
  if (!template || typeof template !== 'object' || Array.isArray(template)) {
    collectCrossStackRefs(template, onRef, false);
    return;
  }
  for (const [section, body] of Object.entries(template as Record<string, unknown>)) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      collectCrossStackRefs(body, onRef, false);
      continue;
    }
    if (section !== 'Resources') {
      for (const part of Object.values(body as Record<string, unknown>)) {
        const condition = (part as Record<string, unknown> | null | undefined)?.['Condition'];
        collectCrossStackRefs(part, onRef, false, section === 'Outputs' && condition === undefined);
      }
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
        collectCrossStackRefs(value, onRef, always && key === 'Properties', always);
      }
    }
  }
}

function collectCrossStackRefs(
  node: unknown,
  onRef: OnCrossStackRef,
  unconditional: boolean,
  taken = unconditional
): void {
  if (!node || typeof node !== 'object') return;

  if (Array.isArray(node)) {
    for (const item of node) {
      collectCrossStackRefs(item, onRef, unconditional, taken);
    }
    return;
  }

  const obj = node as Record<string, unknown>;

  if ('Fn::ImportValue' in obj) {
    onRef('ImportValue', obj['Fn::ImportValue'], unconditional, taken);
  }
  if ('Fn::GetStackOutput' in obj) {
    onRef('GetStackOutput', obj['Fn::GetStackOutput'], unconditional, taken);
  }

  const inIf = 'Fn::If' in obj;
  const lookup = obj['Fn::FindInMap'];
  for (const [key, value] of Object.entries(obj)) {
    if (key === 'Fn::FindInMap' && Array.isArray(lookup) && lookup.length > 3) {
      // A found key leaves DefaultValue unevaluated.
      lookup.forEach((arg, at) => {
        const used = !inIf && at < 3;
        collectCrossStackRefs(arg, onRef, unconditional && used, taken && used);
      });
      continue;
    }
    collectCrossStackRefs(value, onRef, unconditional && !inIf, taken && !inIf);
  }
}
