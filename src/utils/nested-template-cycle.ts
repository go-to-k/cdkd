import * as fs from 'node:fs';
import * as path from 'node:path';
import { displayIdent, displayStackName } from './display-safe.js';
import {
  displayAssemblyPath,
  renderAssemblyPathEscape,
  resolveAssemblyPath,
  type ResolvedAssemblyPath,
} from './assembly-path.js';

/**
 * Validate the whole tree before deploying. Refuse repeats on one chain only; Conditions are
 * ignored, matching `diff --recursive`.
 */

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

export interface NestedTemplateHop {
  logicalId: string;
  templatePath: string;
}

export type NestedTemplateTreeDefect =
  | {
      kind: 'too-large';
      chain: NestedTemplateHop[];
    }
  | {
      kind: 'too-deep';
      chain: NestedTemplateHop[];
    }
  | {
      kind: 'cycle';
      chain: NestedTemplateHop[];
    }
  | {
      kind: 'absolute-path';
      chain: NestedTemplateHop[];
      logicalId: string;
      assetPath: string;
    }
  | {
      kind: 'escaping-path';
      chain: NestedTemplateHop[];
      logicalId: string;
      assetPath: string;
      escape: Extract<ResolvedAssemblyPath, { contained: false }>;
      dir: string;
    };

/** `startsWith('/')` covers a POSIX-style absolute path on Windows. */
export function isAbsoluteAssetPath(p: string): boolean {
  return path.isAbsolute(p) || p.startsWith('/');
}

/** The directory is realpathed so symlinked directories cannot hide a cycle. */
export function templateIdentity(templatePath: string): string {
  const dir = path.dirname(templatePath);
  let realDir: string;
  try {
    // Use `.native`: the JS realpath folds `..` lexically and can spin on a symlinked assembly.
    realDir = fs.realpathSync.native(dir);
  } catch {
    realDir = path.resolve(dir);
  }
  return path.join(realDir, path.basename(templatePath));
}

export interface NestedTemplateRow {
  logicalId: string;
  assetPath: string;
}

/**
 * NestedStackProvider must follow exactly these rows: accept whatever Object.entries takes (arrays
 * too), or a cycle slips through.
 */
export function listNestedTemplateRows(template: unknown): NestedTemplateRow[] {
  if (template === null || typeof template !== 'object') return [];
  const resources = (template as { Resources?: unknown }).Resources;
  if (resources === null || resources === undefined) return [];
  const rows: NestedTemplateRow[] = [];
  for (const [logicalId, resource] of Object.entries(resources as object)) {
    const row = resource as { Type?: unknown; Metadata?: unknown } | null | undefined;
    if (row?.Type !== NESTED_STACK_TYPE) continue;
    const meta = row.Metadata as Record<string, unknown> | null | undefined;
    const assetPath = meta?.['aws:asset:path'];
    if (typeof assetPath !== 'string' || assetPath.length === 0) continue;
    rows.push({ logicalId, assetPath });
  }
  return rows;
}

function readNestedRows(templatePath: string): NestedTemplateRow[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(templatePath, 'utf-8'));
  } catch {
    return undefined;
  }
  return listNestedTemplateRows(parsed);
}

export const MAX_NESTING_DEPTH = 512;

/**
 * Symlinks can multiply lexical spellings exponentially without repeating an identity, hence a row
 * budget.
 */
export const MAX_ROWS_FOLLOWED = 10_000;

export function findNestedTemplateTreeDefect(
  nestedTemplates: Readonly<Record<string, string>>,
  ancestorTemplatePaths: Iterable<string> = []
): NestedTemplateTreeDefect | undefined {
  const onChain = new Set<string>();
  for (const p of ancestorTemplatePaths) onChain.add(templateIdentity(p));
  // Memo is keyed on the lexical path, not identity: child paths resolve lexically.
  const clean = new Set<string>();
  const chain: NestedTemplateHop[] = [];
  let rowsFollowed = 0;

  const visit = (logicalId: string, templatePath: string): NestedTemplateTreeDefect | undefined => {
    if (typeof templatePath !== 'string') return undefined;
    const identity = templateIdentity(templatePath);
    const lexical = path.resolve(templatePath);
    chain.push({ logicalId, templatePath: identity });
    try {
      if (onChain.has(identity)) return { kind: 'cycle', chain: [...chain] };
      if (chain.length > MAX_NESTING_DEPTH) return { kind: 'too-deep', chain: [...chain] };
      if (++rowsFollowed > MAX_ROWS_FOLLOWED) return { kind: 'too-large', chain: [...chain] };
      if (clean.has(lexical)) return undefined;
      const rows = readNestedRows(templatePath);
      if (rows === undefined) return undefined;
      onChain.add(identity);
      try {
        const dir = path.dirname(templatePath);
        for (const row of rows) {
          if (isAbsoluteAssetPath(row.assetPath)) {
            return {
              kind: 'absolute-path',
              chain: [...chain],
              logicalId: row.logicalId,
              assetPath: row.assetPath,
            };
          }
          const resolved = resolveAssemblyPath(dir, row.assetPath);
          if (!resolved.contained) {
            return {
              kind: 'escaping-path',
              chain: [...chain],
              logicalId: row.logicalId,
              assetPath: row.assetPath,
              escape: resolved,
              dir,
            };
          }
          const defect = visit(row.logicalId, resolved.path);
          if (defect) return defect;
        }
      } finally {
        onChain.delete(identity);
      }
      clean.add(lexical);
      return undefined;
    } finally {
      chain.pop();
    }
  };

  for (const [logicalId, templatePath] of Object.entries(nestedTemplates)) {
    const defect = visit(logicalId, templatePath);
    if (defect) return defect;
  }
  return undefined;
}

