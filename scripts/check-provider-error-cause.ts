/**
 * Error classifiers read AWS errors via `.cause`, so pass the caught value itself; a new Error
 * built from its message is inert.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript-v6';
import { companionFiles } from './provider-companion-files.ts';

const SCRIPT_DIR = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const DEFAULT_ROOT = join(REPO_ROOT, 'src');
const PROVIDERS_SUBTREE = 'provisioning/providers/';
const ERROR_HANDLER_PATH = join(REPO_ROOT, 'src', 'utils', 'error-handler.ts');

const ERROR_ROOT = 'CdkdError';

const MIN_FILES = 350;
const MIN_PROVIDER_FILES = 60;
const MIN_ERROR_CONSTRUCTIONS = 800;
const MIN_CATCH_SITED_CONSTRUCTIONS = 350;
const MIN_HELPER_SITED_CONSTRUCTIONS = 12;
const MIN_THREADED_CONSTRUCTIONS = 350;
const MIN_COMPOSER_THREADED_CONSTRUCTIONS = 19;
const MIN_ERROR_CLASSES = 20;

export type SiteContext = 'catch' | 'catch-no-binding' | 'helper' | 'no-catch';
export type SiteVerdict = 'threaded' | 'dropped' | 'exempt' | 'no-cause-in-scope';

export interface CauseSite {
  readonly file: string;
  readonly line: number;
  readonly errorClass: string;
  readonly context: SiteContext;
  readonly caughtBinding?: string;
  readonly within?: string;
  readonly viaComposer?: boolean;
  readonly verdict: SiteVerdict;
}

export interface CauseReport {
  readonly filesScanned: number;
  readonly constructions: number;
  readonly catchSited: number;
  readonly helperSited: number;
  readonly threaded: number;
  readonly composerThreaded: number;
  readonly dropped: number;
  readonly exempt: number;
  readonly validation: number;
  readonly providerFiles: number;
  readonly errorClasses: number;
  readonly sites: readonly CauseSite[];
}

export type ErrorClassTable = ReadonlyMap<string, number>;

export interface CauseComposer {
  readonly module: string;
  readonly argument: number;
}

/**
 * A new entry must keep what the classifiers read (the body is not checked here) and needs a
 * runtime test case.
 */
export const CAUSE_COMPOSERS: ReadonlyMap<string, CauseComposer> = new Map([
  ['redactedDockerCause', { module: 'utils/docker-cmd.ts', argument: 0 }],
  ['normalizeAwsError', { module: 'utils/error-handler.ts', argument: 0 }],
  ['maskSecretsInError', { module: 'deployment/secret-redaction.ts', argument: 0 }],
  ['redactedAwsCause', { module: 'utils/local-aws-failure.ts', argument: 0 }],
]);

export interface CauseExemption {
  readonly file: string;
  readonly errorClass: string;
  readonly within: string;
  readonly count: number;
  readonly reason: string;
}

export const EXEMPTIONS: readonly CauseExemption[] = [
  {
    file: 'synthesis/assembly-reader.ts',
    errorClass: 'SynthesisError',
    within: 'extractStackInfo',
    count: 1,
    reason:
      'a local template-file read failure, not an AWS error: no classifier reads it, and a ' +
      '`Caused by:` line would print the path echo `describeFileReadFailure` removed (go-to-k/cdkd#3617)',
  },
  {
    file: 'synthesis/stack-messages.ts',
    errorClass: 'SynthesisError',
    within: 'readMergedStackMetadata',
    count: 1,
    reason:
      'a local metadata-file read failure, not an AWS error: same path-echo reason as ' +
      'assembly-reader.ts (go-to-k/cdkd#3617)',
  },
  {
    file: 'state/s3-state-backend/legacy.ts',
    errorClass: 'StateError',
    within: 'parseStateBody',
    count: 1,
    reason:
      "a `JSON.parse` failure of the state body, not an AWS error: no classifier reads it, and V8's " +
      '`SyntaxError` quotes a window of that body, which a `Caused by:` line would print (go-to-k/cdkd#5247)',
  },
  {
    file: 'state/lock-manager/read.ts',
    errorClass: 'LockError',
    within: 'getLockRecord',
    count: 1,
    reason:
      "a `JSON.parse` failure of `lock.json`, not an AWS error: no classifier reads it, and V8's " +
      '`SyntaxError` quotes a window of that body, which a `Caused by:` line would print (go-to-k/cdkd#5254)',
  },
  {
    file: 'synthesis/assembly-reader.ts',
    errorClass: 'SynthesisError',
    within: 'readManifest',
    count: 1,
    reason:
      "a `JSON.parse` failure of `manifest.json`, not an AWS error: its cause is a snippet-free " +
      "`SyntaxError` stand-in, because V8's own quotes a window of the file (go-to-k/cdkd#5254)",
  },
  {
    file: 'synthesis/macro-expander.ts',
    errorClass: 'MacroExpansionError',
    within: 'parseTemplateBody',
    count: 1,
    reason:
      "a `JSON.parse` failure of the Processed-stage template, not an AWS error: no classifier reads " +
      "it, and V8's `SyntaxError` quotes a window of the template (go-to-k/cdkd#5254)",
  },
  {
    file: 'local/docker-image-builder.ts',
    errorClass: 'LocalInvokeBuildError',
    within: 'buildContainerImage',
    count: 1,
    reason:
      "re-brands cdk-local's own build error into cdkd's class with the SAME message; it is " +
      'not an AWS error, and a cause would print that message twice',
  },
  {
    file: 'deployment/intrinsic-resolver/getatt-heal.ts',
    errorClass: 'IntrinsicResolutionRefusalError',
    within: 'constructGuardedAttribute',
    count: 1,
    reason:
      "wraps cdkd's own AccountIdUnavailableError, whose whole message it embeds; that error " +
      'carries no AWS error or classifier field, and a cause would print the message twice ' +
      '(go-to-k/cdkd#1730)',
  },
];

