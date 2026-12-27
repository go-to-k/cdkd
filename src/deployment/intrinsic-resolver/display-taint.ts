import { AsyncLocalStorage } from 'node:async_hooks';
import type { CloudFormationTemplate } from '../../types/resource.js';
import { MIN_NEEDLE_LENGTH, type RecordedSecretValues } from '../secret-redaction.js';
import { logOnlyValuesOf, recordLogOnlyValue } from '../secret-redaction/log-only.js';
import {
  attributionRefusedParameters,
  cutSecretParameters,
} from '../secret-redaction/nested-stack/parameter-tables.js';
import { literalTextHoldsSubFloorSecret } from '../secret-redaction/positions.js';
import { readsNoEchoSource } from '../secret-redaction/noecho-leaves.js';
import { holdsCutOrComputation, noteSecretCut } from '../secret-redaction/holds-split.js';
import { cutParametersInScope } from '../secret-redaction/cut-parameter-scope.js';
import { declaresNoEcho } from '../noecho-declared.js';
import { boundPrintingBags } from '../resource-secrets-scope.js';
import {
  mixesDynamicReference,
  taintedNamesOf,
} from '../../cli/commands/diff-recursive/passed-secret-display.js';
import type { ResolverContext } from './support.js';

/**
 * Display only: never changes resolved values or comparisons. Short secret pieces are masked by
 * provenance, not by the value scan.
 */

/** A `Number` parameter binds coerced, but its text is what a parent may have handed it. */
function stringLeaves(value: unknown): string[] {
  const text = (leaf: unknown): string | undefined =>
    typeof leaf === 'string' ? leaf : typeof leaf === 'number' ? String(leaf) : undefined;
  return (Array.isArray(value) ? value : [value])
    .map(text)
    .filter((leaf): leaf is string => leaf !== undefined);
}

function visibleBags(context: ResolverContext | undefined): RecordedSecretValues[] {
  const bags: RecordedSecretValues[] = [];
  if (context?.recordedSecretValues !== undefined) bags.push(context.recordedSecretValues);
  if (context?.inheritedSecrets !== undefined) bags.push(context.inheritedSecrets);
  if (context?.printingSecrets !== undefined) bags.push(context.printingSecrets);
  bags.push(...boundPrintingBags());
  return bags;
}

function isRecordedSubFloorValue(text: string, bags: readonly RecordedSecretValues[]): boolean {
  if (text === '' || text.length >= MIN_NEEDLE_LENGTH) return false;
  return bags.some((bag) => logOnlyValuesOf.get(bag)?.has(text) === true);
}

export function parameterDisplayTainted(
  name: string,
  value: unknown,
  context: ResolverContext | undefined
): boolean {
  const inherited = context?.inheritedSecrets;
  // By name, before the value: a coerced `Number` holds no text.
  if (
    (inherited !== undefined && cutSecretParameters.get(inherited)?.has(name) === true) ||
    cutParametersInScope().has(name)
  ) {
    return true;
  }
  const leaves = stringLeaves(value);
  if (leaves.length === 0) return false;
  if (
    context?.skipDynamicReferences === true &&
    leaves.some((leaf) => mixesDynamicReference(leaf))
  ) {
    return true;
  }
  if (
    inherited !== undefined &&
    attributionRefusedParameters.get(inherited)?.get(name) === 'sub-floor' &&
    leaves.some((leaf) => literalTextHoldsSubFloorSecret(leaf, inherited))
  ) {
    return true;
  }
  if (inherited !== undefined && leaves.some((leaf) => embedsInheritedSecret(leaf, inherited))) {
    return true;
  }
  const bags = visibleBags(context);
  return leaves.some((leaf) => isRecordedSubFloorValue(leaf, bags));
}

function embedsInheritedSecret(text: string, inherited: RecordedSecretValues): boolean {
  for (const plaintext of inherited.keys()) {
    if (plaintext.length < MIN_NEEDLE_LENGTH || text === plaintext) continue;
    if (text.includes(plaintext)) return true;
  }
  return false;
}

const namesByTemplate = new WeakMap<CloudFormationTemplate, Map<string, ReadonlySet<string>>>();

