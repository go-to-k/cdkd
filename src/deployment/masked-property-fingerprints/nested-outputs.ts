import { mentionsDynamicReference } from '../secret-redaction/recorded-secrecy.js';
import { createHash } from 'node:crypto';
import type { CloudFormationTemplate } from '../../types/resource.js';
import { readsReference, textForm, spellsAnyReference } from '../encoded-reference-text.js';
import { declaresNoEcho } from '../noecho-declared.js';
import {
  canonicalJson,
  INPUT_FINGERPRINT_LAYOUT,
  INPUT_FINGERPRINT_PREFIX,
  maskedPropertyFingerprint,
  SPELLED_FINGERPRINT_LAYOUT,
  SPELLED_FINGERPRINT_PREFIX,
  TEXT_HALF_SEPARATOR,
} from './core.js';
import {
  carriesSecretValue,
  conditionClosure,
  getAttTarget,
  hasOpaqueAttributes,
  inputForm,
  intrinsicKey,
  isProven,
  isPlainObject,
  mapReadClass,
  NESTED_OUTPUT_PREFIX,
  NESTED_STACK_TYPE,
  newShared,
  newWalk,
  resolvedInput,
  subPlaceholders,
  taintOf,
  UnknownInput,
  type ChildTemplateLoader,
  type InputForm,
  type MaskedInputSources,
  type NestedShared,
  type NestedTemplate,
  type ParameterInput,
  type RepeatedProperty,
  type Taint,
  type Walk,
  type SpelledInput,
  spellsReference,
} from './input-walk.js';
import {
  passedValueTexts,
  valueTextDigest,
  valueTextOf,
  type SentVersions,
  type ValueText,
} from './value-text.js';
import { nestedRowParametersByName } from '../secret-redaction/nested-row-parameters.js';

const isNoValueRef = (form: unknown): boolean =>
  isPlainObject(form) && Object.keys(form).length === 1 && form['Ref'] === 'AWS::NoValue';

/**
 * `unread` (not readable this time) is neither compared nor hashed, so a transient read never
 * flips the hash.
 */
export type NestedOutputClass = 'clean' | 'secret' | 'unknown' | 'unread';

const NESTED_OUTPUT_ORDER: Readonly<Record<NestedOutputClass, number>> = {
  clean: 0,
  unread: 1,
  unknown: 2,
  secret: 3,
};

function worseOf(a: NestedOutputClass, b: NestedOutputClass): NestedOutputClass {
  return NESTED_OUTPUT_ORDER[a] >= NESTED_OUTPUT_ORDER[b] ? a : b;
}

const MAX_NESTED_OUTPUT_DEPTH = 32;
const MAX_NESTED_OUTPUT_STEPS = 10_000;

interface OutputScope {
  walk: Walk;
  childTemplate: ChildTemplateLoader;
  chain: readonly string[];
  rows: ReadonlySet<string>;
  key: string;
  shared: NestedShared;
}

function passedKey(passed: ReadonlyMap<string, PassedParameterClass>): string {
  return JSON.stringify([...passed.entries()]);
}

export function isNestedStackRow(logicalId: string, walk: Walk): boolean {
  if (!Object.hasOwn(walk.resources, logicalId)) return false;
  const definition = walk.resources[logicalId];
  return isPlainObject(definition) && definition['Type'] === NESTED_STACK_TYPE;
}

export function getAttAttribute(operand: unknown, target: string): string | undefined {
  if (Array.isArray(operand)) {
    return operand.length === 2 && typeof operand[1] === 'string' ? operand[1] : undefined;
  }
  return typeof operand === 'string' ? operand.slice(target.length + 1) : undefined;
}

function rowParameters(definition: unknown): Record<string, unknown> | 'unknown' {
  const properties = isPlainObject(definition) ? definition['Properties'] : undefined;
  if (properties === undefined) return {};
  if (!isPlainObject(properties)) return 'unknown';
  const parameters = properties['Parameters'];
  if (parameters === undefined) return {};
  if (!isPlainObject(parameters) || intrinsicKey(parameters) !== undefined) return 'unknown';
  return parameters;
}

