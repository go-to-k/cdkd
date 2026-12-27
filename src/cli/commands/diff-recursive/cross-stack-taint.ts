import type { CrossStackPreview } from '../../../analyzer/cross-stack-preview.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { substitutePseudoParameters } from '../../../deployment/intrinsic-resolver/pseudo-parameter-values.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../retire-cfn-stack.js';
import { indexNestedChildTemplates, readNestedTemplate } from './nested-template.js';
import {
  crossStackTaintSeeds,
  readsTainted,
  taintedNamesOf,
  templateMixesDynamicReference,
} from './passed-secret-display.js';
import {
  nestedRowParametersByName,
  unsplittableRowParameters,
} from '../../../deployment/secret-redaction/nested-row-parameters.js';

/** Mask for display only; a masked comparison value plans phantom changes. */

export function crossStackTaintSeedsOf(
  template: CloudFormationTemplate,
  region: string,
  preview: CrossStackPreview | undefined
): Set<string> {
  if (preview === undefined || !preview.anyTainted()) return new Set();
  return crossStackTaintSeeds(template, (source) => {
    if (source === undefined) return true;
    return source.kind === 'export'
      ? preview.exportTainted(region, source.name)
      : preview.stackOutputTainted(source.region ?? region, source.stackName, source.outputName);
  });
}

export function producerReadsSecretFedName(
  tainted: ReadonlySet<string> | undefined
): ((value: unknown) => boolean) | undefined {
  if (tainted === undefined || tainted.size === 0) return undefined;
  return (value) => readsTainted(value, tainted);
}

const MAX_NESTED_DEPTH = 32;

type Output = { Value?: unknown; Export?: { Name?: unknown } } | undefined;

function taintedOutputsOf(
  template: CloudFormationTemplate,
  tainted: ReadonlySet<string>
): Array<[string, Output]> {
  if (tainted.size === 0) return [];
  return Object.entries(template.Outputs ?? {}).filter(([, raw]) => {
    const output = raw as Output;
    return readsTainted(output?.Value, tainted) || readsTainted(output?.Export, tainted);
  }) as Array<[string, Output]>;
}

export type NestedTemplateCache = Map<
  string,
  { template: CloudFormationTemplate; children: Record<string, string> } | null
>;

function readChild(path: string, cache: NestedTemplateCache) {
  if (!cache.has(path)) {
    try {
      const template = readNestedTemplate(path);
      cache.set(path, { template, children: indexNestedChildTemplates(template, path) });
    } catch {
      cache.set(path, null);
    }
  }
  return cache.get(path) ?? null;
}

export function subtreeTaintedNames(
  template: CloudFormationTemplate,
  nestedTemplates: Readonly<Record<string, string>> | undefined,
  passed: Iterable<string>,
  preview: CrossStackPreview | undefined,
  walk: {
    onChildOutput?: (childPath: string, outputName: string, output: Output) => void;
    cache?: NestedTemplateCache;
    ancestors?: ReadonlySet<string>;
    depth?: number;
  } = {}
): Set<string> {
  const seeds = [...passed, ...crossStackTaintSeedsOf(template, '', preview)];
  let tainted = taintedNamesOf(template, seeds);
  const ancestors = walk.ancestors ?? new Set<string>();
  const depth = walk.depth ?? 0;
  if (nestedTemplates === undefined || depth >= MAX_NESTED_DEPTH) return tainted;
  const cache = walk.cache ?? new Map();
  const rows = new Set<string>();
  for (const [logicalId, raw] of Object.entries(template.Resources ?? {})) {
    if (raw?.Type !== NESTED_STACK_RESOURCE_TYPE || !Object.hasOwn(nestedTemplates, logicalId)) {
      continue;
    }
    const childPath = nestedTemplates[logicalId]!;
    if (ancestors.has(childPath)) continue;
    const child = readChild(childPath, cache);
    if (child === null) continue;
    const block = (raw.Properties as { Parameters?: unknown } | undefined)?.Parameters;
    const childPassed: string[] = [];
    if (unsplittableRowParameters(block)) {
      if (readsTainted(block, tainted) || templateMixesDynamicReference(block)) {
        childPassed.push(...Object.keys(child.template.Parameters ?? {}));
      }
    }
    for (const [key, value] of Object.entries(nestedRowParametersByName(block) ?? {})) {
      if (readsTainted(value, tainted) || templateMixesDynamicReference(value)) {
        childPassed.push(key);
      }
    }
    const childTainted = subtreeTaintedNames(child.template, child.children, childPassed, preview, {
      ...walk,
      cache,
      ancestors: new Set([...ancestors, childPath]),
      depth: depth + 1,
    });
    const outputs = taintedOutputsOf(child.template, childTainted);
    for (const [name, output] of outputs) walk.onChildOutput?.(childPath, name, output);
    if (outputs.length > 0) rows.add(logicalId);
  }
  if (rows.size > 0) tainted = taintedNamesOf(template, [...seeds, ...rows]);
  return tainted;
}

function exportNameOf(output: Output, stackName: string | undefined): string | null | undefined {
  if (output?.Export === undefined) return undefined;
  const name = output.Export.Name;
  if (typeof name === 'string') return name;
  const sub = (name as { 'Fn::Sub'?: unknown } | null)?.['Fn::Sub'];
  if (
    stackName !== undefined &&
    name !== null &&
    typeof name === 'object' &&
    Object.keys(name).length === 1 &&
    typeof sub === 'string'
  ) {
    const resolved = substitutePseudoParameters(sub, { stackName });
    if (!resolved.includes('${')) return resolved;
  }
  return null;
}

/**
 * Run before any diff and over every app stack, selected or not; this marks provenance only, and
 * the diffs add the values.
 */
export function markAppProducerTaint(
  preview: CrossStackPreview,
  stacks: ReadonlyArray<{
    stackName: string;
    template: CloudFormationTemplate;
    nestedTemplates?: Readonly<Record<string, string>> | undefined;
  }>
): void {
  const topLevel = new Set(stacks.map((stack) => stack.stackName));
  const cache: NestedTemplateCache = new Map();
  let grew = true;
  while (grew) {
    grew = false;
    for (const { stackName, template, nestedTemplates } of stacks) {
      const tainted = subtreeTaintedNames(template, nestedTemplates, [], preview, {
        cache,
        onChildOutput: (childPath, outputName, output) => {
          if (preview.markTainted(childPath, outputName, exportNameOf(output, undefined)))
            grew = true;
          preview.markNestedOutputsTainted(topLevel);
        },
      });
      for (const [outputName, output] of taintedOutputsOf(template, tainted)) {
        if (preview.markTainted(stackName, outputName, exportNameOf(output, stackName))) {
          grew = true;
        }
      }
    }
  }
}