export function displayTaintedNames(context: ResolverContext | undefined): ReadonlySet<string> {
  const template = context?.template;
  if (context === undefined || template === undefined) return EMPTY;
  // Memo holds only while the parameter bag, bound bags, the cut scope and every visible bag's size
  // are unchanged (bags grow during a pass).
  const bound = boundPrintingBags();
  const cut = cutParametersInScope();
  const signature = bagsSignature(context);
  const memo = namesByContext.get(context);
  if (
    memo !== undefined &&
    memo.parameters === context.parameters &&
    memo.bound === bound &&
    memo.cut === cut &&
    memo.signature === signature
  ) {
    return memo.names;
  }
  const names = computeTaintedNames(context, template);
  namesByContext.set(context, { parameters: context.parameters, bound, cut, signature, names });
  return names;
}

const namesByContext = new WeakMap<
  ResolverContext,
  {
    parameters: ResolverContext['parameters'];
    bound: readonly RecordedSecretValues[];
    cut: ReadonlySet<string>;
    signature: string;
    names: ReadonlySet<string>;
  }
>();

function bagsSignature(context: ResolverContext): string {
  return visibleBags(context)
    .map((bag) => `${bag.size}.${logOnlyValuesOf.get(bag)?.size ?? 0}`)
    .join(',');
}

/** By its declaration: its value is recorded only once a `Ref` to it resolves. */
function isShortNoEcho(template: CloudFormationTemplate, name: string, value: unknown): boolean {
  const declared = template.Parameters;
  if (declared == null || !Object.hasOwn(declared, name) || !declaresNoEcho(declared[name])) {
    return false;
  }
  return (Array.isArray(value) ? value : [value]).some((item) => {
    const text = typeof item === 'string' || typeof item === 'number' ? String(item) : '';
    return text !== '' && text.length < MIN_NEEDLE_LENGTH;
  });
}

function computeTaintedNames(
  context: ResolverContext,
  template: CloudFormationTemplate
): ReadonlySet<string> {
  const passed: string[] = [];
  for (const [name, value] of Object.entries(context.parameters ?? {})) {
    if (isShortNoEcho(template, name, value) || parameterDisplayTainted(name, value, context)) {
      passed.push(name);
    }
  }
  passed.push(...resourcesReadingTaintedCrossStack(template, crossStackTaintOf(context)));
  const key = JSON.stringify(passed.sort());
  let byKey = namesByTemplate.get(template);
  if (byKey === undefined) {
    byKey = new Map();
    namesByTemplate.set(template, byKey);
  }
  let names = byKey.get(key);
  if (names === undefined) {
    names = taintedNamesOf(template, new Set(passed));
    byKey.set(key, names);
  }
  return names;
}

const EMPTY: ReadonlySet<string> = new Set();

function resourcesReadingTaintedCrossStack(
  template: CloudFormationTemplate,
  taint: ReturnType<typeof crossStackTaintOf>
): string[] {
  if (taint === undefined || !taint.holdsAnyTaint()) return [];
  const reads = (node: unknown, depth: number): boolean => {
    if (node === null || typeof node !== 'object') return false;
    if (depth > 64) return true;
    if (Array.isArray(node)) return node.some((item) => reads(item, depth + 1));
    const record = node as Record<string, unknown>;
    if (Object.hasOwn(record, 'Fn::ImportValue')) {
      const name = record['Fn::ImportValue'];
      return typeof name !== 'string' || taint.exportTainted('', name);
    }
    if (Object.hasOwn(record, 'Fn::GetStackOutput')) {
      const args = record['Fn::GetStackOutput'] as Record<string, unknown> | undefined;
      const stack = args?.['StackName'];
      const output = args?.['OutputName'];
      return (
        typeof stack !== 'string' ||
        typeof output !== 'string' ||
        taint.stackOutputTainted('', stack, output)
      );
    }
    return Object.values(record).some((value) => reads(value, depth + 1));
  };
  const resources = (template.Resources ?? {}) as Record<string, unknown>;
  return Object.entries(resources)
    .filter(([, resource]) => reads((resource as { Properties?: unknown } | null)?.Properties, 0))
    .map(([logicalId]) => logicalId);
}

interface DisplayFrame {
  readonly node: object;
  tainted: boolean;
  crossStackRead?: true;
  readonly parent: DisplayFrame | undefined;
}
const scope = new AsyncLocalStorage<DisplayFrame>();

export function displayScopeOpenFor(node: object): boolean {
  return scope.getStore()?.node === node;
}

