/**
 * Limitation: free functions called without `.call(this, ...)` and `this.field.method()` calls are
 * invisible to the walk.
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// TS7 no longer ships the stable JS compiler API, hence the typescript@6 alias.
import ts from 'typescript-v6';
import { escapeCell } from './markdown-table.ts';
import { companionFiles } from './provider-companion-files.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '..');
const PROVIDERS_DIR = resolve(repoRoot, 'src/provisioning/providers');
const EXTRA_PROVIDER_FILES = [resolve(repoRoot, 'src/provisioning/cloud-control-provider.ts')];
const OUT_JSON = resolve(repoRoot, 'docs/_generated/update-wrap-coverage.json');
const OUT_MD = resolve(repoRoot, 'docs/_generated/update-wrap-coverage.md');

/**
 * ProvisioningError and ResourceUpdateNotSupportedError are siblings: guarding one does not
 * re-throw the other.
 */
const GUARD_COVERAGE: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['CdkdError', new Set(['CdkdError', 'ProvisioningError', 'ResourceUpdateNotSupportedError'])],
  ['ProvisioningError', new Set(['ProvisioningError'])],
  ['ResourceUpdateNotSupportedError', new Set(['ResourceUpdateNotSupportedError'])],
]);

/**
 * Swallowing these blocks CI, so add a class only once the tree is clean of it. The deploy engine
 * matches the first by class.
 */
const CONTROL_FLOW_THROW_CLASSES: ReadonlySet<string> = new Set([
  'ResourceUpdateNotSupportedError',
  'ProvisioningError',
]);

export interface AllowListEntry {
  readonly rationale: string;
}

export const UPDATE_WRAP_ALLOW_LIST: ReadonlyMap<string, AllowListEntry> = new Map<
  string,
  AllowListEntry
>();

export type Bucket =
  | 'no-aws'
  | 'wrapped'
  | 'gap'
  | 'unguarded-wrap'
  | 'allow-listed'
  | 'unresolved-callee';

export interface ClassClassification {
  readonly file: string;
  readonly className: string;
  readonly bucket: Bucket;
  readonly unwrappedSendMethods: readonly string[];
  readonly unguardedWrapMethods: readonly string[];
  readonly unresolvedCallees: readonly string[];
  readonly rationale?: string;
}

/** Keyed by method, so an entry cannot hide a new gap elsewhere in the class. */
export const allowKey = (className: string, method: string): string => `${className}#${method}`;

export interface ClassMethod {
  readonly name: string;
  readonly body: ts.Node;
  readonly isProvisioningErrorFactory: boolean;
  readonly returnsNever: boolean;
  readonly companion?: boolean;
}

export function companionFunctions(sources: readonly string[]): Map<string, ts.FunctionDeclaration> {
  const out = new Map<string, ts.FunctionDeclaration>();
  for (const source of sources) {
    const sf = ts.createSourceFile('companion.ts', source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
    for (const stmt of sf.statements) {
      const first = ts.isFunctionDeclaration(stmt) ? stmt.parameters[0] : undefined;
      if (
        ts.isFunctionDeclaration(stmt) &&
        stmt.name &&
        stmt.body &&
        first !== undefined &&
        ts.isIdentifier(first.name) &&
        first.name.text === 'this'
      ) {
        out.set(stmt.name.text, stmt);
      }
    }
  }
  return out;
}

/** A generic delegator is written `(fn<T>).call(this, ...)`, since `.call` drops a type parameter. */
function callThisTarget(node: ts.Node): string | null {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return null;
  if (node.expression.name.text !== 'call') return null;
  if (node.arguments[0]?.kind !== ts.SyntaxKind.ThisKeyword) return null;
  let target: ts.Expression = node.expression.expression;
  if (ts.isParenthesizedExpression(target)) target = target.expression;
  if (ts.isExpressionWithTypeArguments(target)) target = target.expression;
  return ts.isIdentifier(target) ? target.text : null;
}

function delegatedFunctionName(body: ts.Block): string | null {
  const only = body.statements.length === 1 ? body.statements[0] : undefined;
  if (!only || !ts.isReturnStatement(only) || !only.expression) return null;
  return callThisTarget(only.expression);
}

function isFunctionBoundary(n: ts.Node): boolean {
  return ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n);
}