interface ClassDeclarationInfo {
  readonly name: string;
  readonly base: string;
  readonly causeIndex?: number;
}

const classDeclarationsMemo = new WeakMap<ts.SourceFile, readonly ClassDeclarationInfo[]>();

function classDeclarationsOf(source: ts.SourceFile): readonly ClassDeclarationInfo[] {
  const memo = classDeclarationsMemo.get(source);
  if (memo) return memo;
  const declarations: ClassDeclarationInfo[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name) {
      const base = node.heritageClauses
        ?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)
        ?.types[0]?.expression;
      if (base && ts.isIdentifier(base)) {
        const constructor = node.members.find(ts.isConstructorDeclaration);
        const index = constructor?.parameters.findIndex(
          (parameter) => ts.isIdentifier(parameter.name) && parameter.name.text === 'cause'
        );
        declarations.push({
          name: node.name.text,
          base: base.text,
          ...(index !== undefined && index >= 0 ? { causeIndex: index } : {}),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  classDeclarationsMemo.set(source, declarations);
  return declarations;
}

/** Derived, never hardcoded: a class missing from an allowlist is silently never analyzed. */
function collectErrorClasses(
  sources: readonly ts.SourceFile[],
  known: Map<string, number>
): Map<string, number> {
  const declarations = sources.flatMap(classDeclarationsOf);

  const table = new Map(known);
  const rooted = new Set<string>([ERROR_ROOT, ...known.keys()]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const declaration of declarations) {
      if (rooted.has(declaration.name)) continue;
      if (!rooted.has(declaration.base)) continue;
      rooted.add(declaration.name);
      const inherited = table.get(declaration.base);
      const index = declaration.causeIndex ?? inherited;
      if (index !== undefined) table.set(declaration.name, index);
      changed = true;
    }
  }
  return table;
}

export function buildErrorClassTable(errorHandlerPath = ERROR_HANDLER_PATH): ErrorClassTable {
  const paths = [errorHandlerPath];
  const companionDir = errorHandlerPath.replace(/\.ts$/, '');
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
        paths.push(path);
      }
    }
  };
  if (existsSync(companionDir) && statSync(companionDir).isDirectory()) walk(companionDir);
  const sources = paths.map((path) => parseSource(path, readFileSync(path, 'utf8')));
  return collectErrorClasses(sources, new Map());
}

class ParseFailure extends Error {}

/** Cached by text and shared across file names, so analysis must never rely on `source.fileName`. */
const parsedByText = new Map<string, ts.SourceFile>();

function parseSource(fileName: string, text: string): ts.SourceFile {
  const cached = parsedByText.get(text);
  if (cached) return cached;
  const source = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  // A file that fails to parse yields zero sites, which floor slack can hide, so check
  // diagnostics.
  const diagnostics =
    (source as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (diagnostics.length > 0) {
    const first = diagnostics[0];
    const detail = first ? ts.flattenDiagnosticMessageText(first.messageText, ' ') : 'unknown';
    throw new ParseFailure(`${fileName} failed to parse (${diagnostics.length} errors): ${detail}`);
  }
  parsedByText.set(text, source);
  return source;
}

function unwrap(node: ts.Node): ts.Node {
  let current = node;
  for (;;) {
    if (ts.isParenthesizedExpression(current)) current = current.expression;
    else if (ts.isAsExpression(current)) current = current.expression;
    else if (ts.isNonNullExpression(current)) current = current.expression;
    else if (ts.isTypeAssertionExpression(current)) current = current.expression;
    else if (ts.isSatisfiesExpression(current)) current = current.expression;
    else return current;
  }
}

function isUndefinedLiteral(node: ts.Node): boolean {
  const inner = unwrap(node);
  return (
    (ts.isIdentifier(inner) && inner.text === 'undefined') ||
    inner.kind === ts.SyntaxKind.NullKeyword
  );
}

function nearestDeclaration(use: ts.Node, name: string): ts.Node | undefined {
  let current: ts.Node | undefined = use;
  while (current) {
    const statements = (current as unknown as { statements?: ts.NodeArray<ts.Statement> })
      .statements;
    if (statements) {
      for (const statement of statements) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations) {
          if (
            ts.isIdentifier(declaration.name) &&
            declaration.name.text === name &&
            declaration.initializer
          ) {
            return declaration.initializer;
          }
        }
      }
    }
    current = current.parent;
  }
  return undefined;
}

