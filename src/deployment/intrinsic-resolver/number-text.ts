/**
 * CloudFormation writes a Number / List<Number> parameter into `Fn::Join`, `Fn::Sub` and an output,
 * and reads one as an `Fn::FindInMap` key, as the text it was given (`1.50`, `007`), not as its number.
 */
import type { ResolverContext } from './context.js';

/** The position each `Fn::Select` node last resolved to, which its index alone may not tell. */
const selectedAt = new WeakMap<object, number>();

export function noteSelectedPosition(node: object, position: number): void {
  selectedAt.set(node, position);
}

/** The `DefaultValue` node each `Fn::FindInMap` node last answered with. */
const defaulted = new WeakMap<object, unknown>();

export function noteMappingDefault(node: object, defaultNode: unknown): void {
  defaulted.set(node, defaultNode);
}

export function forgetMappingDefault(node: object): void {
  defaulted.delete(node);
}

/** What `node` gives once every `Fn::If` and mapping default around it is taken. */
function takenArm(context: ResolverContext, node: unknown, depth = 0): unknown {
  if (node === null || typeof node !== 'object' || Object.keys(node).length !== 1) return node;
  if (depth <= 8 && defaulted.has(node)) return takenArm(context, defaulted.get(node), depth + 1);
  const args = (node as Record<string, unknown>)['Fn::If'];
  if (!Array.isArray(args) || args.length !== 3 || typeof args[0] !== 'string') return node;
  const { conditions } = context;
  if (depth > 8 || conditions === undefined || !Object.hasOwn(conditions, args[0])) return node;
  return takenArm(context, conditions[args[0]] ? args[1] : args[2], depth + 1);
}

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
    case 'Fn::FindInMap':
    case 'Fn::If': {
      const taken = takenArm(context, node);
      return taken === node ? undefined : textOfNode(context, taken, depth + 1);
    }
    case 'Fn::Select': {
      const at = selectedAt.get(node);
      if (at === undefined || !Array.isArray(args)) return undefined;
      const list = takenArm(context, args[1]);
      if (Array.isArray(list)) {
        const items = list
          .map((item) => takenArm(context, item))
          .filter((item) => (item as { Ref?: unknown } | null)?.Ref !== 'AWS::NoValue');
        return textOfNode(context, items.at(at), depth + 1);
      }
      const texts = textOfNode(context, list, depth + 1);
      return Array.isArray(texts) ? texts.at(at) : undefined;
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
  return typeof text === 'string' && Number(text) === value && text !== String(value)
    ? text
    : undefined;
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