function childParameterInputs(
  template: CloudFormationTemplate,
  passed: ReadonlyMap<string, PassedParameterClass>
): (name: string) => ParameterInput {
  const declared = isPlainObject(template.Parameters) ? template.Parameters : {};
  const inputs = new Map<string, ParameterInput>();
  for (const name of Object.keys(declared)) {
    const definition = declared[name] as unknown;
    const noEcho = isPlainObject(definition) && declaresNoEcho(definition);
    if (noEcho) {
      inputs.set(name, { kind: 'secret' });
    } else if (passed.has(name)) {
      const passedClass = passed.get(name);
      inputs.set(
        name,
        passedClass === 'clean'
          ? { kind: 'value', value: undefined }
          : passedClass === 'unknown'
            ? { kind: 'unknown' }
            : { kind: 'secret' }
      );
    } else if (
      isPlainObject(definition) &&
      Object.hasOwn(definition, 'Default') &&
      !carriesSecretValue(definition['Default'], [])
    ) {
      inputs.set(name, { kind: 'value', value: definition['Default'] });
    } else {
      inputs.set(name, { kind: 'secret' });
    }
  }
  return (name) => inputs.get(name) ?? { kind: 'secret' };
}

function taintClass(taint: Taint): NestedOutputClass {
  return taint === 'clean' ? 'clean' : taint === 'tainted' ? 'secret' : 'unread';
}

function closureClass(closure: ReturnType<typeof conditionClosure>): NestedOutputClass {
  if (closure.secret) return 'secret';
  if (closure.unknown) return 'unknown';
  return closure.unread ? 'unread' : 'clean';
}

async function childOutputClass(
  loaded: NestedTemplate | undefined,
  outputName: string,
  passed: ReadonlyMap<string, PassedParameterClass>,
  chain: readonly string[],
  shared: NestedShared
): Promise<NestedOutputClass> {
  if (loaded === undefined || !isPlainObject(loaded.template)) return 'unknown';
  const scopeKey = JSON.stringify([loaded.identity, passedKey(passed)]);
  const memoKey = JSON.stringify([scopeKey, outputName]);
  const memo = shared.outputs.get(memoKey);
  if (memo !== undefined) return memo;
  const outputClass = await classifyChildOutput(
    loaded,
    outputName,
    passed,
    chain,
    shared,
    scopeKey
  );
  shared.outputs.set(memoKey, outputClass);
  return outputClass;
}

async function classifyChildOutput(
  loaded: NestedTemplate,
  outputName: string,
  passed: ReadonlyMap<string, PassedParameterClass>,
  chain: readonly string[],
  shared: NestedShared,
  scopeKey: string
): Promise<NestedOutputClass> {
  if (++shared.steps > MAX_NESTED_OUTPUT_STEPS) return 'unknown';
  if (chain.includes(loaded.identity) || chain.length >= MAX_NESTED_OUTPUT_DEPTH) return 'unknown';
  const template = loaded.template;
  const outputs = isPlainObject(template.Outputs) ? template.Outputs : {};
  const output = outputs[outputName] as unknown;
  if (!isPlainObject(output) || !Object.hasOwn(output, 'Value')) return 'unknown';
  const scope: OutputScope = {
    walk: newWalk({
      template,
      parameterInput: childParameterInputs(template, passed),
      resolve: () => Promise.reject(new Error('a nested output is classified, never resolved')),
    }),
    childTemplate: loaded.childTemplate,
    chain: [...chain, loaded.identity],
    rows: new Set(),
    key: scopeKey,
    shared,
  };
  let outputClass: NestedOutputClass = 'clean';
  if (Object.hasOwn(output, 'Condition')) {
    const condition = output['Condition'];
    outputClass =
      typeof condition === 'string'
        ? closureClass(conditionClosure(condition, scope.walk))
        : 'unknown';
  }
  return worseOf(outputClass, await expressionClass(output['Value'], scope));
}

function nameClass(name: string, scope: OutputScope): NestedOutputClass {
  if (name.startsWith('AWS::')) return 'clean';
  const walk = scope.walk;
  if (Object.hasOwn(walk.resources, name)) return taintClass(taintOf(name, walk));
  if (Object.hasOwn(walk.parameters, name)) {
    const input = walk.sources.parameterInput(name);
    return input.kind === 'value' ? 'clean' : input.kind === 'secret' ? 'secret' : 'unread';
  }
  return 'secret';
}

