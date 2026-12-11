/**
 * Send a template scalar in the type its resource schema declares, as
 * CloudFormation does, and refuse the ones CloudFormation refuses
 * (go-to-k/cdkd#7896).
 *
 * CloudFormation reads every template scalar as text and converts it to the
 * schema's type before a handler runs, so `PriceMultiplier: 2` on a schema
 * `string` member deploys, and so does `EvaluationPeriods: "2"` on an
 * `integer` one. cdkd sent the value as written: an SDK provider failed with a
 * `SerializationException`, Cloud Control with `Model validation failed
 * (#/X: expected type: String, found: Integer)` (Cloud Control converts
 * nothing). CDK's typed L1 classes never emit a mismatch; a `CfnInclude`
 * template, a hand-written `--app cdk.out` or a `Ref` to a `Number` parameter
 * can.
 *
 * ## What CloudFormation converts (measured, us-east-1, 2026-12-09)
 *
 * - to `string`: a number (`123` -> `"123"`, `1.50` -> `"1.5"`, `-0.5`) and a
 *   boolean (`true` -> `"true"`).
 * - to `integer`: a string of decimal digits with an optional sign (`"2"`,
 *   `"02"`, `"+2"`). REFUSED: `"2.0"`, `"2e0"`, `" 2"`, `"abc"`, a non-integer
 *   number (`2.5`) and a boolean.
 * - to `number`: a decimal string with optional sign, fraction and exponent
 *   (`"5.5"`, `"-3"`, `"1e1"`, `".5"`, `"5."`, `"+1.5"`). REFUSED: `"abc"`,
 *   `" 5"`, `"NaN"`, `"Infinity"`, `"0x10"`.
 * - to `boolean`: `"true"` / `"false"` in any case. REFUSED: `"yes"`, `"0"`,
 *   `0`, `" true"`.
 *
 * ## What cdkd cannot reproduce, and refuses instead
 *
 * CloudFormation renders a number as the template SPELLED it (Java's
 * `Double.toString` for a decimal literal, so `2.0` -> `"2.0"`, `1e21` ->
 * `"1.0E21"`; the digits of a big integer literal). cdkd sees the number
 * `JSON.parse` made, so it renders every integer-valued number as its digits:
 * a template `2.0` becomes `"2"` (CloudFormation: `"2.0"`, measured), `1.5e7`
 * `"15000000"` and `-0` `"0"` (not measured; CloudFormation would follow the
 * spelling). Refusing those would refuse the issue's own `2`, which `JSON.parse`
 * cannot tell from `2.0`. It REFUSES, rather than send
 * text CloudFormation would not, an integer beyond 2^53 and a fraction
 * outside `[0.001, 10^7)`, where the two renderings part. Quoting the value
 * in the template is the remedy the refusal names. Digits beyond 2^53 are
 * refused on an integer AND a number member (never sent rounded), and a
 * number text that overflows (`"1e400"`) is refused as unmeasured. Each
 * refusal carries its `reason`, so the message never claims CloudFormation
 * refuses a value it accepts.
 *
 * cfn-verdict: schema-scalar-coerce (dated in scripts/cfn-verdicts.ts, #8006)
 *
 * A `Ref` to a `Number` parameter resolves to the parsed number (its other
 * readers want one), while CloudFormation's `Ref` is the parameter's TEXT: on
 * a string member the text is sent (`CoerceOptions.numberParameters`), also
 * through an `Fn::If` whose condition is known and past list elements the
 * resolver dropped; a nested stack row's `Parameters` keep it too
 * (`deployment/scalar-coerce.ts`).
 *
 * ## Where it applies
 *
 * - Only a path whose registry schema admits exactly ONE scalar type
 *   (`property-scalar-types.generated.ts`; the rules are
 *   `refresh-cfn-schemas.mjs`'s `extractPropertyTypes`, the same walk as
 *   `property-shape.ts`): a type list, a combinator whose arms disagree, a map
 *   value, a legacy type (a schema without `handlers`) and an unknown type or
 *   path pass untouched.
 * - Never inside an intrinsic (`Ref`, any `Fn::*`) and never on a
 *   `{{resolve:...}}` string: both stand for a value not known yet.
 * - A container where a scalar is wanted, or a scalar where a container is
 *   wanted, is not this module's: `property-shape.ts` and the providers own it.
 * - {@link NOT_COERCED} lists the paths whose CloudFormation conversion would
 *   only manufacture a difference cdkd's own readers would see.
 *
 * Pure, no AWS call; the table is imported on first use, so a command that
 * provisions nothing never loads it.
 */
