import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript-v6';

const SCRIPT_DIR = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const SCAN_ROOT_REL = join('src', 'provisioning');
const DEFAULT_SCAN_DIR = join(REPO_ROOT, SCAN_ROOT_REL);

const REQUIRED_OPTIONS = ['isInterrupted', 'onInterrupted'] as const;

const WATCH_FACTORY = 'startInterruptWatch';
const WATCH_MODULE_SUFFIX = 'interrupt-watch.js';
const RETRY_FN = 'withRetry';

const EXEMPT: ReadonlyMap<string, string> = new Map([
  [
    'src/provisioning/describe-type.ts',
    'analysis-path schema fetch, not reachable from a provider operation',
  ],
]);

const MIN_FILES_SCANNED = 60;
const MIN_WITHRETRY_SITES = 10;
const MIN_THREADED_SITES = 10;
const MIN_FILES_WITH_SITES = 4;
const MIN_WATCH_BINDINGS = 8;

export type SiteVerdict = 'threaded' | 'dropped' | 'opaque' | 'unshared';

export interface RetrySite {
  readonly file: string;
  readonly line: number;
  readonly verdict: SiteVerdict;
  readonly present: readonly string[];
  readonly reason?: string;
}

export interface WatchBinding {
  readonly file: string;
  readonly line: number;
  readonly name: string;
  readonly disposedInFinally: boolean;
}

export interface InterruptReport {
  readonly filesScanned: number;
  readonly filesWithSites: number;
  readonly sites: number;
  readonly threaded: number;
  readonly dropped: number;
  readonly opaque: number;
  readonly unshared: number;
  readonly exempt: number;
  readonly watches: number;
  readonly leakedWatches: number;
  readonly siteList: readonly RetrySite[];
  readonly watchList: readonly WatchBinding[];
}

class ScanFailure extends Error {}

function parseSource(fileName: string, text: string): ts.SourceFile {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  // A file that fails to parse yields zero sites, and the floors have enough slack to hide it, so
  // check diagnostics.
  const diagnostics =
    (source as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (diagnostics.length > 0) {
    const first = diagnostics[0];
    const detail = first ? ts.flattenDiagnosticMessageText(first.messageText, ' ') : 'unknown';
    throw new ScanFailure(`${fileName} failed to parse (${diagnostics.length} errors): ${detail}`);
  }
  return source;
}

function importedLocalNames(
  source: ts.SourceFile,
  exported: string,
  moduleSuffix?: string
): Set<string> {
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const specifier = statement.moduleSpecifier;
    if (!ts.isStringLiteral(specifier)) continue;
    if (moduleSuffix !== undefined && !specifier.text.endsWith(moduleSuffix)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      const original = element.propertyName?.text ?? element.name.text;
      if (original === exported) names.add(element.name.text);
    }
  }
  return names;
}

function isWithRetryCall(node: ts.CallExpression, localNames: ReadonlySet<string>): boolean {
  const callee = node.expression;
  if (ts.isIdentifier(callee)) {
    return callee.text === RETRY_FN || localNames.has(callee.text);
  }
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name)) {
    return callee.name.text === RETRY_FN;
  }
  return false;
}

function resolveDeclaration(use: ts.Node, name: string): ts.Node | undefined {
  let current: ts.Node | undefined = use;
  while (current) {
    const statements = (current as unknown as { statements?: ts.NodeArray<ts.Statement> })
      .statements;
    if (statements) {
      for (const statement of statements) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.name.text === name) {
            return declaration;
          }
        }
      }
    }
    current = current.parent;
  }
  return undefined;
}

function enclosingFunction(node: ts.Node, source: ts.SourceFile): ts.Node {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (
      ts.isFunctionDeclaration(current) ||
      ts.isFunctionExpression(current) ||
      ts.isArrowFunction(current) ||
      ts.isMethodDeclaration(current) ||
      ts.isConstructorDeclaration(current) ||
      ts.isGetAccessorDeclaration(current) ||
      ts.isSetAccessorDeclaration(current)
    ) {
      return current;
    }
    current = current.parent;
  }
  return source;
}

function isUnconditionalStatementOf(call: ts.Node, block: ts.Block): boolean {
  let node: ts.Node | undefined = call;
  while (node && node.parent) {
    const parent: ts.Node = node.parent;
    if (parent === block) return ts.isExpressionStatement(node);
    if (ts.isBlock(parent) || ts.isExpressionStatement(parent)) {
      node = parent;
      continue;
    }
    return false;
  }
  return false;
}

