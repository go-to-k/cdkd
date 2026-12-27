const distributed = new WeakMap<object, Readonly<Record<string, unknown>> | undefined>();

const isMap = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isIntrinsic = (block: Record<string, unknown>): boolean =>
  Object.keys(block).some((key) => key === 'Ref' || key.startsWith('Fn::'));

/**
 * A nested stack row's `Parameters` keyed by child parameter name. A whole-block `Fn::If` is
 * distributed into one `Fn::If` per name, a name a branch lacks taking `AWS::NoValue`, so each
 * key resolves to what the deploy passes after resolving the block; `taken` selects the branch
 * of each condition it holds instead. `undefined` when the block names no parameter (absent,
 * `AWS::NoValue`, or another intrinsic).
 */
export function nestedRowParametersByName(
  block: unknown,
  taken?: Readonly<Record<string, boolean>>
): Readonly<Record<string, unknown>> | undefined {
  if (!isMap(block)) return undefined;
  if (!isIntrinsic(block)) return block;
  if (taken !== undefined) return distribute(block, 0, taken);
  if (distributed.has(block)) return distributed.get(block);
  const result = distribute(block, 0);
  distributed.set(block, result);
  return result;
}

const NO_VALUE = (): Record<string, unknown> => ({ Ref: 'AWS::NoValue' });

function distribute(
  block: Record<string, unknown>,
  depth: number,
  taken?: Readonly<Record<string, boolean>>
): Readonly<Record<string, unknown>> | undefined {
  if (!isIntrinsic(block)) return block;
  const args = Object.keys(block).length === 1 ? block['Fn::If'] : undefined;
  if (depth > 64 || !Array.isArray(args) || args.length !== 3) return undefined;
  const [condition, whenTrue, whenFalse] = args as [unknown, unknown, unknown];
  // `null`: a branch only the resolver can read (`Fn::Select` over maps), so no name is known.
  const branch = (value: unknown): Readonly<Record<string, unknown>> | null => {
    if (!isMap(value)) return {};
    if (Object.keys(value).length === 1 && value['Ref'] === 'AWS::NoValue') return {};
    return distribute(value, depth + 1, taken) ?? null;
  };
  if (taken !== undefined && typeof condition === 'string' && Object.hasOwn(taken, condition)) {
    const selected = branch(taken[condition] ? whenTrue : whenFalse);
    return selected === null || Object.keys(selected).length === 0 ? undefined : selected;
  }
  const t = branch(whenTrue);
  const f = branch(whenFalse);
  if (t === null || f === null) return undefined;
  const out = Object.create(null) as Record<string, unknown>;
  for (const name of new Set([...Object.keys(t), ...Object.keys(f)])) {
    out[name] = {
      'Fn::If': [
        condition,
        Object.hasOwn(t, name) ? t[name] : NO_VALUE(),
        Object.hasOwn(f, name) ? f[name] : NO_VALUE(),
      ],
    };
  }
  return out;
}

/** A passed value known only once the parent resolves it. */
export const UNKNOWN_PASSED = Symbol('unknown passed value');

export type RowParameterReading = Readonly<Record<string, unknown>>;

/** Past this many conditions without a verdict, a value one of them selects reads as unknown. */
const MAX_OPEN_CONDITIONS = 3;

/**
 * The `Parameters` a nested stack row may pass: one map per verdict of each `Fn::If` condition
 * `taken` lacks. A value is the literal the child is given, or `UNKNOWN_PASSED`; a name absent
 * from a map is not passed. `undefined`: no name can be read short of resolving the block.
 */
export function nestedRowParameterReadings(
  block: unknown,
  taken: Readonly<Record<string, boolean>> | undefined
): RowParameterReading[] | undefined {
  // A branch only the resolver can read may be one the verdicts leave untaken.
  for (let depth = 0, args = ifArgs(block); args && taken && Object.hasOwn(taken, args[0]);) {
    block = taken[args[0]] ? args[1] : args[2];
    args = ++depth > 64 ? undefined : ifArgs(block);
  }
  if (block === undefined || isNoValue(block)) return [{}];
  const names =
    nestedRowParametersByName(block) ??
    (taken === undefined ? undefined : nestedRowParametersByName(block, taken));
  if (names === undefined) return undefined;
  const open = new Set<string>();
  for (const node of Object.values(names)) conditionsIn(node, taken, open, 0);
  const assigned = [...open].slice(0, MAX_OPEN_CONDITIONS);
  const readings: RowParameterReading[] = [];
  for (let bits = 0; bits < 2 ** assigned.length; bits++) {
    const verdicts: Record<string, boolean> = Object.assign(Object.create(null), taken);
    assigned.forEach((name, i) => (verdicts[name] = (bits & (1 << i)) !== 0));
    const reading = Object.create(null) as Record<string, unknown>;
    for (const [name, node] of Object.entries(names)) {
      const value = passedValue(node, verdicts, 0);
      if (value !== NOT_PASSED) reading[name] = value;
    }
    readings.push(reading);
  }
  return readings;
}

const NOT_PASSED = Symbol('not passed');

const isNoValue = (value: unknown): boolean =>
  isMap(value) && Object.keys(value).length === 1 && value['Ref'] === 'AWS::NoValue';

const ifArgs = (node: unknown): [string, unknown, unknown] | undefined => {
  const args = isMap(node) && Object.keys(node).length === 1 ? node['Fn::If'] : undefined;
  return Array.isArray(args) && args.length === 3 && typeof args[0] === 'string'
    ? (args as [string, unknown, unknown])
    : undefined;
};

function conditionsIn(
  node: unknown,
  taken: Readonly<Record<string, boolean>> | undefined,
  out: Set<string>,
  depth: number
): void {
  const args = depth > 64 ? undefined : ifArgs(node);
  if (args === undefined) return;
  if (taken === undefined || !Object.hasOwn(taken, args[0])) out.add(args[0]);
  conditionsIn(args[1], taken, out, depth + 1);
  conditionsIn(args[2], taken, out, depth + 1);
}

function passedValue(
  node: unknown,
  verdicts: Readonly<Record<string, boolean>>,
  depth: number
): unknown {
  if (isNoValue(node)) return NOT_PASSED;
  if (typeof node === 'number' || typeof node === 'boolean') return node;
  // The parent's deploy resolves a reference it passes, so the child may be given either.
  if (typeof node === 'string') return node.includes('{{resolve:') ? UNKNOWN_PASSED : node;
  const args = depth > 64 ? undefined : ifArgs(node);
  if (args === undefined || !Object.hasOwn(verdicts, args[0])) return UNKNOWN_PASSED;
  return passedValue(verdicts[args[0]] ? args[1] : args[2], verdicts, depth + 1);
}

/** An intrinsic block no name can be read from, short of resolving it: a secret scan reads it whole. */
export function unsplittableRowParameters(block: unknown): boolean {
  if (!isMap(block) || !isIntrinsic(block) || nestedRowParametersByName(block) !== undefined) {
    return false;
  }
  return !(Object.keys(block).length === 1 && block['Ref'] === 'AWS::NoValue');
}