import { displayIdent } from '../utils/display-safe.js';

/** The one-letter kind a table leaf carries. */
type KindCode = 's' | 'i' | 'n' | 'b';

/** One type's table: a property name (or `[]`) per key, a kind at each leaf. */
export interface ScalarTypeTree {
  readonly [segment: string]: ScalarTypeTree | KindCode;
}

/** The JSON type names CloudFormation's own message uses. */
export type ScalarTypeName = 'String' | 'Integer' | 'Number' | 'Boolean';

const KIND_NAME: Readonly<Record<KindCode, ScalarTypeName>> = {
  s: 'String',
  i: 'Integer',
  n: 'Number',
  b: 'Boolean',
};

const ITEMS_KEY = '[]';

/** One value cdkd cannot send in its schema's type. */
export interface ScalarCoercionRefusal {
  readonly resourceType: string;
  /** Where the value sits, array elements indexed: `Rules[0].Priority`. */
  readonly path: string;
  readonly expected: ScalarTypeName;
  readonly found: ScalarTypeName;
  // cfn-verdict: schema-scalar-coerce (dated in scripts/cfn-verdicts.ts, #8006)
  /** Why it is refused; only `cfn-refuses` is a value CloudFormation refuses too. */
  readonly reason: RefusalReason;
}

/**
 * - `cfn-refuses`: CloudFormation refuses it (measured).
 * - `unreproducible-text`: a number on a string member CloudFormation accepts,
 *   whose text cdkd cannot know (see the header).
 * - `beyond-2^53`: digits CloudFormation accepts that no JavaScript number holds
 *   exactly.
 * - `overflow-unmeasured`: a number text that overflows (`"1e400"`); what
 *   CloudFormation does with it is not measured, so cdkd sends nothing.
 */
export type RefusalReason =
  | 'cfn-refuses'
  | 'unreproducible-text'
  | 'beyond-2^53'
  | 'overflow-unmeasured';

export interface ScalarCoercionResult {
  /** The bag to send: the input itself when nothing changed, else a copy. */
  readonly properties: Record<string, unknown>;
  /** Every converted value's path, array elements indexed. */
  readonly coerced: readonly string[];
  readonly refusals: readonly ScalarCoercionRefusal[];
}

/**
 * Paths, per type, whose schema scalar type cdkd does NOT convert to.
 * `scalar-coerce-cdk-spec.test.ts` requires every place CDK's L1 type
 * disagrees with the registry schema to be listed here (or to be a fix).
 *
 * - `AWS::S3::Bucket` lifecycle `ObjectSizeGreaterThan` / `ObjectSizeLessThan`:
 *   the schema says `string`, CDK's L1 emits an integer, the S3 API models a
 *   `Long`, and the S3 provider's drift read returns a number. Converting
 *   would only make every recorded rule differ from its read-back.
 */
export const NOT_COERCED: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    'AWS::S3::Bucket',
    new Set([
      'LifecycleConfiguration.Rules[].ObjectSizeGreaterThan',
      'LifecycleConfiguration.Rules[].ObjectSizeLessThan',
    ]),
  ],
]);

let tableLoad: Promise<ReadonlyMap<string, string>> | undefined;
const treeCache = new Map<string, ScalarTypeTree | null>();

