import { nullPrototypeRecord } from '../utils/own-keys.js';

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
  const out = nullPrototypeRecord<unknown>();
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

/** An intrinsic block no name can be read from, short of resolving it: a secret scan reads it whole. */
export function unsplittableRowParameters(block: unknown): boolean {
  if (!isMap(block) || !isIntrinsic(block) || nestedRowParametersByName(block) !== undefined) {
    return false;
  }
  return !(Object.keys(block).length === 1 && block['Ref'] === 'AWS::NoValue');
}
