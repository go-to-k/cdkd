/** Display only: nothing here may be persisted or sent. */
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange, StackState } from '../types/state.js';
import { canonicalizeRegion } from '../utils/aws-partition.js';
import {
  isMaskLeaf,
  mentionsDynamicReference,
} from '../deployment/secret-redaction/recorded-secrecy.js';
import { readsInPlaceMovedValue } from './diff-calculator/in-place-promotion.js';
import { siblingMovedValueReader } from './diff-calculator/sibling-moved-attrs.js';
import { referencedLogicalIds } from './refactor-pairing.js';

export type PreviewedValue =
  | { kind: 'known'; value: string | number | boolean; producerStack: string }
  | { kind: 'unknown'; producerStack: string };

export class CrossStackPreview {
  private readonly exports = new Map<string, PreviewedValue>();
  private readonly outputs = new Map<string, PreviewedValue>();
  /**
   * Secret provenance is kept beside the values, not in them: comparing masked values plans
   * phantom changes.
   */
  private readonly taintedExports = new Set<string>();
  private readonly taintedOutputs = new Set<string>();
  private readonly taintedTexts = new Set<string>();
  private everyExportTainted = false;
  private nestedOutputsTaintedOutside: ReadonlySet<string> | undefined;

  holdsAnyUnknown(): boolean {
    for (const map of [this.exports, this.outputs]) {
      for (const value of map.values()) if (value.kind === 'unknown') return true;
    }
    return false;
  }

  exportTainted(_region: string, name: string): boolean {
    return this.everyExportTainted || this.taintedExports.has(name);
  }

  stackOutputTainted(_region: string, stackName: string, outputName: string): boolean {
    return (
      this.taintedOutputs.has(JSON.stringify([stackName, outputName])) ||
      (this.nestedOutputsTaintedOutside !== undefined &&
        !this.nestedOutputsTaintedOutside.has(stackName))
    );
  }

  /**
   * A child's stack name is unknown before deploy, so taint every non-top-level stack's outputs
   * (fail closed).
   */
  markNestedOutputsTainted(topLevelStackNames: ReadonlySet<string>): void {
    this.nestedOutputsTaintedOutside = topLevelStackNames;
  }

  holdsAnyTaint(): boolean {
    return this.anyTainted() || this.taintedExports.size > 0;
  }

  anyTainted(): boolean {
    return this.everyExportTainted || this.taintedOutputs.size > 0;
  }

  taintedValues(): ReadonlySet<string> {
    return this.taintedTexts;
  }

  /** A null `exportName` (unresolved) taints every export (fail closed). */
  markTainted(
    stackName: string,
    outputName: string,
    exportName: string | null | undefined,
    values: readonly unknown[] = []
  ): boolean {
    const outputKey = JSON.stringify([stackName, outputName]);
    const added = !this.taintedOutputs.has(outputKey);
    this.taintedOutputs.add(outputKey);
    if (exportName === null) this.everyExportTainted = true;
    else if (exportName !== undefined) this.taintedExports.add(exportName);
    for (const value of values) {
      if (isScalar(value) && value !== '' && !isMaskLeaf(value)) {
        this.taintedTexts.add(String(value));
      }
    }
    return added;
  }

  exportValue(region: string, name: string): PreviewedValue | undefined {
    return this.exports.get(key(region, name));
  }

  stackOutput(region: string, stackName: string, outputName: string): PreviewedValue | undefined {
    return this.outputs.get(key(region, stackName, outputName));
  }

  record(region: string, stackName: string, values: ProducerPreview): void {
    for (const [name, value] of values.exports) this.exports.set(key(region, name), value);
    for (const [name, value] of values.outputs) {
      this.outputs.set(key(region, stackName, name), value);
    }
  }
}

function key(region: string, ...parts: string[]): string {
  return JSON.stringify([canonicalizeRegion(region), ...parts]);
}

export interface ProducerPreview {
  exports: Map<string, PreviewedValue>;
  outputs: Map<string, PreviewedValue>;
}

export interface ProducerPreviewInput {
  stackName: string;
  template: CloudFormationTemplate;
  changes: ReadonlyMap<string, ResourceChange>;
  desiredOutputs: Readonly<Record<string, unknown>>;
  storedOutputs: Readonly<Record<string, unknown>> | undefined;
  exportNameOf: ReadonlyMap<string, string>;
  conditions?: Readonly<Record<string, boolean>>;
  /**
   * A secret or `NoEcho` value is previewed as unknown: the consumer diff's masking does not know
   * it.
   */
  holdsSecret: (text: string) => boolean;
  readsUnknownPreview?: (value: unknown) => boolean;
  state?: StackState;
}