export function withDisplayScope<T>(
  node: object,
  context: ResolverContext,
  resolve: () => Promise<T>
): Promise<T> | undefined {
  const names = displayTaintedNames(context);
  // With no tainted names, still open the scope if the preview holds a tainted export or output,
  // or the node can cut a secret or compute from one, so either can taint the enclosing calls.
  if (
    names.size === 0 &&
    crossStackTaintOf(context)?.holdsAnyTaint() !== true &&
    !holdsCutOrComputation(node)
  ) {
    return undefined;
  }
  return scope.run(openFrame(node, names), resolve);
}

function openFrame(node: object, names: ReadonlySet<string>): DisplayFrame {
  const tainted =
    names.size > 0 &&
    readsNoEchoSource(node, {
      parameters: names,
      attributeIsNoEcho: (logicalId) => names.has(logicalId),
    });
  // No value scan places what a tainted read yields: a nested parameter it feeds masks by name.
  if (tainted) noteSecretCut(node);
  return { node, tainted, parent: scope.getStore() };
}

/** Resolves an operand in a frame of its own, to learn whether anything it read was tainted. */
export async function resolveInOwnFrame<T>(
  node: unknown,
  context: ResolverContext,
  resolve: () => Promise<T>
): Promise<{ readonly value: T; readonly tainted: boolean }> {
  if (node === null || typeof node !== 'object') return { value: await resolve(), tainted: false };
  const frame = openFrame(node, displayTaintedNames(context));
  const value = await scope.run(frame, resolve);
  return { value, tainted: frame.tainted };
}

const maskedLookupNames = new AsyncLocalStorage<ReadonlyMap<string, string>>();

/**
 * A name a secret chose prints as `shown` (its log twin, or the mask) in every line of the read it
 * selects.
 */
export function withMaskedLookupName<T>(name: string, shown: string, run: () => T): T {
  const names = new Map(maskedLookupNames.getStore());
  names.set(name, shown);
  return maskedLookupNames.run(names, run);
}

export function maskedLookupText(text: string): string | undefined {
  return maskedLookupNames.getStore()?.get(text);
}

export function markCrossStackReadTainted(): void {
  const own = scope.getStore();
  if (own !== undefined) own.crossStackRead = true;
  markSecretCut(true);
}

/**
 * A piece below the floor leaves its `Fn::Split` only through the intrinsics around it. `taint`
 * masks their operands; a cut a twin can mask is only noted, for the nested parameter it feeds.
 */
export function markSecretCut(taint: boolean): void {
  for (let frame = scope.getStore(); frame !== undefined; frame = frame.parent) {
    if (taint) frame.tainted = true;
    noteSecretCut(frame.node);
  }
}

export function crossStackTaintOf(
  context: ResolverContext
): NonNullable<ResolverContext['crossStackTaint']> | undefined {
  return context.crossStackPreview ?? context.crossStackTaint;
}

export function innermostCrossStackReadTainted(): boolean {
  return scope.getStore()?.crossStackRead === true;
}

/**
 * Record only in the display-only bag, never the pass bag: deciders read log-only needles there,
 * so a display needle could change their verdict.
 */
export function recordTaintedCrossStackValue(context: ResolverContext, value: unknown): void {
  if (crossStackTaintOf(context) === undefined) return;
  const pass = context.recordedSecretValues;
  if (pass === undefined || typeof value !== 'string' || value === '') return;
  let display = displayOnlyBags.get(pass);
  if (display === undefined) {
    display = new Map();
    displayOnlyBags.set(pass, display);
  }
  recordLogOnlyValue(display, value);
}

const displayOnlyBags = new WeakMap<RecordedSecretValues, RecordedSecretValues>();

export function displayOnlyBagOf(
  context: ResolverContext | undefined
): RecordedSecretValues | undefined {
  const pass = context?.recordedSecretValues;
  return pass === undefined ? undefined : displayOnlyBags.get(pass);
}

export interface OperandProvenance {
  readonly parameter?: { readonly name: string; readonly value: unknown };
}

export function operandDisplayTainted(
  context: ResolverContext | undefined,
  provenance: OperandProvenance = {}
): boolean {
  if (scope.getStore()?.tainted === true) return true;
  const parameter = provenance.parameter;
  if (
    parameter !== undefined &&
    parameterDisplayTainted(parameter.name, parameter.value, context)
  ) {
    return true;
  }
  return false;
}