/**
 * Skips nested closures: an error built in an inner callback says nothing about what the method
 * produces.
 */
function producesProvisioningError(node: ts.Node): boolean {
  let found = false;
  const visit = (n: ts.Node, isRoot: boolean): void => {
    if (found) return;
    if (!isRoot && isFunctionBoundary(n)) return;
    const expr = ts.isReturnStatement(n) || ts.isThrowStatement(n) ? n.expression : undefined;
    if (
      expr &&
      ts.isNewExpression(expr) &&
      ts.isIdentifier(expr.expression) &&
      expr.expression.text === 'ProvisioningError'
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, (c) => visit(c, false));
  };
  visit(node, true);
  return found;
}

export function collectMethods(
  cls: ts.ClassDeclaration,
  companions: ReadonlyMap<string, ts.FunctionDeclaration> = new Map()
): Map<string, ClassMethod> {
  const methods = new Map<string, ClassMethod>();
  const add = (
    name: string,
    body: ts.Node,
    returnType: ts.TypeNode | undefined,
    companion = false
  ): void => {
    const annotatedProvisioningError =
      returnType !== undefined &&
      ts.isTypeReferenceNode(returnType) &&
      ts.isIdentifier(returnType.typeName) &&
      returnType.typeName.text === 'ProvisioningError';
    const returnsNever = returnType?.kind === ts.SyntaxKind.NeverKeyword;
    const produces = producesProvisioningError(body);
    methods.set(name, {
      name,
      body,
      // A `never` return alone is not enough: it may throw a plain Error and wrap nothing.
      isProvisioningErrorFactory: annotatedProvisioningError || produces,
      returnsNever: returnsNever === true,
      ...(companion ? { companion } : {}),
    });
  };

  for (const member of cls.members) {
    if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name) && member.body) {
      const delegate = delegatedFunctionName(member.body);
      const fn = delegate !== null ? companions.get(delegate) : undefined;
      if (fn?.body) add(member.name.text, fn.body, fn.type, true);
      else add(member.name.text, member.body, member.type);
    } else if (ts.isPropertyDeclaration(member) && ts.isIdentifier(member.name)) {
      const init = member.initializer;
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
        add(member.name.text, init.body, init.type);
      }
    }
  }
  for (const [name, fn] of companions) {
    if (!methods.has(name) && fn.body) add(name, fn.body, fn.type, true);
  }
  return methods;
}

function isPromiseReject(n: ts.Node): boolean {
  return (
    ts.isCallExpression(n) &&
    ts.isPropertyAccessExpression(n.expression) &&
    n.expression.name.text === 'reject' &&
    ts.isIdentifier(n.expression.expression) &&
    n.expression.expression.text === 'Promise'
  );
}

/**
 * The statement form `this.handleError(error)` has no `throw`; missing it would make the catch
 * look like a swallow.
 */
function catchThrowsProvisioningError(
  clause: ts.CatchClause,
  methods: ReadonlyMap<string, ClassMethod>
): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isThrowStatement(node) && node.expression) {
      const expr = node.expression;
      if (
        ts.isNewExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        expr.expression.text === 'ProvisioningError'
      ) {
        found = true;
        return;
      }
      const callee = thisMethodCallName(expr, methods);
      if (callee !== null && methods.get(callee)?.isProvisioningErrorFactory) {
        found = true;
        return;
      }
    }
    if (ts.isExpressionStatement(node)) {
      const inner = ts.isAwaitExpression(node.expression)
        ? node.expression.expression
        : node.expression;
      const callee = thisMethodCallName(inner, methods);
      const target = callee !== null ? methods.get(callee) : undefined;
      if (target?.isProvisioningErrorFactory && target.returnsNever) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(clause.block);
  return found;
}

