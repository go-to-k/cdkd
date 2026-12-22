/** Reachability is checked per symbol, not per module: a loaded module's exports can all be dead. */

import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript-v6';

const SCRIPT_DIR = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const SRC_ROOT = join(REPO_ROOT, 'src');
const VITE_CONFIG = join(REPO_ROOT, 'vite.config.ts');

const ENTRY_RELATIVE = ['src/index.ts', 'src/cli/index.ts'] as const;

export const NO_LIVE_CALLER_TAG = '@no-live-caller';
export const TEST_ONLY_TAG = '@test-only-export';

const MIN_REASON_CHARS = 24;

export const FLOORS = {
  srcFiles: 250,
  loadedModules: 240,
  reachableSymbols: 900,
  scopeFiles: 40,
  liveScopeSymbols: 40,
  shimFiles: 30,
} as const;

export type ModuleClass =
  | 'live'
  | 'live-partial'
  | 'loaded-only'
  | 'unreferenced'
  | 'shim-consumed'
  | 'shim-unreferenced'
  | 'types-only';

export type FindingKind = 'unannotated' | 'stale-annotation' | 'bare-annotation';

export interface Finding {
  readonly file: string;
  readonly line: number;
  readonly symbol: string;
  readonly kind: FindingKind;
  readonly tag?: string;
}

export interface ScopeModule {
  readonly file: string;
  readonly moduleClass: ModuleClass;
  readonly loaded: boolean;
  readonly exportedSymbols: number;
  readonly liveSymbols: number;
  readonly deadSymbols: readonly string[];
}

export interface ReachabilityReport {
  readonly filesScanned: number;
  readonly loadedModules: number;
  readonly reachableSymbols: number;
  readonly scopeFiles: number;
  readonly scopeExportedSymbols: number;
  readonly liveScopeSymbols: number;
  readonly deadScopeSymbols: number;
  readonly shimFiles: number;
  readonly annotatedNoLiveCaller: number;
  readonly annotatedTestOnly: number;
  readonly modules: readonly ScopeModule[];
  readonly findings: readonly Finding[];
  readonly parseErrors: readonly string[];
}

export interface AnalysisInput {
  readonly sources: ReadonlyMap<string, string>;
  readonly entries: readonly string[];
  readonly scopeRoot: string;
  readonly repoRoot: string;
  readonly parseCache?: ParseCache;
}

export type ParseCache = Map<string, { readonly text: string; readonly parsed: ParsedFile }>;

type ParsedFile = { info: FileInfo; parseError?: string };

interface ImportBinding {
  readonly spec: string;
  readonly imported: string;
  readonly typeOnly: boolean;
}

interface ReExport {
  readonly spec: string;
  readonly exported: string;
  readonly imported: string;
  readonly typeOnly: boolean;
  readonly star: boolean;
}

interface DeclInfo {
  readonly exported: boolean;
  readonly refs: Set<string>;
  readonly dynamicSpecs: Set<string>;
  readonly line: number;
  readonly tag?: string;
  readonly reasonChars: number;
}

interface FileInfo {
  readonly path: string;
  readonly importsByLocal: Map<string, ImportBinding>;
  readonly reexports: ReExport[];
  readonly decls: Map<string, DeclInfo>;
  readonly moduleRefs: Set<string>;
  readonly moduleDynamicSpecs: Set<string>;
  readonly importedFiles: Set<string>;
  readonly hasExternalReExport: boolean;
}

/** Skip type positions, but walk `class extends` (evaluated at runtime), unlike `implements`. */
function collectRefs(node: ts.Node, out: Set<string>, dynamicSpecs: Set<string>): void {
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = n.arguments[0];
      if (arg && ts.isStringLiteral(arg)) dynamicSpecs.add(arg.text);
      return;
    }
    if (ts.isHeritageClause(n)) {
      if (n.token === ts.SyntaxKind.ExtendsKeyword) for (const t of n.types) visit(t.expression);
      return;
    }
    if (ts.isTypeNode(n) || ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n)) return;
    if (ts.isPropertyAccessExpression(n)) return visit(n.expression);
    if (ts.isPropertyAssignment(n)) return visit(n.initializer);
    if (ts.isIdentifier(n)) {
      out.add(n.text);
      return;
    }
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(node, visit);
}

