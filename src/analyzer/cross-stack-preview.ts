/** Display only: nothing here may be persisted or sent. */
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange, StackState } from '../types/state.js';
import { canonicalizeRegion } from '../utils/aws-partition.js';
import {
  isMaskLeaf,
  mentionsMask,
  mentionsDynamicReference,
} from '../deployment/secret-redaction/recorded-secrecy.js';
import {
  computedGetAttOwners,
  extractGetAttRefs,
  readsInPlaceMovedValue,
} from './diff-calculator/in-place-promotion.js';
import { takenFnIfArms } from '../deployment/recreate-target-readers.js';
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
  /** Values the parent stack's own deploy moves before this nested stack runs. */
  movedInputs?: MovedInputs;
  nestedOutputs?: MovedNestedOutputs;
  settledConditions?: Readonly<Record<string, boolean>>;
  /** Outputs a `NoEcho` source still serves: state holds their mask, not a value to compare. */
  noEchoOutputs?: ReadonlySet<string>;
}

export interface MovedInputs {
  readonly parameters: ReadonlySet<string>;
  readonly conditions: ReadonlySet<string>;
}

/** The outputs each already previewed nested stack moves, by the row's logical ID. */
export type MovedNestedOutputs = ReadonlyMap<string, ReadonlySet<string>>;

export interface MovedValueInput {
  changes: ReadonlyMap<string, ResourceChange>;
  template: CloudFormationTemplate;
  state?: StackState;
  conditions?: Readonly<Record<string, boolean>>;
  /** Only verdicts the deploy cannot change: an `Fn::If` on any other keeps both branches. */
  settledConditions?: Readonly<Record<string, boolean>>;
  movedInputs?: MovedInputs;
  nestedOutputs?: MovedNestedOutputs;
}

export function namesCondition(value: unknown, names: ReadonlySet<string>): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => namesCondition(item, names));
  const fnIf = (value as Record<string, unknown>)['Fn::If'];
  if (Array.isArray(fnIf) && typeof fnIf[0] === 'string' && names.has(fnIf[0])) return true;
  return Object.values(value).some((item) => namesCondition(item, names));
}

/**
 * Whether the plan moves what a value reads, so only the deploy knows it. Every reader outside the
 * stack's own resources (an export, a nested stack's parameter) must decide through this.
 */
export function movedValueReader(input: MovedValueInput): (value: unknown) => boolean {
  const renewed = new Set<string>(input.movedInputs?.parameters);
  const previewedStacks = new Set<string>();
  for (const change of input.changes.values()) {
    if (change.changeType === 'CREATE') renewed.add(change.logicalId);
    if (change.changeType !== 'UPDATE') continue;
    if (
      change.providerReplacement !== undefined ||
      (change.propertyChanges ?? []).some((p) => p.requiresReplacement)
    ) {
      renewed.add(change.logicalId);
    } else if (change.resourceType === 'AWS::CloudFormation::Stack') {
      if (input.nestedOutputs?.has(change.logicalId)) previewedStacks.add(change.logicalId);
      else renewed.add(change.logicalId);
    }
  }
  const inPlace =
    previewedStacks.size === 0
      ? input.changes
      : new Map([...input.changes].filter(([id]) => !previewedStacks.has(id)));
  const siblingMoved =
    input.state === undefined
      ? undefined
      : siblingMovedValueReader(input.changes, input.template, input.state);
  const movedConditions = input.movedInputs?.conditions ?? new Set<string>();
  const settled =
    input.settledConditions &&
    Object.fromEntries(
      Object.entries(input.settledConditions).filter(([name]) => !movedConditions.has(name))
    );
  const readsMovedNestedOutput = (value: unknown): boolean => {
    if (previewedStacks.size === 0) return false;
    if (computedGetAttOwners(value).some((id) => previewedStacks.has(id))) return true;
    for (const [id, attributes] of extractGetAttRefs(value)) {
      if (!previewedStacks.has(id)) continue;
      const moved = input.nestedOutputs!.get(id)!;
      for (const attribute of attributes) {
        if (attribute.startsWith('Outputs.') && moved.has(attribute.slice('Outputs.'.length))) {
          return true;
        }
      }
    }
    return false;
  };
  return (raw) => {
    const value = settled === undefined ? raw : takenFnIfArms(raw, settled);
    const refs = referencedLogicalIds(
      { Resources: { read: { Type: 'Read', Properties: { value } } } },
      'read'
    );
    return (
      [...refs].some((id) => renewed.has(id)) ||
      namesCondition(value, movedConditions) ||
      readsMovedNestedOutput(value) ||
      readsInPlaceMovedValue(value, inPlace, input.conditions, (id) =>
        input.state && Object.hasOwn(input.state.resources, id)
          ? input.state.resources[id]?.attributes
          : undefined
      ) ||
      siblingMoved?.(value) === true
    );
  };
}

type Scalar = string | number | boolean;

function isScalar(value: unknown): value is Scalar {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

export function previewProducerValues(input: ProducerPreviewInput): ProducerPreview {
  const exports = new Map<string, PreviewedValue>();
  const outputs = new Map<string, PreviewedValue>();
  const readsMoved = movedValueReader(input);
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
    let previewed: PreviewedValue | undefined;
    if (readsMoved(value)) {
      previewed = { kind: 'unknown', producerStack };
    } else if (Object.hasOwn(input.desiredOutputs, outputName)) {
      const desired = input.desiredOutputs[outputName];
      if (desired === undefined) continue;
      if (isMaskLeaf(stored[outputName])) {
        if (
          mentionsMask(desired) ||
          input.noEchoOutputs?.has(outputName) === true ||
          (!isScalar(value) &&
            input.holdsSecret(typeof desired === 'string' ? desired : JSON.stringify(desired)))
        ) {
          continue;
        }
        previewed = { kind: 'unknown', producerStack };
      } else if (JSON.stringify(desired) !== JSON.stringify(stored[outputName])) {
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

/** Whether a value reads an output or export this run's plan of another stack changes. */
export async function readsPreviewedOutput(
  preview: CrossStackPreview,
  region: string,
  consumer: string,
  value: unknown,
  scope: {
    conditions: Readonly<Record<string, boolean>>;
    resolve: (value: unknown) => Promise<unknown>;
  }
): Promise<boolean> {
  const nameOf = async (part: unknown): Promise<unknown> =>
    part === undefined || typeof part === 'string'
      ? part
      : scope.resolve(structuredClone(part)).catch(() => undefined);
  const visit = async (node: unknown): Promise<boolean> => {
    if (node === null || typeof node !== 'object') return false;
    for (const [key, arg] of Object.entries(node)) {
      if (key === 'Fn::ImportValue') {
        const name = await nameOf(arg);
        const found = typeof name === 'string' ? preview.exportValue(region, name) : undefined;
        if (found !== undefined && found.producerStack !== consumer) return true;
      } else if (key === 'Fn::GetStackOutput' && arg !== null && typeof arg === 'object') {
        const { StackName, OutputName, Region, RoleArn } = arg as Record<string, unknown>;
        const stack = await nameOf(StackName);
        const output = await nameOf(OutputName);
        const from = Region === undefined ? region : await nameOf(Region);
        if (
          RoleArn === undefined &&
          typeof stack === 'string' &&
          typeof output === 'string' &&
          typeof from === 'string' &&
          preview.stackOutput(from, stack, output) !== undefined
        ) {
          return true;
        }
      }
      if (await visit(arg)) return true;
    }
    return false;
  };
  return visit(takenFnIfArms(value, scope.conditions));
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