interface ThreadingContext {
  readonly composers: ReadonlyMap<string, CauseComposer>;
}

const NO_COMPOSERS: ThreadingContext = { composers: new Map() };

function isThreaded(
  expression: ts.Node,
  targets: ReadonlySet<string>,
  context: ThreadingContext,
  depth = 0
): boolean {
  if (depth > 8) return false;
  const node = unwrap(expression);

  if (ts.isIdentifier(node)) {
    if (targets.has(node.text)) return true;
    const declaration = nearestDeclaration(node, node.text);
    return declaration ? isThreaded(declaration, targets, context, depth + 1) : false;
  }

  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    const composer = context.composers.get(node.expression.text);
    if (!composer || isShadowed(node, node.expression.text)) return false;
    const argument = node.arguments[composer.argument];
    return argument !== undefined && isThreaded(argument, targets, context, depth + 1);
  }

  if (ts.isConditionalExpression(node)) {
    const branches = [node.whenTrue, node.whenFalse];
    const accepted = branches.filter((branch) => isThreaded(branch, targets, context, depth + 1));
    const inert = branches.filter((branch) => isUndefinedLiteral(branch));
    return accepted.length > 0 && accepted.length + inert.length === branches.length;
  }

  if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    if (
      operator === ts.SyntaxKind.QuestionQuestionToken ||
      operator === ts.SyntaxKind.BarBarToken ||
      operator === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      return (
        isThreaded(node.left, targets, context, depth + 1) ||
        isThreaded(node.right, targets, context, depth + 1)
      );
    }
    return false;
  }

  return false;
}

function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  const out: string[] = [];
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) out.push(...bindingNames(element.name));
  }
  return out;
}

function declaresHoistedVar(fn: ts.SignatureDeclaration, name: string): boolean {
  const body = (fn as { body?: ts.Node }).body;
  if (!body) return false;
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found || (node !== body && ts.isFunctionLike(node))) return;
    if (
      ts.isVariableDeclarationList(node) &&
      (node.flags & ts.NodeFlags.BlockScoped) === 0 &&
      node.declarations.some((d) => bindingNames(d.name).includes(name))
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return found;
}

function isShadowed(use: ts.Node, name: string): boolean {
  let current: ts.Node | undefined = use.parent;
  while (current) {
    if (ts.isCatchClause(current) && current.variableDeclaration) {
      if (bindingNames(current.variableDeclaration.name).includes(name)) return true;
    }
    if (
      (ts.isForStatement(current) || ts.isForOfStatement(current) || ts.isForInStatement(current)) &&
      current.initializer &&
      ts.isVariableDeclarationList(current.initializer) &&
      current.initializer.declarations.some((d) => bindingNames(d.name).includes(name))
    ) {
      return true;
    }
    if (ts.isFunctionLike(current)) {
      for (const parameter of current.parameters) {
        if (bindingNames(parameter.name).includes(name)) return true;
      }
      if (declaresHoistedVar(current, name)) return true;
    }
    const statements = (current as unknown as { statements?: ts.NodeArray<ts.Statement> })
      .statements;
    if (statements) {
      for (const statement of statements) {
        if (ts.isVariableStatement(statement)) {
          for (const declaration of statement.declarationList.declarations) {
            if (bindingNames(declaration.name).includes(name)) return true;
          }
        } else if (
          (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
          statement.name?.text === name
        ) {
          return true;
        }
      }
    }
    current = current.parent;
  }
  return false;
}

function importedComposers(source: ts.SourceFile, moduleId: string): Map<string, CauseComposer> {
  const found = new Map<string, CauseComposer>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue;
    }
    const specifier = statement.moduleSpecifier.text;
    if (!specifier.startsWith('.')) continue;
    const resolved = posix
      .normalize(posix.join(posix.dirname(moduleId), specifier))
      .replace(/\.js$/, '.ts');
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings) || statement.importClause?.isTypeOnly) continue;
    for (const element of bindings.elements) {
      if (element.isTypeOnly) continue;
      const imported = (element.propertyName ?? element.name).text;
      const composer = CAUSE_COMPOSERS.get(imported);
      if (composer && composer.module === resolved) found.set(element.name.text, composer);
    }
  }
  return found;
}