function readTag(text: string, node: ts.Node): { tag?: string; reasonChars: number } {
  const ranges = ts.getLeadingCommentRanges(text, node.getFullStart()) ?? [];
  for (const tag of [NO_LIVE_CALLER_TAG, TEST_ONLY_TAG]) {
    for (const range of ranges) {
      const comment = text.slice(range.pos, range.end);
      const at = comment.indexOf(tag);
      if (at < 0) continue;
      const reason = comment
        .slice(at + tag.length)
        .replace(/^[ \t]*[-:—]?[ \t]*/, '')
        .replace(/[*/\s]+/g, ' ')
        .trim();
      return { tag, reasonChars: reason.length };
    }
  }
  return { reasonChars: 0 };
}

function parseFile(path: string, text: string): ParsedFile {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const syntactic = (sf as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] })
    .parseDiagnostics;
  const info: FileInfo = {
    path,
    importsByLocal: new Map(),
    reexports: [],
    decls: new Map(),
    moduleRefs: new Set(),
    moduleDynamicSpecs: new Set(),
    importedFiles: new Set(),
    hasExternalReExport: false,
  };
  let externalReExports = 0;

  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) {
      const spec = (st.moduleSpecifier as ts.StringLiteral).text;
      const clause = st.importClause;
      // `import type` is erased whole; inline `import { type X }` still loads the module under
      // `verbatimModuleSyntax`.
      if (!clause?.isTypeOnly) info.importedFiles.add(spec);
      if (!clause) continue;
      const typeOnly = clause.isTypeOnly;
      if (clause.name) {
        info.importsByLocal.set(clause.name.text, { spec, imported: 'default', typeOnly });
      }
      const named = clause.namedBindings;
      if (named && ts.isNamespaceImport(named)) {
        info.importsByLocal.set(named.name.text, { spec, imported: '*', typeOnly });
      }
      if (named && ts.isNamedImports(named)) {
        for (const el of named.elements) {
          info.importsByLocal.set(el.name.text, {
            spec,
            imported: (el.propertyName ?? el.name).text,
            typeOnly: typeOnly || el.isTypeOnly,
          });
        }
      }
      continue;
    }

    if (ts.isExportDeclaration(st) && st.moduleSpecifier) {
      const spec = (st.moduleSpecifier as ts.StringLiteral).text;
      if (!st.isTypeOnly) info.importedFiles.add(spec);
      if (!spec.startsWith('.')) externalReExports++;
      if (!st.exportClause) {
        info.reexports.push({ spec, exported: '*', imported: '*', typeOnly: st.isTypeOnly, star: true });
      } else if (ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) {
          info.reexports.push({
            spec,
            exported: el.name.text,
            imported: (el.propertyName ?? el.name).text,
            typeOnly: st.isTypeOnly || el.isTypeOnly,
            star: false,
          });
        }
      }
      continue;
    }

    const modifiers = ts.canHaveModifiers(st) ? (ts.getModifiers(st) ?? []) : [];
    const exported = modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    const line = sf.getLineAndCharacterOfPosition(st.getStart(sf)).line + 1;
    const { tag, reasonChars } = readTag(text, st);

    const addDecl = (name: string, node: ts.Node): void => {
      const refs = new Set<string>();
      const dynamicSpecs = new Set<string>();
      collectRefs(node, refs, dynamicSpecs);
      info.decls.set(name, { exported, refs, dynamicSpecs, line, tag, reasonChars });
    };

    // Anonymous default exports register as `default`, else the module reads as `types-only` and
    // is exempt.
    if (ts.isFunctionDeclaration(st)) addDecl(st.name?.text ?? 'default', st);
    else if (ts.isClassDeclaration(st)) addDecl(st.name?.text ?? 'default', st);
    else if (ts.isEnumDeclaration(st)) addDecl(st.name.text, st);
    else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        const names: string[] = [];
        const bind = (n: ts.BindingName): void => {
          if (ts.isIdentifier(n)) names.push(n.text);
          else for (const el of n.elements) if (ts.isBindingElement(el)) bind(el.name);
        };
        bind(d.name);
        for (const name of names) addDecl(name, d);
      }
    } else if (!ts.isInterfaceDeclaration(st) && !ts.isTypeAliasDeclaration(st)) {
      collectRefs(st, info.moduleRefs, info.moduleDynamicSpecs);
      if (ts.isExpressionStatement(st) && ts.isIdentifier(st.expression)) {
        info.moduleRefs.add(st.expression.text);
      }
    }
  }

  for (const decl of info.decls.values()) {
    for (const spec of decl.dynamicSpecs) info.importedFiles.add(spec);
  }
  for (const spec of info.moduleDynamicSpecs) info.importedFiles.add(spec);

  const parseError =
    syntactic && syntactic.length > 0
      ? `${path}: ${syntactic.length} parse diagnostic(s); first: ${ts.flattenDiagnosticMessageText(syntactic[0]!.messageText, ' ')}`
      : undefined;

  return {
    info: { ...info, hasExternalReExport: externalReExports > 0 },
    parseError,
  };
}

