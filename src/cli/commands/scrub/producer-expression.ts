import { valueMentionsDynamicReference } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { producerCoordinateKey } from '../../../state/malformed-resources-bag.js';

export interface SecretExpressionVerdict {
  kind: 'declared' | 'widened' | 'chained' | 'no';
  via: readonly string[];
}

/** The app's stacks by name; two Regions can share one. */
export type ProducerTemplates = ReadonlyMap<
  string,
  readonly { region?: string | undefined; template: CloudFormationTemplate }[]
>;

export function producerTemplatesOf(
  stacks: readonly {
    stackName: string;
    region?: string | undefined;
    template: CloudFormationTemplate;
  }[]
): ProducerTemplates {
  const byName = new Map<string, (typeof stacks)[number][]>();
  for (const stack of stacks) {
    const named = byName.get(stack.stackName);
    if (named) named.push(stack);
    else byName.set(stack.stackName, [stack]);
  }
  return byName;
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

type ProducerTemplate = NonNullable<ReturnType<ProducerTemplates['get']>>[number];

interface ExportOwner {
  stack: string;
  region: string | undefined;
}

type ExportOwnerIndex = ReadonlyMap<string, readonly ExportOwner[]>;

/** The stacks, of those given, that a read in `region` can mean; every one when none fits it. */
function stacksIn<T extends { region?: string | undefined }>(
  named: readonly T[],
  region: string | undefined
): readonly T[] {
  if (region === undefined) return named;
  const there = named.filter((s) => s.region === region);
  if (there.length > 0) return there;
  const agnostic = named.filter((s) => s.region === undefined);
  return agnostic.length > 0 ? agnostic : named;
}

function frameKey(stack: string, key: string, region: string | undefined): string {
  return JSON.stringify([producerCoordinateKey(stack, key), region ?? null]);
}

/**
 * Terminate by visited `(stack, key, region)` set, not a hop cap: a capped chain would falsely
 * report clean. Widen to all outputs only at the root.
 */
export function producerPublishesSecretExpression(
  templates: ProducerTemplates,
  exportOwners: ExportOwnerIndex,
  producerStack: string,
  key: string,
  producerRegion?: string
): SecretExpressionVerdict {
  interface Frame {
    stack: string;
    key: string;
    /** Undefined where nothing says it: the frame then reads every stack of the name. */
    region: string | undefined;
    via: readonly string[];
  }
  const seen = new Set<string>([frameKey(producerStack, key, producerRegion)]);
  const queue: Frame[] = [{ stack: producerStack, key, region: producerRegion, via: [] }];
  let widened = false;
  while (queue.length > 0) {
    const frame = queue.shift();
    if (!frame) break;
    const isRoot = frame.via.length === 0;
    const named = templates.get(frame.stack);
    if (!named) continue;
    const outputsOf = (stacks: readonly ProducerTemplate[]) =>
      stacks.flatMap(({ region, template }) =>
        Object.entries(
          (template.Outputs ?? {}) as Record<
            string,
            { Value?: unknown; Export?: { Name?: unknown } }
          >
        ).map(([name, output]) => ({ name, output, region: region ?? frame.region }))
      );
    const publishes = ({ name, output }: ReturnType<typeof outputsOf>[number]): boolean =>
      name === frame.key || output?.Export?.Name === frame.key;
    const outputs = outputsOf(stacksIn(named, frame.region));
    let matched = outputs.filter(publishes);
    // An import with no exporter in its own Region reads one of another Region.
    if (matched.length === 0 && !isRoot) matched = outputsOf(named).filter(publishes);
    let subjects: typeof outputs;
    if (matched.length > 0) {
      subjects = matched;
    } else if (isRoot) {
      widened = true;
      subjects = outputs;
    } else {
      continue;
    }
    for (const { output, region } of subjects) {
      const subject = selectTakenConditionalBranches(output?.Value);
      if (valueMentionsDynamicReference(subject ?? null)) {
        if (widened) return { kind: 'widened', via: frame.via };
        return isRoot ? { kind: 'declared', via: [] } : { kind: 'chained', via: frame.via };
      }
      for (const hop of collectReExportHops(subject, region, templates, exportOwners)) {
        const id = frameKey(hop.stack, hop.key, hop.region);
        if (seen.has(id)) continue;
        seen.add(id);
        queue.push({ ...hop, via: [...frame.via, hop.stack] });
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
  region: string | undefined;
}

/**
 * Expects `Fn::If` already pruned by `selectTakenConditionalBranches`; follow every owner of a
 * duplicated export name.
 */
function collectReExportHops(
  selectedValue: unknown,
  holderRegion: string | undefined,
  templates: ProducerTemplates,
  exportOwners: ExportOwnerIndex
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
      for (const owner of stacksIn(exportOwners.get(imported) ?? [], holderRegion)) {
        hops.push({
          stack: owner.stack,
          key: imported,
          region: owner.region ?? holderRegion,
        });
      }
    }
    const read = obj['Fn::GetStackOutput'];
    if (read !== null && typeof read === 'object' && !Array.isArray(read)) {
      const args = read as Record<string, unknown>;
      const stack = args['StackName'];
      const outputName = args['OutputName'];
      if (typeof stack === 'string' && typeof outputName === 'string' && templates.has(stack)) {
        const region = args['Region'] ?? holderRegion;
        hops.push({
          stack,
          key: outputName,
          region: typeof region === 'string' ? region : undefined,
        });
      }
    }
    for (const child of Object.values(obj)) walk(child);
  };
  walk(selectedValue);
  return hops;
}

export function buildExportOwnerIndex(templates: ProducerTemplates): ExportOwnerIndex {
  const owners = new Map<string, ExportOwner[]>();
  for (const [stack, { region, template }] of [...templates].flatMap(([name, stacks]) =>
    stacks.map((s) => [name, s] as const)
  )) {
    const outputs = (template.Outputs ?? {}) as Record<string, { Export?: { Name?: unknown } }>;
    for (const output of Object.values(outputs)) {
      const name = output?.Export?.Name;
      if (typeof name !== 'string' || name === '') continue;
      const existing = owners.get(name);
      if (!existing) owners.set(name, [{ stack, region }]);
      else if (!existing.some((o) => o.stack === stack && o.region === region)) {
        existing.push({ stack, region });
      }
    }
  }
  return owners;
}