function collectGuardedClassesIn(node: ts.Node, allowReturn: boolean): Set<string> {
  const covered = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isIfStatement(n)) {
      const test = positiveTypedTest(n.expression);
      if (test && rethrowsIdentifier(n.thenStatement, test.subject, allowReturn)) {
        for (const c of test.guardClasses) covered.add(c);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return covered;
}

interface TypedTest {
  readonly subject: string;
  readonly guardClasses: ReadonlySet<string>;
}

function positiveTypedTest(n: ts.Node): TypedTest | null {
  if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.ExclamationToken) return null;
  if (ts.isParenthesizedExpression(n)) return positiveTypedTest(n.expression);
  if (
    ts.isBinaryExpression(n) &&
    n.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword &&
    ts.isIdentifier(n.right) &&
    GUARD_COVERAGE.has(n.right.text) &&
    ts.isIdentifier(n.left)
  ) {
    return { subject: n.left.text, guardClasses: GUARD_COVERAGE.get(n.right.text)! };
  }
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
    const l = positiveTypedTest(n.left);
    const r = positiveTypedTest(n.right);
    if (l && r && l.subject === r.subject) {
      return { subject: l.subject, guardClasses: new Set([...l.guardClasses, ...r.guardClasses]) };
    }
    return l ?? r;
  }
  return null;
}

/**
 * `allowReturn` is only valid for throw-form factories; in a statement-form helper a bare `return`
 * swallows.
 */
function rethrowsIdentifier(n: ts.Node, name: string, allowReturn = false): boolean {
  const isRaise = ts.isThrowStatement(n) || (allowReturn && ts.isReturnStatement(n));
  if (isRaise && n.expression && ts.isIdentifier(n.expression)) {
    return n.expression.text === name;
  }
  let hit = false;
  ts.forEachChild(n, (c) => {
    if (rethrowsIdentifier(c, name, allowReturn)) hit = true;
  });
  return hit;
}

function delegatedFactoryGuardedClasses(
  clause: ts.CatchClause,
  methods: ReadonlyMap<string, ClassMethod>
): Set<string> {
  const covered = new Set<string>();
  const decl = clause.variableDeclaration;
  const caughtName = decl && ts.isIdentifier(decl.name) ? decl.name.text : null;
  if (caughtName === null) return covered;

  const visit = (node: ts.Node): void => {
    const isThrowForm = ts.isThrowStatement(node);
    const expr = isThrowForm
      ? node.expression
      : ts.isExpressionStatement(node)
        ? ts.isAwaitExpression(node.expression)
          ? node.expression.expression
          : node.expression
        : undefined;
    const callee = expr ? thisMethodCallName(expr, methods) : null;
    const target = callee !== null ? methods.get(callee) : undefined;
    if (
      target &&
      expr &&
      ts.isCallExpression(expr) &&
      target.isProvisioningErrorFactory &&
      (isThrowForm || target.returnsNever) &&
      expr.arguments.some((a) => ts.isIdentifier(a) && a.text === caughtName)
    ) {
      for (const c of collectGuardedClassesIn(target.body, isThrowForm)) covered.add(c);
    }
    ts.forEachChild(node, visit);
  };
  visit(clause.block);
  return covered;
}

/**
 * Only a positive `instanceof` test re-throwing the caught binding counts; throwing a new error
 * there is the defect.
 */
