import { TemplateParser } from '../analyzer/template-parser.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { isReadableBag, type StackState } from '../types/state.js';
import { boundParameterText, isSsmParameterType } from '../utils/parameter-types.js';

/**
 * The resources of a nested child that read an SSM-typed parameter its row passes a literal key,
 * with those keys: an earlier cdkd bound the key text itself.
 */
export function suppliedSsmKeyReaders(
  template: CloudFormationTemplate,
  given: unknown
): Map<string, string[]> {
  const readers = new Map<string, string[]>();
  if (typeof given !== 'object' || given === null || !isReadableBag(given)) return readers;
  const keys = new Map<string, string>();
  for (const [name, definition] of Object.entries(template.Parameters ?? {})) {
    const value = Object.hasOwn(given, name) ? (given as Record<string, unknown>)[name] : undefined;
    const type = (definition as { Type?: unknown } | undefined)?.Type;
    if (!isSsmParameterType(type) || typeof value !== 'string') continue;
    const key = boundParameterText(value);
    if (key !== '') keys.set(name, key);
  }
  if (keys.size === 0) return readers;
  const parser = new TemplateParser();
  for (const [logicalId, resource] of Object.entries(template.Resources ?? {})) {
    const read = parser.extractReferences(resource?.Properties ?? {});
    const held = [...keys].filter(([name]) => read.has(name)).map(([, key]) => key);
    if (held.length > 0) readers.set(logicalId, held);
  }
  return readers;
}

/** Whether a reader's record still holds the key text where its value belongs. */
export function holdsSuppliedSsmKey(
  state: StackState,
  readers: ReadonlyMap<string, readonly string[]>
): boolean {
  for (const [logicalId, keys] of readers) {
    const record = Object.hasOwn(state.resources, logicalId)
      ? state.resources[logicalId]
      : undefined;
    const text = JSON.stringify(record?.properties ?? {});
    if (keys.some((key) => text.includes(JSON.stringify(key).slice(1, -1)))) return true;
  }
  return false;
}