async function attributeClass(
  target: string,
  attribute: string | undefined,
  scope: OutputScope
): Promise<NestedOutputClass> {
  const walk = scope.walk;
  if (!Object.hasOwn(walk.resources, target)) return 'secret';
  if (isNestedStackRow(target, walk)) {
    if (attribute === undefined || !attribute.startsWith(NESTED_OUTPUT_PREFIX)) return 'unknown';
    if (scope.rows.has(target)) return 'unknown';
    const parameters = rowParameters(walk.resources[target]);
    if (parameters === 'unknown') return 'unknown';
    const rowKey = JSON.stringify([scope.key, target]);
    let passed = scope.shared.rowsPassed.get(rowKey);
    if (passed === undefined) {
      const inner: OutputScope = { ...scope, rows: new Set([...scope.rows, target]) };
      const classes = new Map<string, PassedParameterClass>();
      for (const [name, expression] of Object.entries(parameters)) {
        const passedClass = await expressionClass(expression, inner);
        classes.set(
          name,
          passedClass === 'clean' ? 'clean' : passedClass === 'unread' ? 'unknown' : 'secret'
        );
      }
      scope.shared.rowsPassed.set(rowKey, classes);
      passed = classes;
    }
    let loaded: NestedTemplate | undefined;
    try {
      loaded = scope.childTemplate(target);
    } catch {
      loaded = undefined;
    }
    return childOutputClass(
      loaded,
      attribute.slice(NESTED_OUTPUT_PREFIX.length),
      passed,
      scope.chain,
      scope.shared
    );
  }
  if (hasOpaqueAttributes(target, walk)) return 'unknown';
  return taintClass(taintOf(target, walk));
}

/** No `Promise.all`: the memo and step budget must be spent in template order. */
async function expressionClass(value: unknown, scope: OutputScope): Promise<NestedOutputClass> {
  if (typeof value === 'string') {
    return mentionsDynamicReference(value) ? 'secret' : 'clean';
  }
  const all = async (values: readonly unknown[]): Promise<NestedOutputClass> => {
    let result: NestedOutputClass = 'clean';
    for (const element of values) result = worseOf(result, await expressionClass(element, scope));
    return result;
  };
  if (Array.isArray(value)) return all(value);
  if (!isPlainObject(value)) return 'clean';
  const key = intrinsicKey(value);
  if (key === undefined) return all(Object.values(value));
  const operand = value[key];
  switch (key) {
    case 'Ref':
      return typeof operand === 'string' ? nameClass(operand, scope) : 'unknown';
    case 'Fn::GetAtt': {
      const target = getAttTarget(operand);
      if (target === undefined) return 'secret';
      const attribute = getAttAttribute(operand, target);
      const nameInput =
        attribute === undefined && Array.isArray(operand) ? await all(operand.slice(1)) : 'clean';
      return worseOf(nameInput, await attributeClass(target, attribute, scope));
    }
    case 'Fn::Sub': {
      const text = Array.isArray(operand) ? operand[0] : operand;
      if (typeof text !== 'string')
        return worseOf('unknown', await expressionClass(operand, scope));
      const vars = Array.isArray(operand) && isPlainObject(operand[1]) ? operand[1] : {};
      let result: NestedOutputClass = mentionsDynamicReference(text) ? 'secret' : 'clean';
      result = worseOf(result, await all(Object.values(vars)));
      for (const name of subPlaceholders(text)) {
        if (Object.hasOwn(vars, name)) continue;
        const dot = name.indexOf('.');
        result = worseOf(
          result,
          dot > 0 && !name.startsWith('AWS::')
            ? await attributeClass(name.slice(0, dot), name.slice(dot + 1), scope)
            : nameClass(name, scope)
        );
      }
      return result;
    }
    case 'Fn::If': {
      if (!Array.isArray(operand) || operand.length !== 3 || typeof operand[0] !== 'string') {
        return worseOf('unknown', await expressionClass(operand, scope));
      }
      return worseOf(
        closureClass(conditionClosure(operand[0], scope.walk)),
        await all(operand.slice(1))
      );
    }
    case 'Fn::ImportValue':
    case 'Fn::GetStackOutput':
      return 'secret';
    case 'Fn::FindInMap': {
      const read = mapReadClass(operand, scope.walk.sources.template);
      if (read === 'unknown') return worseOf('unknown', await all([operand]));
      return worseOf(read, await all((operand as unknown[]).slice(1)));
    }
    default:
      return expressionClass(operand, scope);
  }
}

