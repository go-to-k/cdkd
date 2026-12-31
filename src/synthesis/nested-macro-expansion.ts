import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CloudFormationTemplate } from '../types/resource/template.js';
import {
  displayAssemblyPath,
  renderAssemblyPathEscape,
  resolveAssemblyPath,
} from '../utils/assembly-path.js';
import { displaySafe } from '../utils/display-safe.js';
import { SynthesisError } from '../utils/error-handler.js';
import { listNestedTemplateRows, MAX_NESTING_DEPTH } from '../utils/nested-template-cycle.js';
import { declaresNoEcho } from '../deployment/noecho-declared.js';
import {
  boundParameterText,
  isListParameterType,
  isSsmParameterType,
} from '../utils/parameter-types.js';
import { containsMacro } from './macro-detector.js';
import { subNames } from './template-reads.js';
import type { StackInfo } from './assembly-reader.js';

/**
 * Expanded copies sit beside the original so relative asset paths resolve inside the assembly; the
 * original is never modified.
 */

export const EXPANDED_TEMPLATE_SUFFIX = '.cdkd-expanded.json';

function readTemplate(templatePath: string): CloudFormationTemplate | undefined {
  try {
    return JSON.parse(fs.readFileSync(templatePath, 'utf-8')) as CloudFormationTemplate;
  } catch {
    return undefined;
  }
}

/** What this process wrote, by path: stacks sharing a template can expand it differently. */
const written = new Map<string, string>();

/**
 * The assembly dir is untrusted: refuse a symlink leaf, write a fresh `wx` file and rename it over
 * (atomic, never follows a link).
 */