type Scalar = string | number | boolean;

function isScalar(value: unknown): value is Scalar {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

export function previewProducerValues(input: ProducerPreviewInput): ProducerPreview {
  const exports = new Map<string, PreviewedValue>();
  const outputs = new Map<string, PreviewedValue>();
  const renewed = new Set<string>();
  const siblingMoved =
    input.state === undefined
      ? undefined
      : siblingMovedValueReader(input.changes, input.template, input.state);
  const readsSiblingMoved = (value: unknown): boolean => siblingMoved?.(value) === true;
  for (const change of input.changes.values()) {
    if (
      change.changeType === 'CREATE' ||
      (change.changeType === 'UPDATE' &&
        (change.resourceType === 'AWS::CloudFormation::Stack' ||
          (change.propertyChanges ?? []).some((p) => p.requiresReplacement)))
    ) {
      renewed.add(change.logicalId);
    }
  }
  const producerStack = input.stackName;
  const stored = input.storedOutputs ?? {};
  const verdict = (desired: unknown): PreviewedValue =>
    isScalar(desired) &&
    !isMaskLeaf(desired) &&
    !mentionsDynamicReference(String(desired)) &&
    !input.holdsSecret(String(desired))
      ? { kind: 'known', value: desired, producerStack }
      : { kind: 'unknown', producerStack };
  for (const [outputName, definition] of Object.entries(input.template.Outputs ?? {})) {
    const condition = (definition as { Condition?: unknown } | undefined)?.Condition;
    if (typeof condition === 'string' && input.conditions?.[condition] === false) continue;
    const value = (definition as { Value?: unknown } | undefined)?.Value;
    const exportName = input.exportNameOf.get(outputName);
    const refs = referencedLogicalIds(
      { Resources: { output: { Type: 'Output', Properties: { value } } } },
      'output'
    );
    let previewed: PreviewedValue | undefined;
    if (
      [...refs].some((id) => renewed.has(id)) ||
      readsInPlaceMovedValue(value, input.changes, input.conditions, (id) =>
        input.state && Object.hasOwn(input.state.resources, id)
          ? input.state.resources[id]?.attributes
          : undefined
      ) ||
      readsSiblingMoved(value)
    ) {
      previewed = { kind: 'unknown', producerStack };
    } else if (Object.hasOwn(input.desiredOutputs, outputName)) {
      const desired = input.desiredOutputs[outputName];
      if (isMaskLeaf(stored[outputName]) || desired === undefined) continue;
      if (JSON.stringify(desired) !== JSON.stringify(stored[outputName])) {
        previewed = verdict(desired);
      } else if (exportName !== undefined && !Object.hasOwn(stored, exportName)) {
        exports.set(exportName, verdict(desired));
        continue;
      }
    } else if (input.readsUnknownPreview?.(value) === true) {
      previewed = { kind: 'unknown', producerStack };
    }
    if (previewed === undefined) continue;
    outputs.set(outputName, previewed);
    if (exportName !== undefined) exports.set(exportName, previewed);
  }
  return { exports, outputs };
}

export async function resolvedExportNames(
  template: CloudFormationTemplate,
  resolve: (value: unknown) => Promise<unknown>
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (const [outputName, definition] of Object.entries(template.Outputs ?? {})) {
    const exportName = (definition as { Export?: { Name?: unknown } } | undefined)?.Export?.Name;
    if (exportName === undefined) continue;
    try {
      const resolved = typeof exportName === 'string' ? exportName : await resolve(exportName);
      if (typeof resolved === 'string') names.set(outputName, resolved);
    } catch {
      // Unresolvable: previews nothing for this output's export.
    }
  }
  return names;
}

export interface ProducerTaintInput {
  stackName: string;
  template: CloudFormationTemplate;
  desiredOutputs: Readonly<Record<string, unknown>>;
  storedOutputs: Readonly<Record<string, unknown>> | undefined;
  readsSecretFedName?: (value: unknown) => boolean;
}

/**
 * Mark by provenance, for every stack of the run including nested children: this changes no
 * previewed value.
 */
export async function markProducerTaint(
  preview: CrossStackPreview,
  resolve: (value: unknown) => Promise<unknown>,
  input: ProducerTaintInput,
  exportNames?: ReadonlyMap<string, string>
): Promise<void> {
  const reads = input.readsSecretFedName;
  if (reads === undefined) return;
  const exportNameOf = exportNames ?? (await resolvedExportNames(input.template, resolve));
  const stored = input.storedOutputs ?? {};
  for (const [outputName, definition] of Object.entries(input.template.Outputs ?? {})) {
    const output = definition as { Value?: unknown; Export?: unknown } | undefined;
    const secretName = reads(output?.Export);
    if (!reads(output?.Value) && !secretName) continue;
    const exportName =
      exportNameOf.get(outputName) ?? (output?.Export === undefined ? undefined : null);
    preview.markTainted(input.stackName, outputName, exportName, [
      Object.hasOwn(input.desiredOutputs, outputName)
        ? input.desiredOutputs[outputName]
        : undefined,
      Object.hasOwn(stored, outputName) ? stored[outputName] : undefined,
      ...(typeof exportName === 'string'
        ? [Object.hasOwn(stored, exportName) ? stored[exportName] : undefined]
        : []),
      ...(secretName && typeof exportName === 'string' ? [exportName] : []),
    ]);
  }
}

export async function recordProducerPreview(
  preview: CrossStackPreview,
  region: string,
  resolve: (value: unknown) => Promise<unknown>,
  input: Omit<ProducerPreviewInput, 'exportNameOf'> & Pick<ProducerTaintInput, 'readsSecretFedName'>
): Promise<void> {
  const exportNameOf = await resolvedExportNames(input.template, resolve);
  await markProducerTaint(preview, resolve, input, exportNameOf);
  const readsUnknownPreview = (value: unknown): boolean =>
    readsUnknownPreviewValue(preview, region, value);
  preview.record(
    region,
    input.stackName,
    previewProducerValues({ ...input, exportNameOf, readsUnknownPreview })
  );
}

export function readsUnknownPreviewValue(
  preview: CrossStackPreview,
  region: string,
  value: unknown
): boolean {
  return (
    (readsNonLiteralCrossStackName(value) && preview.holdsAnyUnknown()) ||
    crossStackReads(value).some((read) => {
      const found =
        read.kind === 'export'
          ? preview.exportValue(region, read.name)
          : preview.stackOutput(read.region ?? region, read.stackName, read.outputName);
      return found?.kind === 'unknown';
    })
  );
}

type CrossStackRead =
  | { kind: 'export'; name: string }
  | { kind: 'output'; stackName: string; outputName: string; region?: string };

function readsNonLiteralCrossStackName(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(readsNonLiteralCrossStackName);
  if (value === null || typeof value !== 'object') return false;
  for (const [key, arg] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'Fn::ImportValue' && typeof arg !== 'string') return true;
    if (key === 'Fn::GetStackOutput' && arg !== null && typeof arg === 'object') {
      const { StackName, OutputName, Region, RoleArn } = arg as Record<string, unknown>;
      if (
        RoleArn === undefined &&
        (typeof StackName !== 'string' ||
          typeof OutputName !== 'string' ||
          (Region !== undefined && typeof Region !== 'string'))
      ) {
        return true;
      }
    }
    if (readsNonLiteralCrossStackName(arg)) return true;
  }
  return false;
}