export async function nestedStackOutputClass(
  stackLogicalId: string,
  attribute: string | undefined,
  sources: MaskedInputSources
): Promise<NestedOutputClass> {
  return stackOutputClass(stackLogicalId, attribute, newWalk(sources));
}

async function stackOutputClass(
  stackLogicalId: string,
  attribute: string | undefined,
  walk: Walk
): Promise<NestedOutputClass> {
  const loader = walk.sources.childTemplate;
  if (loader === undefined || !isNestedStackRow(stackLogicalId, walk)) return 'unknown';
  if (attribute === undefined || !attribute.startsWith(NESTED_OUTPUT_PREFIX)) return 'unknown';
  if (walk.stackChain.has(stackLogicalId)) return 'unknown';
  const parameters = rowParameters(walk.resources[stackLogicalId]);
  if (parameters === 'unknown') return 'unknown';
  let passed = walk.shared.passed.get(stackLogicalId);
  if (passed === undefined) {
    if (++walk.shared.steps > MAX_NESTED_OUTPUT_STEPS) return 'unknown';
    passed = await classifyPassed(parameters, walk.sources, {
      stackChain: new Set([...walk.stackChain, stackLogicalId]),
      shared: walk.shared,
    });
    walk.shared.passed.set(stackLogicalId, passed);
  }
  let loaded: NestedTemplate | undefined;
  try {
    loaded = loader(stackLogicalId);
  } catch {
    loaded = undefined;
  }
  return childOutputClass(
    loaded,
    attribute.slice(NESTED_OUTPUT_PREFIX.length),
    passed,
    [],
    walk.shared
  );
}

export async function nestedOutputInput(
  stackLogicalId: string,
  attribute: string | undefined,
  node: unknown,
  walk: Walk
): Promise<InputForm> {
  const outputClass = await stackOutputClass(stackLogicalId, attribute, walk);
  if (outputClass === 'unread') throw new UnknownInput();
  if (outputClass !== 'clean') return { form: node, concrete: false };
  return resolvedInput(node, walk);
}

export interface SpelledTexts {
  /** One digest per kept input, taken or not. */
  entry: string;
  /**
   * The digests of the inputs the property takes, each also as it is recorded where its reference
   * could not be named. Compare only; never record.
   */
  used: ReadonlyArray<{ digest: string; unnamed: string }>;
  /** Digest of what the whole value is written from. */
  value?:
    | {
        digest: string;
        closed: boolean;
        undecided: boolean;
        passed: string | undefined;
        versions: SentVersions | undefined;
      }
    | undefined;
}

const UNNAMED_DIGEST = '?';

export const isUnnamed = (digest: string): boolean => digest.startsWith(UNNAMED_DIGEST);
export async function maskedInputFingerprint(
  templateValue: unknown,
  sources: MaskedInputSources
): Promise<string | undefined> {
  return (await maskedInputWalk(templateValue, sources))?.fingerprint;
}

function spelledTexts(
  spelled: readonly SpelledInput[],
  text: ValueText | undefined
): SpelledTexts | undefined {
  if (spelled.length === 0 && text === undefined) return undefined;
  const hash = (value: object): string =>
    createHash('sha256')
      .update(canonicalJson({ layout: SPELLED_FINGERPRINT_LAYOUT, ...value }))
      .digest('hex');
  const unnamed = ({ node }: SpelledInput): string => `${UNNAMED_DIGEST}${hash({ node })}`;
  const named = ({ node, text }: SpelledInput): string => hash({ node, text });
  const digests = spelled.map((input) =>
    input.text === undefined ? unnamed(input) : named(input)
  );
  const value = text && {
    digest: valueTextDigest(text),
    closed: text.closed,
    undecided: text.undecided === true,
    passed: text.passed,
    versions: text.versions,
  };
  return {
    entry: `${SPELLED_FINGERPRINT_PREFIX}${[...[...new Set(digests)].sort(), value?.digest, value?.passed].filter((digest) => digest !== undefined).join(',')}`,
    value,
    used: spelled
      .filter((input) => input.used && input.text !== undefined)
      .map((input) => ({ digest: named(input), unnamed: unnamed(input) })),
  };
}