function writeExpandedTemplate(templatePath: string, template: CloudFormationTemplate): string {
  const dir = path.dirname(templatePath);
  const text = JSON.stringify(template, null, 1);
  const base = path.basename(templatePath).replace(/\.json$/i, '');
  const plain = `${base}${EXPANDED_TEMPLATE_SUFFIX}`;
  const taken = written.get(path.join(dir, plain));
  const name =
    taken === undefined || taken === text
      ? plain
      : `${base}.${createHash('sha256').update(text).digest('hex').slice(0, 16)}${EXPANDED_TEMPLATE_SUFFIX}`;
  const resolved = resolveAssemblyPath(dir, name);
  if (!resolved.contained) {
    throw new SynthesisError(
      `Cannot write the macro-expanded copy of nested template ${displayAssemblyPath(templatePath)}: ` +
        `${displayAssemblyPath(name)} ${renderAssemblyPathEscape(resolved, dir, 'write')}`
    );
  }
  const expandedPath = path.join(dir, name);
  let existing: fs.Stats | undefined;
  try {
    existing = fs.lstatSync(expandedPath);
  } catch {
    existing = undefined;
  }
  if (existing !== undefined && !existing.isFile()) {
    throw new SynthesisError(
      `Refusing to write the macro-expanded copy of nested template ` +
        `${displayAssemblyPath(templatePath)}: ${displayAssemblyPath(expandedPath)} already exists ` +
        `and is ${existing.isSymbolicLink() ? 'a symbolic link' : 'not a regular file'}. ` +
        `cdkd writes that file itself; remove it and re-run.`
    );
  }
  const tmpPath = path.join(dir, `.${name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmpPath, text, { flag: 'wx', mode: 0o644 });
    fs.renameSync(tmpPath, expandedPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Not created, or already renamed.
    }
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    throw new SynthesisError(
      `Could not write the macro-expanded copy of nested template ` +
        `${displayAssemblyPath(templatePath)} to ${displayAssemblyPath(expandedPath)}` +
        `${typeof code === 'string' ? ` (${displaySafe(code)})` : ''}. cdkd writes it beside the ` +
        `original in the cloud assembly directory, which must be writable.`,
      err instanceof Error ? err : undefined
    );
  }
  written.set(expandedPath, text);
  return expandedPath;
}

export function nestedTemplateBytes(templatePath: string): number {
  const template = readTemplate(templatePath);
  return template === undefined ? 0 : JSON.stringify(template).length;
}

/** The parameter names a nested-stack row passes its child; `unknown` when not a literal map. */
function rowParameterKeys(template: unknown, logicalId: string): string[] | 'unknown' {
  const resources = (template as { Resources?: unknown } | undefined)?.Resources;
  const row = (resources as Record<string, { Properties?: unknown }> | undefined)?.[logicalId];
  const params = (row?.Properties as { Parameters?: unknown } | undefined)?.Parameters;
  if (params === undefined) return [];
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return 'unknown';
  return Object.keys(params).some((k) => k.startsWith('Fn::') || k === 'Ref')
    ? 'unknown'
    : Object.keys(params);
}

type KnownValues = ReadonlyMap<string, string>;

/** The text a parameter of `type` holds once bound; undefined when its reference may read otherwise. */
function boundText(value: string, type: string): string | undefined {
  const text = boundParameterText(value);
  if (type === 'Number' || type === 'List<Number>') {
    const members = type === 'Number' ? [text] : text.split(',').map((m) => m.trim());
    return members.every((m) => String(Number(m)) === m) ? members.join(',') : undefined;
  }
  if (!isListParameterType(type)) return text;
  return text
    .split(',')
    .map((m) => m.trim())
    .join(',');
}

/** A stack's parameters whose value is already certain: what `given` holds, else the Default. */
function parameterValuesOf(
  template: unknown,
  passed: ReadonlySet<string> | 'unknown',
  given: KnownValues
): Map<string, string> {
  const values = new Map<string, string>();
  const parameters = (template as { Parameters?: unknown } | undefined)?.Parameters;
  if (parameters === null || typeof parameters !== 'object') return values;
  for (const [name, definition] of Object.entries(parameters as Record<string, unknown>)) {
    if (definition === null || typeof definition !== 'object') continue;
    const { Default: fallback, Type: type } = definition as { Default?: unknown; Type?: unknown };
    if (declaresNoEcho(definition) || typeof type !== 'string' || isSsmParameterType(type))
      continue;
    let value = given.get(name);
    if (value === undefined && passed !== 'unknown' && !passed.has(name)) {
      if (typeof fallback === 'string' || typeof fallback === 'number') value = String(fallback);
    }
    const text = value === undefined ? undefined : boundText(value, type);
    if (text !== undefined) values.set(name, text);
  }
  return values;
}

function settledText(node: unknown, values: KnownValues): string | undefined {
  if (typeof node === 'string') return node.includes('{{resolve:') ? undefined : node;
  if (typeof node === 'number' || typeof node === 'boolean') return String(node);
  if (Array.isArray(node)) {
    const members = node.map((member) => settledText(member, values));
    return members.some((m) => m === undefined) ? undefined : members.join(',');
  }
  if (node === null || typeof node !== 'object' || Object.keys(node).length !== 1) return undefined;
  const {
    Ref: ref,
    'Fn::Join': join,
    'Fn::Sub': sub,
  } = node as { Ref?: unknown; 'Fn::Join'?: unknown; 'Fn::Sub'?: unknown };
  if (typeof ref === 'string') return values.get(ref);
  if (typeof sub === 'string' && !sub.includes('{{resolve:') && !sub.includes('${!')) {
    const names = subNames(sub);
    return names.every((name) => values.has(name))
      ? sub.replace(/\$\{([^}]*)\}/g, (_whole, name: string) => values.get(name.trim())!)
      : undefined;
  }
  if (!Array.isArray(join) || typeof join[0] !== 'string' || !Array.isArray(join[1])) {
    return undefined;
  }
  const parts = join[1].map((part) =>
    Array.isArray(part) ? undefined : settledText(part, values)
  );
  return parts.some((p) => p === undefined) ? undefined : parts.join(join[0]);
}

function rowParameterValues(
  template: unknown,
  logicalId: string,
  values: KnownValues
): Map<string, string> {
  const row = (template as { Resources?: Record<string, { Properties?: unknown }> } | undefined)
    ?.Resources?.[logicalId];
  const given = (row?.Properties as { Parameters?: Record<string, unknown> } | undefined)
    ?.Parameters;
  const out = new Map<string, string>();
  for (const [name, node] of Object.entries(given ?? {})) {
    const text = settledText(node, values);
    if (text !== undefined) out.set(name, boundParameterText(text));
  }
  return out;
}

function childPaths(
  template: unknown,
  templatePath: string
): Array<{ logicalId: string; childPath: string }> {
  const dir = path.dirname(templatePath);
  const out: Array<{ logicalId: string; childPath: string }> = [];
  for (const row of listNestedTemplateRows(template)) {
    const resolved = resolveAssemblyPath(dir, row.assetPath);
    if (resolved.contained) out.push({ logicalId: row.logicalId, childPath: resolved.path });
  }
  return out;
}

/** Every nested template `template` names, also inside a loop its transform has not expanded. */
function childPathsWritten(template: unknown, templatePath: string): string[] {
  const dir = path.dirname(templatePath);
  const found = new Set<string>();
  const visit = (node: unknown): void => {
    if (node === null || typeof node !== 'object') return;
    const { Type: type, Metadata: metadata } = node as { Type?: unknown; Metadata?: unknown };
    const asset = (metadata as Record<string, unknown> | null | undefined)?.['aws:asset:path'];
    if (type === 'AWS::CloudFormation::Stack' && typeof asset === 'string') {
      const resolved = resolveAssemblyPath(dir, asset);
      if (resolved.contained) found.add(resolved.path);
    }
    Object.values(node).forEach(visit);
  };
  visit(template);
  return [...found];
}

export function macroCarryingNestedTemplates(stack: Pick<StackInfo, 'nestedTemplates'>): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const walk = (templatePath: string, depth: number): void => {
    if (depth > MAX_NESTING_DEPTH || seen.has(templatePath)) return;
    seen.add(templatePath);
    const template = readTemplate(templatePath);
    if (template === undefined) return;
    if (containsMacro(template)) found.push(templatePath);
    for (const { childPath } of childPaths(template, templatePath)) walk(childPath, depth + 1);
  };
  for (const templatePath of Object.values(stack.nestedTemplates ?? {})) walk(templatePath, 1);
  return found;
}

/**
 * Walk children only after the parent template's own expansion, since a transform can add or keep
 * nested-stack rows.
 */
export async function expandNestedTemplateMacros(
  stack: Pick<StackInfo, 'nestedTemplates'> & { template?: unknown; stackName?: string },
  expand: (
    template: CloudFormationTemplate,
    templatePath: string,
    passed: ReadonlySet<string> | 'unknown',
    values: ReadonlyMap<string, string>
  ) => Promise<CloudFormationTemplate>
): Promise<number> {
  let expandedCount = 0;
  const done = new Map<string, string>();
  const passedByPath = new Map<string, Set<string> | 'unknown'>();
  const valuesByPath = new Map<string, Map<string, string>>();
  const notePassed = (
    parent: unknown,
    parentValues: KnownValues,
    logicalId: string,
    childPath: string
  ): void => {
    const keys = rowParameterKeys(parent, logicalId);
    const values =
      keys === 'unknown'
        ? new Map<string, string>()
        : rowParameterValues(parent, logicalId, parentValues);
    const other = valuesByPath.get(childPath);
    // Two rows share one expanded copy, so only a value both pass is certain.
    valuesByPath.set(
      childPath,
      other === undefined ? values : new Map([...values].filter(([k, v]) => other.get(k) === v))
    );
    const known = passedByPath.get(childPath);
    if (keys === 'unknown' || known === 'unknown') {
      passedByPath.set(childPath, 'unknown');
      return;
    }
    passedByPath.set(childPath, new Set([...(known ?? []), ...keys]));
  };

  const raw = new Map<string, CloudFormationTemplate | undefined>();
  const read = (templatePath: string): CloudFormationTemplate | undefined => {
    if (!raw.has(templatePath)) raw.set(templatePath, readTemplate(templatePath));
    return raw.get(templatePath);
  };
  const seen = new Set<string>();
  /** The templates below `paths`, every parent before its children. */
  const parentsFirst = (paths: readonly string[], depth: number): string[] => {
    const order: string[] = [];
    const visit = (templatePath: string, at: number): void => {
      if (at > MAX_NESTING_DEPTH || seen.has(templatePath)) return;
      seen.add(templatePath);
      if (templatePath.toLowerCase().endsWith(EXPANDED_TEMPLATE_SUFFIX)) {
        throw new SynthesisError(
          `Nested template ${displayAssemblyPath(templatePath)} ends in ${EXPANDED_TEMPLATE_SUFFIX}, ` +
            `the name cdkd gives the macro-expanded copy of a nested template it writes beside the ` +
            `original. Rename it in the cloud assembly; refusing to expand the nested templates.`
        );
      }
      const children = childPathsWritten(read(templatePath), templatePath);
      for (const childPath of children.reverse()) visit(childPath, at + 1);
      order.unshift(templatePath);
    };
    for (const templatePath of [...paths].reverse()) visit(templatePath, depth);
    return order;
  };

  const expandedByPath = new Map<string, CloudFormationTemplate>();
  const expandOne = async (templatePath: string): Promise<string[]> => {
    let template = read(templatePath);
    const passed = passedByPath.get(templatePath);
    if (passed === undefined) {
      // No parent has it as a row after its own expansion, or not yet.
      seen.delete(templatePath);
      return [];
    }
    if (template === undefined) return [];
    const given = valuesByPath.get(templatePath) ?? new Map<string, string>();
    if (containsMacro(template)) {
      template = await expand(template, templatePath, passed, given);
      expandedCount++;
      expandedByPath.set(templatePath, template);
    }
    const rows = childPaths(template, templatePath);
    const values = parameterValuesOf(template, passed, given);
    for (const { logicalId, childPath } of rows) notePassed(template, values, logicalId, childPath);
    return rows.map(({ childPath }) => childPath);
  };

  const writeBack = (templatePath: string): string => {
    const memo = done.get(templatePath);
    if (memo !== undefined) return memo;
    done.set(templatePath, templatePath);
    const template = expandedByPath.get(templatePath) ?? raw.get(templatePath);
    if (template === undefined) return templatePath;
    let changed = expandedByPath.has(templatePath);
    for (const { logicalId, childPath } of childPaths(template, templatePath)) {
      const next = writeBack(childPath);
      if (next === childPath) continue;
      const row = (template.Resources as Record<string, { Metadata?: Record<string, unknown> }>)[
        logicalId
      ]!;
      row.Metadata = {
        ...row.Metadata,
        'aws:asset:path': path.relative(path.dirname(templatePath), next),
      };
      changed = true;
    }
    if (!changed) return templatePath;
    const expandedPath = writeExpandedTemplate(templatePath, template);
    done.set(templatePath, expandedPath);
    return expandedPath;
  };

  const top = stack.nestedTemplates;
  if (top === undefined) return 0;
  const rootValues = parameterValuesOf(stack.template, new Set(), new Map());
  if (stack.stackName !== undefined) rootValues.set('AWS::StackName', stack.stackName);
  for (const [logicalId, templatePath] of Object.entries(top)) {
    notePassed(stack.template, rootValues, logicalId, templatePath);
  }
  // A template several parents share is expanded once, after each of them has said what it passes.
  const queue = parentsFirst(Object.values(top), 1);
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    // A transform can add a row whose template the first walk did not see.
    queue.push(...parentsFirst(await expandOne(next), 2));
  }
  for (const [logicalId, templatePath] of Object.entries(top)) {
    const next = writeBack(templatePath);
    if (next !== templatePath) top[logicalId] = next;
  }
  return expandedCount;
}