function collectWatchBindings(
  file: string,
  source: ts.SourceFile,
  factoryNames: ReadonlySet<string>
): WatchBinding[] {
  const declared = new Map<ts.Node, { name: string; line: number }>();
  const released = new Set<ts.Node>();

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = node.initializer;
      if (
        ts.isCallExpression(init) &&
        ts.isIdentifier(init.expression) &&
        factoryNames.has(init.expression.text)
      ) {
        declared.set(node, {
          name: node.name.text,
          line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        });
      }
    }

    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.name) &&
      node.expression.name.text === 'dispose' &&
      ts.isIdentifier(node.expression.expression)
    ) {
      const name = node.expression.expression.text;
      let cursor: ts.Node | undefined = node;
      let owningTry: ts.TryStatement | undefined;
      while (cursor && cursor.parent) {
        const parent: ts.Node = cursor.parent;
        if (ts.isTryStatement(parent) && parent.finallyBlock === cursor) {
          owningTry = parent;
          break;
        }
        cursor = parent;
      }
      if (
        owningTry?.finallyBlock &&
        isUnconditionalStatementOf(node, owningTry.finallyBlock) &&
        enclosingFunction(node, source) === enclosingFunction(owningTry, source)
      ) {
        const declaration = resolveDeclaration(node, name);
        if (
          declaration !== undefined &&
          enclosingFunction(declaration, source) === enclosingFunction(owningTry, source)
        ) {
          released.add(declaration);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  return [...declared.entries()].map(([declaration, info]) => ({
    file,
    line: info.line,
    name: info.name,
    disposedInFinally: released.has(declaration),
  }));
}

function watchOperandOf(node: ts.Expression | undefined): string | undefined {
  if (node === undefined) return undefined;
  const inner = unwrapExpression(node);
  if (!ts.isPropertyAccessExpression(inner)) return undefined;
  if (!ts.isIdentifier(inner.expression)) return undefined;
  return inner.expression.text;
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  let current: ts.Expression = node;
  for (;;) {
    if (ts.isParenthesizedExpression(current)) current = current.expression;
    else if (ts.isNonNullExpression(current)) current = current.expression;
    else if (ts.isAsExpression(current)) current = current.expression;
    else return current;
  }
}

function declaredOptions(
  literal: ts.ObjectLiteralExpression
): Map<string, ts.Expression | undefined> {
  const found = new Map<string, ts.Expression | undefined>();
  for (const property of literal.properties) {
    if (ts.isPropertyAssignment(property)) {
      const name = property.name;
      if (ts.isIdentifier(name)) found.set(name.text, property.initializer);
      else if (ts.isStringLiteral(name)) found.set(name.text, property.initializer);
    } else if (ts.isShorthandPropertyAssignment(property)) {
      // Shorthand carries no provenance, so it maps to undefined and can never count as threaded.
      found.set(property.name.text, undefined);
    }
  }
  return found;
}

export function analyzeFile(file: string, text: string): AnalyzedFile {
  const source = parseSource(file, text);
  const retryNames = importedLocalNames(source, RETRY_FN);
  const factoryNames = importedLocalNames(source, WATCH_FACTORY, WATCH_MODULE_SUFFIX);
  const watches = collectWatchBindings(file, source, factoryNames);
  const watchNames = new Set(watches.map((w) => w.name));
  const sites: RetrySite[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isWithRetryCall(node, retryNames)) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      const options = node.arguments[2];
      if (options === undefined) {
        sites.push({ file, line, verdict: 'dropped', present: [] });
      } else if (!ts.isObjectLiteralExpression(options)) {
        sites.push({
          file,
          line,
          verdict: 'opaque',
          present: [],
          reason: `the options argument is a ${ts.SyntaxKind[options.kind]}, not an object literal`,
        });
      } else {
        const declared = declaredOptions(options);
        const present = REQUIRED_OPTIONS.filter((name) => declared.has(name));
        if (present.length !== REQUIRED_OPTIONS.length) {
          sites.push({ file, line, verdict: 'dropped', present });
        } else {
          const operands = REQUIRED_OPTIONS.map((name) => watchOperandOf(declared.get(name)));
          const [first] = operands;
          const shared =
            first !== undefined && operands.every((o) => o === first) && watchNames.has(first);
          sites.push({
            file,
            line,
            verdict: shared ? 'threaded' : 'unshared',
            present,
            ...(shared
              ? {}
              : {
                  reason:
                    operands.some((o) => o === undefined) || first === undefined
                      ? `both options must read off one \`${WATCH_FACTORY}\` result ` +
                        `(e.g. \`isInterrupted: watch.isInterrupted\`), not an inline expression`
                      : operands.every((o) => o === first)
                        ? `\`${first}\` is not bound from \`${WATCH_FACTORY}\` imported from ` +
                          `\`${WATCH_MODULE_SUFFIX}\` in this file`
                        : `the two options read off DIFFERENT objects (${operands.join(' / ')}), ` +
                          `so their flags cannot agree`,
                }),
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { sites, watches };
}

export interface AnalyzedFile {
  readonly sites: readonly RetrySite[];
  readonly watches: readonly WatchBinding[];
}

interface SelfProbe {
  readonly name: string;
  readonly source: string;
  readonly expected: readonly SiteVerdict[];
}

const SHARED_WATCH_PRELUDE = `import { startInterruptWatch } from '../interrupt-watch.js';
    const watch = startInterruptWatch('w');`;

/**
 * Probes must include failing verdicts: the floors cannot see a classifier that calls every site
 * threaded.
 */
const SELF_PROBES: readonly SelfProbe[] = [
  {
    name: 'the reference shape threads',
    source: `${SHARED_WATCH_PRELUDE}
    try {
      await withRetry(op, id, {
        logger: this.logger,
        isInterrupted: watch.isInterrupted,
        onInterrupted: watch.onInterrupted,
      });
    } finally {
      watch.dispose();
    }`,
    expected: ['threaded'],
  },
  {
    name: 'an ALIASED withRetry import is still a site',
    source: `import { withRetry as retryOp } from '../../deployment/retry.js';
    ${SHARED_WATCH_PRELUDE}
    await retryOp(op, id, { logger });`,
    expected: ['dropped'],
  },
  {
    name: 'an ALIASED startInterruptWatch import still counts as provenance',
    source: `import { startInterruptWatch as makeWatch } from '../interrupt-watch.js';
    const w = makeWatch('x');
    try {
      await withRetry(op, id, { isInterrupted: w.isInterrupted, onInterrupted: w.onInterrupted });
    } finally {
      w.dispose();
    }`,
    expected: ['threaded'],
  },
  {
    name: 'shorthand properties name the options but prove no provenance',
    source: `await withRetry(op, id, { isInterrupted, onInterrupted });`,
    expected: ['unshared'],
  },
  {
    name: 'a value that DISABLES the mechanism is not threading',
    source: `${SHARED_WATCH_PRELUDE}
    await withRetry(op, id, { isInterrupted: () => false, onInterrupted: () => new Error('x') });`,
    expected: ['unshared'],
  },
  {
    name: 'an explicit undefined in both options is not threading',
    source: `${SHARED_WATCH_PRELUDE}
    await withRetry(op, id, { isInterrupted: undefined, onInterrupted: undefined });`,
    expected: ['unshared'],
  },
  {
    name: 'a watch NOT from the shared factory is not threading',
    source: `const watch = makeMyOwnWatch('x');
    await withRetry(op, id, { isInterrupted: watch.isInterrupted, onInterrupted: watch.onInterrupted });`,
    expected: ['unshared'],
  },
  {
    name: 'two DIFFERENT watches cannot agree, so the pair is not threading',
    source: `import { startInterruptWatch } from '../interrupt-watch.js';
    const a = startInterruptWatch('a');
    const b = startInterruptWatch('b');
    await withRetry(op, id, { isInterrupted: a.isInterrupted, onInterrupted: b.onInterrupted });`,
    expected: ['unshared'],
  },
  {
    name: 'no options argument at all is dropped',
    source: `await withRetry(op, id);`,
    expected: ['dropped'],
  },
  {
    name: 'an options bag naming neither is dropped',
    source: `${SHARED_WATCH_PRELUDE}
    await withRetry(op, id, { logger: this.logger, maxRetries: 8 });`,
    expected: ['dropped'],
  },
  {
    name: 'HALF the pair is still dropped (isInterrupted only)',
    source: `${SHARED_WATCH_PRELUDE}
    await withRetry(op, id, { isInterrupted: watch.isInterrupted });`,
    expected: ['dropped'],
  },
  {
    name: 'HALF the pair is still dropped (onInterrupted only)',
    source: `${SHARED_WATCH_PRELUDE}
    await withRetry(op, id, { onInterrupted: watch.onInterrupted });`,
    expected: ['dropped'],
  },
  {
    name: 'a conditional SPREAD does not count as declaring the pair',
    source: `await withRetry(op, id, { ...(w && { isInterrupted: w.a, onInterrupted: w.b }) });`,
    expected: ['dropped'],
  },
  {
    name: 'an options bag the checker cannot read is opaque, never skipped',
    source: `await withRetry(op, id, retryOptions);`,
    expected: ['opaque'],
  },
  {
    name: 'a method-call spelling is found too',
    source: `await retry.withRetry(op, id, { logger });`,
    expected: ['dropped'],
  },
  {
    name: 'a same-named property that is not a call is not a site',
    source: `const opts = { withRetry: true };`,
    expected: [],
  },
  {
    name: 'nested calls are both found',
    source: `${SHARED_WATCH_PRELUDE}
    await withRetry(
      () =>
        withRetry(inner, id, {
          isInterrupted: watch.isInterrupted,
          onInterrupted: watch.onInterrupted,
        }),
      id,
      { logger }
    );`,
    expected: ['dropped', 'threaded'],
  },
];

export function runSelfProbes(): string[] {
  const failures: string[] = [];
  for (const probe of SELF_PROBES) {
    let actual: SiteVerdict[];
    try {
      actual = analyzeFile(`self-probe/${probe.name}.ts`, probe.source).sites.map((s) => s.verdict);
    } catch (error) {
      failures.push(
        `self-probe "${probe.name}" threw: ${error instanceof Error ? error.message : String(error)}`
      );
      continue;
    }
    if (actual.length !== probe.expected.length || actual.some((v, i) => v !== probe.expected[i])) {
      failures.push(
        `self-probe "${probe.name}": expected [${probe.expected.join(', ')}], got [${actual.join(', ')}]`
      );
    }
  }
  return failures;
}

export function auditExemptions(scanDir: string): string[] {
  const failures: string[] = [];
  for (const [rel, reason] of EXEMPT) {
    const full = join(scanDir, relative(SCAN_ROOT_REL, rel));
    let text: string;
    try {
      text = readFileSync(full, 'utf8');
    } catch {
      failures.push(
        `exempt path ${rel} no longer exists (reason on file: "${reason}") — drop the entry`
      );
      continue;
    }
    if (analyzeFile(rel, text).sites.length === 0) {
      failures.push(
        `exempt path ${rel} contains no \`withRetry\` call any more (reason on file: ` +
          `"${reason}") — the exemption is inert, drop it`
      );
    }
  }
  return failures;
}

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(current).sort();
    } catch (error) {
      throw new ScanFailure(
        `cannot read directory ${current}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    for (const entry of entries) {
      const full = join(current, entry);
      let isDirectory: boolean;
      try {
        isDirectory = statSync(full).isDirectory();
      } catch (error) {
        throw new ScanFailure(
          `cannot stat ${full}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      if (isDirectory) walk(full);
      else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) out.push(full);
    }
  };
  walk(dir);
  return out;
}

export function buildReport(scanDir: string): InterruptReport {
  const files = listSourceFiles(scanDir);
  const sites: RetrySite[] = [];
  const watches: WatchBinding[] = [];
  let exempt = 0;

  for (const file of files) {
    const rel = file.startsWith(REPO_ROOT)
      ? relative(REPO_ROOT, file)
      : join(SCAN_ROOT_REL, relative(scanDir, file));
    const found = analyzeFile(rel, readFileSync(file, 'utf8'));
    if (EXEMPT.has(rel)) {
      exempt += found.sites.length;
      continue;
    }
    sites.push(...found.sites);
    watches.push(...found.watches);
  }

  return {
    filesScanned: files.length,
    filesWithSites: new Set(sites.map((s) => s.file)).size,
    sites: sites.length,
    threaded: sites.filter((s) => s.verdict === 'threaded').length,
    dropped: sites.filter((s) => s.verdict === 'dropped').length,
    opaque: sites.filter((s) => s.verdict === 'opaque').length,
    unshared: sites.filter((s) => s.verdict === 'unshared').length,
    exempt,
    watches: watches.length,
    leakedWatches: watches.filter((w) => !w.disposedInFinally).length,
    siteList: sites,
    watchList: watches,
  };
}

function main(argv: readonly string[]): number {
  let scanDir = DEFAULT_SCAN_DIR;
  let json = false;

  for (const arg of argv) {
    if (arg === '--json') {
      json = true;
    } else if (arg.startsWith('--scan-dir=')) {
      scanDir = resolve(arg.slice('--scan-dir='.length));
    } else {
      process.stderr.write(`Unrecognized argument: ${arg}\n`);
      return 2;
    }
  }

  const failures: string[] = [];

  failures.push(...runSelfProbes());
  failures.push(...auditExemptions(scanDir));

  let report: InterruptReport | undefined;
  try {
    report = buildReport(scanDir);
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }

  if (report) {
    if (json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);

    const floors: [number, number, string][] = [
      [report.filesScanned, MIN_FILES_SCANNED, 'source files scanned'],
      [report.sites, MIN_WITHRETRY_SITES, '`withRetry` call sites found'],
      [report.threaded, MIN_THREADED_SITES, 'interrupt-threaded call sites'],
      [report.filesWithSites, MIN_FILES_WITH_SITES, 'files carrying a call site'],
      [report.watches, MIN_WATCH_BINDINGS, '`startInterruptWatch` bindings found'],
    ];
    for (const [actual, minimum, label] of floors) {
      if (actual < minimum) {
        failures.push(`found ${actual} ${label}, expected at least ${minimum} (scan regression?)`);
      }
    }

    for (const watch of report.watchList) {
      if (watch.disposedInFinally) continue;
      failures.push(
        `${watch.file}:${watch.line}: the watch \`${watch.name}\` is never ` +
          `\`dispose()\`d from a \`finally\`. A leaked watch stays live for the rest of the ` +
          `process, and because the SIGINT latch is STICKY that makes every later wait abort ` +
          `instantly after a single Ctrl-C. Wrap the wait in \`try { ... } finally { ` +
          `${watch.name}.dispose(); }\` — a \`dispose()\` on the success path alone does not ` +
          `count, since the throw it has to survive is the interrupt itself.`
      );
    }

    for (const site of report.siteList) {
      if (site.verdict === 'threaded') continue;
      const missing = REQUIRED_OPTIONS.filter((name) => !site.present.includes(name));
      const detail =
        site.verdict === 'opaque'
          ? `${site.reason} — inline the options bag so this rule can be checked`
          : site.verdict === 'unshared'
            ? `both option names are present but ${site.reason}`
            : `it does not thread ${missing.map((m) => `\`${m}\``).join(' / ')}`;
      failures.push(
        `${site.file}:${site.line}: \`withRetry\` is not interruptible — ${detail}. ` +
          `Ctrl-C is dead for this call's whole backoff schedule, and on the destroy path ` +
          `\`withResourceTimeout\` has already abandoned the promise, so the loop keeps ` +
          `issuing writes behind a run the user was told had ended. Install one watch per ` +
          `WAIT (never on \`this\` — providers are singletons serving concurrent resources), ` +
          `pass \`isInterrupted\` / \`onInterrupted\`, and \`dispose()\` it in a \`finally\`. ` +
          `Reference: src/provisioning/providers/custom-resource/invoke-retry.ts.`
      );
    }
  }

  if (failures.length > 0) {
    process.stderr.write(`withRetry interrupt check FAILED (${failures.length} problems)\n\n`);
    for (const failure of failures) process.stderr.write(`  - ${failure}\n`);
    process.stderr.write('\n');
    return 1;
  }

  process.stdout.write(
    `withRetry interrupt check OK — ${report?.filesScanned} files scanned, ` +
      `${report?.sites} \`withRetry\` sites across ${report?.filesWithSites} files, ` +
      `all threaded from one of ${report?.watches} shared \`${WATCH_FACTORY}\` bindings, ` +
      `every one disposed in a \`finally\` (${report?.exempt} exempt site(s) skipped)\n`
  );
  return 0;
}

/**
 * Compare realpaths: `file://${argv[1]}` misses symlinks and percent-encoded paths, so the script
 * would exit 0 having done nothing.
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
