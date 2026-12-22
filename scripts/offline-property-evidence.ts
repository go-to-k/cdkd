import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript-v6';

import { collectSdkInterfaces, lowerFirst } from './gen-nested-key-coverage.ts';
import type { SdkMemberType } from './gen-nested-key-coverage.ts';
import { companionFiles } from './provider-companion-files.ts';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export type MemberSpelling = 'exact' | 'lowerFirst';

export interface TypedMemberEvidence {
  readonly client: string;
  readonly spelling: MemberSpelling;
  readonly interfaces: readonly string[];
}

/** Some AWS SDK clients (e.g. api-gateway) declare camelCase members, so both spellings count. */
export function typedSdkMember(
  property: string,
  clientPackage: string,
  repoRoot: string = REPO_ROOT
): TypedMemberEvidence | undefined {
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(property)) return undefined;
  const modelsDir = join(repoRoot, 'node_modules', clientPackage, 'dist-types/models');
  if (!existsSync(modelsDir)) return undefined;

  const interfaces = collectSdkInterfaces(modelsDir);
  const sendable = sendableInterfaces(interfaces);
  for (const spelling of ['exact', 'lowerFirst'] as const) {
    const needle = spelling === 'exact' ? property : lowerFirst(property);
    const hits: string[] = [];
    for (const [name, members] of interfaces) {
      if (!sendable.has(name)) continue;
      if (members.has(needle)) hits.push(name);
    }
    if (hits.length > 0) return { client: clientPackage, spelling, interfaces: hits.sort() };
  }
  return undefined;
}

/** `Type` and `Message` are query-protocol input names (auto-scaling, rds, etc.). */
const INPUT_ROOT_SUFFIXES = ['Request', 'Input', 'CommandInput', 'Type', 'Message'] as const;

// Walk reachability from input roots: a suffix rule misses nested shapes, and response-only models
// must not count.
function sendableInterfaces(
  interfaces: ReadonlyMap<string, ReadonlyMap<string, SdkMemberType>>
): Set<string> {
  const roots = [...interfaces.keys()].filter((n) => INPUT_ROOT_SUFFIXES.some((s) => n.endsWith(s)));
  const reachable = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (reachable.has(name)) continue;
    reachable.add(name);
    const members = interfaces.get(name);
    if (members === undefined) continue;
    for (const type of members.values()) {
      if (type.refName !== undefined && !reachable.has(type.refName)) queue.push(type.refName);
    }
  }
  return reachable;
}

export interface WiringEvidence {
  readonly sites: readonly string[];
}

/**
 * Positive evidence only (table-driven wiring is invisible). `.X` access is not counted:
 * read-backs use it too.
 */
export function providerWiresProperty(
  property: string,
  providerRelPath: string | undefined,
  repoRoot: string = REPO_ROOT
): WiringEvidence | undefined {
  if (!providerRelPath) return undefined;
  const abs = join(repoRoot, providerRelPath);
  if (!existsSync(abs)) return undefined;

  const sites = new Set<string>();
  for (const file of [abs, ...companionFiles(abs)]) {
    const relPath = file === abs ? providerRelPath : relative(repoRoot, file).split(sep).join('/');
    const source = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
 true,
      ts.ScriptKind.TS
    );

    const record = (node: ts.Node): void => {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      sites.add(`${relPath}:${line + 1}`);
    };

    const visit = (node: ts.Node): void => {
      if (
        ts.isElementAccessExpression(node) &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        node.argumentExpression.text === property
      ) {
        record(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  if (sites.size === 0) return undefined;
  return { sites: [...sites].sort() };
}
