import type { CloudFormationTemplate } from '../types/resource.js';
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
 * The ONE entry every caller converting a property bag it SENDS or COMPARES
 * goes through (go-to-k/cdkd#7896): the deploy's resolved bag
 * (`deploy-engine/coerce-resolved.ts`), both diff sides, the update path's
 * record comparison, the #2790 refusal and its `cdkd diff` preview, `cdkd
 * import`, every rollback replay's create and update, and `cdkd drift
 * --revert`. `schema-scalar-coerce-callers.test.ts` fails on any other caller
 * of `coerceSchemaScalars` (the template-literal pre-flight aside).
 *
 * What it adds to the conversion, so no caller can forget it:
 *
 * - **The secret skip.** A top-level key a secret may have served
 *   (`possiblyMaskedKeys` over the caller's corpora: the resolution's recorded
 *   pairs, `NoEcho` needles, a nested child's inherited secrets) is left as
 *   resolved. The state redaction and every log masker find a secret by its
 *   TEXT; a conversion to a number would hide it. Its BOOLEAN leaves that
 *   hold no secret are still converted (`'True'` -> `true`, go-to-k/cdkd#8016):
 *   no secret's text is retyped, and a provider never receives a boolean
 *   string CloudFormation would have converted. Walked only when a corpus
 *   holds a maskable value: the walk recurses, and a bag too deep for it must
 *   reach the callers' own depth refusals.
 * - **A `Number` parameter's text** on a string member (see
 *   `CoerceOptions.numberParameters`).
 */
export async function convertScalars(
  resourceType: string,
  bag: Record<string, unknown>,
  scope: ScalarConversionScope = {}
): Promise<ScalarCoercionResult> {
  const corpora = scope.secretCorpora ?? [];
  // A corpus holding only derived secret text (go-to-k/cdkd#8016) counts too.
  const maskable = corpora.some(
    (corpus) =>
      corpus !== undefined && (hasMaskableValues(corpus) || derivedSecretTextOf(corpus).size > 0)
  );
  const skipKeys = maskable ? new Set(possiblyMaskedKeys(bag, corpora)) : undefined;
  const result = await coerceSchemaScalars(resourceType, bag, {
    ...(skipKeys && {
      skipKeys,
      // go-to-k/cdkd#8016: a boolean leaf of a skipped key is converted unless
      // it may itself be secret text, by the SAME predicate that chose the
      // key (`possiblyMaskedKeys`, over the leaf alone).
      secretLeaf: (value: unknown) => possiblyMaskedKeys({ leaf: value }, corpora).length > 0,
    }),
    ...(scope.numberParameters !== undefined && { numberParameters: scope.numberParameters }),
  });
  return resourceType === NESTED_STACK_TYPE
    ? withNestedStackParameterText(result, scope.numberParameters)
    : result;
}

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

/**
 * A nested stack row's `Parameters` is a string-valued map on the wire, which
 * the schema does not type, so the walk leaves it. Each scalar there is read
 * as the text the child receives: a number or boolean as `String()` (what
 * `extractParameters` hands the child; on the record side too, so a record an
 * older cdkd wrote with the number `7` compares equal to `"7"`), and a value
 * that is a `Ref` to a `Number` parameter as the parent parameter's TEXT
 * (`007`), as CloudFormation passes it.
 */
function withNestedStackParameterText(
  result: ScalarCoercionResult,
  numberParameters: ScalarConversionScope['numberParameters']
): ScalarCoercionResult {
  const resolved = result.properties['Parameters'];
  // Not skipped when a secret served an entry: the text is the very spelling
  // a masker holds for it (a log-only needle is `String(value)`), so reading
  // the number as its text only makes it findable, and both diff sides agree.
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

/** What a caller knows about the bag beyond its type: the secrets and parameters it was resolved with. */
export interface ScalarConversionScope {
  readonly secretCorpora?: ReadonlyArray<RecordedSecretValues | undefined>;
  readonly numberParameters?: {
    readonly template: Record<string, unknown>;
    readonly text: ReadonlyMap<string, string>;
    readonly conditions?: Readonly<Record<string, boolean>>;
  };
}

/**
 * A REPLAYED bag (a rollback's re-create or revert, `drift --revert`):
 * converted where CloudFormation would, a value it would refuse sent as
 * recorded. A replay re-applies what AWS held; refusing it would strand the
 * recovery over a value the forward deploy was allowed to send.
 */
export async function convertReplayedScalars(
  resourceType: string,
  bag: Record<string, unknown>,
  secretCorpora: ReadonlyArray<RecordedSecretValues | undefined>
): Promise<Record<string, unknown>> {
  return (await convertScalars(resourceType, bag, { secretCorpora })).properties;
}

/**
 * The bag every `provider.delete(...)` outside the providers receives
 * (go-to-k/cdkd#8038): the record converted as a replayed bag, so a record an
 * older cdkd wrote as the template spelled it (`'False'`) reaches the delete
 * readers as the boolean CloudFormation would have sent. The conversion is a
 * copy wherever a leaf changes (the record itself when none does), so the
 * record stays as written, and the caller records and logs nothing from it.
 * `secretCorpora` are the bags the delete's masker reads, so no text a
 * masker finds a secret by is retyped. A bag-less delete stays bag-less.
 * Check protection before conversion on every route (#8310), including when
 * a journal's delete bag differs from the record of the same resource.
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

/**
 * Each `Number` parameter's TEXT, as CloudFormation's `Ref` returns it: the
 * supplied value, else the template `Default` (a JSON number `Default` is
 * rendered by `String`, its text being gone after `JSON.parse`). A
 * `List<Number>` or an SSM-typed parameter is left out: its `Ref` is a list or
 * a looked-up value.
 */
export function numberParameterText(
  template: CloudFormationTemplate | undefined,
  supplied: Readonly<Record<string, unknown>> | undefined
): ReadonlyMap<string, string> {
  const text = new Map<string, string>();
  const declared = (template?.Parameters ?? {}) as Record<string, unknown>;
  for (const [name, definition] of Object.entries(declared)) {
    if (typeof definition !== 'object' || definition === null) continue;
    const def = definition as { Type?: unknown; Default?: unknown };
    if (def.Type !== 'Number') continue;
    if (supplied !== undefined && Object.hasOwn(supplied, name)) {
      const value = supplied[name];
      if (typeof value === 'string' || typeof value === 'number') text.set(name, String(value));
    } else if (typeof def.Default === 'string' || typeof def.Default === 'number') {
      text.set(name, String(def.Default));
    }
  }
  return text;
}

/** What `DiffCalculator.calculateDiff` converts both sides with (go-to-k/cdkd#7896). */
export interface DiffScalarConversion {
  readonly secretCorpora?: ReadonlyArray<RecordedSecretValues | undefined>;
  readonly parameterText?: ReadonlyMap<string, string>;
  readonly conditions?: Readonly<Record<string, boolean>>;
}

/**
 * `cdkd diff`'s scope: its secrets, the parameter text, and the conditions it
 * could evaluate (an unknown one pairs no `Fn::If`).
 */
export function diffScalarConversion(
  secretCorpora: ReadonlyArray<RecordedSecretValues | undefined>,
  template: CloudFormationTemplate | undefined,
  bound: {
    parameters: Readonly<Record<string, unknown>> | undefined;
    conditions: Readonly<Record<string, boolean>> | undefined;
    unknown: readonly string[];
  }
): DiffScalarConversion {
  const known =
    bound.conditions &&
    Object.fromEntries(
      Object.entries(bound.conditions).filter(([name]) => !bound.unknown.includes(name))
    );
  return {
    secretCorpora,
    parameterText: numberParameterText(template, bound.parameters),
    ...(known && { conditions: known }),
  };
}
