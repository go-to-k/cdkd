import {
  holdsMaskLeaf,
  mentionsDynamicReference,
  mentionsDynamicReferenceTo,
} from '../secret-redaction/recorded-secrecy.js';
import { dynamicReferenceSpans } from '../secret-redaction/redact-path.js';
import { printingCorpusOf, type RecordedSecretValues } from '../secret-redaction.js';
import { conditionsAssumedFalse } from '../assumed-conditions.js';
import { selectIndexPosition } from '../intrinsic-resolver/context/refusals.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import { declaresNoEcho } from '../noecho-declared.js';
import { propertyNamedBy, unwalkedPropertyOf } from '../secret-redaction/repeated-property.js';
import { canonicalJson } from './core.js';
import { evaluatedString } from './public-references.js';
import type { ValueText } from './value-text.js';
import {
  getAttAttribute,
  isNestedStackRow,
  nestedOutputInput,
  type NestedOutputClass,
  passedTextsOf,
  type PassedParameterClass,
} from './nested-outputs.js';

export type ParameterInput =
  /** `spelled`: the text of the public reference whose value a parent passes. */
  | { kind: 'value'; value: unknown; spelled?: unknown }
  /**
   * `spelled`: the text of a public parameter that holds a reference; absent for any secret value.
   * `held`: a parent passes it, and an earlier cdkd passed the text of every reference in it.
   * `from`: what the parent writes it from.
   */
  | { kind: 'secret'; spelled?: unknown; passed?: true; held?: true; from?: ValueText }
  | { kind: 'unknown' };

export interface MaskedInputSources {
  template: CloudFormationTemplate;
  parameterInput(name: string): ParameterInput;
  conditions?: Readonly<Record<string, boolean>> | undefined;
  /** Must not resolve any `{{resolve:...}}` reference; a throw means an unknown input. */
  resolve(
    node: unknown
  ): Promise<{ value: unknown; secrets?: RecordedSecretValues; keepAsWritten?: boolean }>;
  childTemplate?: ChildTemplateLoader | undefined;
  passedSecretMacs?: PassedSecretMacSources | undefined;
  /** Parameters whose parent passes the value of a public reference. */
  passedPublic?: ReadonlySet<string> | undefined;
  /** Keeps what an earlier cdkd kept as written where the text holds a public reference. */
  asEarlier?: true;
}

export interface PassedSecretMacSources {
  readBy(templateValue: unknown): readonly string[];
  verdict(args: {
    record: unknown;
    key: string;
    parameters: readonly string[];
    fingerprint: string;
  }): Promise<'confirmed' | 'changed' | 'text' | 'absent' | 'unavailable' | 'unusable'>;
  member(
    parameters: readonly string[],
    fingerprint: string
  ): Promise<{ fingerprint: string; macs: Record<string, string> } | undefined>;
}

export interface NestedTemplate {
  template: CloudFormationTemplate;
  identity: string;
  childTemplate: ChildTemplateLoader;
}

export type ChildTemplateLoader = (logicalId: string) => NestedTemplate | undefined;

export class UnknownInput extends Error {}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';
export const NESTED_OUTPUT_PREFIX = 'Outputs.';

/**
 * For an input node, pass only its own resolution's bag: a stack-wide corpus would make the hash
 * reveal whether an input contains a secret.
 */
export function carriesSecretValue(
  value: unknown,
  corpora: ReadonlyArray<RecordedSecretValues | undefined>
): boolean {
  // cdkd writes the mask only as a whole leaf; `***` inside a cron or glob value is ordinary text.
  if (holdsMaskLeaf(value)) return true;
  const text = canonicalJson(value);
  return mentionsDynamicReference(text) || holdsNeedle(text, corpora);
}

function holdsNeedle(
  text: string,
  corpora: ReadonlyArray<RecordedSecretValues | undefined>
): boolean {
  for (const corpus of corpora) {
    if (corpus === undefined) continue;
    for (const needle of printingCorpusOf(corpus).keys()) {
      if (needle.length === 0) continue;
      if (text.includes(needle) || text.includes(JSON.stringify(needle).slice(1, -1))) return true;
    }
  }
  return false;
}

export function spellsReference(value: unknown): boolean {
  return !holdsMaskLeaf(value) && mentionsDynamicReference(canonicalJson(value));
}

/**
 * Only the parent's class vouches for a passed value, even one equal to `Default`: comparing
 * values would let the hash confirm a secret.
 */
