import type { CloudFormationTemplate } from '../types/resource.js';
import { boundParameterText } from '../utils/parameter-types.js';
import { assertNoUnmeasuredProtection } from '../provisioning/unmeasured-protection.js';
import type { RecordedSecretValues } from './secret-redaction.js';
import { hasMaskableValues } from './secret-redaction.js';
import { possiblyMaskedKeys } from './masked-property-fingerprints.js';
import { derivedSecretTextOf } from './secret-redaction/consumed-references.js';
import {
  coerceSchemaScalars,
  numberParameterTextOf,
  type ScalarCoercionResult,
} from '../provisioning/schema-scalar-coerce.js';

/**
 * Skip secret-served keys: maskers find secrets by text, so numeric conversion would hide them.
 * Send all bags through here.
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
  const result = await coerceSchemaScalars(resourceType, bag, {
    ...(skipKeys && {
      skipKeys,
      secretLeaf: (value: unknown) => possiblyMaskedKeys({ leaf: value }, corpora).length > 0,
    }),
    ...(scope.numberParameters !== undefined && { numberParameters: scope.numberParameters }),
  });
  return resourceType === NESTED_STACK_TYPE
    ? withNestedStackParameterText(result, scope.numberParameters)
    : result;
}

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

function withNestedStackParameterText(
  result: ScalarCoercionResult,
  numberParameters: ScalarConversionScope['numberParameters']
): ScalarCoercionResult {
  const resolved = result.properties['Parameters'];
  // Convert even if secret-served: maskers hold the String(value) spelling, so this only makes it
  // findable.
  if (!isRecord(resolved)) return result;
  const declared = numberParameters?.template['Parameters'];
  let parameters: Record<string, unknown> | undefined;
  for (const [name, value] of Object.entries(resolved)) {
    if (typeof value !== 'number' && typeof value !== 'boolean') continue;
    const text =
      (typeof value === 'number' &&
      numberParameters &&
      isRecord(declared) &&
      Object.hasOwn(declared, name)
        ? numberParameterTextOf(declared[name], numberParameters.text, numberParameters.conditions)
        : undefined) ?? String(value);
    (parameters ??= { ...resolved })[name] = text;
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

/** What a resource is sent for the property at `path`, which `source` resolves to `value` for. */
export async function propertyValueAsSent(
  template: CloudFormationTemplate,
  { logicalId, path, source }: { logicalId: string; path: readonly string[]; source: unknown },
  value: unknown,
  scope: {
    secretCorpora: ReadonlyArray<RecordedSecretValues | undefined>;
    supplied: Readonly<Record<string, unknown>> | undefined;
    conditions?: Readonly<Record<string, boolean>> | undefined;
  }
): Promise<unknown> {
  const definition = Object.hasOwn(template.Resources, logicalId)
    ? template.Resources[logicalId]
    : undefined;
  if (definition === undefined) return value;
  const at = (leaf: unknown): Record<string, unknown> =>
    path.reduceRight((below, name) => ({ [name]: below }), leaf) as Record<string, unknown>;
  const { properties } = await convertScalars(definition.Type, at(value), {
    secretCorpora: scope.secretCorpora,
    numberParameters: {
      template: at(source),
      text: numberParameterText(template, scope.supplied),
      ...(scope.conditions !== undefined && { conditions: scope.conditions }),
    },
  });
  return path.reduce(
    (node: unknown, name) => (isRecord(node) ? node[name] : undefined),
    properties
  );
}

export interface DiffScalarConversion {
  readonly secretCorpora?: ReadonlyArray<RecordedSecretValues | undefined>;
  readonly parameterText?: ReadonlyMap<string, string>;
  readonly conditions?: Readonly<Record<string, boolean>>;
}

export function diffScalarConversion(
  secretCorpora: ReadonlyArray<RecordedSecretValues | undefined>,
  template: CloudFormationTemplate | undefined,
  bound: {
    parameters: Readonly<Record<string, unknown>> | undefined;
    conditions: Readonly<Record<string, boolean>> | undefined;
    unknown: readonly string[];
    asGiven?: boolean;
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
  };
}