export function crossStackReads(value: unknown): CrossStackRead[] {
  const reads: CrossStackRead[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    for (const [key, arg] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'Fn::ImportValue' && typeof arg === 'string') {
        reads.push({ kind: 'export', name: arg });
      } else if (key === 'Fn::GetStackOutput' && arg !== null && typeof arg === 'object') {
        const { StackName, OutputName, Region, RoleArn } = arg as Record<string, unknown>;
        if (
          typeof StackName === 'string' &&
          typeof OutputName === 'string' &&
          RoleArn === undefined
        ) {
          reads.push({
            kind: 'output',
            stackName: StackName,
            outputName: OutputName,
            ...(typeof Region === 'string' && { region: Region }),
          });
        }
      }
      walk(arg);
    }
  };
  walk(value);
  return reads;
}

export function orderProducersFirst<T>(
  stacks: readonly T[],
  dependenciesOf: (stack: T) => Iterable<T>
): T[] {
  const inSet = new Set(stacks);
  const placed = new Set<T>();
  const ordered: T[] = [];
  let progressed = true;
  while (ordered.length < stacks.length && progressed) {
    progressed = false;
    for (const stack of stacks) {
      if (placed.has(stack)) continue;
      const ready = [...dependenciesOf(stack)].every(
        (dep) => dep === stack || !inSet.has(dep) || placed.has(dep)
      );
      if (!ready) continue;
      placed.add(stack);
      ordered.push(stack);
      progressed = true;
      break;
    }
  }
  for (const stack of stacks) if (!placed.has(stack)) ordered.push(stack);
  return ordered;
}