export function parameterInputsFor(args: {
  template: CloudFormationTemplate;
  values: Readonly<Record<string, unknown>> | undefined;
  unbound?: ReadonlySet<string>;
  nestedChild?: boolean;
  supplied?: Readonly<Record<string, unknown>> | undefined;
  passedClasses?: ReadonlyMap<string, PassedParameterClass> | undefined;
  passedTexts?: ReadonlyMap<string, unknown> | undefined;
}): { parameterInput: (name: string) => ParameterInput; bound: Record<string, unknown> } {
  const declared = isPlainObject(args.template.Parameters) ? args.template.Parameters : {};
  const values = args.values ?? {};
  const inputs = new Map<string, ParameterInput>();
  const bound: Record<string, unknown> = {};
  const texts = passedTextsOf(args.passedClasses);
  const writtenFrom = (name: string, noEcho: boolean): { from?: ValueText } => {
    const passed = texts?.get(name);
    // The digest of a short value could confirm it, so a `NoEcho` one counts by its references only.
    return passed === undefined || (noEcho && !carriesReference(passed.text))
      ? {}
      : { from: passed };
  };
  for (const name of Object.keys(declared)) {
    const definition = declared[name] as unknown;
    if (args.unbound?.has(name) || !Object.hasOwn(values, name)) {
      inputs.set(name, { kind: 'unknown' });
      continue;
    }
    const value = values[name];
    const noEcho = isPlainObject(definition) && declaresNoEcho(definition);
    let secret = noEcho || carriesSecretValue(value, []);
    const fromParent =
      args.nestedChild === true &&
      args.supplied !== undefined &&
      Object.hasOwn(args.supplied, name);
    if (!secret && fromParent) {
      const passed = args.passedClasses?.get(name);
      if (passed === 'unknown') {
        inputs.set(name, { kind: 'unknown' });
        continue;
      }
      if (passed !== 'clean') secret = true;
    }
    if (secret) {
      const passed =
        args.nestedChild === true &&
        (args.supplied === undefined || Object.hasOwn(args.supplied, name));
      const from = passed ? writtenFrom(name, noEcho) : {};
      if (!noEcho && passed && args.passedTexts?.has(name)) {
        inputs.set(name, {
          kind: 'secret',
          spelled: args.passedTexts.get(name),
          passed: true,
          ...(args.passedClasses?.get(name) === 'held' && { held: true as const }),
          ...from,
        });
      } else {
        inputs.set(
          name,
          !noEcho && !passed && spellsReference(value)
            ? { kind: 'secret', spelled: value }
            : { kind: 'secret', ...(!noEcho && passed && { passed: true as const }), ...from }
        );
      }
    } else {
      inputs.set(name, {
        kind: 'value',
        value,
        ...(fromParent && args.passedTexts?.has(name) && { spelled: args.passedTexts.get(name) }),
      });
      bound[name] = value;
    }
  }
  return {
    parameterInput: (name) => inputs.get(name) ?? { kind: 'unknown' },
    bound,
  };
}

/** `proven` never changes `form` or `concrete`; absent reads as `concrete`. */
export interface InputForm {
  form: unknown;
  concrete: boolean;
  proven?: boolean;
}

function carriesReference(operand: unknown): boolean {
  return mentionsDynamicReference(canonicalJson(operand));
}

function joinsReference(operand: unknown, walk: Walk): boolean {
  return walk.tokensConcrete !== true && carriesReference(operand);
}

function proof(walk: Walk, proven: () => boolean): { proven?: boolean } {
  return walk.covered === undefined ? {} : { proven: proven() };
}

export function isProven(part: InputForm): boolean {
  return part.concrete || part.proven === true;
}

export type Taint = 'clean' | 'tainted' | 'unknown';

/** `used` never reaches a record: it can follow the verdict of a condition over a secret. */
export interface SpelledInput {
  node: unknown;
  /** Absent where a parent passes a secret whose reference it cannot name. */
  text?: unknown;
  used: boolean;
}

export interface Walk {
  /** Never set for a fingerprint. */
  tokensConcrete?: true;
  /** Collects each kept input whose text holds a reference. */
  spelled?: SpelledInput[];
  /** Set below a part whose value the property does not take. */
  unused?: true;
  /** Counts such an input as concrete, for a caller that compares the collected texts. */
  spelledConcrete?: true;
  /** Counts a secret whose text an earlier cdkd sent as concrete. Never set for a fingerprint. */
  heldConcrete?: true;
  /** Puts the text in the form. Never set for the input fingerprint. */
  spelledInForm?: true;
  sources: MaskedInputSources;
  resources: Record<string, unknown>;
  parameters: Record<string, unknown>;
  taint: Map<string, Taint>;
  inProgress: Set<string>;
  stackChain: ReadonlySet<string>;
  shared: NestedShared;
  covered?: ReadonlySet<string> | undefined;
  /** The properties whose expression a read's form took in. */
  echoed?: RepeatedProperty[] | undefined;
  /** Lets such a read be proven by what its producer's expression reads. */
  provesRepeats?: true;
  /** Inside a function that builds a string: state can mask the whole of it. */
  joined?: true;
}