function catchGuardedClasses(
  clause: ts.CatchClause,
  methods: ReadonlyMap<string, ClassMethod>
): Set<string> {
  const covered = delegatedFactoryGuardedClasses(clause, methods);
  const decl = clause.variableDeclaration;
  if (!decl || !ts.isIdentifier(decl.name)) return covered;
  const caughtName = decl.name.text;

  const visit = (n: ts.Node): void => {
    if (ts.isIfStatement(n)) {
      const test = positiveTypedTest(n.expression);
      if (test && test.subject === caughtName && rethrowsIdentifier(n.thenStatement, caughtName)) {
        for (const c of test.guardClasses) covered.add(c);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(clause.block);
  return covered;
}

/** Limitation: capture-then-rethrow reads as a swallow; only an outer wrap protects such sites. */
function catchSwallows(clause: ts.CatchClause, methods: ReadonlyMap<string, ClassMethod>): boolean {
  let raises = false;
  const visit = (n: ts.Node): void => {
    if (raises) return;
    if (ts.isThrowStatement(n) || isPromiseReject(n)) {
      raises = true;
      return;
    }
    if (ts.isExpressionStatement(n)) {
      const inner = ts.isAwaitExpression(n.expression) ? n.expression.expression : n.expression;
      const callee = thisMethodCallName(inner, methods);
      if (callee !== null && methods.get(callee)?.returnsNever) {
        raises = true;
        return;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(clause.block);
  return !raises;
}

function isSendCall(node: ts.Node): boolean {
  if (!ts.isCallExpression(node)) return false;
  if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'send') {
    return true;
  }
  return ts.isIdentifier(node.expression) && /^waitUntil[A-Z]/.test(node.expression.text);
}

function thisMethodCallName(
  node: ts.Node,
  methods?: ReadonlyMap<string, ClassMethod>
): string | null {
  if (!ts.isCallExpression(node)) return null;
  const callee = node.expression;
  if (!ts.isPropertyAccessExpression(callee)) return null;
  const target = callThisTarget(node);
  if (target !== null && methods?.get(target)?.companion === true) return target;
  if (callee.expression.kind !== ts.SyntaxKind.ThisKeyword) return null;
  return callee.name.text;
}

/**
 * Must follow `this.x()` calls: the typed throw often lives in a helper, lexically outside the
 * try.
 */
function collectRaisedControlFlowClasses(
  node: ts.Node,
  methods: ReadonlyMap<string, ClassMethod>,
  seen: Set<string> = new Set()
): Set<string> {
  const raised = new Set<string>();
  const visit = (n: ts.Node): void => {
    // Match the construction, not `throw`: these are also raised via `return Promise.reject(new
    // ...)`.
    if (
      ts.isNewExpression(n) &&
      ts.isIdentifier(n.expression) &&
      CONTROL_FLOW_THROW_CLASSES.has(n.expression.text)
    ) {
      raised.add(n.expression.text);
      return;
    }
    const callee = thisMethodCallName(n, methods);
    if (callee !== null && !seen.has(callee)) {
      seen.add(callee);
      const target = methods.get(callee);
      if (target) {
        for (const c of collectRaisedControlFlowClasses(target.body, methods, seen)) raised.add(c);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return raised;
}

export interface WalkResult {
  readonly unwrappedSendMethods: Set<string>;
  readonly unguardedWrapMethods: Set<string>;
  readonly sawAnySend: boolean;
  readonly unresolvedCallees: Set<string>;
}

export function analyzeClass(
  cls: ts.ClassDeclaration,
  companions: ReadonlyMap<string, ts.FunctionDeclaration> = new Map()
): WalkResult | null {
  const methods = collectMethods(cls, companions);
  const update = methods.get('update');
  if (!update) return null;

  const unwrappedSendMethods = new Set<string>();
  const unguardedWrapMethods = new Set<string>();
  const unresolvedCallees = new Set<string>();
  let sawAnySend = false;
  // Keyed on protection too, so a method's unprotected reachability is not missed.
  const visited = new Set<string>();

  const walkMethod = (method: ClassMethod, protectedHere: boolean): void => {
    const key = `${method.name}:${protectedHere}`;
    if (visited.has(key)) return;
    visited.add(key);

    const walk = (node: ts.Node, isProtected: boolean): void => {
      if (ts.isTryStatement(node)) {
        const clause = node.catchClause;
        const wraps = clause ? catchThrowsProvisioningError(clause, methods) : false;
        const swallows = clause ? catchSwallows(clause, methods) : false;
        if (wraps && clause) {
          const raised = collectRaisedControlFlowClasses(node.tryBlock, methods);
          if (raised.size > 0) {
            const covered = catchGuardedClasses(clause, methods);
            if ([...raised].some((c) => !covered.has(c))) {
              unguardedWrapMethods.add(method.name);
            }
          }
        }
        walk(node.tryBlock, isProtected || wraps || swallows);
        if (clause) walk(clause.block, isProtected);
        if (node.finallyBlock) walk(node.finallyBlock, isProtected);
        return;
      }

      if (isSendCall(node)) {
        sawAnySend = true;
        if (!isProtected) unwrappedSendMethods.add(method.name);
      }

      const callee = thisMethodCallName(node, methods);
      if (callee !== null) {
        const target = methods.get(callee);
        if (target) walkMethod(target, isProtected);
        else unresolvedCallees.add(callee);
      } else {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'call' &&
          node.arguments[0]?.kind === ts.SyntaxKind.ThisKeyword
        ) {
          unresolvedCallees.add(callThisTarget(node) ?? node.expression.expression.getText());
        }
      }

      ts.forEachChild(node, (child) => walk(child, isProtected));
    };

    walk(method.body, protectedHere);
  };

  walkMethod(update, false);
  return { unwrappedSendMethods, unguardedWrapMethods, sawAnySend, unresolvedCallees };
}

export function classifySource(
  source: string,
  fileName = 'provider.ts',
  allowList: ReadonlyMap<string, AllowListEntry> = UPDATE_WRAP_ALLOW_LIST,
  companionSources: readonly string[] = []
): ClassClassification[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  const out: ClassClassification[] = [];
  const companions = companionFunctions(companionSources);

  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name) {
      const result = analyzeClass(node, companions);
      if (result) {
        const className = node.name.text;
        const sortNames = (s: Set<string>): string[] =>
          [...s].sort((a, b) => a.localeCompare(b));
        const allUnwrapped = sortNames(result.unwrappedSendMethods);
        const allUnguarded = sortNames(result.unguardedWrapMethods);
        const unresolved = sortNames(result.unresolvedCallees);

        const isAllowed = (m: string): boolean => allowList.has(allowKey(className, m));
        const unwrapped = allUnwrapped.filter((m) => !isAllowed(m));
        const unguarded = allUnguarded.filter((m) => !isAllowed(m));
        const allowedHits = [...allUnwrapped, ...allUnguarded].filter(isAllowed);
        const rationale = allowedHits
          .map((m) => allowList.get(allowKey(className, m))?.rationale)
          .find((r) => r !== undefined);

        let bucket: Bucket;
        if (unwrapped.length > 0) bucket = 'gap';
        else if (unguarded.length > 0) bucket = 'unguarded-wrap';
        // `unresolved-callee` must precede `allow-listed`, or an allow-list entry hides an
        // untrustworthy verdict from `--check`.
        else if (unresolved.length > 0) bucket = 'unresolved-callee';
        else if (allowedHits.length > 0) bucket = 'allow-listed';
        else if (!result.sawAnySend) bucket = 'no-aws';
        else bucket = 'wrapped';

        out.push({
          file: fileName,
          className,
          bucket,
          unwrappedSendMethods: allUnwrapped,
          unguardedWrapMethods: allUnguarded,
          unresolvedCallees: unresolved,
          ...(rationale ? { rationale } : {}),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

export interface UpdateWrapCoverageReport {
  readonly summary: {
    readonly classifiedCount: number;
    readonly wrapped: number;
    readonly noAws: number;
    readonly gap: number;
    readonly unguardedWrap: number;
    readonly allowListed: number;
    readonly unresolvedCallee: number;
  };
  readonly classes: readonly ClassClassification[];
}

export function buildReport(classes: readonly ClassClassification[]): UpdateWrapCoverageReport {
  const sorted = [...classes].sort(
    (a, b) => a.file.localeCompare(b.file) || a.className.localeCompare(b.className)
  );
  return {
    summary: {
      classifiedCount: sorted.length,
      wrapped: sorted.filter((c) => c.bucket === 'wrapped').length,
      noAws: sorted.filter((c) => c.bucket === 'no-aws').length,
      gap: sorted.filter((c) => c.bucket === 'gap').length,
      unguardedWrap: sorted.filter((c) => c.bucket === 'unguarded-wrap').length,
      allowListed: sorted.filter((c) => c.bucket === 'allow-listed').length,
      unresolvedCallee: sorted.filter((c) => c.bucket === 'unresolved-callee').length,
    },
    classes: sorted,
  };
}

export function findGaps(report: UpdateWrapCoverageReport): readonly ClassClassification[] {
  return report.classes.filter(
    (c) => c.bucket === 'gap' || c.bucket === 'unguarded-wrap' || c.bucket === 'unresolved-callee'
  );
}

function renderMarkdown(report: UpdateWrapCoverageReport): string {
  const lines: string[] = [];
  lines.push('---');
  lines.push('title: "Update error-wrapping coverage matrix"');
  lines.push('unlisted: true');
  lines.push('---');
  lines.push('');
  lines.push('# SDK-provider `update()` error-wrapping coverage matrix');
  lines.push('');
  lines.push(
    '<!-- AUTO-GENERATED by scripts/gen-update-wrap-coverage.ts — DO NOT EDIT BY HAND. -->'
  );
  lines.push('<!-- Regenerate: `vp run gen:update-wrap-coverage`. -->');
  lines.push('');
  lines.push(
    'For every SDK provider class declaring `update()`, walks from `update()` ' +
      'through `this.x()` delegation edges and classifies whether every reachable ' +
      'AWS `send` is enclosed by a `ProvisioningError` wrap — and whether that wrap ' +
      're-throws cdkd-typed errors untouched (the deploy engine matches ' +
      '`ResourceUpdateNotSupportedError` BY CLASS to fall back to replacement).'
  );
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(`- Provider classes with \`update()\`: **${report.summary.classifiedCount}**`);
  lines.push(`- Wrapped: **${report.summary.wrapped}**`);
  lines.push(`- No AWS call in update(): **${report.summary.noAws}**`);
  lines.push(`- **Unwrapped-send gaps (blocks CI): ${report.summary.gap}**`);
  lines.push(`- **Unguarded wraps (blocks CI): ${report.summary.unguardedWrap}**`);
  lines.push(`- Allow-listed known gaps (does NOT block CI): **${report.summary.allowListed}**`);
  lines.push(
    `- **Unresolved callees (verdict not trustworthy, blocks CI): ${report.summary.unresolvedCallee}**`
  );
  lines.push('');

  const allowListed = report.classes.filter((c) => c.bucket === 'allow-listed');
  if (allowListed.length > 0) {
    lines.push('## Allow-listed known gaps');
    lines.push('');
    lines.push(
      'Real gaps, deliberately not failing CI while they are worked off. Fixing one ' +
        'means removing its `UPDATE_WRAP_ALLOW_LIST` entry in the same PR, after which ' +
        'the critic verifies the fix and blocks a re-regression.'
    );
    lines.push('');
    lines.push('| Provider class | File | Offending methods | Rationale |');
    lines.push('| --- | --- | --- | --- |');
    for (const c of allowListed) {
      const methods = [...c.unwrappedSendMethods, ...c.unguardedWrapMethods]
        .map((m) => `\`${m}\``)
        .join(', ');
      lines.push(
        `| \`${c.className}\` | \`${c.file}\` | ${methods} | ${escapeCell(c.rationale ?? '')} |`
      );
    }
    lines.push('');
  }

  const gaps = report.classes.filter((c) => c.bucket === 'gap');
  if (gaps.length > 0) {
    lines.push('## Unwrapped-send gaps — BLOCKS CI');
    lines.push('');
    lines.push(
      'Wrap the AWS call so an SDK failure surfaces as `ProvisioningError` ' +
        '(`resourceType` / `logicalId` / `physicalId` / `cause`), matching the same ' +
        "provider's `create()`. Remember the typed pass-through."
    );
    lines.push('');
    lines.push('| Provider class | File | Methods with an unwrapped `send` |');
    lines.push('| --- | --- | --- |');
    for (const c of gaps) {
      lines.push(
        `| \`${c.className}\` | \`${c.file}\` | ${c.unwrappedSendMethods
          .map((m) => `\`${m}\``)
          .join(', ')} |`
      );
    }
    lines.push('');
  }

  const unguarded = report.classes.filter((c) => c.bucket === 'unguarded-wrap');
  if (unguarded.length > 0) {
    lines.push('## Unguarded wraps — BLOCKS CI');
    lines.push('');
    lines.push(
      'The `catch` builds a `ProvisioningError` but can capture a cdkd-typed throw. ' +
        'Add `if (error instanceof CdkdError) throw error;` before the wrap.'
    );
    lines.push('');
    lines.push('| Provider class | File | Methods |');
    lines.push('| --- | --- | --- |');
    for (const c of unguarded) {
      lines.push(
        `| \`${c.className}\` | \`${c.file}\` | ${c.unguardedWrapMethods
          .map((m) => `\`${m}\``)
          .join(', ')} |`
      );
    }
    lines.push('');
  }

  if (gaps.length === 0 && unguarded.length === 0) {
    lines.push('## Gaps');
    lines.push('');
    lines.push(
      'None. Every provider `update()` either makes no AWS call or wraps every ' +
        'reachable `send` in a `ProvisioningError`, with typed errors passed through.'
    );
    lines.push('');
  }

  lines.push('## Full classification');
  lines.push('');
  lines.push('| Provider class | File | Bucket |');
  lines.push('| --- | --- | --- |');
  for (const c of report.classes) {
    lines.push(`| \`${c.className}\` | \`${c.file}\` | ${c.bucket} |`);
  }
  lines.push('');
  return lines.join('\n');
}

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

const isMainModule = (): boolean =>
  Boolean(process.argv[1]) && resolve(process.argv[1]!) === __filename;

export function loadReport(): UpdateWrapCoverageReport {
  const classes: ClassClassification[] = [];
  for (const file of readdirSync(PROVIDERS_DIR).sort()) {
    if (!file.endsWith('.ts') || file.endsWith('.d.ts')) continue;
    const src = readFileSync(join(PROVIDERS_DIR, file), 'utf8');
    const companions = companionFiles(join(PROVIDERS_DIR, file)).map((f) => readFileSync(f, 'utf8'));
    classes.push(...classifySource(src, file, UPDATE_WRAP_ALLOW_LIST, companions));
  }
  for (const abs of EXTRA_PROVIDER_FILES) {
    const companions = companionFiles(abs).map((f) => readFileSync(f, 'utf8'));
    classes.push(
      ...classifySource(
        readFileSync(abs, 'utf8'),
        abs.slice(repoRoot.length + 1),
        UPDATE_WRAP_ALLOW_LIST,
        companions
      )
    );
  }
  return buildReport(classes);
}

function main(): void {
  const checkMode = process.argv.includes('--check');
  const report = loadReport();

  if (checkMode) {
    const gaps = findGaps(report);
    if (gaps.length > 0) {
      process.stderr.write(
        'update-wrap-coverage: FAIL — provider update() error-wrapping gap(s) detected.\n' +
          'An AWS SDK failure from these paths would surface RAW, bypassing cdkd typed\n' +
          'error formatting / exit codes (the #1263 / #1267 class), or a wrap would\n' +
          'swallow a typed control-flow error the deploy engine matches by class.\n' +
          'Wrap the call like the same provider create(), keep the typed pass-through,\n' +
          'OR add an UPDATE_WRAP_ALLOW_LIST entry with a rationale in\n' +
          'scripts/gen-update-wrap-coverage.ts.\n' +
          'An unresolved callee means the walk could not see a body update() reaches\n' +
          '(an inherited method, or a `fn.call(this, ...)` delegate whose `this:` function\n' +
          'is not in the provider companion directory): make it resolvable instead.\n\n'
      );
      for (const c of gaps) {
        const detail =
          c.bucket === 'gap'
            ? `unwrapped send in ${c.unwrappedSendMethods.join(', ')}`
            : c.bucket === 'unguarded-wrap'
              ? `unguarded wrap in ${c.unguardedWrapMethods.join(', ')}`
              : `unresolved callee ${c.unresolvedCallees.join(', ')}`;
        process.stderr.write(`  ${c.className} (${c.file}): ${detail}\n`);
      }
      process.exit(1);
    }
    process.stderr.write(
      `update-wrap-coverage: OK — ${report.summary.classifiedCount} provider classes with ` +
        `update() classified, 0 blocking gaps (${report.summary.wrapped} wrapped, ` +
        `${report.summary.noAws} no-aws` +
        (report.summary.allowListed > 0
          ? `, ${report.summary.allowListed} allow-listed KNOWN gaps still open`
          : '') +
        ').\n'
    );
    return;
  }

  mkdirSync(dirname(OUT_JSON), { recursive: true });
  atomicWrite(OUT_JSON, JSON.stringify(report, null, 2) + '\n');
  atomicWrite(OUT_MD, renderMarkdown(report) + '\n');
  process.stderr.write(
    `update-wrap-coverage: wrote update-wrap-coverage.{json,md} — ` +
      `${report.summary.classifiedCount} classified, ${report.summary.wrapped} wrapped, ` +
      `${report.summary.noAws} no-aws, ${report.summary.gap} gap(s), ` +
      `${report.summary.unguardedWrap} unguarded wrap(s).\n`
  );
}

if (isMainModule()) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`update-wrap-coverage: failed — ${(err as Error).message}\n`);
    process.exit(1);
  }
}
