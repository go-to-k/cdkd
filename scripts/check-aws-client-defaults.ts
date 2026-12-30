/**
 * SDK client configs must spread awsClientDefaults() (proxy support) FIRST, so a site's own
 * `credentials` win.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// `typescript-v6` aliases typescript@6: TS7 ships the stable compiler API only under
// `typescript/unstable/*`.
import ts from 'typescript-v6';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DEFAULT_SRC_DIR = join(REPO_ROOT, 'src');
const ALLOW_LIST_PATH = join(REPO_ROOT, 'tests/aws-client-defaults-allowlist.json');

export const DEFAULTS_HELPER = 'awsClientDefaults';

/**
 * The wrappers must call awsClientDefaults() afresh per call, so each client gets its own
 * `requestHandler`.
 */
export const DEFAULTS_HELPERS: ReadonlySet<string> = new Set([
  DEFAULTS_HELPER,
  'ambientClientDefaults',
  'clientDefaultsFor',
  'lookupClientConfig',
]);

/**
 * S3Client only; may come anywhere after the first spread. A missing one fails only against an S3
 * emulator, which no unit test runs.
 */
export const S3_DEFAULTS_HELPER = 's3ClientDefaults';

export const HELPER_MODULE = join(REPO_ROOT, 'src/utils/aws-client-defaults.ts');

export type SiteVerdict =
  | 'defaults-first'
  | 'defaults-not-first'
  | 'missing'
  | 's3-defaults-missing'
  | 'opaque'
  /**
   * Clients built from one config bag share a `requestHandler`, so destroying one can abort the
   * other's in-flight requests.
   */
  | 'shared-defaults';

export interface ClientSite {
  readonly file: string;
  readonly line: number;
  readonly client: string;
  readonly verdict: SiteVerdict;
  readonly s3: boolean;
}

function isSdkDynamicImport(node: ts.Node | undefined): boolean {
  if (node === undefined) return false;
  const call = ts.isAwaitExpression(node) ? node.expression : node;
  if (!ts.isCallExpression(call) || call.expression.kind !== ts.SyntaxKind.ImportKeyword) {
    return false;
  }
  const arg = call.arguments[0];
  return arg !== undefined && ts.isStringLiteral(arg) && arg.text.startsWith('@aws-sdk/client-');
}

export function sdkClientNamespaces(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      isSdkDynamicImport(node.initializer)
    ) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
}

export function sdkClientIdentifiers(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();

  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      isSdkDynamicImport(node.initializer)
    ) {
      for (const element of node.name.elements) {
        if (!ts.isIdentifier(element.name)) continue;
        const exported = element.propertyName ?? element.name;
        if (ts.isIdentifier(exported) && exported.text.endsWith('Client')) {
          names.add(element.name.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const specifier = statement.moduleSpecifier;
    if (!ts.isStringLiteral(specifier)) continue;
    if (!specifier.text.startsWith('@aws-sdk/client-')) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      const exported = (element.propertyName ?? element.name).text;
      if (exported.endsWith('Client')) names.add(element.name.text);
    }
  }
  return names;
}

function isDefaultsCall(
  node: ts.Expression,
  helpers: ReadonlySet<string> = DEFAULTS_HELPERS
): boolean {
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    helpers.has(node.expression.text)
  );
}

const S3_DEFAULTS_HELPERS: ReadonlySet<string> = new Set([S3_DEFAULTS_HELPER]);