export interface RepeatedProperty {
  logicalId: string;
  property: string;
}

export interface NestedShared {
  steps: number;
  passed: Map<string, ReadonlyMap<string, PassedParameterClass>>;
  outputs: Map<string, NestedOutputClass>;
  rowsPassed: Map<string, ReadonlyMap<string, PassedParameterClass>>;
}

export function newShared(): NestedShared {
  return { steps: 0, passed: new Map(), outputs: new Map(), rowsPassed: new Map() };
}

export function subPlaceholders(text: string): string[] {
  const names: string[] = [];
  for (const match of text.matchAll(/\$\{([^}]*)\}/g)) {
    const body = match[1] ?? '';
    if (body.startsWith('!') || body.length === 0) continue;
    if (!names.includes(body)) names.push(body);
  }
  return names;
}

export function intrinsicKey(value: Record<string, unknown>): string | undefined {
  const keys = Object.keys(value);
  if (keys.length !== 1) return undefined;
  const key = keys[0]!;
  return key === 'Ref' || key.startsWith('Fn::') ? key : undefined;
}

/**
 * Attributes may be `NoEcho` values: keep an `Fn::GetAtt` as written, except a masked property's
 * direct read of a nested stack output classed clean.
 */
const OPAQUE_ATTRIBUTE_TYPES = new Set(['AWS::CloudFormation::CustomResource', NESTED_STACK_TYPE]);

export function hasOpaqueAttributes(logicalId: string, walk: Walk): boolean {
  const definition = walk.resources[logicalId];
  const type = isPlainObject(definition) ? definition['Type'] : undefined;
  return (
    typeof type === 'string' && (type.startsWith('Custom::') || OPAQUE_ATTRIBUTE_TYPES.has(type))
  );
}

export function getAttTarget(operand: unknown): string | undefined {
  if (Array.isArray(operand) && typeof operand[0] === 'string') return operand[0];
  if (typeof operand === 'string' && operand.includes('.')) return operand.split('.')[0];
  return undefined;
}

export function taintOf(logicalId: string, walk: Walk): Taint {
  const cached = walk.taint.get(logicalId);
  if (cached !== undefined) return cached;
  if (walk.inProgress.has(logicalId)) return 'tainted';
  walk.inProgress.add(logicalId);
  let unknown = false;
  const nameTaint = (name: string): Taint => {
    if (name.startsWith('AWS::')) return 'clean';
    if (Object.hasOwn(walk.resources, name)) return taintOf(name, walk);
    if (Object.hasOwn(walk.parameters, name)) {
      const input = walk.sources.parameterInput(name);
      return input.kind === 'value' ? 'clean' : input.kind === 'secret' ? 'tainted' : 'unknown';
    }
    return 'tainted';
  };
  const visit = (value: unknown): boolean => {
    if (typeof value === 'string') return mentionsDynamicReference(value);
    if (Array.isArray(value)) return value.some(visit);
    if (!isPlainObject(value)) return false;
    const key = intrinsicKey(value);
    const operand = key === undefined ? undefined : value[key];
    let verdict: Taint = 'clean';
    if (key === 'Ref' && typeof operand === 'string') verdict = nameTaint(operand);
    else if (key === 'Fn::GetAtt') {
      const target = getAttTarget(operand);
      verdict =
        target === undefined ||
        (Object.hasOwn(walk.resources, target) && hasOpaqueAttributes(target, walk))
          ? 'tainted'
          : nameTaint(target);
    } else if (key === 'Fn::ImportValue' || key === 'Fn::GetStackOutput') verdict = 'tainted';
    else if (key === 'Fn::FindInMap' && mapReadClass(operand, walk.sources.template) !== 'clean') {
      verdict = 'tainted';
    } else if (key === 'Fn::Sub') {
      const text = Array.isArray(operand) ? operand[0] : operand;
      const vars = Array.isArray(operand) && isPlainObject(operand[1]) ? operand[1] : {};
      if (typeof text === 'string') {
        for (const name of subPlaceholders(text)) {
          if (Object.hasOwn(vars, name)) continue;
          const owner = name.includes('.') ? name.split('.')[0]! : name;
          const t =
            name.includes('.') &&
            Object.hasOwn(walk.resources, owner) &&
            hasOpaqueAttributes(owner, walk)
              ? 'tainted'
              : nameTaint(owner);
          if (t === 'tainted') return true;
          if (t === 'unknown') unknown = true;
        }
      }
    }
    if (verdict === 'tainted') return true;
    if (verdict === 'unknown') unknown = true;
    return Object.values(value).some(visit);
  };
  const definition = walk.resources[logicalId];
  const properties = isPlainObject(definition) ? definition['Properties'] : undefined;
  const result: Taint = visit(properties) ? 'tainted' : unknown ? 'unknown' : 'clean';
  walk.inProgress.delete(logicalId);
  walk.taint.set(logicalId, result);
  return result;
}