export function analyzeReachability(input: AnalysisInput): ReachabilityReport {
  const { sources, entries, scopeRoot, repoRoot, parseCache } = input;
  const infos = new Map<string, FileInfo>();
  const parseErrors: string[] = [];

  for (const [path, text] of sources) {
    const hit = parseCache?.get(path);
    let parsed: ParsedFile;
    if (hit !== undefined && hit.text === text) parsed = hit.parsed;
    else {
      parsed = parseFile(path, text);
      parseCache?.set(path, { text, parsed });
    }
    const { info, parseError } = parsed;
    infos.set(path, info);
    if (parseError) parseErrors.push(parseError);
  }

  const resolveSpec = (from: string, spec: string): string | undefined => {
    if (!spec.startsWith('.')) return undefined;
    const base = resolve(dirname(from), spec);
    const candidates = [
      base.endsWith('.js') ? `${base.slice(0, -3)}.ts` : `${base}.ts`,
      `${base.replace(/\.js$/, '')}${sep}index.ts`,
      base,
    ];
    for (const c of candidates) if (sources.has(c)) return c;
    return undefined;
  };

  const loaded = new Set<string>();
  const stack = [...entries];
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (loaded.has(file)) continue;
    loaded.add(file);
    const info = infos.get(file);
    if (!info) continue;
    for (const spec of info.importedFiles) {
      const target = resolveSpec(file, spec);
      if (target && !loaded.has(target)) stack.push(target);
    }
  }

  const key = (file: string, name: string): string => `${file}#${name}`;
  const MODULE_SYMBOL = '<module>';
  const cycleTruncated = new Set<string>();

  const exportCache = new Map<string, string[]>();
  const resolveExport = (file: string, name: string, seen: Set<string>): string[] => {
    const ck = key(file, name);
    const cached = exportCache.get(ck);
    if (cached) return cached;
    if (seen.has(ck)) {
      cycleTruncated.add(ck);
      return [];
    }
    seen.add(ck);
    const info = infos.get(file);
    if (!info) return [];
    if (info.decls.has(name)) {
      exportCache.set(ck, [ck]);
      return [ck];
    }
    const out: string[] = [];
    let truncated = false;
    for (const re of info.reexports) {
      if (re.typeOnly) continue;
      const target = resolveSpec(file, re.spec);
      if (!target) continue;
      const before = cycleTruncated.size;
      if (re.star) out.push(...resolveExport(target, name, seen));
      else if (re.exported === name) out.push(...resolveExport(target, re.imported, seen));
      if (cycleTruncated.size !== before) truncated = true;
    }
    // Never memoize a cycle-truncated result: a later lookup would read a reachable symbol as
    // dead.
    if (!truncated) exportCache.set(ck, out);
    return out;
  };

  const edges = new Map<string, Set<string>>();
  const addEdges = (
    file: string,
    info: FileInfo,
    from: string,
    refs: Set<string>,
    dynamicSpecs: Set<string>
  ): void => {
    let set = edges.get(from);
    if (!set) {
      set = new Set();
      edges.set(from, set);
    }
    for (const ref of refs) {
      if (info.decls.has(ref)) {
        set.add(key(file, ref));
        continue;
      }
      const imported = info.importsByLocal.get(ref);
      if (!imported || imported.typeOnly) continue;
      const target = resolveSpec(file, imported.spec);
      if (!target) continue;
      if (imported.imported === '*' || imported.imported === 'default') {
        const ti = infos.get(target);
        if (ti) for (const name of ti.decls.keys()) set.add(key(target, name));
        continue;
      }
      for (const sym of resolveExport(target, imported.imported, new Set())) set.add(sym);
    }
    for (const spec of dynamicSpecs) {
      const target = resolveSpec(file, spec);
      const ti = target ? infos.get(target) : undefined;
      if (ti) for (const [name, d] of ti.decls) if (d.exported) set.add(key(target!, name));
    }
  };

  for (const [file, info] of infos) {
    for (const [name, decl] of info.decls) {
      addEdges(file, info, key(file, name), decl.refs, decl.dynamicSpecs);
    }
    addEdges(file, info, key(file, MODULE_SYMBOL), info.moduleRefs, info.moduleDynamicSpecs);
  }

  const roots = new Set<string>();
  for (const file of loaded) roots.add(key(file, MODULE_SYMBOL));
  for (const entry of entries) {
    const info = infos.get(entry);
    if (!info) continue;
    for (const [name, decl] of info.decls) if (decl.exported) roots.add(key(entry, name));
    for (const re of info.reexports) {
      if (re.typeOnly) continue;
      const target = resolveSpec(entry, re.spec);
      if (!target) continue;
      if (re.star) {
        const ti = infos.get(target);
        if (ti) for (const [n, d] of ti.decls) if (d.exported) roots.add(key(target, n));
      } else {
        for (const sym of resolveExport(target, re.imported, new Set())) roots.add(sym);
      }
    }
  }

  const reachable = new Set<string>();
  const walk = [...roots];
  while (walk.length > 0) {
    const sym = walk.pop()!;
    if (reachable.has(sym)) continue;
    reachable.add(sym);
    for (const next of edges.get(sym) ?? []) if (!reachable.has(next)) walk.push(next);
  }

  const prefix = scopeRoot.endsWith(sep) ? scopeRoot : scopeRoot + sep;
  const scopeFiles = [...sources.keys()].filter((f) => f.startsWith(prefix)).sort();

  const modules: ScopeModule[] = [];
  const findings: Finding[] = [];
  let scopeExportedSymbols = 0;
  let liveScopeSymbols = 0;
  let deadScopeSymbols = 0;
  let shimFiles = 0;
  let annotatedNoLiveCaller = 0;
  let annotatedTestOnly = 0;

  for (const file of scopeFiles) {
    const info = infos.get(file)!;
    const rel = relative(repoRoot, file);
    const exported = [...info.decls.entries()].filter(([, d]) => d.exported);
    const live: string[] = [];
    const dead: string[] = [];

    for (const [name, decl] of exported) {
      const isReachable = reachable.has(key(file, name));
      if (isReachable) live.push(name);
      else dead.push(name);

      if (decl.tag) {
        if (decl.tag === NO_LIVE_CALLER_TAG) annotatedNoLiveCaller++;
        else annotatedTestOnly++;
      }

      if (isReachable && decl.tag) {
        findings.push({ file: rel, line: decl.line, symbol: name, kind: 'stale-annotation', tag: decl.tag });
      } else if (!isReachable && !decl.tag) {
        findings.push({ file: rel, line: decl.line, symbol: name, kind: 'unannotated' });
      } else if (!isReachable && decl.reasonChars < MIN_REASON_CHARS) {
        findings.push({ file: rel, line: decl.line, symbol: name, kind: 'bare-annotation', tag: decl.tag });
      }
    }

    scopeExportedSymbols += exported.length;
    liveScopeSymbols += live.length;
    deadScopeSymbols += dead.length;

    const isLoaded = loaded.has(file);
    let moduleClass: ModuleClass;
    if (exported.length === 0) {
      if (info.hasExternalReExport) {
        shimFiles++;
        moduleClass = isLoaded ? 'shim-consumed' : 'shim-unreferenced';
      } else moduleClass = 'types-only';
    } else if (live.length > 0) moduleClass = dead.length === 0 ? 'live' : 'live-partial';
    else moduleClass = isLoaded ? 'loaded-only' : 'unreferenced';

    modules.push({
      file: rel,
      moduleClass,
      loaded: isLoaded,
      exportedSymbols: exported.length,
      liveSymbols: live.length,
      deadSymbols: dead,
    });
  }

  return {
    filesScanned: sources.size,
    loadedModules: loaded.size,
    reachableSymbols: reachable.size,
    scopeFiles: scopeFiles.length,
    scopeExportedSymbols,
    liveScopeSymbols,
    deadScopeSymbols,
    shimFiles,
    annotatedNoLiveCaller,
    annotatedTestOnly,
    modules,
    findings,
    parseErrors,
  };
}