const MAX_RENDERED_HOPS = 8;

function renderChain(chain: readonly NestedTemplateHop[]): string {
  const hop = (h: NestedTemplateHop): string =>
    `${displayIdent(h.logicalId)} (${displayAssemblyPath(h.templatePath)})`;
  if (chain.length <= MAX_RENDERED_HOPS) return chain.map(hop).join(' then ');
  const keep = MAX_RENDERED_HOPS / 2;
  return [
    ...chain.slice(0, keep).map(hop),
    `... ${chain.length - 2 * keep} more ...`,
    ...chain.slice(-keep).map(hop),
  ].join(' then ');
}

export function renderNestedTemplateTreeDefect(
  defect: NestedTemplateTreeDefect,
  stackName: string,
  action: string
): string {
  const provenance =
    `CDK emits an acyclic nested template tree with relative asset paths, so this ` +
    `indicates the synth output was hand-modified or generated by a non-CDK toolchain. ` +
    `Refusing to ${action}.`;
  const owner = (chain: readonly NestedTemplateHop[]): string => {
    const ids = chain.slice(0, -1).map((h) => h.logicalId);
    const keep = MAX_RENDERED_HOPS / 2;
    if (ids.length <= MAX_RENDERED_HOPS) return displayStackName([stackName, ...ids].join('~'));
    const head = displayStackName([stackName, ...ids.slice(0, keep)].join('~'));
    const tail = displayStackName(ids.slice(-keep).join('~'));
    return `${head}~...${ids.length - 2 * keep} more...~${tail}`;
  };
  if (defect.kind === 'cycle') {
    const closing = defect.chain[defect.chain.length - 1]!;
    return (
      `The nested template tree under stack ${displayStackName(stackName)} contains a cycle: ` +
      `${renderChain(defect.chain)}. Nested stack ${displayIdent(closing.logicalId)} ` +
      `(declared in stack ${owner(defect.chain)}) resolves to a template that is already ` +
      `on that nesting chain, so its Metadata['aws:asset:path'] closes a cycle. ${provenance}`
    );
  }
  if (defect.kind === 'too-large') {
    return (
      `The nested template tree under stack ${displayStackName(stackName)} has more than ` +
      `${MAX_ROWS_FOLLOWED} nested-stack rows to follow (the walk stopped at ` +
      `${renderChain(defect.chain)}). That is far beyond any CDK-generated assembly. Symlinked ` +
      `directories can give one template file many paths, which multiplies the tree without ` +
      `ever repeating on one chain. Refusing to ${action}.`
    );
  }
  if (defect.kind === 'too-deep') {
    return (
      `The nested template tree under stack ${displayStackName(stackName)} nests more than ` +
      `${MAX_NESTING_DEPTH} levels deep: ${renderChain(defect.chain)}. No tree that deep can ` +
      `deploy, because each level lengthens the child's state key and S3 caps a key at 1024 ` +
      `bytes. ${provenance}`
    );
  }
  if (defect.kind === 'escaping-path') {
    return (
      `The nested template tree under stack ${displayStackName(stackName)} has nested stack ` +
      `${displayIdent(defect.logicalId)} (reached through ${renderChain(defect.chain)}) with ` +
      `Metadata['aws:asset:path']=${displayAssemblyPath(defect.assetPath)} which ` +
      `${renderAssemblyPathEscape(defect.escape, defect.dir, action)}`
    );
  }
  return (
    `The nested template tree under stack ${displayStackName(stackName)} has nested stack ` +
    `${displayIdent(defect.logicalId)} (reached through ${renderChain(defect.chain)}) with ` +
    `Metadata['aws:asset:path']=${displayAssemblyPath(defect.assetPath)} which is absolute. ${provenance}`
  );
}