export function conditionInput(name: string, walk: Walk): boolean | 'secret' | 'unknown' {
  const closure = conditionClosure(name, walk);
  if (closure.unknown || closure.unread) return 'unknown';
  if (closure.secret) return 'secret';
  const conditions = walk.sources.conditions;
  if (conditions === undefined || !Object.hasOwn(conditions, name)) return 'unknown';
  if (conditionsAssumedFalse(conditions as Record<string, boolean>).has(name)) return 'unknown';
  const verdict = conditions[name];
  return typeof verdict === 'boolean' ? verdict : 'unknown';
}

export function conditionClosure(
  name: string,
  walk: Walk
): { secret: boolean; unknown: boolean; unread: boolean } {
  const definitions = isPlainObject(walk.sources.template.Conditions)
    ? walk.sources.template.Conditions
    : {};
  let secret = false;
  let unknown = false;
  let unread = false;
  const seen = new Set<string>();
  const pending = [name];
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      if (mentionsDynamicReference(value)) secret = true;
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!isPlainObject(value)) return;
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === 'Condition' && typeof value['Condition'] === 'string') {
      pending.push(value['Condition']);
      return;
    }
    const classifyName = (ref: string): void => {
      if (ref.startsWith('AWS::')) return;
      if (!Object.hasOwn(walk.parameters, ref)) {
        unknown = true;
        return;
      }
      const input = walk.sources.parameterInput(ref);
      if (input.kind === 'secret') secret = true;
      if (input.kind === 'unknown') unread = true;
    };
    if (keys.length === 1 && keys[0] === 'Ref' && typeof value['Ref'] === 'string') {
      classifyName(value['Ref']);
      return;
    }
    const key = keys.length === 1 ? keys[0] : undefined;
    if (key === 'Fn::FindInMap') {
      const read = mapReadClass(value['Fn::FindInMap'], walk.sources.template);
      if (read === 'secret') secret = true;
      if (read === 'unknown') unknown = true;
    }
    if (key === 'Fn::ImportValue' || key === 'Fn::GetStackOutput' || key === 'Fn::GetAtt') {
      secret = true;
      return;
    }
    if (key === 'Fn::Sub') {
      const operand = value['Fn::Sub'];
      const text = Array.isArray(operand) ? operand[0] : operand;
      const vars = Array.isArray(operand) && isPlainObject(operand[1]) ? operand[1] : {};
      if (typeof text === 'string') {
        for (const name of subPlaceholders(text)) {
          if (Object.hasOwn(vars, name)) continue;
          if (name.includes('.') && !name.startsWith('AWS::')) secret = true;
          else classifyName(name);
        }
      }
    }
    Object.values(value).forEach(visit);
  };
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    if (!Object.hasOwn(definitions, current)) {
      unknown = true;
      continue;
    }
    visit(definitions[current]);
  }
  return { secret, unknown, unread };
}

/** The value is a `Mappings` leaf the operands never show, so the whole named map counts. */
export function mapReadClass(
  operand: unknown,
  template: CloudFormationTemplate
): 'clean' | 'secret' | 'unknown' {
  const mapName = Array.isArray(operand) ? operand[0] : undefined;
  if (typeof mapName !== 'string') return 'unknown';
  const mappings = template.Mappings as unknown;
  const map =
    isPlainObject(mappings) && Object.hasOwn(mappings, mapName) ? mappings[mapName] : undefined;
  if (!isPlainObject(map)) return 'unknown';
  return carriesSecretValue(map, []) ? 'secret' : 'clean';
}

function keptSpelled(node: unknown, text: unknown, walk: Walk): InputForm {
  walk.spelled?.push({ node, text, used: walk.unused !== true });
  return {
    form: walk.spelledInForm === true ? text : node,
    concrete: walk.spelledConcrete === true || walk.heldConcrete === true,
  };
}