export function readSourceTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walkDir = (dir: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const p = join(dir, entry);
      if (statSync(p).isDirectory()) walkDir(p);
      else if (p.endsWith('.ts') && !p.endsWith('.d.ts')) out.set(p, readFileSync(p, 'utf8'));
    }
  };
  walkDir(root);
  return out;
}

export interface PackEntries {
  readonly entries: readonly string[];
  readonly unreadable: number;
}

export function readPackEntries(viteConfigText: string): PackEntries | undefined {
  const sf = ts.createSourceFile(
    'vite.config.ts',
    viteConfigText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  let result: PackEntries | undefined;
  const visit = (node: ts.Node): void => {
    if (
      result === undefined &&
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'pack' &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      for (const prop of node.initializer.properties) {
        if (
          !ts.isPropertyAssignment(prop) ||
          !ts.isIdentifier(prop.name) ||
          prop.name.text !== 'entry' ||
          !ts.isObjectLiteralExpression(prop.initializer)
        ) {
          continue;
        }
        const entries: string[] = [];
        let unreadable = 0;
        for (const e of prop.initializer.properties) {
          if (ts.isPropertyAssignment(e) && ts.isStringLiteralLike(e.initializer)) {
            entries.push(e.initializer.text);
          } else {
            unreadable++;
          }
        }
        result = { entries, unreadable };
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return result;
}

/**
 * Set equality, not containment: an unlisted build entry makes symbols it alone reaches read as
 * dead.
 */
export function checkBuildEntriesInSync(viteConfigText: string): string[] {
  const declared = readPackEntries(viteConfigText);
  if (declared === undefined) {
    return [
      `could not read \`pack.entry\` from vite.config.ts. This critic's reachability ` +
        `roots are ENTRY_RELATIVE in scripts/check-local-reachability.ts and are ` +
        `verified against that map; with the map unreadable the roots are unverified, ` +
        `so this refuses rather than assuming they still agree.`,
    ];
  }
  if (declared.unreadable > 0) {
    return [
      `vite.config.ts's \`pack.entry\` has ${declared.unreadable} member(s) this reader ` +
        `cannot resolve statically (a spread, a shorthand, an identifier, a ternary, a ` +
        `template with substitutions, or a call). Skipping them would under-report the ` +
        `entry set, leave the ADDED-entry check with nothing to find, and report ` +
        `agreement that was never established -- so this refuses. Either write the ` +
        `entry as a plain \`name: 'src/...'\` literal, or teach readPackEntries the shape.`,
    ];
  }
  const declaredSet = new Set(declared.entries);
  const expectedSet = new Set<string>(ENTRY_RELATIVE);
  const missing = [...expectedSet].filter((e) => !declaredSet.has(e));
  const extra = [...declaredSet].filter((e) => !expectedSet.has(e));
  const failures: string[] = [];
  for (const entry of missing) {
    failures.push(
      `vite.config.ts no longer lists \`${entry}\` as a pack entry, but ENTRY_RELATIVE ` +
        `in scripts/check-local-reachability.ts still roots reachability there. Update ` +
        `them together or every symbol reads as unreachable.`
    );
  }
  for (const entry of extra) {
    failures.push(
      `vite.config.ts ships a pack entry \`${entry}\` that ENTRY_RELATIVE in ` +
        `scripts/check-local-reachability.ts does not root reachability at. Symbols ` +
        `reachable ONLY from it will be reported unreachable, and this critic's own ` +
        `message will tell the author to annotate them as dead. Add it to ENTRY_RELATIVE.`
    );
  }
  return failures;
}

const PROBE_ROOT = '/probe';
const PROBE_SRC = `${PROBE_ROOT}${sep}src`;

/**
 * Some probe modules cover shapes absent from `src/`; they are the only guard on those analysis
 * clauses.
 */
function probeSources(): Map<string, string> {
  const f = (p: string): string => join(PROBE_SRC, ...p.split('/'));
  const reason = 'cdk-local owns the live implementation of this; see its own copy.';
  return new Map<string, string>([
    [
      f('index.ts'),
      `import { libExport2 } from './scope/lib2.js';\n` +
        `export { libExport } from './scope/lib.js';\n` +
        `export function libraryApi(): number { return libExport2; }\n`,
    ],
    // Map order matters: `dead-caller.ts` must precede the entry point that reaches
    // `cyclicTarget`, or the cycle-memoization probe passes vacuously.
    [
      f('scope/dead-caller.ts'),
      `import { cyclicTarget } from './cyc-hub.js';\n` +
        `export function deadCaller(): number { return cyclicTarget(); }\n`,
    ],
    [f('scope/cyc-hub.ts'), `export * from './cyc-leg.js';\nexport * from './cyc-real.js';\n`],
    [f('scope/cyc-leg.ts'), `export * from './cyc-hub.js';\n`],
    [f('scope/cyc-real.ts'), `export function cyclicTarget(): number { return 10; }\n`],
    [
      f('cli/index.ts'),
      `import { entryUsed } from '../scope/live.js';\n` +
        `import { startApiServer } from '../scope/shim.js';\n` +
        `import { stillLive } from '../scope/stale.js';\n` +
        `import { Derived } from '../scope/derived.js';\n` +
        `import { orphan as viaTypeHub } from '../scope/type-hub.js';\n` +
        `import { cyclicTarget } from '../scope/cyc-leg.js';\n` +
        `import type { typeOnlyTarget } from '../scope/type-only-target.js';\n` +
        `entryUsed();\n` +
        `startApiServer();\n` +
        `stillLive();\n` +
        `void Derived;\n` +
        `void viaTypeHub;\n` +
        `cyclicTarget();\n`,
    ],
    [
      f('scope/live.ts'),
      `import { evaluate } from './loaded-only.js';\n` +
        `export function entryUsed(): number { return helper(); }\n` +
        `export function helper(): number { return 1; }\n` +
        `export function neverCalled(): number { return evaluate(); }\n`,
    ],
    [f('scope/loaded-only.ts'), `export function evaluate(): number { return 2; }\n`],
    [f('scope/lib.ts'), `export const libExport = 3;\n`],
    [f('scope/lib2.ts'), `export const libExport2 = 4;\n`],
    [f('scope/unreferenced.ts'), `export function orphan(): number { return 5; }\n`],
    [f('scope/shim.ts'), `export { startApiServer } from 'cdk-local/internal';\n`],
    [f('scope/shim-orphan.ts'), `export { unusedShim } from 'cdk-local/internal';\n`],
    [
      f('scope/annotated.ts'),
      `/** ${NO_LIVE_CALLER_TAG} ${reason} */\nexport function annotatedDead(): number { return 6; }\n`,
    ],
    [
      f('scope/stale.ts'),
      `/** ${NO_LIVE_CALLER_TAG} ${reason} */\nexport function stillLive(): number { return 7; }\n`,
    ],
    [
      f('scope/bare.ts'),
      `/** ${NO_LIVE_CALLER_TAG} dead */\nexport function bareAnnotated(): number { return 8; }\n`,
    ],
    [f('scope/base.ts'), `export class Base {}\n`],
    [
      f('scope/derived.ts'),
      `import { Base } from './base.js';\nexport class Derived extends Base {}\n`,
    ],
    [f('scope/type-hub.ts'), `export type { orphan } from './unreferenced.js';\n`],
    [f('scope/type-only-target.ts'), `export function typeOnlyTarget(): number { return 9; }\n`],
    [f('scope/anon-default.ts'), `export default function (): number { return 11; }\n`],
  ]);
}

export function runSelfProbe(analyze: (input: AnalysisInput) => ReachabilityReport): string[] {
  const report = analyze({
    sources: probeSources(),
    entries: [join(PROBE_SRC, 'index.ts'), join(PROBE_SRC, 'cli', 'index.ts')],
    scopeRoot: join(PROBE_SRC, 'scope'),
    repoRoot: PROBE_ROOT,
  });
  const failures: string[] = [];
  // Test seam: proves end to end that `main()` still consults the self-probe.
  if (process.env.CDKD_SELF_PROBE_FORCE_FAIL === '1') {
    failures.push('self-probe: forced failure via CDKD_SELF_PROBE_FORCE_FAIL (test seam)');
  }
  const byName = new Map(report.modules.map((m) => [m.file.split(sep).pop()!, m]));

  for (const [name, cls] of [
    ['live.ts', 'live-partial'],
    ['loaded-only.ts', 'loaded-only'],
    ['lib.ts', 'live'],
    ['lib2.ts', 'live'],
    ['unreferenced.ts', 'unreferenced'],
    ['shim.ts', 'shim-consumed'],
    ['shim-orphan.ts', 'shim-unreferenced'],
    ['base.ts', 'live'],
    ['derived.ts', 'live'],
    ['cyc-real.ts', 'live'],
    ['anon-default.ts', 'unreferenced'],
    ['type-hub.ts', 'types-only'],
    ['type-only-target.ts', 'unreferenced'],
  ] as const) {
    const mod = byName.get(name);
    if (!mod) failures.push(`self-probe: module ${name} missing from the report`);
    else if (mod.moduleClass !== cls) {
      failures.push(`self-probe: ${name} classified ${mod.moduleClass}, expected ${cls}`);
    }
  }

  const kinds = new Map<string, FindingKind>();
  for (const finding of report.findings) kinds.set(finding.symbol, finding.kind);

  for (const [symbol, kind] of [
    ['evaluate', 'unannotated'],
    ['neverCalled', 'unannotated'],
    ['orphan', 'unannotated'],
    ['typeOnlyTarget', 'unannotated'],
    ['bareAnnotated', 'bare-annotation'],
    ['stillLive', 'stale-annotation'],
    ['deadCaller', 'unannotated'],
    ['default', 'unannotated'],
  ] as const) {
    const actual = kinds.get(symbol);
    if (actual !== kind) {
      failures.push(`self-probe: expected \`${symbol}\` reported as ${kind}, saw ${actual ?? 'nothing'}`);
    }
  }

  for (const symbol of [
    'entryUsed',
    'helper',
    'libExport',
    'libExport2',
    'libraryApi',
    'annotatedDead',
    'startApiServer',
    'Base',
    'Derived',
    'cyclicTarget',
  ]) {
    if (kinds.has(symbol)) {
      failures.push(`self-probe: \`${symbol}\` must not be reported, saw ${kinds.get(symbol)}`);
    }
  }

  if (report.shimFiles !== 2) failures.push(`self-probe: expected 2 shims, saw ${report.shimFiles}`);
  if (report.findings.length !== 8) {
    failures.push(`self-probe: expected exactly 8 findings, saw ${report.findings.length}`);
  }
  return failures;
}

function describe(finding: Finding): string {
  switch (finding.kind) {
    case 'unannotated':
      return (
        `${finding.file}:${finding.line}: \`${finding.symbol}\` is exported with a ` +
        `cdkd-authored body but NOTHING in \`src/\` transitively reaches it from a shipped ` +
        `entry point, so a fix landing in it ships as a no-op while every gate stays green ` +
        `(issue #2203). Either delete it, restore its caller, or — if cdk-local owns the ` +
        `live implementation — annotate the declaration:\n` +
        `      /** ${NO_LIVE_CALLER_TAG} cdk-local owns the live copy; see cdk-local's <file>. */\n` +
        `    A test-only reset seam takes ${TEST_ONLY_TAG} instead.`
      );
    case 'stale-annotation':
      return (
        `${finding.file}:${finding.line}: \`${finding.symbol}\` carries \`${finding.tag}\` but IS ` +
        `reachable from a shipped entry point. The annotation is stale and now says the ` +
        `opposite of the truth — remove it.`
      );
    case 'bare-annotation':
      return (
        `${finding.file}:${finding.line}: \`${finding.symbol}\` carries \`${finding.tag}\` with ` +
        `fewer than ${MIN_REASON_CHARS} characters of reason. The reason is the payload — name ` +
        `where the live implementation lives, or say there is none.`
      );
  }
}

/**
 * Deliberately independent of FLOORS, which can be lowered to zero: an empty subject must never
 * pass.
 */
export function checkScopeIsNotVacuous(
  report: Pick<ReachabilityReport, 'scopeFiles' | 'scopeExportedSymbols'>,
  scopeLabel: string
): string[] {
  if (report.scopeFiles === 0) {
    return [
      `the scope ${scopeLabel} matched NO files. A critic that examined nothing cannot ` +
        `report success -- check the --scope= value, or the directory has been renamed ` +
        `out from under this check.`,
    ];
  }
  if (report.scopeExportedSymbols === 0) {
    return [
      `the scope ${scopeLabel} has ${report.scopeFiles} files but NOT ONE exported symbol ` +
        `was parsed out of them, which no healthy tree produces -- the declaration walk ` +
        `has stopped seeing exports.`,
    ];
  }
  return [];
}

export function main(argv: readonly string[]): number {
  const json = argv.includes('--json');
  const scopeFlag = argv.find((a) => a.startsWith('--scope='));
  const scopeArg = scopeFlag?.slice('--scope='.length);
  if (scopeFlag !== undefined && scopeArg === '') {
    process.stderr.write(
      `--scope= was given an empty value (an unset shell variable?). Refusing rather ` +
        `than falling back to the default scope, which would report a green for a ` +
        `directory you did not name.\n`
    );
    return 2;
  }
  const scopeRoot = scopeArg ? resolve(REPO_ROOT, scopeArg) : join(SRC_ROOT, 'local');

  const unknown = argv.filter((a) => a !== '--json' && !a.startsWith('--scope='));
  if (unknown.length > 0) {
    process.stderr.write(
      `Unrecognized argument(s): ${unknown.join(' ')}\nUsage: check-local-reachability.ts [--json] [--scope=<dir>]\n`
    );
    return 2;
  }

  const failures: string[] = [];

  for (const failure of runSelfProbe(analyzeReachability)) failures.push(failure);
  try {
    for (const failure of checkBuildEntriesInSync(readFileSync(VITE_CONFIG, 'utf8'))) {
      failures.push(failure);
    }
  } catch (error) {
    failures.push(`could not read vite.config.ts: ${error instanceof Error ? error.message : String(error)}`);
  }

  let report: ReachabilityReport | undefined;
  try {
    const sources = readSourceTree(SRC_ROOT);
    const entries = ENTRY_RELATIVE.map((e) => join(REPO_ROOT, ...e.split('/')));
    for (const entry of entries) {
      if (!sources.has(entry)) failures.push(`entry point ${relative(REPO_ROOT, entry)} does not exist`);
    }
    report = analyzeReachability({ sources, entries, scopeRoot, repoRoot: REPO_ROOT });
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }

  if (report) {
    if (json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);

    for (const parseError of report.parseErrors) failures.push(parseError);

    failures.push(...checkScopeIsNotVacuous(report, relative(REPO_ROOT, scopeRoot)));

    const floors: [number, number, string][] = [
      [report.filesScanned, FLOORS.srcFiles, 'src files parsed'],
      [report.loadedModules, FLOORS.loadedModules, 'modules in the load closure'],
      [report.reachableSymbols, FLOORS.reachableSymbols, 'reachable symbols'],
      [report.scopeFiles, FLOORS.scopeFiles, 'files in scope'],
      [report.liveScopeSymbols, FLOORS.liveScopeSymbols, 'live exported symbols in scope'],
      [report.shimFiles, FLOORS.shimFiles, 're-export shims in scope'],
    ];
    for (const [actual, minimum, label] of floors) {
      if (actual < minimum) {
        failures.push(`found ${actual} ${label}, expected at least ${minimum} (parser regression?)`);
      }
    }

    for (const finding of report.findings) failures.push(describe(finding));
  }

  if (failures.length > 0) {
    process.stderr.write(`local reachability check FAILED (${failures.length} problems)\n\n`);
    for (const failure of failures) process.stderr.write(`  - ${failure}\n`);
    process.stderr.write('\n');
    return 1;
  }

  // Under `--json`, stdout carries only JSON, so the summary goes to stderr.
  const summary = json ? process.stderr : process.stdout;
  summary.write(
    `local reachability check OK — ${report?.scopeFiles} files in ${relative(REPO_ROOT, scopeRoot)} ` +
      `(${report?.shimFiles} re-export shims), ${report?.scopeExportedSymbols} exported symbols: ` +
      `${report?.liveScopeSymbols} reachable, ${report?.deadScopeSymbols} annotated ` +
      `(${report?.annotatedNoLiveCaller} ${NO_LIVE_CALLER_TAG} + ` +
      `${report?.annotatedTestOnly} ${TEST_ONLY_TAG}); ` +
      `${report?.reachableSymbols} symbols reachable across ${report?.filesScanned} src files\n`
  );
  return 0;
}

/**
 * Comparing `import.meta.url` to `argv[1]` fails on symlinks and percent-encoded paths, silently
 * skipping main.
 */
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fileURLToPath(import.meta.url) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  process.exitCode = main(process.argv.slice(2));
}
