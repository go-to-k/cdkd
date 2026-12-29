import type { CloudFormationTemplate } from '../types/resource.js';
import { boundParameterText } from '../utils/parameter-types.js';
import { assertNoUnmeasuredProtection } from '../provisioning/unmeasured-protection.js';
import type { RecordedSecretValues } from './secret-redaction.js';
import { hasMaskableValues, recordLogOnlyValue } from './secret-redaction.js';
import { isCustomResourceType } from '../provisioning/custom-resource-secure-references.js';
import { possiblyMaskedKeys } from './masked-property-fingerprints.js';
import { derivedSecretTextOf } from './secret-redaction/consumed-references.js';
import { nestedRowParametersByName } from './secret-redaction/nested-row-parameters.js';
import {
  coerceSchemaScalars,
  numberParameterRefOf,
  numberParameterTextOf,
  withGivenNumberTexts,
  type ScalarCoercionResult,
} from '../provisioning/schema-scalar-coerce.js';

/**
 * Skip secret-served keys: maskers find secrets by text, so numeric conversion would hide them.
 * The text a NoEcho Number is sent as joins the number's in the bag. Send all bags through here.
 */
export async function convertScalars(
  resourceType: string,
  bag: Record<string, unknown>,
  scope: ScalarConversionScope = {}
): Promise<ScalarCoercionResult> {
  const corpora = scope.secretCorpora ?? [];
  // Walk only if a corpus is maskable: the walk recurses, and too-deep bags must reach the
  // callers' own depth refusals.
  const maskable = corpora.some(
    (corpus) =>
      corpus !== undefined && (hasMaskableValues(corpus) || derivedSecretTextOf(corpus).size > 0)
  );
  const skipKeys = maskable ? new Set(possiblyMaskedKeys(bag, corpora)) : undefined;
  const held = scope.numberParameters?.childSecrets;
  const result = await coerceSchemaScalars(resourceType, bag, {
    ...(held && {
      onNumberText: (parameter: string, text: string) => {
        if (held.fed(parameter, parameter)) recordLogOnlyValue(held.bag, text);
      },
    }),
    ...(skipKeys && {
      skipKeys,
      secretLeaf: (value: unknown) => possiblyMaskedKeys({ leaf: value }, corpora).length > 0,
    }),
    ...(scope.numberParameters !== undefined && { numberParameters: scope.numberParameters }),
  });
  const { given, template, conditions } = scope.numberParameters ?? {};
  if (given !== undefined && given.size > 0 && isCustomResourceType(resourceType)) {
    return {
      ...result,
      properties: withGivenNumberTexts(result.properties, template, given, conditions) as Record<
        string,
        unknown
      >,
    };
  }
  return resourceType === NESTED_STACK_TYPE
    ? withNestedStackParameterText(result, scope.numberParameters)
    : result;
}

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

/** The secrets of one resource, and which parameters a NoEcho source feeds. */
export interface NestedChildSecrets {
  readonly bag: RecordedSecretValues;
  readonly fed: (childParameter: string, parentParameter: string) => boolean;
}

/**
 * Every route handing a nested stack its parent's values passes a Number parameter `Ref`'d by the
 * row as the text it was given, as CloudFormation does. The masks hold `String(number)`, so a
 * NoEcho-fed text is added to the child's bag; never by value, which a public Number can share.
 */
export function nestedStackNumberTexts(
  resolved: Readonly<Record<string, unknown>>,
  rowParameters: unknown,
  text: ReadonlyMap<string, string> | undefined,
  conditions?: Readonly<Record<string, boolean>>,
  secrets?: NestedChildSecrets
): Readonly<Record<string, unknown>> {
  if (text === undefined || text.size === 0) return resolved;
  // A block the NoEcho readers cannot split without verdicts keeps the number, which the masks hold.
  if (nestedRowParametersByName(rowParameters) === undefined) return resolved;
  const sent = nestedRowParametersByName(rowParameters, conditions);
  if (sent === undefined) return resolved;
  let out: Record<string, unknown> | undefined;
  for (const [name, value] of Object.entries(resolved)) {
    if (typeof value !== 'number' || !Object.hasOwn(sent, name)) continue;
    const given = numberParameterTextOf(sent[name], text, conditions);
    if (given === undefined) continue;
    setOwn((out ??= { ...resolved }), name, given);
    const source = numberParameterRefOf(sent[name], conditions);
    if (secrets !== undefined && source !== undefined && secrets.fed(name, source)) {
      recordLogOnlyValue(secrets.bag, given);
    }
  }
  return out ?? resolved;
}

