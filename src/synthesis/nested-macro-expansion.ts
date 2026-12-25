import { randomBytes } from 'node:crypto';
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
import { containsMacro } from './macro-detector.js';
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

/**
 * The assembly dir is untrusted: refuse a symlink leaf, write a fresh `wx` file and rename it over
 * (atomic, never follows a link).
 */
function writeExpandedTemplate(templatePath: string, template: CloudFormationTemplate): string {
  const dir = path.dirname(templatePath);
  const name = `${path.basename(templatePath).replace(/\.json$/i, '')}${EXPANDED_TEMPLATE_SUFFIX}`;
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
    fs.writeFileSync(tmpPath, JSON.stringify(template, null, 1), { flag: 'wx', mode: 0o644 });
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
  stack: Pick<StackInfo, 'nestedTemplates'> & { template?: unknown },
  expand: (
    template: CloudFormationTemplate,
    templatePath: string,
    passed: ReadonlySet<string> | 'unknown'
  ) => Promise<CloudFormationTemplate>
): Promise<number> {
  let expandedCount = 0;
  const done = new Map<string, string>();
  const passedByPath = new Map<string, Set<string> | 'unknown'>();
  const notePassed = (parent: unknown, logicalId: string, childPath: string): void => {
    const keys = rowParameterKeys(parent, logicalId);
    const known = passedByPath.get(childPath);
    if (keys === 'unknown' || known === 'unknown') {
      passedByPath.set(childPath, 'unknown');
      return;
    }
    passedByPath.set(childPath, new Set([...(known ?? []), ...keys]));
  };

  const processFile = async (templatePath: string, depth: number): Promise<string> => {
    const memo = done.get(templatePath);
    if (memo !== undefined) return memo;
    done.set(templatePath, templatePath);
    if (depth > MAX_NESTING_DEPTH) return templatePath;
    if (templatePath.toLowerCase().endsWith(EXPANDED_TEMPLATE_SUFFIX)) {
      throw new SynthesisError(
        `Nested template ${displayAssemblyPath(templatePath)} ends in ${EXPANDED_TEMPLATE_SUFFIX}, ` +
          `the name cdkd gives the macro-expanded copy of a nested template it writes beside the ` +
          `original. Rename it in the cloud assembly; refusing to expand the nested templates.`
      );
    }
    let template = readTemplate(templatePath);
    if (template === undefined) return templatePath;

    let changed = false;
    if (containsMacro(template)) {
      template = await expand(template, templatePath, passedByPath.get(templatePath) ?? 'unknown');
      expandedCount++;
      changed = true;
    }
    const rows = childPaths(template, templatePath);
    for (const { logicalId, childPath } of rows) notePassed(template, logicalId, childPath);
    for (const { logicalId, childPath } of rows) {
      const next = await processFile(childPath, depth + 1);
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
  for (const [logicalId, templatePath] of Object.entries(top)) {
    notePassed(stack.template, logicalId, templatePath);
  }
  for (const [logicalId, templatePath] of Object.entries(top)) {
    const next = await processFile(templatePath, 1);
    if (next !== templatePath) top[logicalId] = next;
  }
  return expandedCount;
}
