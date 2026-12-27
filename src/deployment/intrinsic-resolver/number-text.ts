/**
 * CloudFormation's `Fn::Join` and `Fn::Sub` write a Number / List<Number> parameter as the text it
 * was given (trimmed): `1.50` stays `1.50`, `007` stays `007` (#9493).
 */
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { declaresNoEcho } from '../noecho-declared.js';
import { rawParameterValues } from '../parameter-constraints.js';
import type { ResolverContext } from './context.js';
import { recordNoEchoParameterValue } from './parameter-secrets.js';
import { carryLogOnlyValuesCarriedBy } from '../secret-redaction.js';
import type { ParameterDefinition } from './support.js';

export type NumberParameterTexts = ReadonlyMap<string, string | readonly string[]>;

/** The text of each Number / List<Number> parameter, supplied or Default, as its binding trims it. */
export function numberParameterTexts(
  template: CloudFormationTemplate,
  supplied: Readonly<Record<string, string>> | undefined
): NumberParameterTexts | undefined {
  const cached = textsOf.get(template);
  if (cached !== undefined && cached.supplied === supplied) return cached.texts;
  const texts = textsIn(template, supplied);
  textsOf.set(template, { supplied, texts });
  return texts;
}

const textsOf = new WeakMap<
  object,
  { supplied: object | undefined; texts: NumberParameterTexts | undefined }
>();

function textsIn(
  template: CloudFormationTemplate,
  supplied: Readonly<Record<string, string>> | undefined
): NumberParameterTexts | undefined {
  const declared = template.Parameters;
  if (declared === null || typeof declared !== 'object') return undefined;
  let texts: Map<string, string | readonly string[]> | undefined;
  const raw = rawParameterValues(template, supplied);
  for (const [name, definition] of Object.entries(declared)) {
    const type = (definition as ParameterDefinition | undefined)?.Type;
    if (type !== 'Number' && type !== 'List<Number>') continue;
    const text = raw.get(name);
    if (text === undefined) continue;
    (texts ??= new Map()).set(
      name,
      type === 'Number' ? text : text.split(',').map((item) => item.trim())
    );
  }
  return texts;
}

/**
 * Per parameter, each text a text function writes otherwise than an earlier cdkd, with what that
 * one wrote: `String(number)`. It can hold a NoEcho value: never log it.
 */
export function numberSpellings(
  texts: NumberParameterTexts | undefined,
  parameters: Readonly<Record<string, unknown>> | undefined
): Map<string, Map<string, string>> {
  const spellings = new Map<string, Map<string, string>>();
  for (const name of texts?.keys() ?? []) {
    const text = textFor(texts, parameters, name);
    if (text === undefined) continue;
    const bound = parameters![name];
    const pairs: Array<[string, unknown]> =
      typeof text === 'string'
        ? [[text, bound]]
        : text.map((item, i) => [item, (bound as unknown[])[i]]);
    for (const [given, value] of pairs) {
      if (given === String(value)) continue;
      if (!spellings.has(name)) spellings.set(name, new Map());
      spellings.get(name)!.set(given, String(value));
    }
  }
  return spellings;
}

/** The texts and their spellings, only where some text is written otherwise than an earlier cdkd. */
export function numberTextsOf(
  template: CloudFormationTemplate,
  supplied: Readonly<Record<string, string>> | undefined,
  parameters: Readonly<Record<string, unknown>> | undefined
):
  | { numberTexts: { texts: NumberParameterTexts; spellings: Map<string, Map<string, string>> } }
  | undefined {
  const texts = numberParameterTexts(template, supplied);
  const spellings = numberSpellings(texts, parameters);
  return spellings.size === 0 ? undefined : { numberTexts: { texts: texts!, spellings } };
}

/** The text, only while the bound value is the number it gives (texts and values share their source). */
function textFor(
  texts: NumberParameterTexts | undefined,
  parameters: Readonly<Record<string, unknown>> | undefined,
  name: string
): string | readonly string[] | undefined {
  const text = texts?.get(name);
  if (text === undefined || parameters === undefined || !Object.hasOwn(parameters, name)) {
    return undefined;
  }
  const bound = parameters[name];
  if (typeof text === 'string') return Object.is(bound, Number(text)) ? text : undefined;
  return Array.isArray(bound) &&
    bound.length === text.length &&
    bound.every((item, i) => Object.is(item, Number(text[i])))
    ? text
    : undefined;
}

/**
 * The text `Fn::Join` / `Fn::Sub` write for a `Ref` to such a parameter. A NoEcho one's text is
 * recorded as its value is, so it stays masked wherever the number was.
 */
export function servedNumberText(
  resolver: IntrinsicFunctionResolver,
  node: unknown,
  context: ResolverContext
): string | readonly string[] | undefined {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return undefined;
  const keys = Object.keys(node);
  const name = (node as { Ref?: unknown }).Ref;
  if (keys.length !== 1 || typeof name !== 'string') return undefined;
  const text = textFor(context.numberParameterTexts, context.parameters, name);
  if (text === undefined) return undefined;
  const declared = context.template.Parameters;
  const definition = (
    declared != null && Object.hasOwn(declared, name) ? declared[name] : undefined
  ) as ParameterDefinition | undefined;
  // A parent's hidden value is masked by the needles it handed down, which now hold the text.
  if (context.inheritedSecrets !== undefined && context.recordedSecretValues !== undefined) {
    carryLogOnlyValuesCarriedBy(context.inheritedSecrets, context.recordedSecretValues, text);
  }
  if (declaresNoEcho(definition)) {
    recordNoEchoParameterValue(
      resolver,
      definition,
      typeof text === 'string' ? text : [...text],
      context
    );
  }
  return text;
}