export async function resolvedInput(
  node: unknown,
  walk: Walk,
  /** The value is recorded or template text, never an attribute the save may redact. */
  isLookup = false,
  /** The mapping entry as written: `value` has its public references resolved. */
  entry?: unknown
): Promise<InputForm> {
  let resolved: { value: unknown; secrets?: RecordedSecretValues; keepAsWritten?: boolean };
  try {
    resolved = await walk.sources.resolve(node);
  } catch {
    throw new UnknownInput();
  }
  if (resolved.keepAsWritten === true || carriesSecretValue(resolved.value, [resolved.secrets])) {
    if (
      isLookup &&
      resolved.keepAsWritten !== true &&
      spellsReference(resolved.value) &&
      !holdsNeedle(canonicalJson(resolved.value), [resolved.secrets])
    ) {
      return keptSpelled(node, spellsReference(entry) ? entry : resolved.value, walk);
    }
    return { form: node, concrete: false };
  }
  return { form: resolved.value, concrete: true };
}

/**
 * A masked read compares equal whatever its producer now holds, so take in the producer's own
 * expression where the attribute repeats a property built from a dynamic reference.
 */
async function repeatedPropertyInput(
  target: string,
  attribute: string | undefined,
  walk: Walk
): Promise<InputForm | undefined> {
  if (walk.echoed === undefined || attribute === undefined) return undefined;
  const definition = walk.resources[target];
  const properties = isPlainObject(definition) ? definition['Properties'] : undefined;
  const source =
    propertyNamedBy(properties, attribute) ?? unwalkedPropertyOf(properties, attribute);
  const step = `${target}.${attribute}`;
  if (source === undefined || walk.inProgress.has(step)) return undefined;
  walk.inProgress.add(step);
  try {
    const spelled = walk.spelled?.length;
    const part = await inputForm(source.value, walk);
    const { form } = part;
    const readsSecret =
      mentionsDynamicReference(canonicalJson(form)) ||
      walk.spelled?.length !== spelled ||
      (walk.sources.passedSecretMacs?.readBy(source.value).length ?? 0) > 0;
    if (!readsSecret) return undefined;
    walk.echoed.push({
      logicalId: target,
      property: Object.hasOwn(properties as object, attribute)
        ? attribute
        : attribute.split('.')[0]!,
    });
    return {
      form: await publicValuesIn(form, walk),
      concrete: false,
      ...(walk.provesRepeats === true && proof(walk, () => isProven(part))),
    };
  } catch (error) {
    if (error instanceof UnknownInput) return undefined;
    throw error;
  } finally {
    walk.inProgress.delete(step);
  }
}

/** The reader's own text never spells the producer's public references, so their values go in. */
async function publicValuesIn(form: unknown, walk: Walk): Promise<unknown> {
  if (typeof form === 'string') {
    let out = '';
    let from = 0;
    for (const { start, end } of dynamicReferenceSpans(form)) {
      const token = form.slice(start, end);
      if (!mentionsDynamicReferenceTo(token, 'ssm')) continue;
      const read = await resolvedInput(token, walk);
      if (!read.concrete || mentionsDynamicReference(canonicalJson(read.form))) continue;
      out += form.slice(from, start) + canonicalJson([token.slice(2, -2), read.form]);
      from = end;
    }
    return out + form.slice(from);
  }
  if (Array.isArray(form)) {
    const out: unknown[] = [];
    for (const item of form) out.push(await publicValuesIn(item, walk));
    return out;
  }
  if (!isPlainObject(form)) return form;
  const text = intrinsicKey(form) === undefined ? undefined : evaluatedString(form);
  if (text !== undefined && mentionsDynamicReferenceTo(text, 'ssm')) {
    return publicValuesIn(text, walk);
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(form)) out[key] = await publicValuesIn(item, walk);
  return out;
}

async function nameInput(name: string, node: unknown, walk: Walk): Promise<InputForm> {
  if (name === 'AWS::NoValue') return { form: node, concrete: false, ...proof(walk, () => true) };
  if (name.startsWith('AWS::')) return resolvedInput(node, walk);
  if (Object.hasOwn(walk.resources, name)) {
    const taint = taintOf(name, walk);
    if (taint === 'unknown') throw new UnknownInput();
    if (taint === 'tainted') return { form: node, concrete: false };
    return resolvedInput(node, walk);
  }
  if (Object.hasOwn(walk.parameters, name)) {
    const input = walk.sources.parameterInput(name);
    if (input.kind === 'unknown') throw new UnknownInput();
    if (input.kind === 'secret') {
      const part =
        input.spelled !== undefined
          ? keptSpelled(node, input.spelled, walk)
          : { form: node, concrete: false };
      if (input.passed === true && input.spelled === undefined) {
        walk.spelled?.push({ node, used: walk.unused !== true });
      }
      if (input.passed === true) part.concrete = walk.heldConcrete === true && input.held === true;
      return walk.covered?.has(name) === true ? { ...part, proven: true } : part;
    }
    if (input.spelled !== undefined) {
      const kept = keptSpelled(node, input.spelled, walk);
      if (walk.spelledInForm === true) return kept;
    }
    return walk.sources.asEarlier === true && walk.sources.passedPublic?.has(name) === true
      ? { form: node, concrete: false }
      : { form: input.value, concrete: true };
  }
  return { form: node, concrete: false };
}