export async function maskedInputWalk(
  templateValue: unknown,
  sources: MaskedInputSources,
  covered?: ReadonlySet<string>
): Promise<
  | {
      fingerprint: string;
      legacy?: string;
      repeats: readonly RepeatedProperty[];
      form: unknown;
      proven: boolean;
      spelled: SpelledTexts | undefined;
    }
  | undefined
> {
  let part: InputForm;
  let legacy: InputForm | undefined;
  const walk = (): Walk => newWalk(sources, undefined, covered);
  const echoed: RepeatedProperty[] = [];
  const spelled: SpelledInput[] = [];
  try {
    part = await inputForm(templateValue, { ...walk(), echoed, spelled });
    if (echoed.length > 0) legacy = await inputForm(templateValue, walk());
  } catch (error) {
    if (error instanceof UnknownInput) return undefined;
    throw error;
  }
  return {
    fingerprint: inputFingerprintOf(part.form, templateValue),
    ...(legacy !== undefined && { legacy: inputFingerprintOf(legacy.form, templateValue) }),
    repeats: echoed,
    form: part.form,
    proven: covered !== undefined && isProven(part),
    spelled: spelledTexts(spelled, valueTextOf(templateValue, sources)),
  };
}

export async function everyOtherInputConcrete(
  templateValue: unknown,
  sources: MaskedInputSources,
  textsCompared = true
): Promise<boolean> {
  try {
    return (
      await inputForm(templateValue, {
        ...newWalk(sources),
        tokensConcrete: true,
        ...(textsCompared && { spelledConcrete: true }),
      })
    ).concrete;
  } catch {
    return false;
  }
}

export async function everyOtherInputProven(
  templateValue: unknown,
  sources: MaskedInputSources,
  covered: ReadonlySet<string>
): Promise<boolean> {
  try {
    return isProven(
      await inputForm(templateValue, {
        ...newWalk(sources, undefined, covered),
        tokensConcrete: true,
        echoed: [],
        provesRepeats: true,
      })
    );
  } catch {
    return false;
  }
}

function inputFingerprintOf(form: unknown, templateValue: unknown): string {
  const digest = createHash('sha256')
    .update(canonicalJson({ layout: INPUT_FINGERPRINT_LAYOUT, value: form }))
    .digest('hex');
  return `${INPUT_FINGERPRINT_PREFIX}${digest}${TEXT_HALF_SEPARATOR}${maskedPropertyFingerprint(templateValue)}`;
}

export async function maskedInputBinding(
  templateValue: unknown,
  sources: MaskedInputSources,
  covered: ReadonlySet<string>
): Promise<string | undefined> {
  return (await maskedInputProof(templateValue, sources, covered))?.fingerprint;
}

export async function maskedInputProof(
  templateValue: unknown,
  sources: MaskedInputSources,
  covered: ReadonlySet<string>
): Promise<{ fingerprint: string; form: unknown } | undefined> {
  const walked = await maskedInputWalk(templateValue, sources, covered);
  return walked?.proven === true
    ? { fingerprint: walked.fingerprint, form: walked.form }
    : undefined;
}

/** `'held'`: a secret of which an earlier cdkd passed the text, so rotating it is no change. */
export type PassedParameterClass = 'clean' | 'secret' | 'held' | 'unknown';

const textsOfClasses = new WeakMap<object, Map<string, ValueText>>();

/** What the parent wrote each parameter from; travels with the classes. */
export function passedTextsOf(
  classes: ReadonlyMap<string, PassedParameterClass> | undefined
): ReadonlyMap<string, ValueText> | undefined {
  return classes && textsOfClasses.get(classes);
}

/** `versionsOf` reads what the parent's record tells of the secrets a text names. */
export function notePassedVersions(
  classes: ReadonlyMap<string, PassedParameterClass>,
  versionsOf: (text: unknown) => SentVersions | undefined
): void {
  const texts = textsOfClasses.get(classes);
  for (const [name, text] of texts ?? []) {
    const own = versionsOf(text.text);
    const { versions: above, ...rest } = text;
    const versions = own === 'moved' || above === 'moved' ? 'moved' : (own ?? above);
    texts!.set(name, { ...rest, ...(versions && { versions }) });
  }
}