function loadTable(): Promise<ReadonlyMap<string, string>> {
  tableLoad ??= import('./property-scalar-types.generated.js').then((m) => m.PROPERTY_SCALAR_TYPES);
  return tableLoad;
}

/** The type's table tree, or `undefined` for a type the registry declares no scalar on. */
export async function scalarTypeTreeFor(resourceType: string): Promise<ScalarTypeTree | undefined> {
  const cached = treeCache.get(resourceType);
  if (cached !== undefined) return cached ?? undefined;
  const rows = (await loadTable()).get(resourceType);
  const tree = rows === undefined ? null : (JSON.parse(rows) as ScalarTypeTree);
  treeCache.set(resourceType, tree);
  return tree ?? undefined;
}

/** A single-key object whose key is `Ref` or `Fn::*`: its value is unknown. */
function isIntrinsic(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

const INTEGER_TEXT = /^[+-]?\d+$/;
const NUMBER_TEXT = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const BOOLEAN_TEXT = /^(?:true|false)$/i;

/**
 * The text CloudFormation sends for `n` on a `string` member, or `undefined`
 * where cdkd cannot know it (see the header).
 */
export function cfnNumberText(n: number): string | undefined {
  if (!Number.isFinite(n)) return undefined;
  if (Number.isInteger(n)) return Number.isSafeInteger(n) ? String(n) : undefined;
  const magnitude = Math.abs(n);
  return magnitude >= 1e-3 && magnitude < 1e7 ? String(n) : undefined;
}

function typeNameOf(value: string | number | boolean): ScalarTypeName {
  if (typeof value === 'string') return 'String';
  if (typeof value === 'boolean') return 'Boolean';
  return Number.isInteger(value) ? 'Integer' : 'Number';
}

type LeafOutcome =
  | { readonly kind: 'same' }
  | { readonly kind: 'coerced'; readonly value: string | number | boolean }
  | { readonly kind: 'refused'; readonly found: ScalarTypeName; readonly reason: RefusalReason };

const SAME: LeafOutcome = { kind: 'same' };

// cfn-verdict: schema-scalar-coerce (dated in scripts/cfn-verdicts.ts, #8006)
/** One scalar against its schema kind. Exported for the generated invariant test. */
export function coerceScalar(value: string | number | boolean, kind: KindCode): LeafOutcome {
  const found = typeNameOf(value);
  const refused = (reason: RefusalReason = 'cfn-refuses'): LeafOutcome => ({
    kind: 'refused',
    found,
    reason,
  });
  switch (kind) {
    case 's': {
      if (typeof value === 'string') return SAME;
      if (typeof value === 'boolean') return { kind: 'coerced', value: String(value) };
      const text = cfnNumberText(value);
      return text === undefined ? refused('unreproducible-text') : { kind: 'coerced', value: text };
    }
    case 'i': {
      if (typeof value === 'number') return Number.isInteger(value) ? SAME : refused();
      if (typeof value === 'string' && INTEGER_TEXT.test(value)) {
        const n = Number(value);
        // CloudFormation takes the digits; cdkd cannot send them exactly.
        return Number.isSafeInteger(n) ? { kind: 'coerced', value: n } : refused('beyond-2^53');
      }
      return refused();
    }
    case 'n': {
      if (typeof value === 'number') return SAME;
      if (typeof value === 'string' && NUMBER_TEXT.test(value)) {
        const n = Number(value);
        if (!Number.isFinite(n)) return refused('overflow-unmeasured');
        // An integer spelled beyond 2^53 would arrive rounded: refused, as on
        // an integer member, rather than sent as a different number.
        if (INTEGER_TEXT.test(value) && !Number.isSafeInteger(n)) return refused('beyond-2^53');
        return { kind: 'coerced', value: n };
      }
      return refused();
    }
    case 'b': {
      if (typeof value === 'boolean') return SAME;
      if (typeof value === 'string' && BOOLEAN_TEXT.test(value)) {
        return { kind: 'coerced', value: value.toLowerCase() === 'true' };
      }
      return refused();
    }
  }
}

export interface CoerceOptions {
  /**
   * Top-level keys left exactly as they are: the deploy passes the keys a
   * secret may have served, so a redaction keyed on the text never meets a
   * value whose type changed under it.
   */
  readonly skipKeys?: ReadonlySet<string>;
  /**
   * go-to-k/cdkd#8016: within a {@link skipKeys} key, a BOOLEAN leaf this
   * predicate does not claim as secret text is still converted (`'True'` ->
   * `true`), as CloudFormation converts it. Only the leaves that may hold a
   * secret are left as resolved: retyping a leaf that holds no secret hides
   * nothing from a redaction or an echo matcher keyed on the secret's text,
   * and leaving it a string sends it to a provider that may not read it.
   * Absent: a skipped key is left whole, as before.
   */
  readonly secretLeaf?: (value: unknown) => boolean;
  /** The type's tree; defaults to the generated table's. Tests pass their own. */
  readonly tree?: ScalarTypeTree;
  /**
   * The UNRESOLVED template bag and each `Number` parameter's text. CloudFormation's
   * `Ref` to a `Number` parameter is the parameter's TEXT, while cdkd's resolver
   * returns it parsed (its other readers, `Fn::Select` / conditions, want the
   * number). On a string member the text is sent as given (`"007"`, `"2.0"`,
   * `"1e-4"`), never re-rendered from the parsed number. Positions are paired
   * by key, and array elements only while both lists have the same length.
   */
  readonly numberParameters?: {
    readonly template: Record<string, unknown>;
    readonly text: ReadonlyMap<string, string>;
    /**
     * This deploy's evaluated conditions: an `Fn::If` in the template is read
     * as the branch it selected, and a list element that selected (or is)
     * `AWS::NoValue` is dropped, as the resolver dropped it, so the remaining
     * elements pair with the resolved list. An unknown condition pairs nothing.
     */
    readonly conditions?: Readonly<Record<string, boolean>>;
  };
}

/** The `Number` parameter a template value is a bare `Ref` to, if any. */
function numberParameterTextAt(
  source: unknown,
  text: ReadonlyMap<string, string> | undefined
): string | undefined {
  if (text === undefined || typeof source !== 'object' || source === null) return undefined;
  const keys = Object.keys(source);
  if (keys.length !== 1 || keys[0] !== 'Ref') return undefined;
  const name = (source as { Ref: unknown }).Ref;
  return typeof name === 'string' ? text.get(name) : undefined;
}

const NO_VALUE = Symbol('AWS::NoValue');

/**
 * A template node read as the resolver read it: an `Fn::If` with a known
 * condition is its selected branch (recursively), `{ Ref: AWS::NoValue }` is
 * {@link NO_VALUE}, an `Fn::If` on an unknown condition is `undefined`.
 */
function selectedBranch(
  node: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined,
  depth = 0
): unknown {
  if (typeof node !== 'object' || node === null || Array.isArray(node) || depth > 16) return node;
  const keys = Object.keys(node);
  if (keys.length !== 1) return node;
  const record = node as Record<string, unknown>;
  if (keys[0] === 'Ref' && record['Ref'] === 'AWS::NoValue') return NO_VALUE;
  if (keys[0] !== 'Fn::If') return node;
  const args = record['Fn::If'];
  if (!Array.isArray(args) || args.length !== 3 || typeof args[0] !== 'string') return undefined;
  if (conditions === undefined || !Object.hasOwn(conditions, args[0])) return undefined;
  return selectedBranch(conditions[args[0]] ? args[1] : args[2], conditions, depth + 1);
}

/**
 * The text CloudFormation's `Ref` gives a template value that is (or, through
 * a known `Fn::If`, selects) a bare `Ref` to a `Number` parameter, or
 * `undefined`.
 */
export function numberParameterTextOf(
  templateValue: unknown,
  text: ReadonlyMap<string, string>,
  conditions?: Readonly<Record<string, boolean>>
): string | undefined {
  return numberParameterTextAt(selectedBranch(templateValue, conditions), text);
}

/** `source`'s member or element pairing a resolved position, or `undefined`. */
function sourceAt(
  source: unknown,
  key: string | number,
  conditions: Readonly<Record<string, boolean>> | undefined,
  resolvedLength?: number
): unknown {
  if (typeof source !== 'object' || source === null) return undefined;
  if (typeof key === 'number') {
    if (!Array.isArray(source)) return undefined;
    const kept = source
      .map((element) => selectedBranch(element, conditions))
      .filter((element) => element !== NO_VALUE);
    if (kept.length !== resolvedLength || kept.includes(undefined)) return undefined;
    return kept[key];
  }
  if (Array.isArray(source) || !Object.hasOwn(source, key)) return undefined;
  const member = selectedBranch((source as Record<string, unknown>)[key], conditions);
  return member === NO_VALUE ? undefined : member;
}

export async function coerceSchemaScalars(
  resourceType: string,
  properties: Record<string, unknown>,
  options: CoerceOptions = {}
): Promise<ScalarCoercionResult> {
  const tree = options.tree ?? (await scalarTypeTreeFor(resourceType));
  if (!tree || typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
    return { properties, coerced: [], refusals: [] };
  }
  const exempt = NOT_COERCED.get(resourceType);
  const parameterText = options.numberParameters?.text;
  const conditions = options.numberParameters?.conditions;
  const coerced: string[] = [];
  const refusals: ScalarCoercionRefusal[] = [];

  const visit = (
    value: unknown,
    node: ScalarTypeTree | KindCode,
    path: string,
    schemaPath: string,
    source: unknown,
    booleansOnly = false
  ): unknown => {
    if (typeof node === 'string') {
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
        return value;
      }
      if (booleansOnly && (node !== 'b' || options.secretLeaf?.(value) !== false)) return value;
      if (typeof value === 'string' && value.includes('{{resolve:')) return value;
      if (exempt?.has(schemaPath)) return value;
      const text = numberParameterTextAt(source, parameterText);
      if (node === 's' && typeof value === 'number' && text !== undefined) {
        coerced.push(path);
        return text;
      }
      const outcome = coerceScalar(value, node);
      if (outcome.kind === 'same') return value;
      if (outcome.kind === 'coerced') {
        coerced.push(path);
        return outcome.value;
      }
      refusals.push({
        resourceType,
        path,
        expected: KIND_NAME[node],
        found: outcome.found,
        reason: outcome.reason,
      });
      return value;
    }
    if (Array.isArray(value)) {
      if (!Object.hasOwn(node, ITEMS_KEY)) return value;
      const items = node[ITEMS_KEY]!;
      let out: unknown[] | undefined;
      value.forEach((element, i) => {
        const next = visit(
          element,
          items,
          `${path}[${i}]`,
          `${schemaPath}[]`,
          sourceAt(source, i, conditions, value.length),
          booleansOnly
        );
        if (next !== element) (out ??= [...value])[i] = next;
      });
      return out ?? value;
    }
    if (typeof value !== 'object' || value === null) return value;
    if (
      Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null
    ) {
      return value;
    }
    const record = value as Record<string, unknown>;
    if (isIntrinsic(record)) return value;
    return walkMembers(record, node, path, schemaPath, source, undefined, booleansOnly);
  };

  const walkMembers = (
    record: Record<string, unknown>,
    node: ScalarTypeTree,
    path: string,
    schemaPath: string,
    source: unknown,
    skip?: ReadonlySet<string>,
    booleansOnly = false
  ): Record<string, unknown> => {
    let out: Record<string, unknown> | undefined;
    for (const key of Object.keys(record)) {
      if (key === ITEMS_KEY || !Object.hasOwn(node, key)) continue;
      // A key a secret may have served is left EXACTLY as resolved, even a
      // `Number` parameter's text: the `NoEcho` echo matchers (import's
      // positional pass, the deploy's attribute readback) compare the resolved
      // value itself, and a re-typed one would stop matching its echo. Only
      // its boolean leaves that hold no secret are converted
      // (`secretLeaf`, go-to-k/cdkd#8016).
      const skipped = skip?.has(key) === true;
      if (skipped && options.secretLeaf === undefined) continue;
      const before = record[key];
      const child = node[key]!;
      const next = visit(
        before,
        child,
        path ? `${path}.${key}` : key,
        schemaPath ? `${schemaPath}.${key}` : key,
        sourceAt(source, key, conditions),
        booleansOnly || skipped
      );
      if (next !== before) (out ??= { ...record })[key] = next;
    }
    return out ?? record;
  };

  const result = walkMembers(
    properties,
    tree,
    '',
    '',
    options.numberParameters?.template,
    options.skipKeys
  );
  return { properties: result, coerced, refusals };
}