/**
 * Sequential on purpose: reads spend the shared step budget and memo, so they must run in template
 * order, not settle order.
 */
async function inputForms(
  values: readonly unknown[],
  walk: Walk,
  isUsed: (index: number) => boolean = () => true
): Promise<InputForm[]> {
  const parts: InputForm[] = [];
  for (const [i, element] of values.entries()) {
    parts.push(await inputForm(element, isUsed(i) ? walk : { ...walk, unused: true }));
  }
  return parts;
}

async function objectForm(
  value: Record<string, unknown>,
  walk: Walk,
  isUsed?: (key: string) => boolean
): Promise<InputForm> {
  const keys = Object.keys(value);
  const parts = await inputForms(
    keys.map((k) => value[k]),
    walk,
    isUsed && ((i) => isUsed(keys[i]!))
  );
  return {
    form: Object.fromEntries(keys.map((k, i) => [k, parts[i]!.form])),
    concrete: parts.every((p) => p.concrete),
    ...proof(walk, () => parts.every(isProven)),
  };
}

/** The branch a condition over a secret takes; undefined counts both as used. */
function secretVerdict(name: string, walk: Walk): boolean | undefined {
  const conditions = walk.sources.conditions as Record<string, boolean> | undefined;
  if (conditions === undefined || !Object.hasOwn(conditions, name)) return undefined;
  if (conditionsAssumedFalse(conditions).has(name)) return undefined;
  return typeof conditions[name] === 'boolean' ? conditions[name] : undefined;
}

async function selectArguments(operand: unknown, walk: Walk): Promise<InputForm> {
  const [rawIndex, list] = Array.isArray(operand) && operand.length === 2 ? operand : [];
  // `AWS::NoValue` drops an element, which moves the ones after it.
  if (!Array.isArray(list) || canonicalJson(list).includes('AWS::NoValue')) {
    return inputForm(operand, walk);
  }
  const index = await inputForm(rawIndex, walk);
  const at = index.concrete ? selectIndexPosition(index.form) : undefined;
  const elements = await inputForms(
    list,
    walk,
    at === undefined || at >= list.length ? undefined : (i) => i === at
  );
  const parts = [index, ...elements];
  return {
    form: [index.form, elements.map((p) => p.form)],
    concrete: parts.every((p) => p.concrete),
    ...proof(walk, () => parts.every(isProven)),
  };
}

/** A concrete input is its value, so a node left in a form is a kept one. */
function keepsNode(form: unknown): boolean {
  if (Array.isArray(form)) return form.some(keepsNode);
  if (!isPlainObject(form)) return false;
  return intrinsicKey(form) !== undefined || Object.values(form).some(keepsNode);
}

function entryAt(names: unknown, template: CloudFormationTemplate): unknown {
  return (Array.isArray(names) ? names.slice(0, 3) : []).reduce<unknown>(
    (at, name) => (isPlainObject(at) && Object.hasOwn(at, String(name)) ? at[String(name)] : ''),
    template.Mappings
  );
}

/** A lookup with a `DefaultValue`, which counts only where the mapping lacks the entry. */
async function lookupArguments(operand: readonly unknown[], walk: Walk): Promise<InputForm> {
  const names = await inputForms(operand.slice(0, 3), walk);
  let found: unknown = names.every((p) => p.concrete) ? walk.sources.template.Mappings : undefined;
  for (const { form } of names) {
    const name = String(form);
    found = isPlainObject(found) && Object.hasOwn(found, name) ? found[name] : undefined;
  }
  const collected = walk.spelled?.length;
  const options = await inputForm(
    operand[3],
    found === undefined ? walk : { ...walk, unused: true }
  );
  // The form keeps the lookup as written, so it does not show the entry.
  if (
    found !== undefined &&
    !options.concrete &&
    (spellsReference(found) || walk.spelled?.length !== collected)
  ) {
    walk.spelled?.push({
      node: { 'Fn::FindInMap': names.map((p) => p.form) },
      text: found,
      used: walk.unused !== true,
    });
  }
  const parts = [...names, options];
  return { form: parts.map((p) => p.form), concrete: parts.every((p) => p.concrete) };
}

