/**
 * CloudFormation writes a Number / List<Number> parameter into `Fn::Join`, `Fn::Sub` and an output,
 * and reads one as an `Fn::FindInMap` key, as the text it was given (`1.50`, `007`), not as its number.
 */
import type { ResolverContext } from './context.js';

function textOfNode(context: ResolverContext, node: unknown, depth = 0): unknown {
  const texts = context.givenNumberTexts;
  if (texts === undefined || texts.size === 0 || depth > 8) return undefined;
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return undefined;
  const entries = Object.entries(node as Record<string, unknown>);
  if (entries.length !== 1) return undefined;
  const [fn, args] = entries[0]!;
  switch (fn) {
    case 'Ref':
      return typeof args === 'string' && texts.has(args) ? texts.get(args) : undefined;
    case 'Fn::If': {
      if (!Array.isArray(args) || args.length !== 3 || typeof args[0] !== 'string')
        return undefined;
      const conditions = context.conditions;
      if (conditions === undefined || !Object.hasOwn(conditions, args[0])) return undefined;
      return textOfNode(context, conditions[args[0]] ? args[1] : args[2], depth + 1);
    }
    case 'Fn::Select': {
      if (!Array.isArray(args) || args.length !== 2) return undefined;
      const [index, list] = args as [unknown, unknown];
      const ref = (index as { Ref?: unknown } | null)?.Ref;
      const parameters = new Map(Object.entries(context.parameters ?? {}));
      const at =
        typeof index === 'string' && /^[0-9]+$/.test(index)
          ? Number(index)
          : typeof ref === 'string'
            ? parameters.get(ref)
            : index;
      if (typeof at !== 'number' || !Number.isInteger(at) || at < 0) return undefined;
      if (Array.isArray(list)) return textOfNode(context, list[at], depth + 1);
      const items = textOfNode(context, list, depth + 1);
      return Array.isArray(items) ? items.at(at) : undefined;
    }
    default:
      return undefined;
  }
}

/** The given text of the number `value` that `node` read, where one differs from `String(value)`. */
export function givenNumberText(
  context: ResolverContext,
  node: unknown,
  value: unknown
): string | undefined {
  if (typeof value !== 'number') return undefined;
  const text = textOfNode(context, node);
  return typeof text === 'string' && Number(text) === value ? text : undefined;
}

/** The given texts of the list `values` that `node` read. */
export function givenNumberTexts(
  context: ResolverContext,
  node: unknown,
  values: readonly unknown[]
): string[] | undefined {
  const texts = textOfNode(context, node);
  if (!Array.isArray(texts) || texts.length !== values.length) return undefined;
  return values.every((value, i) => typeof value === 'number' && Number(texts[i]) === value)
    ? [...(texts as string[])]
    : undefined;
}

/** An export name is text: a Number parameter of plain digits resolves to a number. */
export function exportNameText(name: unknown): unknown {
  return typeof name === 'number' ? String(name) : name;
}