// cfn-verdict: schema-scalar-coerce (dated in scripts/cfn-verdicts.ts, #8006)
/** One refusal as a per-resource error line, in CloudFormation's words. Values are never printed. */
const REASON_TEXT: Readonly<Record<RefusalReason, string>> = {
  'cfn-refuses': ' (CloudFormation refuses it too)',
  'unreproducible-text':
    '; CloudFormation accepts it, but cdkd cannot render this number as CloudFormation would, so write it as a quoted string',
  'beyond-2^53': '; CloudFormation accepts it, but cdkd cannot send a number beyond 2^53 exactly',
  'overflow-unmeasured':
    "; the number overflows, and CloudFormation's handling of it is not measured, so cdkd sends nothing",
};

export function buildScalarRefusalLine(logicalId: string, refusal: ScalarCoercionRefusal): string {
  const reason = REASON_TEXT[refusal.reason];
  return (
    `  - ${displayIdent(logicalId)} (${refusal.resourceType}): #/${refusal.path}: ` +
    `expected type: ${refusal.expected}, found: ${refusal.found}${reason}`
  );
}

/** The error a set of refusals throws; nothing it names is a property VALUE. */
export function scalarRefusalError(
  lines: readonly string[],
  when: 'pre-flight' | 'resolved'
): Error {
  const lead =
    when === 'pre-flight'
      ? 'Properties validation failed: the following resources declare a scalar cdkd ' +
        "cannot send in its resource type's schema type:"
      : 'Properties validation failed: the following resolved values cannot be sent in ' +
        "their resource type's schema type:";
  return new Error(
    `${lead}\n${lines.join('\n')}\n\nGive each property a value of its schema type ` +
      `(a string member takes a quoted value, an integer member digits, a boolean ` +
      `member true or false). Nothing was sent to AWS for these resources.`
  );
}

/**
 * Pre-flight, over the TEMPLATE's literals: refuse every value CloudFormation
 * refuses, in ONE error, before any AWS call. An intrinsic and a
 * `{{resolve:...}}` reference are skipped (resolved later, refused then).
 */
export async function validateScalarTypes(
  resources: Iterable<{
    logicalId: string;
    resourceType: string;
    properties: Record<string, unknown> | undefined;
  }>
): Promise<void> {
  const lines: string[] = [];
  for (const { logicalId, resourceType, properties } of resources) {
    if (typeof properties !== 'object' || properties === null) continue;
    const { refusals } = await coerceSchemaScalars(resourceType, properties);
    for (const refusal of refusals) lines.push(buildScalarRefusalLine(logicalId, refusal));
  }
  if (lines.length > 0) throw scalarRefusalError(lines, 'pre-flight');
}