/** A reference that is a whole leaf is compared by its text, which state shows. */
function provesHeldReference(name: string, walk: Walk): boolean {
  if (walk.joined === true || !Object.hasOwn(walk.parameters, name)) return false;
  const input = walk.sources.parameterInput(name);
  return input.kind === 'secret' && input.spelled !== undefined && input.passed !== true;
}

/** An earlier cdkd resolved a reference that a string it built held, and sent any other as text. */
const BUILDS_TEXT: ReadonlySet<string | undefined> = new Set(['Fn::Join', 'Fn::Sub']);

export async function inputForm(value: unknown, from: Walk): Promise<InputForm> {
  let walk = from;
  if (typeof value === 'string') {
    return mentionsDynamicReference(value) && walk.tokensConcrete !== true
      ? { form: value, concrete: false, ...proof(walk, () => true) }
      : { form: value, concrete: true };
  }
  if (Array.isArray(value)) {
    const parts = await inputForms(value, walk);
    return {
      form: parts.map((p) => p.form),
      concrete: parts.every((p) => p.concrete),
      ...proof(walk, () => parts.every(isProven)),
    };
  }
  if (!isPlainObject(value)) return { form: value, concrete: true };
  const key = intrinsicKey(value);
  if (key === undefined) {
    return objectForm(value, walk);
  }
  const operand = value[key];
  if (walk.heldConcrete === true && BUILDS_TEXT.has(key)) {
    const { heldConcrete: _held, ...built } = walk;
    walk = built;
  }
  switch (key) {
    case 'Ref': {
      if (typeof operand !== 'string') return { form: value, concrete: false };
      const input = await nameInput(operand, value, walk);
      return walk.covered !== undefined && provesHeldReference(operand, walk)
        ? { ...input, proven: true }
        : input;
    }
    case 'Fn::GetAtt': {
      const target = getAttTarget(operand);
      if (target !== undefined && isNestedStackRow(target, walk)) {
        return nestedOutputInput(target, getAttAttribute(operand, target), value, walk);
      }
      if (
        target === undefined ||
        !Object.hasOwn(walk.resources, target) ||
        hasOpaqueAttributes(target, walk)
      ) {
        return { form: value, concrete: false };
      }
      let named = getAttAttribute(operand, target);
      if (Array.isArray(operand) && operand.length > 1 && typeof operand[1] !== 'string') {
        const attribute = await inputForm(operand[1], walk);
        if (!attribute.concrete) {
          return { form: { [key]: [operand[0], attribute.form] }, concrete: false };
        }
        if (typeof attribute.form === 'string') named = attribute.form;
      }
      return (await repeatedPropertyInput(target, named, walk)) ?? nameInput(target, value, walk);
    }
    case 'Fn::If': {
      if (!Array.isArray(operand) || typeof operand[0] !== 'string') {
        const args = await inputForm(operand, walk);
        return { form: { [key]: args.form }, concrete: false };
      }
      const verdict = conditionInput(operand[0], walk);
      if (verdict === 'unknown') throw new UnknownInput();
      if (verdict === 'secret') {
        const taken = secretVerdict(operand[0], walk);
        const branches = await inputForms(
          operand.slice(1),
          walk,
          taken === undefined ? undefined : (i) => i === (taken ? 0 : 1)
        );
        return { form: { [key]: [operand[0], ...branches.map((p) => p.form)] }, concrete: false };
      }
      return inputForm(verdict ? operand[1] : operand[2], walk);
    }
    case 'Fn::Sub': {
      const outer = walk.echoed;
      if (outer === undefined) return subInput(operand, walk);
      const own: RepeatedProperty[] = [];
      walk.echoed = own;
      try {
        return await subInput(operand, walk);
      } finally {
        outer.push(...own);
        walk.echoed = outer;
      }
    }
    case 'Fn::ImportValue':
    case 'Fn::GetStackOutput':
    case 'Fn::FindInMap':
    case 'Fn::GetAZs': {
      const args =
        key === 'Fn::FindInMap' && Array.isArray(operand) && operand.length === 4
          ? await lookupArguments(operand, walk)
          : await inputForm(operand, walk);
      if (
        !args.concrete ||
        (key === 'Fn::FindInMap' &&
          walk.sources.asEarlier === true &&
          spellsReference(entryAt(args.form, walk.sources.template)))
      ) {
        return { form: { [key]: args.form }, concrete: false };
      }
      // The parameters bound to a resolve leave out one that holds a reference.
      if (walk.spelledConcrete === true && key === 'Fn::FindInMap' && keepsNode(args.form)) {
        return { form: { [key]: args.form }, concrete: true };
      }
      const entry = key === 'Fn::FindInMap' ? entryAt(args.form, walk.sources.template) : undefined;
      const resolved = await resolvedInput(value, walk, true, entry);
      if (resolved.concrete || (walk.spelledInForm === true && resolved.form !== value)) {
        return resolved;
      }
      const held =
        key === 'Fn::FindInMap' &&
        walk.joined !== true &&
        mapReadClass(operand, walk.sources.template) === 'secret';
      return {
        form: { [key]: args.form },
        concrete: false,
        ...(held && proof(walk, () => true)),
      };
    }
    default: {
      const args = await (key === 'Fn::Select' ? selectArguments : inputForm)(operand, {
        ...walk,
        joined: true,
      });
      return {
        form: { [key]: args.form },
        concrete: args.concrete,
        ...proof(walk, () => isProven(args) && !joinsReference(operand, walk)),
      };
    }
  }
}