export async function classifyPassedParameters(
  rowParameters: unknown,
  sources: MaskedInputSources
): Promise<Map<string, PassedParameterClass>> {
  const parameters = nestedRowParametersByName(rowParameters);
  const classes = await classifyPassed(parameters, sources, {
    stackChain: new Set(),
    shared: newShared(),
  });
  textsOfClasses.set(classes, passedValueTexts(parameters, sources));
  for (const [name, passed] of classes) {
    if (passed !== 'secret') continue;
    const held = await inputForm(parameters![name], {
      ...newWalk(sources),
      heldConcrete: true,
    }).catch(() => undefined);
    if (held?.concrete === true) classes.set(name, 'held');
  }
  return classes;
}

async function classifyPassed(
  parameters: unknown,
  sources: MaskedInputSources,
  nested: { stackChain: ReadonlySet<string>; shared: NestedShared }
): Promise<Map<string, PassedParameterClass>> {
  const classes = new Map<string, PassedParameterClass>();
  if (!isPlainObject(parameters)) return classes;
  for (const [name, expression] of Object.entries(parameters)) {
    let passedClass: PassedParameterClass;
    try {
      const walked = await inputForm(expression, newWalk(sources, nested));
      if (isNoValueRef(walked.form)) continue;
      passedClass = walked.concrete ? 'clean' : 'secret';
    } catch {
      passedClass = 'unknown';
    }
    classes.set(name, passedClass);
  }
  return classes;
}

/**
 * What each passed parameter spells, with the texts of the references in it. A child cannot tell
 * from a masked value that its parent now reads another secret.
 */
export async function passedParameterTextsFor(
  rowParameters: unknown,
  sources: MaskedInputSources
): Promise<Map<string, unknown>> {
  const texts = new Map<string, unknown>();
  const parameters = nestedRowParametersByName(rowParameters);
  if (parameters === undefined) return texts;
  for (const [name, expression] of Object.entries(parameters)) {
    try {
      const { form } = await inputForm(expression, { ...newWalk(sources), spelledInForm: true });
      if (spellsReference(form)) texts.set(name, form);
      else {
        let told = true;
        const held = {
          template: sources.template,
          conditions: sources.conditions,
          parameter: (parameter: string) => {
            const input = sources.parameterInput(parameter);
            if (input.kind === 'value') return input.value;
            if (input.kind === 'secret' && typeof input.spelled === 'string') return input.spelled;
            told = false;
            return undefined;
          },
          resolve: async (node: unknown) => {
            told = false;
            return (await sources.resolve(node)).value;
          },
        };
        if (!readsReference(expression, held)) continue;
        const none = { value: undefined };
        const { value: text } = await textForm(expression, held).catch(() => none);
        // Known to hold no reference: an earlier parent that passed one is a change.
        if (told && text !== undefined && !spellsAnyReference(text)) continue;
        const { value } = await textForm(expression, { ...held, asSent: true }).catch(() => none);
        if (value !== undefined) texts.set(name, value);
      }
    } catch (error) {
      if (!(error instanceof UnknownInput)) throw error;
    }
  }
  return texts;
}

/**
 * Keyed by the per-resource secrets bag, which `NestedStackProvider` reads through
 * `getCurrentResourceSecrets`.
 */
const passedParameterClasses = new WeakMap<object, ReadonlyMap<string, PassedParameterClass>>();

export function recordPassedParameterClasses(
  bag: object,
  classes: ReadonlyMap<string, PassedParameterClass>
): void {
  passedParameterClasses.set(bag, classes);
}

export function passedParameterClassesOf(
  bag: object | undefined
): ReadonlyMap<string, PassedParameterClass> | undefined {
  return bag === undefined ? undefined : passedParameterClasses.get(bag);
}

const passedInDoubt = new WeakSet<object>();

/** An earlier run may have passed the nested stack other secrets than its row records. */
export function notePassedInDoubt(bag: object): void {
  passedInDoubt.add(bag);
}

export const isPassedInDoubt = (bag: object | undefined): boolean =>
  bag !== undefined && passedInDoubt.has(bag);

const passedParameterTexts = new WeakMap<object, ReadonlyMap<string, unknown>>();

export function recordPassedParameterTexts(bag: object, texts: ReadonlyMap<string, unknown>): void {
  passedParameterTexts.set(bag, texts);
}

export function passedParameterTextsOf(
  bag: object | undefined
): ReadonlyMap<string, unknown> | undefined {
  return bag === undefined ? undefined : passedParameterTexts.get(bag);
}
