/** cfn-verdict: schema-scalar-coerce (dated in scripts/cfn-verdicts.ts, #8006) */
import { displayIdent } from '../utils/display-safe.js';

type KindCode = 's' | 'i' | 'n' | 'b';

export interface ScalarTypeTree {
  readonly [segment: string]: ScalarTypeTree | KindCode;
}

export type ScalarTypeName = 'String' | 'Integer' | 'Number' | 'Boolean';

const KIND_NAME: Readonly<Record<KindCode, ScalarTypeName>> = {
  s: 'String',
  i: 'Integer',
  n: 'Number',
  b: 'Boolean',
};

const ITEMS_KEY = '[]';
/** The segment holding the type of a map's values. A map may also hold a key spelled this way. */
const FREE_KEY = '{}';

/** The type of `key` where the schema names it: neither marker is a name. */
export function namedMember<T>(node: Readonly<Record<string, T>>, key: string): T | undefined {
  return key !== ITEMS_KEY && key !== FREE_KEY && Object.hasOwn(node, key) ? node[key] : undefined;
}

/** The type of `key`: its own where the schema names it, else that of the map's values. */
export function memberNode<T>(node: Readonly<Record<string, T>>, key: string): T | undefined {
  return namedMember(node, key) ?? (Object.hasOwn(node, FREE_KEY) ? node[FREE_KEY] : undefined);
}

export interface ScalarCoercionRefusal {
  readonly resourceType: string;
  readonly path: string;
  readonly expected: ScalarTypeName;
  readonly found: ScalarTypeName;
  // cfn-verdict: schema-scalar-coerce (dated in scripts/cfn-verdicts.ts, #8006)
  readonly reason: RefusalReason;
}

export type RefusalReason =
  | 'cfn-refuses'
  | 'unreproducible-text'
  | 'beyond-2^53'
  | 'overflow-unmeasured';

export interface ScalarCoercionResult {
  readonly properties: Record<string, unknown>;
  readonly coerced: readonly string[];
  readonly refusals: readonly ScalarCoercionRefusal[];
}

/**
 * S3 lifecycle ObjectSize*: schema says `string`, but the S3 drift read returns a number, so
 * converting would make every rule differ.
 */
export const NOT_COERCED: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    'AWS::S3::Bucket',
    new Set([
      'LifecycleConfiguration.Rules[].ObjectSizeGreaterThan',
      'LifecycleConfiguration.Rules[].ObjectSizeLessThan',
    ]),
  ],
  // Converted by the caller, which also hides the text of a NoEcho Number from the child stack.
  ['AWS::CloudFormation::Stack', new Set(['Parameters.{}'])],
]);

let tableLoad: Promise<ReadonlyMap<string, string>> | undefined;
const treeCache = new Map<string, ScalarTypeTree | null>();

function loadTable(): Promise<ReadonlyMap<string, string>> {
  tableLoad ??= import('./property-scalar-types.generated.js').then((m) => m.PROPERTY_SCALAR_TYPES);
  return tableLoad;
}

export async function scalarTypeTreeFor(resourceType: string): Promise<ScalarTypeTree | undefined> {
  const cached = treeCache.get(resourceType);
  if (cached !== undefined) return cached ?? undefined;
  const rows = (await loadTable()).get(resourceType);
  const tree = rows === undefined ? null : (JSON.parse(rows) as ScalarTypeTree);
  treeCache.set(resourceType, tree);
  return tree ?? undefined;
}