/** A parameter may be named `__proto__`. */
function setOwn(record: Record<string, unknown>, name: string, value: unknown): void {
  Object.defineProperty(record, name, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function withNestedStackParameterText(
  result: ScalarCoercionResult,
  numberParameters: ScalarConversionScope['numberParameters']
): ScalarCoercionResult {
  const resolved = result.properties['Parameters'];
  // Convert even if secret-served: maskers hold the String(value) spelling, so this only makes it
  // findable.
  if (!isRecord(resolved)) return result;
  const texts = nestedStackNumberTexts(
    resolved,
    numberParameters?.template['Parameters'],
    numberParameters?.text,
    numberParameters?.conditions,
    numberParameters?.childSecrets
  );
  let parameters = texts === resolved ? undefined : (texts as Record<string, unknown>);
  for (const [name, value] of Object.entries(texts)) {
    if (typeof value === 'number' || typeof value === 'boolean') {
      setOwn((parameters ??= { ...texts }), name, String(value));
    }
  }
  return parameters === undefined
    ? result
    : { ...result, properties: { ...result.properties, Parameters: parameters } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface ScalarConversionScope {
  readonly secretCorpora?: ReadonlyArray<RecordedSecretValues | undefined>;
  readonly numberParameters?: {
    readonly template: Record<string, unknown>;
    readonly text: ReadonlyMap<string, string>;
    readonly conditions?: Readonly<Record<string, boolean>>;
    readonly childSecrets?: NestedChildSecrets;
    /** `givenNumberTexts`: what a custom resource is handed. None is a secret's. */
    readonly given?: ReadonlyMap<string, string | readonly string[]> | undefined;
  };
}

/**
 * On replay, a value CloudFormation would refuse is sent as recorded, not rejected: refusing it
 * would strand the recovery.
 */
export async function convertReplayedScalars(
  resourceType: string,
  bag: Record<string, unknown>,
  secretCorpora: ReadonlyArray<RecordedSecretValues | undefined>
): Promise<Record<string, unknown>> {
  return (await convertScalars(resourceType, bag, { secretCorpora })).properties;
}

/**
 * Check protection before conversion on every route, even when a journal's delete bag differs from
 * the state record.
 */
export async function convertDeleteBag(
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  secretCorpora: ReadonlyArray<RecordedSecretValues | undefined>,
  record?: { properties?: unknown; observedProperties?: unknown }
): Promise<Record<string, unknown> | undefined> {
  assertNoUnmeasuredProtection(
    resourceType,
    properties,
    record?.properties === properties ? undefined : record?.properties,
    record?.observedProperties
  );
  return properties === undefined
    ? undefined
    : convertReplayedScalars(resourceType, properties, secretCorpora);
}

export function numberParameterText(
  template: CloudFormationTemplate | undefined,
  supplied: Readonly<Record<string, unknown>> | undefined,
  /** The text untrimmed, as every cdkd before #9422 bound it. */
  asGiven?: boolean
): ReadonlyMap<string, string> {
  const bind = (value: string): string => (asGiven === true ? value : boundParameterText(value));
  const text = new Map<string, string>();
  const declared = (template?.Parameters ?? {}) as Record<string, unknown>;
  for (const [name, definition] of Object.entries(declared)) {
    if (typeof definition !== 'object' || definition === null) continue;
    const def = definition as { Type?: unknown; Default?: unknown };
    if (def.Type !== 'Number') continue;
    if (supplied !== undefined && Object.hasOwn(supplied, name)) {
      const value = supplied[name];
      if (typeof value === 'string' || typeof value === 'number') {
        text.set(name, bind(String(value)));
      }
    } else if (typeof def.Default === 'string' || typeof def.Default === 'number') {
      text.set(name, bind(String(def.Default)));
    }
  }
  return text;
}

/**
 * The texts that spell each `NoEcho` Number, under every one of them: a property is sent as the
 * given one, and an attribute may return the number.
 */
export function numberSpellings(
  noEchoNames: Iterable<string>,
  values: Readonly<Record<string, unknown>> | undefined,
  numberText: ReadonlyMap<string, string>
): ReadonlyMap<string, ReadonlySet<string>> {
  const out = new Map<string, Set<string>>();
  for (const name of noEchoNames) {
    const value = values !== undefined && Object.hasOwn(values, name) ? values[name] : undefined;
    for (const number of Array.isArray(value) ? value : [value]) {
      if (typeof number !== 'number') continue;
      const texts = [String(number), ...(value === number ? [numberText.get(name)] : [])].filter(
        (text) => text !== undefined
      );
      for (const text of texts) out.set(text, new Set([...(out.get(text) ?? []), ...texts]));
    }
  }
  return out;
}

export interface DiffScalarConversion {
  readonly secretCorpora?: ReadonlyArray<RecordedSecretValues | undefined>;
  readonly parameterText?: ReadonlyMap<string, string>;
  readonly conditions?: Readonly<Record<string, boolean>>;
  readonly given?: ReadonlyMap<string, string | readonly string[]> | undefined;
}

export function diffScalarConversion(
  secretCorpora: ReadonlyArray<RecordedSecretValues | undefined>,
  template: CloudFormationTemplate | undefined,
  bound: {
    parameters: Readonly<Record<string, unknown>> | undefined;
    conditions: Readonly<Record<string, boolean>> | undefined;
    unknown: readonly string[];
    asGiven?: boolean;
    given?: DiffScalarConversion['given'];
  }
): DiffScalarConversion {
  const known =
    bound.conditions &&
    Object.fromEntries(
      Object.entries(bound.conditions).filter(([name]) => !bound.unknown.includes(name))
    );
  return {
    secretCorpora,
    parameterText: numberParameterText(template, bound.parameters, bound.asGiven),
    ...(known && { conditions: known }),
    given: bound.given,
  };
}