function enclosingName(node: ts.Node): string | undefined {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (
      (ts.isMethodDeclaration(current) ||
        ts.isFunctionDeclaration(current) ||
        ts.isGetAccessorDeclaration(current) ||
        ts.isSetAccessorDeclaration(current)) &&
      current.name &&
      ts.isIdentifier(current.name)
    ) {
      return current.name.text;
    }
    if (ts.isConstructorDeclaration(current)) return 'constructor';
    if (
      (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) &&
      ts.isVariableDeclaration(current.parent) &&
      ts.isIdentifier(current.parent.name)
    ) {
      return current.parent.name.text;
    }
    current = current.parent;
  }
  return undefined;
}

interface FunctionLike {
  readonly node: ts.Node;
  readonly parameters: readonly string[];
}

function collectFunctions(sources: readonly ts.SourceFile[]): Map<string, FunctionLike[]> {
  const functions = new Map<string, FunctionLike[]>();
  for (const source of sources) {
    for (const [name, found] of functionsOf(source)) {
      functions.set(name, [...(functions.get(name) ?? []), ...found]);
    }
  }
  return functions;
}

const functionsMemo = new WeakMap<ts.SourceFile, ReadonlyMap<string, readonly FunctionLike[]>>();

function functionsOf(source: ts.SourceFile): ReadonlyMap<string, readonly FunctionLike[]> {
  const memo = functionsMemo.get(source);
  if (memo) return memo;
  const functions = new Map<string, FunctionLike[]>();

  const record = (name: string, node: ts.Node, parameters: ts.NodeArray<ts.ParameterDeclaration>) => {
    const names = parameters.map((parameter) =>
      ts.isIdentifier(parameter.name) ? parameter.name.text : ''
    );
    if (names[0] === 'this') names.shift();
    const existing = functions.get(name) ?? [];
    existing.push({ node, parameters: names });
    functions.set(name, existing);
  };

  const visit = (node: ts.Node): void => {
    if ((ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name) {
      if (ts.isIdentifier(node.name)) record(node.name.text, node, node.parameters);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const initializer = unwrap(node.initializer);
      if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) {
        record(node.name.text, initializer, initializer.parameters);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  functionsMemo.set(source, functions);
  return functions;
}

function calleeName(call: ts.CallExpression): string | undefined {
  const callee = unwrap(call.expression);
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name)) return callee.name.text;
  return undefined;
}

function resolvedCall(
  call: ts.CallExpression
): { readonly name: string | undefined; readonly args: readonly ts.Expression[] } {
  const callee = unwrap(call.expression);
  if (
    ts.isPropertyAccessExpression(callee) &&
    (callee.name.text === 'call' || callee.name.text === 'apply')
  ) {
    const target = unwrap(callee.expression);
    const name = ts.isIdentifier(target)
      ? target.text
      : ts.isPropertyAccessExpression(target)
        ? target.name.text
        : undefined;
    if (name !== undefined) {
      if (callee.name.text === 'call') return { name, args: call.arguments.slice(1) };
      const list = call.arguments[1];
      return { name, args: list && ts.isArrayLiteralExpression(list) ? list.elements : [] };
    }
  }
  return { name: calleeName(call), args: call.arguments };
}

function resolveHelperBindings(
  sources: readonly ts.SourceFile[],
  functions: ReadonlyMap<string, FunctionLike[]>,
  context: ThreadingContext
): Map<ts.Node, Set<string>> {
  const helperTargets = new Map<ts.Node, Set<string>>();

  const targetsAt = (node: ts.Node): Set<string> => {
    const targets = new Set<string>();
    let current: ts.Node | undefined = node;
    while (current) {
      if (ts.isCatchClause(current)) {
        const declaration = current.variableDeclaration;
        if (declaration && ts.isIdentifier(declaration.name)) targets.add(declaration.name.text);
      }
      const inherited = helperTargets.get(current);
      if (inherited) for (const name of inherited) targets.add(name);
      current = current.parent;
    }
    return targets;
  };

  let changed = true;
  let rounds = 0;
  while (changed && rounds < 10) {
    changed = false;
    rounds += 1;

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const targets = targetsAt(node);
        if (targets.size > 0) {
          const { name, args } = resolvedCall(node);
          const candidates = name ? (functions.get(name) ?? []) : [];
          for (const candidate of candidates) {
            args.forEach((argument, index) => {
              if (!isThreaded(argument, targets, context)) return;
              const parameter = candidate.parameters[index];
              if (!parameter) return;
              const existing = helperTargets.get(candidate.node) ?? new Set<string>();
              if (existing.has(parameter)) return;
              existing.add(parameter);
              helperTargets.set(candidate.node, existing);
              changed = true;
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    for (const source of sources) visit(source);
  }
  return helperTargets;
}

let baseTableCache: ErrorClassTable | undefined;
function baseTable(): ErrorClassTable {
  baseTableCache ??= buildErrorClassTable();
  return baseTableCache;
}

const textHash = (text: string): string => createHash('sha256').update(text).digest('hex');

/**
 * The memo key must cover all that affects sites: text, `moduleId`, family texts and error-class
 * table content.
 */
const analysisMemo = new Map<string, readonly CauseSite[]>();
const tableKeys = new WeakMap<ErrorClassTable, string>();

function tableKey(table: ErrorClassTable): string {
  let key = tableKeys.get(table);
  if (key === undefined) {
    key = textHash(JSON.stringify([...table]));
    tableKeys.set(table, key);
  }
  return key;
}

export function analyzeFile(
  fileName: string,
  sourceText: string,
  table: ErrorClassTable = baseTable(),
  moduleId: string = fileName,
  familyTexts: readonly string[] = []
): CauseSite[] {
  const key = JSON.stringify([
    tableKey(table),
    moduleId,
    textHash(sourceText),
    familyTexts.map(textHash),
  ]);
  let sites = analysisMemo.get(key);
  if (!sites) {
    sites = analyzeFileUncached(fileName, sourceText, table, moduleId, familyTexts);
    analysisMemo.set(key, sites);
  }
  return sites.map((site) => ({ ...site, file: fileName }));
}

function analyzeFileUncached(
  fileName: string,
  sourceText: string,
  table: ErrorClassTable,
  moduleId: string,
  familyTexts: readonly string[]
): CauseSite[] {
  const source = parseSource(fileName, sourceText);
  const family = [
    source,
    ...familyTexts.map((text, index) => parseSource(`${fileName}#family${index}`, text)),
  ];
  const classes = collectErrorClasses(family, new Map(table));
  const functions = collectFunctions(family);
  const context: ThreadingContext = { composers: importedComposers(source, moduleId) };
  const helperTargets = resolveHelperBindings(family, functions, context);
  const sites: CauseSite[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
      const errorClass = node.expression.text;
      const causeIndex = classes.get(errorClass);
      if (causeIndex !== undefined) {
        sites.push(
          classify(node, errorClass, causeIndex, fileName, source, helperTargets, context)
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  return sites;
}

function classify(
  node: ts.NewExpression,
  errorClass: string,
  causeIndex: number,
  fileName: string,
  source: ts.SourceFile,
  helperTargets: ReadonlyMap<ts.Node, ReadonlySet<string>>,
  threading: ThreadingContext
): CauseSite {
  const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const within = enclosingName(node);
  const base = { file: fileName, line, errorClass, ...(within ? { within } : {}) } as const;

  const targets = new Set<string>();
  let context: SiteContext = 'no-catch';
  let sawBindinglessCatch = false;

  let current: ts.Node | undefined = node;
  while (current) {
    if (ts.isCatchClause(current)) {
      const declaration = current.variableDeclaration;
      if (declaration && ts.isIdentifier(declaration.name)) {
        targets.add(declaration.name.text);
        context = 'catch';
      } else {
        sawBindinglessCatch = true;
      }
    }
    const helper = helperTargets.get(current);
    if (helper) {
      for (const name of helper) targets.add(name);
      if (context !== 'catch') context = 'helper';
    }
    current = current.parent;
  }

  if (targets.size === 0) {
    return {
      ...base,
      context: sawBindinglessCatch ? 'catch-no-binding' : 'no-catch',
      verdict: 'no-cause-in-scope',
    };
  }

  const argument = (node.arguments ?? [])[causeIndex];
  const threaded = argument !== undefined && isThreaded(argument, targets, threading);
  const viaComposer = threaded && !isThreaded(argument, targets, NO_COMPOSERS);

  return {
    ...base,
    context,
    caughtBinding: [...targets].join('/'),
    ...(viaComposer ? { viaComposer } : {}),
    verdict: threaded ? 'threaded' : 'dropped',
  };
}

interface SelfProbe {
  readonly name: string;
  readonly source: string;
  readonly expected: readonly SiteVerdict[];
}

/**
 * Count floors cannot see everything reading as threaded; keep known-dropped probes, run before
 * the real scan.
 */
const SELF_PROBES: readonly SelfProbe[] = [
  {
    name: 'reference shape (const alias) threads',
    source: `try { go(); } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw new ProvisioningError('m', 't', 'l', 'p', cause);
    }`,
    expected: ['threaded'],
  },
  {
    name: 'omitted cause argument is dropped',
    source: `try { go(); } catch (error) {
      throw new ProvisioningError(String(error), 't', 'l', 'p');
    }`,
    expected: ['dropped'],
  },
  {
    name: 'explicit undefined in the cause position is dropped',
    source: `try { go(); } catch (error) {
      throw new ProvisioningError(String(error), 't', 'l', 'p', undefined);
    }`,
    expected: ['dropped'],
  },
  {
    name: 'a cause DERIVED from the binding is dropped',
    source: `try { go(); } catch (error) {
      const cause = new Error(error instanceof Error ? error.message : String(error));
      throw new ProvisioningError('m', 't', 'l', 'p', cause);
    }`,
    expected: ['dropped'],
  },
  {
    name: 'a property access that merely mentions the binding is dropped',
    source: `try { go(); } catch (error) {
      throw new ProvisioningError('m', 't', 'l', 'p', error.message);
    }`,
    expected: ['dropped'],
  },
  {
    name: 'a helper handed the caught value is checked, and can be dropped',
    source: `class P {
      run() { try { go(); } catch (error) { throw this.wrapError(error, 'op'); } }
      wrapError(err: unknown, op: string): ProvisioningError {
        return new ProvisioningError(op, 't', 'l', 'p');
      }
    }`,
    expected: ['dropped'],
  },
  {
    name: 'a helper that threads the caught value passes',
    source: `class P {
      run() { try { go(); } catch (error) { throw this.wrapError(error, 'op'); } }
      wrapError(err: unknown, op: string): ProvisioningError {
        const cause = err instanceof Error ? err : undefined;
        return new ProvisioningError(op, 't', 'l', 'p', cause);
      }
    }`,
    expected: ['threaded'],
  },
  {
    name: 'a validation throw outside any catch is not checked',
    source: `if (!x) { throw new ProvisioningError('required', 't', 'l'); }`,
    expected: ['no-cause-in-scope'],
  },
  {
    name: 'a bare `catch {` binds nothing, so there is no cause to thread',
    source: `try { go(); } catch {
      throw new ProvisioningError('gone', 't', 'l');
    }`,
    expected: ['no-cause-in-scope'],
  },
  {
    name: 'a sibling block’s `const cause = error` does not credit an unrelated site',
    source: `function f() {
      { const cause = new Error('x'); use(cause); }
      try { go(); } catch (error) {
        throw new ProvisioningError('m', 't', 'l', 'p', cause);
      }
    }`,
    expected: ['dropped'],
  },
  {
    name: 'a locally-declared subclass of ProvisioningError is checked',
    source: `class LocalNotFoundError extends ProvisioningError {
      constructor(message: string, resourceType: string, logicalId: string, physicalId?: string, cause?: Error) {
        super(message, resourceType, logicalId, physicalId, cause);
      }
    }
    function f() { try { go(); } catch (error) { throw new LocalNotFoundError('m', 't', 'l', 'p'); } }`,
    expected: ['dropped'],
  },
  {
    name: 'a registered composer IMPORTED from its module, handed the caught value, threads',
    source: `import { redactedDockerCause } from '../utils/docker-cmd.js';
    try { go(); } catch (err) {
      throw new AssetError('m', redactedDockerCause(err, ['tag']));
    }`,
    expected: ['threaded'],
  },
  {
    name: 'a same-named composer imported from ANOTHER module is dropped',
    source: `import { redactedDockerCause } from '../utils/elsewhere.js';
    try { go(); } catch (err) {
      throw new AssetError('m', redactedDockerCause(err, ['tag']));
    }`,
    expected: ['dropped'],
  },
  {
    name: 'a same-named LOCAL function is not the composer and is dropped',
    source: `function redactedDockerCause(e: unknown, a: string[]) { return new Error(String(e)); }
    try { go(); } catch (err) {
      throw new AssetError('m', redactedDockerCause(err, ['tag']));
    }`,
    expected: ['dropped'],
  },
  {
    name: 'a same-named function SHADOWING the composer import is dropped',
    source: `import { redactedDockerCause } from '../utils/docker-cmd.js';
    function f() {
      function redactedDockerCause(e: unknown, a: string[]) { return new Error(String(e)); }
      try { go(); } catch (err) {
        throw new AssetError('m', redactedDockerCause(err, ['tag']));
      }
    }`,
    expected: ['dropped'],
  },
  {
    name: 'a for-of loop variable SHADOWING the composer import is dropped',
    source: `import { redactedDockerCause } from '../utils/docker-cmd.js';
    function f(fns: any[]) {
      for (const redactedDockerCause of fns) {
        try { go(); } catch (err) { throw new AssetError('m', redactedDockerCause(err, ['t'])); }
      }
    }`,
    expected: ['dropped'],
  },
  {
    name: 'a registered composer handed something OTHER than the caught value is dropped',
    source: `import { redactedDockerCause } from '../utils/docker-cmd.js';
    try { go(); } catch (err) {
      throw new AssetError('m', redactedDockerCause(new Error('x'), ['tag']));
    }`,
    expected: ['dropped'],
  },
  {
    name: 'ResourceUpdateNotSupportedError uses its own cause position',
    source: `try { go(); } catch (error) {
      throw new ResourceUpdateNotSupportedError('t', 'l', String(error));
    }`,
    expected: ['dropped'],
  },
];

export function runSelfProbes(table: ErrorClassTable = baseTable()): string[] {
  const failures: string[] = [];
  for (const probe of SELF_PROBES) {
    let actual: SiteVerdict[];
    try {
      actual = analyzeFile(
        `self-probe/${probe.name}.ts`,
        probe.source,
        table,
        'self-probe/probe.ts'
      ).map((s) => s.verdict);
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

function listProviderFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(current).sort();
    } catch (error) {
      throw new ParseFailure(
        `cannot read directory ${current}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    for (const entry of entries) {
      const full = join(current, entry);
      let isDirectory: boolean;
      try {
        isDirectory = statSync(full).isDirectory();
      } catch (error) {
        throw new ParseFailure(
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

function rootRelative(root: string, file: string): string {
  return relative(root, file).split(sep).join('/');
}

export interface ExemptionMismatch {
  readonly exemption: CauseExemption;
  readonly matched: number;
}

export function buildReport(
  root: string,
  table: ErrorClassTable = baseTable(),
  exemptions: readonly CauseExemption[] = EXEMPTIONS
): CauseReport & { readonly exemptionMismatches: readonly ExemptionMismatch[] } {
  const files = listProviderFiles(root);
  const sites: CauseSite[] = [];
  const moduleIds = new Map<string, string>();

  const familyOf = new Map<string, readonly string[]>();
  for (const file of files) {
    const companions = companionFiles(file);
    if (companions.length === 0) continue;
    const family = [file, ...companions];
    for (const member of family) familyOf.set(member, family);
  }
  for (const file of files) {
    const rel = relative(REPO_ROOT, file);
    const moduleId = rootRelative(root, file);
    moduleIds.set(rel, moduleId);
    const familyTexts = (familyOf.get(file) ?? [])
      .filter((member) => member !== file)
      .map((member) => readFileSync(member, 'utf8'));
    sites.push(...analyzeFile(rel, readFileSync(file, 'utf8'), table, moduleId, familyTexts));
  }

  const matches = (site: CauseSite, exemption: CauseExemption): boolean =>
    site.verdict === 'dropped' &&
    moduleIds.get(site.file) === exemption.file &&
    site.errorClass === exemption.errorClass &&
    site.within === exemption.within;
  const exemptionMismatches: ExemptionMismatch[] = [];
  const exemptSites = new Set<CauseSite>();
  for (const exemption of exemptions) {
    const matched = sites.filter((site) => matches(site, exemption));
    if (matched.length === exemption.count) {
      for (const site of matched) exemptSites.add(site);
    } else {
      exemptionMismatches.push({ exemption, matched: matched.length });
    }
  }
  const finalSites = sites.map((site) =>
    exemptSites.has(site) ? { ...site, verdict: 'exempt' as const } : site
  );

  return {
    filesScanned: files.length,
    providerFiles: [...moduleIds.values()].filter((id) => id.startsWith(PROVIDERS_SUBTREE))
      .length,
    constructions: finalSites.length,
    catchSited: finalSites.filter((s) => s.context === 'catch').length,
    helperSited: finalSites.filter((s) => s.context === 'helper').length,
    threaded: finalSites.filter((s) => s.verdict === 'threaded').length,
    composerThreaded: finalSites.filter((s) => s.verdict === 'threaded' && s.viaComposer).length,
    dropped: finalSites.filter((s) => s.verdict === 'dropped').length,
    exempt: finalSites.filter((s) => s.verdict === 'exempt').length,
    validation: finalSites.filter((s) => s.verdict === 'no-cause-in-scope').length,
    errorClasses: table.size,
    exemptionMismatches,
    sites: finalSites,
  };
}

export interface CriticRun {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function runCritic(argv: readonly string[]): CriticRun {
  let stdout = '';
  let stderr = '';
  const status = main(
    argv,
    (text) => {
      stdout += text;
    },
    (text) => {
      stderr += text;
    }
  );
  return { status, stdout, stderr };
}

function main(
  argv: readonly string[],
  out: (text: string) => void,
  err: (text: string) => void
): number {
  let root = DEFAULT_ROOT;
  let json = false;

  for (const arg of argv) {
    if (arg === '--json') {
      json = true;
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (value === '') {
        err('--root= requires a value\n');
        return 2;
      }
      root = resolve(value);
    } else {
      err(`Unrecognized argument: ${arg}\n`);
      return 2;
    }
  }

  const failures: string[] = [];

  let table: ErrorClassTable;
  try {
    table = buildErrorClassTable();
  } catch (error) {
    err(
      `error-cause check FAILED: could not derive the error-class table: ` +
        `${error instanceof Error ? error.message : String(error)}\n`
    );
    return 1;
  }

  failures.push(...runSelfProbes(table));

  if (table.size < MIN_ERROR_CLASSES) {
    failures.push(
      `derived ${table.size} error classes from src/utils/error-handler{.ts,/}, expected at least ` +
        `${MIN_ERROR_CLASSES} (class-hierarchy walk regression?)`
    );
  }
  for (const [name, index] of [
    ['ProvisioningError', 4],
    ['ResourceUpdateNotSupportedError', 3],
  ] as const) {
    if (table.get(name) !== index) {
      failures.push(
        `expected ${name} to carry its cause at argument index ${index}, derived ` +
          `${table.get(name) ?? 'nothing'} (error-handler.ts signature changed?)`
      );
    }
  }

  let report: ReturnType<typeof buildReport> | undefined;
  try {
    report = buildReport(root, table);
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }

  if (report) {
    if (json) out(`${JSON.stringify(report, null, 2)}\n`);

    const floors: [number, number, string][] = [
      [report.filesScanned, MIN_FILES, 'files scanned'],
      [report.providerFiles, MIN_PROVIDER_FILES, `files under ${PROVIDERS_SUBTREE}`],
      [report.constructions, MIN_ERROR_CONSTRUCTIONS, 'error constructions'],
      [report.catchSited, MIN_CATCH_SITED_CONSTRUCTIONS, 'catch-sited constructions'],
      [report.helperSited, MIN_HELPER_SITED_CONSTRUCTIONS, 'helper-sited constructions'],
      [report.threaded, MIN_THREADED_CONSTRUCTIONS, 'cause-threaded constructions'],
      [
        report.composerThreaded,
        MIN_COMPOSER_THREADED_CONSTRUCTIONS,
        'constructions threaded through a registered composer',
      ],
    ];
    for (const [actual, minimum, label] of floors) {
      if (actual < minimum) {
        failures.push(`found ${actual} ${label}, expected at least ${minimum} (parser regression?)`);
      }
    }

    for (const site of report.sites) {
      if (site.verdict !== 'dropped') continue;
      const binding = site.caughtBinding ?? 'error';
      failures.push(
        `${site.file}:${site.line}: ${site.errorClass} built with the caught value ` +
          `\`${binding}\` in scope (${site.context}) but NOT threaded as \`cause\`. ` +
          `The transient-error classifiers walk \`.cause\`, so this AWS failure is ` +
          `classified on its interpolated message alone. Thread the caught value itself: ` +
          `\`const cause = ${binding} instanceof Error ? ${binding} : undefined;\` — note a ` +
          `DERIVED value (\`new Error(${binding}.message)\`) is just as inert, unless it comes ` +
          `from a registered composer (${[...CAUSE_COMPOSERS.keys()].join(', ')}) imported ` +
          `from its own module.`
      );
    }

    for (const { exemption, matched } of report.exemptionMismatches) {
      failures.push(
        `exemption ${exemption.file} ${exemption.errorClass} in ${exemption.within}() covers ` +
          `exactly ${exemption.count} dropped site(s), but the scan found ${matched}. ` +
          (matched > exemption.count
            ? 'A NEW site dropped its cause in an exempted function: thread it, do not raise the count.'
            : 'The exemption no longer matches: delete it (or correct its key).')
      );
    }
  }

  if (failures.length > 0) {
    err(`error-cause check FAILED (${failures.length} problems)\n\n`);
    for (const failure of failures) err(`  - ${failure}\n`);
    err('\n');
    return 1;
  }

  out(
    `error-cause check OK — ${report?.filesScanned} files, ` +
      `${report?.constructions} error constructions across ${report?.errorClasses} error classes ` +
      `(${report?.threaded} cause-threaded, ${report?.composerThreaded} of them through a ` +
      `registered composer; ${report?.catchSited} in a catch + ${report?.helperSited} via a ` +
      `helper; ${report?.exempt} exempt; ${report?.validation} validation / no cause in scope; ` +
      `${report?.dropped} dropped)\n`
  );
  return 0;
}

/**
 * Comparing `import.meta.url` to `argv[1]` fails on symlinks or percent-encoded paths, silently
 * exiting 0.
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
  // Set `exitCode` rather than calling `process.exit()`, which truncates large piped `--json`
  // output.
  process.exitCode = main(
    process.argv.slice(2),
    (text) => process.stdout.write(text),
    (text) => process.stderr.write(text)
  );
}
