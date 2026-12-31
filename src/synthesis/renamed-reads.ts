import type { CloudFormationTemplate } from '../types/resource.js';
import { displayIdent } from '../utils/display-safe.js';
import { MacroExpansionError } from '../utils/error-handler.js';
import { defineOwnKey } from '../utils/own-keys.js';
import { type Bag, isBag, isLoopKey } from './template-reads.js';

/** A `NoEcho` parameter read in place of `ref`: `AWS::LanguageExtensions` settles nothing on it. */
export interface Alias {
  name: string;
  ref: string;
}

const NAME = 'AWS::StackName';
/** What `AWS::LanguageExtensions` picks or computes from the value, beyond writing it. */
const DECIDES = new Set([
  'Fn::FindInMap',
  'Fn::Select',
  'Fn::Split',
  'Fn::Base64',
  'Fn::Cidr',
  'Fn::GetAZs',
  'Fn::Length',
]);

/**
 * Points reads at their alias, and at the stack's name itself where it is known. Unless
 * `everywhere`, only where the value decides something: a macro that runs first can derive a
 * logical ID from every other read, as the template spells it.
 */
export function renameReads(
  template: unknown,
  aliases: readonly Alias[],
  stackName: string | undefined,
  everywhere: boolean
): { template: Bag; used: Alias[] } {
  const literal = new Map(stackName === undefined ? [] : [[NAME, stackName]]);
  const named = new Map(aliases.map(({ name, ref }) => [ref, name]));

  const rewrite = (node: unknown, inside: boolean): unknown => {
    if (Array.isArray(node)) return node.map((n) => rewrite(n, inside));
    if (!isBag(node)) return node;
    const entries = Object.entries(node);
    const [key, value] = entries.length === 1 ? entries[0]! : ['', undefined];
    if (key === 'Ref' && typeof value === 'string' && inside) {
      return literal.get(value) ?? { Ref: named.get(value) ?? value };
    }
    if (key === 'Fn::Sub') {
      const [text, vars]: unknown[] = Array.isArray(value) ? value : [value];
      const sub =
        typeof text !== 'string' || !inside
          ? text
          : text.replace(/\$\{([^!}][^}]*)\}/g, (whole, read: string) => {
              const ref = read.trim();
              if (isBag(vars) && Object.hasOwn(vars, ref)) return whole;
              const name = named.get(ref);
              return literal.get(ref) ?? (name === undefined ? whole : `\${${name}}`);
            });
      return { [key]: Array.isArray(value) ? [sub, rewrite(vars, inside)] : sub };
    }
    const decides =
      DECIDES.has(key) || (key === 'Fn::Join' && Array.isArray(value) && !Array.isArray(value[1]));
    const out: Bag = {};
    for (const [k, v] of entries) {
      const loop = isLoopKey(k) && Array.isArray(v);
      defineOwnKey(
        out,
        k,
        loop ? v.map((part, i) => rewrite(part, inside || i === 1)) : rewrite(v, inside || decides)
      );
    }
    return out;
  };

  const out: Bag = {};
  for (const [section, value] of Object.entries(template as Bag)) {
    out[section] =
      section === 'Parameters' ? value : rewrite(value, everywhere || section === 'Conditions');
  }
  const { Parameters: _declared, ...body } = out;
  const text = JSON.stringify(body);
  return { template: out, used: aliases.filter(({ name }) => text.includes(name)) };
}

/** An alias holds the expansion's token, so its name stands nowhere else. */
export function restoreNames(text: string, aliases: readonly Alias[]): string {
  return aliases.reduce((out, { name, ref }) => out.replaceAll(name, ref), text);
}

/** Puts the names back in every text and key of `node`; two keys must not become one. */
export function restoreNamesIn(node: unknown, aliases: readonly Alias[], path: string): unknown {
  if (typeof node === 'string') return restoreNames(node, aliases);
  if (Array.isArray(node)) return node.map((n, i) => restoreNamesIn(n, aliases, `${path}[${i}]`));
  if (!isBag(node)) return node;
  const out: Bag = {};
  for (const [written, value] of Object.entries(node)) {
    const key = restoreNames(written, aliases);
    if (key !== written && Object.hasOwn(node, key)) {
      throw new MacroExpansionError(
        `Macro expansion wrote two keys under ${displayIdent(path)} that both stand for ` +
          `${displayIdent(key)}, so cdkd cannot tell which to keep. Keep the parameter's name out of ` +
          `whatever the transform builds that key from.`
      );
    }
    defineOwnKey(out, key, restoreNamesIn(value, aliases, `${path}.${key}`));
  }
  return out;
}

export function restoreReads(
  expanded: CloudFormationTemplate,
  aliases: readonly Alias[]
): CloudFormationTemplate {
  if (aliases.length === 0) return expanded;
  const out: Bag = {};
  for (const [section, value] of Object.entries(expanded as unknown as Bag)) {
    out[section] = section === 'Parameters' ? value : restoreNamesIn(value, aliases, section);
  }
  return out as unknown as CloudFormationTemplate;
}