async function subInput(operand: unknown, walk: Walk): Promise<InputForm> {
  const text = Array.isArray(operand) ? operand[0] : operand;
  if (typeof text !== 'string') {
    const args = await inputForm(operand, walk);
    return { form: { 'Fn::Sub': args.form }, concrete: false };
  }
  const explicit = Array.isArray(operand) && isPlainObject(operand[1]) ? operand[1] : {};
  const named = subPlaceholders(text);
  const inner: Walk = { ...walk, joined: true };
  const vars =
    intrinsicKey(explicit) === undefined
      ? await objectForm(explicit, inner, (name) => named.includes(name))
      : await inputForm(explicit, inner);
  const placeholders: Array<[string, unknown]> = [];
  let concrete = vars.concrete && (walk.tokensConcrete === true || !mentionsDynamicReference(text));
  let proven = walk.covered !== undefined && isProven(vars) && !joinsReference(operand, walk);
  for (const name of named) {
    if (Object.hasOwn(explicit, name)) continue;
    const dot = name.indexOf('.');
    const part =
      dot > 0 && !name.startsWith('AWS::') && isNestedStackRow(name.slice(0, dot), walk)
        ? await nestedOutputInput(
            name.slice(0, dot),
            name.slice(dot + 1),
            { 'Fn::GetAtt': [name.slice(0, dot), name.slice(dot + 1)] },
            walk
          )
        : dot > 0 && !name.startsWith('AWS::')
          ? Object.hasOwn(walk.resources, name.slice(0, dot)) &&
            !hasOpaqueAttributes(name.slice(0, dot), walk)
            ? await inputForm({ 'Fn::GetAtt': [name.slice(0, dot), name.slice(dot + 1)] }, walk)
            : {
                form: { 'Fn::GetAtt': [name.slice(0, dot), name.slice(dot + 1)] },
                concrete: false,
              }
          : await nameInput(name, { Ref: name }, walk);
    placeholders.push([name, part.form]);
    concrete &&= part.concrete;
    proven &&= walk.covered !== undefined && isProven(part);
  }
  if ((walk.echoed?.length ?? 0) > 0) {
    const forms = { ...Object.fromEntries(placeholders), ...(vars.form as object) };
    return { form: joinOfSub(text, forms), concrete: false, ...proof(walk, () => proven) };
  }
  return {
    form: { 'Fn::Sub': [text, vars.form, Object.fromEntries(placeholders)] },
    concrete,
    ...proof(walk, () => proven),
  };
}

/** A `${` in the text of a `Fn::Sub` counts as a possible reference, and a joined list has none. */
function joinOfSub(text: string, forms: Record<string, unknown>): unknown {
  const parts = text.split(/(\$\{[^}]*\})/).map((part) => {
    const name = /^\$\{([^}]*)\}$/.exec(part)?.[1];
    if (name === undefined) return part;
    if (name.startsWith('!')) return `\${${name.slice(1)}}`;
    return Object.hasOwn(forms, name) ? forms[name] : { Ref: name };
  });
  return { 'Fn::Join': ['', parts] };
}

export function newWalk(
  sources: MaskedInputSources,
  nested: { stackChain: ReadonlySet<string>; shared: NestedShared } = {
    stackChain: new Set(),
    shared: newShared(),
  },
  covered?: ReadonlySet<string>
): Walk {
  return {
    ...(covered !== undefined && { covered }),
    sources,
    resources: isPlainObject(sources.template.Resources) ? sources.template.Resources : {},
    parameters: isPlainObject(sources.template.Parameters) ? sources.template.Parameters : {},
    taint: new Map(),
    inProgress: new Set(),
    stackChain: nested.stackChain,
    shared: nested.shared,
  };
}