function isIntrinsic(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

const INTEGER_TEXT = /^[+-]?\d+$/;
const NUMBER_TEXT = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const BOOLEAN_TEXT = /^(?:true|false)$/i;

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
        return Number.isSafeInteger(n) ? { kind: 'coerced', value: n } : refused('beyond-2^53');
      }
      return refused();
    }
    case 'n': {
      if (typeof value === 'number') return SAME;
      if (typeof value === 'string' && NUMBER_TEXT.test(value)) {
        const n = Number(value);
        if (!Number.isFinite(n)) return refused('overflow-unmeasured');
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
  readonly skipKeys?: ReadonlySet<string>;
  readonly secretLeaf?: (value: unknown) => boolean;
  readonly tree?: ScalarTypeTree;
  /** Told of each parameter whose given text a leaf is sent as. */
  readonly onNumberText?: (parameter: string, text: string) => void;
  readonly numberParameters?: {
    readonly template: Record<string, unknown>;
    readonly text: ReadonlyMap<string, string>;
    readonly conditions?: Readonly<Record<string, boolean>>;
  };
}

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

export function numberParameterTextOf(
  templateValue: unknown,
  text: ReadonlyMap<string, string>,
  conditions?: Readonly<Record<string, boolean>>
): string | undefined {
  return numberParameterTextAt(selectedBranch(templateValue, conditions), text);
}

/** The parameter whose text `numberParameterTextOf` serves for this value. */
export function numberParameterRefOf(
  templateValue: unknown,
  conditions?: Readonly<Record<string, boolean>>
): string | undefined {
  const source = selectedBranch(templateValue, conditions);
  if (typeof source !== 'object' || source === null) return undefined;
  const keys = Object.keys(source);
  const name = (source as { Ref?: unknown }).Ref;
  return keys.length === 1 && keys[0] === 'Ref' && typeof name === 'string' ? name : undefined;
}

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

/**
 * `value` with each number a public Number / List<Number> parameter's `Ref` served as its given
 * text, for a bag no schema types.
 */
export function withGivenNumberTexts(
  value: unknown,
  source: unknown,
  given: ReadonlyMap<string, string | readonly string[]>,
  conditions?: Readonly<Record<string, boolean>>
): unknown {
  const ref = numberParameterRefOf(source, conditions);
  if (ref !== undefined) {
    const text = given.get(ref);
    if (typeof value === 'number') {
      return typeof text === 'string' && Number(text) === value ? text : value;
    }
    return Array.isArray(value) &&
      Array.isArray(text) &&
      text.length === value.length &&
      value.every((item, i) => typeof item === 'number' && Number(text[i]) === item)
      ? [...(text as readonly string[])]
      : value;
  }
  if (Array.isArray(value)) {
    return value.map((item, i) =>
      withGivenNumberTexts(item, sourceAt(source, i, conditions, value.length), given, conditions)
    );
  }
  if (typeof value !== 'object' || value === null) return value;
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  const out: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(value)) {
    Object.defineProperty(out, key, {
      value: withGivenNumberTexts(member, sourceAt(source, key, conditions), given, conditions),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

const joinPath = (path: string, key: string): string => (path ? `${path}.${key}` : key);

/**
 * Whether a leaf of a secret-served key is converted. Redaction and the `NoEcho` echo matchers find
 * a secret by its text, so one becomes a text (`onNumberText` hands it to them), never a number.
 */
function convertsInSkipped(
  value: string | number | boolean,
  node: KindCode,
  secretLeaf: CoerceOptions['secretLeaf']
): boolean {
  return node === 'b' ? secretLeaf?.(value) === false : node === 's' && typeof value !== 'string';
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
    inSkipped = false,
    inMap = false
  ): unknown => {
    if (typeof node === 'string') {
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
        return value;
      }
      const text = numberParameterTextAt(source, parameterText);
      if (inSkipped && !convertsInSkipped(value, node, options.secretLeaf)) return value;
      if (typeof value === 'string' && value.includes('{{resolve:')) return value;
      if (exempt?.has(schemaPath)) return value;
      if (node === 's' && typeof value === 'number' && text !== undefined) {
        coerced.push(path);
        options.onNumberText?.((source as { Ref: string }).Ref, text);
        return text;
      }
      const outcome = coerceScalar(value, node);
      if (outcome.kind === 'same') return value;
      if (outcome.kind === 'coerced') {
        coerced.push(path);
        return outcome.value;
      }
      // Sent as written: no verdict is measured for a map value, so AWS decides.
      if (inMap || (inSkipped && node === 's')) return value;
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
          inSkipped,
          inMap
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
    return walkMembers(record, node, path, schemaPath, source, undefined, inSkipped, inMap);
  };

  const walkMembers = (
    record: Record<string, unknown>,
    node: ScalarTypeTree,
    path: string,
    schemaPath: string,
    source: unknown,
    skip?: ReadonlySet<string>,
    inSkipped = false,
    inMap = false
  ): Record<string, unknown> => {
    let out: Record<string, unknown> | undefined;
    for (const key of Object.keys(record)) {
      const child = memberNode(node, key);
      if (child === undefined) continue;
      const free = namedMember(node, key) === undefined;
      const skipped = skip?.has(key) === true;
      if (skipped && options.secretLeaf === undefined) continue;
      const before = record[key];
      const next = visit(
        before,
        child,
        joinPath(path, key),
        joinPath(schemaPath, free ? FREE_KEY : key),
        sourceAt(source, key, conditions),
        inSkipped || skipped,
        inMap || free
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
const REASON_TEXT: Readonly<Record<RefusalReason, string>> = {
  'cfn-refuses': ' (CloudFormation refuses it too)',
  'unreproducible-text':
    '; CloudFormation accepts it, but cdkd cannot render this number as CloudFormation would, so write it as a quoted string',
  'beyond-2^53': '; CloudFormation accepts it, but cdkd cannot send a number beyond 2^53 exactly',
  'overflow-unmeasured':
    "; the number overflows, and CloudFormation's handling of it is not measured, so cdkd sends nothing",
};

// Never print property values.
export function buildScalarRefusalLine(logicalId: string, refusal: ScalarCoercionRefusal): string {
  const reason = REASON_TEXT[refusal.reason];
  return (
    `  - ${displayIdent(logicalId)} (${refusal.resourceType}): #/${refusal.path}: ` +
    `expected type: ${refusal.expected}, found: ${refusal.found}${reason}`
  );
}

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