export function s3ClientBindings(source: ts.SourceFile): {
  identifiers: Set<string>;
  namespaces: Set<string>;
} {
  const identifiers = new Set<string>();
  const namespaces = new Set<string>();
  const isS3Import = (node: ts.Node | undefined): boolean => {
    if (node === undefined) return false;
    const call = ts.isAwaitExpression(node) ? node.expression : node;
    if (!ts.isCallExpression(call) || call.expression.kind !== ts.SyntaxKind.ImportKeyword) {
      return false;
    }
    const arg = call.arguments[0];
    return arg !== undefined && ts.isStringLiteral(arg) && arg.text === '@aws-sdk/client-s3';
  };
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && isS3Import(node.initializer)) {
      if (ts.isIdentifier(node.name)) namespaces.add(node.name.text);
      if (ts.isObjectBindingPattern(node.name)) {
        for (const element of node.name.elements) {
          const exported = element.propertyName ?? element.name;
          if (ts.isIdentifier(exported) && exported.text === 'S3Client' && ts.isIdentifier(element.name)) {
            identifiers.add(element.name.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const specifier = statement.moduleSpecifier;
    if (!ts.isStringLiteral(specifier) || specifier.text !== '@aws-sdk/client-s3') continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if ((element.propertyName ?? element.name).text === 'S3Client') {
        identifiers.add(element.name.text);
      }
    }
  }
  return { identifiers, namespaces };
}

function resolveObjectLiteral(
  expression: ts.Expression,
  source: ts.SourceFile
): ts.ObjectLiteralExpression | undefined {
  if (ts.isObjectLiteralExpression(expression)) return expression;

  const name = ts.isIdentifier(expression)
    ? expression.text
    : ts.isPropertyAccessExpression(expression) && expression.expression.kind === ts.SyntaxKind.ThisKeyword
      ? expression.name.text
      : undefined;
  if (name === undefined) return undefined;

  let found: ts.ObjectLiteralExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (found !== undefined) return;
    if (
      (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer !== undefined &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      found = node.initializer;
      return;
    }
    if (
      (ts.isGetAccessorDeclaration(node) || ts.isMethodDeclaration(node)) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name
    ) {
      const returned = node.body?.statements.find((statement) =>
        ts.isReturnStatement(statement)
      ) as ts.ReturnStatement | undefined;
      if (returned?.expression !== undefined && ts.isObjectLiteralExpression(returned.expression)) {
        found = returned.expression;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const MAX_RESOLUTION_DEPTH = 4;

function opensWithDefaults(
  literal: ts.ObjectLiteralExpression,
  source: ts.SourceFile,
  depth: number
): boolean {
  const first = literal.properties[0];
  if (first === undefined || !ts.isSpreadAssignment(first)) return false;
  if (isDefaultsCall(first.expression)) return true;
  if (depth >= MAX_RESOLUTION_DEPTH) return false;
  const inner = resolveObjectLiteral(first.expression, source);
  return inner !== undefined && opensWithDefaults(inner, source, depth + 1);
}

function mentionsDefaults(
  literal: ts.ObjectLiteralExpression,
  source: ts.SourceFile,
  depth: number,
  helpers: ReadonlySet<string> = DEFAULTS_HELPERS
): boolean {
  return literal.properties.some((property) => {
    if (!ts.isSpreadAssignment(property)) return false;
    if (isDefaultsCall(property.expression, helpers)) return true;
    if (depth >= MAX_RESOLUTION_DEPTH) return false;
    const inner = resolveObjectLiteral(property.expression, source);
    return inner !== undefined && mentionsDefaults(inner, source, depth + 1, helpers);
  });
}

export function classifyS3ConfigArgument(
  argument: ts.Expression | undefined,
  source: ts.SourceFile
): SiteVerdict {
  const verdict = classifyConfigArgument(argument, source);
  if (verdict !== 'defaults-first' || argument === undefined) return verdict;
  const literal = resolveObjectLiteral(argument, source);
  return literal !== undefined && mentionsDefaults(literal, source, 0, S3_DEFAULTS_HELPERS)
    ? verdict
    : 's3-defaults-missing';
}

export { resolveObjectLiteral };

export function classifyConfigArgument(
  argument: ts.Expression | undefined,
  source: ts.SourceFile
): SiteVerdict {
  if (argument === undefined) return 'missing';
  const literal = resolveObjectLiteral(argument, source);
  if (literal === undefined) {
    return 'opaque';
  }
  if (opensWithDefaults(literal, source, 0)) return 'defaults-first';
  return mentionsDefaults(literal, source, 0) ? 'defaults-not-first' : 'missing';
}

function bindingName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (
    ts.isPropertyAccessExpression(expression) &&
    expression.expression.kind === ts.SyntaxKind.ThisKeyword
  ) {
    return expression.name.text;
  }
  return undefined;
}

/**
 * Sharing depends on evaluation, not spelling: a const bag is built once, while a getter calls the
 * helper afresh on each access.
 */
function sharedDefaultsSource(
  argument: ts.Expression | undefined,
  source: ts.SourceFile
): string | undefined {
  if (argument === undefined) return undefined;
  const bare = bindingName(argument);
  if (bare !== undefined) return sharedRoot(argument, source, 0);
  if (!ts.isObjectLiteralExpression(argument)) return undefined;

  const spreads = argument.properties.filter((p) => ts.isSpreadAssignment(p)) as ts.SpreadAssignment[];

  for (const spread of spreads) {
    const root = sharedRoot(spread.expression, source, 0);
    if (root !== undefined) return root;
  }
  return undefined;
}

/**
 * Returns the ROOT binding, not the getter, so clients reaching one field through different
 * getters count as shared.
 */
function sharedRoot(
  expression: ts.Expression,
  source: ts.SourceFile,
  depth: number
): string | undefined {
  const name = bindingName(expression);
  if (name === undefined || depth >= MAX_RESOLUTION_DEPTH) return undefined;
  const literal = resolveObjectLiteral(expression, source);
  if (literal === undefined) return undefined;

  if (isEvaluatedOnce(name, source)) {
    return mentionsDefaults(literal, source, 0) ? name : undefined;
  }
  // Do not stop at a direct helper call: a once-evaluated bag spread after it wins, so the clients
  // still share.
  const spreads = literal.properties.filter((p) => ts.isSpreadAssignment(p)) as ts.SpreadAssignment[];
  for (const spread of spreads) {
    const root = sharedRoot(spread.expression, source, depth + 1);
    if (root !== undefined) return root;
  }
  return undefined;
}

function isEvaluatedOnce(name: string, source: ts.SourceFile): boolean {
  let verdict: boolean | undefined;
  const visit = (node: ts.Node): void => {
    if (verdict !== undefined) return;
    if (
      (ts.isGetAccessorDeclaration(node) || ts.isMethodDeclaration(node)) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name
    ) {
      verdict = false;
      return;
    }
    if (
      (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer !== undefined &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      verdict = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return verdict === true;
}

export function findClientSites(filePath: string, source: string): ClientSite[] {
  const parsed = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const clients = sdkClientIdentifiers(parsed);
  const namespaces = sdkClientNamespaces(parsed);
  if (clients.size === 0 && namespaces.size === 0) return [];
  const s3 = s3ClientBindings(parsed);

  const sites: ClientSite[] = [];
  const bagNames: (string | undefined)[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node)) {
      const client = ts.isIdentifier(node.expression)
        ? clients.has(node.expression.text)
          ? node.expression.text
          : undefined
        : ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) &&
            namespaces.has(node.expression.expression.text) &&
            node.expression.name.text.endsWith('Client')
          ? node.expression.name.text
          : undefined;
      if (client !== undefined) {
        const argument = node.arguments?.[0];
        const isS3 = ts.isIdentifier(node.expression)
          ? s3.identifiers.has(node.expression.text)
          : ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) &&
            s3.namespaces.has(node.expression.expression.text) &&
            node.expression.name.text === 'S3Client';
        sites.push({
          file: filePath,
          line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
          client,
          s3: isS3,
          verdict: isS3
            ? classifyS3ConfigArgument(argument, parsed)
            : classifyConfigArgument(argument, parsed),
        });
        bagNames.push(sharedDefaultsSource(argument, parsed));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);

  // Counted file-wide by name on purpose (fail-closed): a false accusation is cheaper than a
  // missed shared agent.
  const uses = new Map<string, number>();
  for (const name of bagNames) {
    if (name !== undefined) uses.set(name, (uses.get(name) ?? 0) + 1);
  }
  return sites.map((site, index) => {
    const name = bagNames[index];
    if (name === undefined || (uses.get(name) ?? 0) < 2) return site;
    return site.verdict === 'defaults-first' || site.verdict === 's3-defaults-missing'
      ? { ...site, verdict: 'shared-defaults' as const }
      : site;
  });
}

function* walkTypeScriptFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      yield* walkTypeScriptFiles(full);
    } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) {
      yield full;
    }
  }
}

export interface AllowList {
  readonly $comment?: string;
  readonly files: readonly string[];
}

export function readAllowList(path: string = ALLOW_LIST_PATH): AllowList {
  return JSON.parse(readFileSync(path, 'utf8')) as AllowList;
}

export interface Report {
  readonly gaps: readonly ClientSite[];
  readonly staleAllowList: readonly string[];
  readonly deadAllowList: readonly string[];
  readonly totalSites: number;
  readonly cleanSites: number;
  readonly filesWithSites: number;
}

export function buildReport(srcDir: string = DEFAULT_SRC_DIR, allowList?: AllowList): Report {
  const allow = allowList ?? readAllowList();
  const allowed = new Set(allow.files);

  // Paths are relative to the scanned root's parent, so a scratch copy of `src/` yields the
  // allow-list's `src/...` keys.
  const scanRoot = resolve(srcDir, '..');
  const helper = relative(REPO_ROOT, HELPER_MODULE);

  const sitesByFile = new Map<string, ClientSite[]>();
  for (const file of walkTypeScriptFiles(srcDir)) {
    const key = relative(scanRoot, file);
    if (key === helper) continue;
    const sites = findClientSites(file, readFileSync(file, 'utf8'));
    if (sites.length > 0) sitesByFile.set(key, sites);
  }

  const gaps: ClientSite[] = [];
  const staleAllowList: string[] = [];
  let totalSites = 0;
  let cleanSites = 0;
  for (const [file, sites] of sitesByFile) {
    totalSites += sites.length;
    const bad = sites.filter((site) => site.verdict !== 'defaults-first');
    cleanSites += sites.length - bad.length;
    if (allowed.has(file)) {
      if (bad.length === 0) staleAllowList.push(file);
      continue;
    }
    gaps.push(...bad.map((site) => ({ ...site, file })));
  }

  const deadAllowList = allow.files.filter((file) => !sitesByFile.has(file));

  return {
    gaps,
    staleAllowList: staleAllowList.sort(),
    deadAllowList: [...deadAllowList].sort(),
    totalSites,
    cleanSites,
    filesWithSites: sitesByFile.size,
  };
}

function main(): void {
  const args = process.argv.slice(2);
  const srcDirArg = args.find((arg) => arg.startsWith('--src-dir='));
  if (srcDirArg !== undefined && !args.includes('--check')) {
    console.error('[aws-client-defaults] --src-dir= is only valid with --check');
    process.exitCode = 1;
    return;
  }
  const allowListArg = args.find((arg) => arg.startsWith('--allow-list='));
  const report = buildReport(
    srcDirArg === undefined ? DEFAULT_SRC_DIR : resolve(srcDirArg.slice('--src-dir='.length)),
    allowListArg === undefined
      ? undefined
      : readAllowList(resolve(allowListArg.slice('--allow-list='.length)))
  );

  if (args.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `[aws-client-defaults] ${report.cleanSites}/${report.totalSites} client sites spread ` +
        `${DEFAULTS_HELPER}() first, across ${report.filesWithSites} files.`
    );
    for (const gap of report.gaps) {
      console.error(`  GAP  ${gap.file}:${gap.line} new ${gap.client}(...) — ${gap.verdict}`);
    }
    for (const file of report.staleAllowList) {
      console.error(`  STALE allow-list entry (file is clean now): ${file}`);
    }
    for (const file of report.deadAllowList) {
      console.error(`  DEAD  allow-list entry (no client site): ${file}`);
    }
  }

  if (args.includes('--check')) {
    const failed =
      report.gaps.length > 0 ||
      report.staleAllowList.length > 0 ||
      report.deadAllowList.length > 0;
    if (failed) process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
