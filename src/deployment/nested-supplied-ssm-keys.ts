import { TemplateParser } from '../analyzer/template-parser.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { isReadableBag, type ResourceState, type StackState } from '../types/state.js';
import { boundParameterText, isSsmParameterType } from '../utils/parameter-types.js';
import { holdsMaskLeaf } from './secret-redaction/recorded-secrecy.js';

/** A resource property that reads one of the parameters, with the keys those were passed. */
interface KeyReader {
  readonly properties: unknown;
  readonly keys: ReadonlyMap<string, string>;
}

const asBag = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && isReadableBag(value)
    ? (value as Record<string, unknown>)
    : undefined;

/**
 * The resources of a nested child that read an SSM-typed parameter its row passes a key: an
 * earlier cdkd bound the key text itself. A key the template computes is taken from the row's
 * record, which holds what the parent sent.
 */
export function suppliedSsmKeyReaders(
  template: CloudFormationTemplate,
  given: unknown,
  row?: ResourceState
): Map<string, KeyReader> {
  const readers = new Map<string, KeyReader>();
  const declared = asBag(given);
  if (declared === undefined) return readers;
  const sent = asBag(asBag(row?.properties)?.['Parameters']);
  const keys = new Map<string, string>();
  for (const [name, definition] of Object.entries(template.Parameters ?? {})) {
    if (!isSsmParameterType((definition as { Type?: unknown } | undefined)?.Type)) continue;
    if (!Object.hasOwn(declared, name)) continue;
    const literal = declared[name];
    const recorded = sent !== undefined && Object.hasOwn(sent, name) ? sent[name] : undefined;
    const value = typeof literal === 'string' ? literal : recorded;
    if (typeof value !== 'string' || holdsMaskLeaf(value)) continue;
    const key = boundParameterText(value);
    if (key !== '') keys.set(name, key);
  }
  if (keys.size === 0) return readers;
  const parser = new TemplateParser();
  for (const [logicalId, resource] of Object.entries(template.Resources ?? {})) {
    const properties = resource?.Properties ?? {};
    const read = parser.extractReferences(properties);
    const own = new Map([...keys].filter(([name]) => read.has(name)));
    if (own.size > 0) readers.set(logicalId, { properties, keys: own });
  }
  return readers;
}

const isIntrinsic = (node: Record<string, unknown>): boolean => {
  const names = Object.keys(node);
  return names.length === 1 && (names[0] === 'Ref' || names[0]!.startsWith('Fn::'));
};

/** Whether a recorded value, where the template builds it from a keyed parameter, holds the key. */
function holdsKeyAt(
  node: unknown,
  recorded: unknown,
  keys: ReadonlyMap<string, string>,
  parser: TemplateParser,
  depth = 0
): boolean {
  if (depth > 64 || recorded === undefined) return false;
  if (Array.isArray(node)) {
    return (
      Array.isArray(recorded) &&
      node.some((item, i) => holdsKeyAt(item, recorded[i], keys, parser, depth + 1))
    );
  }
  if (typeof node !== 'object' || node === null) return false;
  const bag = node as Record<string, unknown>;
  if (isIntrinsic(bag)) {
    // A whole `Ref` held the key alone; a built text held it inside.
    if (typeof bag['Ref'] === 'string') return recorded === keys.get(bag['Ref']);
    const read = parser.extractReferences(bag);
    const texts = [recorded].flat().filter((leaf): leaf is string => typeof leaf === 'string');
    return [...keys].some(
      ([name, key]) => read.has(name) && texts.some((text) => text.includes(key))
    );
  }
  const record = asBag(recorded);
  if (record === undefined) return false;
  return Object.entries(bag).some(
    ([name, value]) =>
      Object.hasOwn(record, name) && holdsKeyAt(value, record[name], keys, parser, depth + 1)
  );
}

/** Whether a reader's record still holds the key text where the parameter's value belongs. */
export function holdsSuppliedSsmKey(
  state: StackState,
  readers: ReadonlyMap<string, KeyReader>
): boolean {
  const parser = new TemplateParser();
  for (const [logicalId, { properties, keys }] of readers) {
    const record = Object.hasOwn(state.resources, logicalId)
      ? state.resources[logicalId]
      : undefined;
    if (holdsKeyAt(properties, record?.properties, keys, parser)) return true;
  }
  return false;
}

/** Whether a nested row passes any value to an SSM-typed parameter of its child. */
export function passesSsmKey(template: CloudFormationTemplate, given: unknown): boolean {
  const declared = asBag(given);
  if (declared === undefined) return false;
  return Object.entries(template.Parameters ?? {}).some(
    ([name, definition]) =>
      Object.hasOwn(declared, name) &&
      isSsmParameterType((definition as { Type?: unknown } | undefined)?.Type)
  );
}
