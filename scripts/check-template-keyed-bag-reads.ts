// `typescript-v6` aliases typescript@6: TypeScript 7 no longer exports the stable compiler API
// from its root.
import ts from 'typescript-v6';
import { readFileSync } from 'node:fs';

/** Explicit list, never a glob: a file missing from it is not scanned. */
export const SCANNED_FILES: readonly string[] = [
  'src/deployment/intrinsic-function-resolver.ts',
  'src/deployment/intrinsic-resolver/support.ts',
  'src/deployment/intrinsic-resolver/ref-values.ts',
  'src/deployment/intrinsic-resolver/ref-values/type-refs.ts',
  'src/deployment/intrinsic-resolver/context.ts',
  'src/deployment/intrinsic-resolver/context/log-twins.ts',
  'src/deployment/intrinsic-resolver/context/refusals.ts',
  'src/deployment/intrinsic-resolver/context/caches.ts',
  'src/deployment/intrinsic-resolver/account-drain.ts',
  'src/deployment/intrinsic-resolver/getatt.ts',
  'src/deployment/intrinsic-resolver/getatt/physical-name-text.ts',
  'src/deployment/intrinsic-resolver/getatt/rebuild-masked.ts',
  'src/deployment/intrinsic-resolver/getatt/reresolve.ts',
  'src/deployment/intrinsic-resolver/getatt/flat-object-attributes.ts',
  'src/deployment/intrinsic-resolver/getatt/secrecy.ts',
  'src/deployment/intrinsic-resolver/getatt/secret-echo.ts',
  'src/deployment/intrinsic-resolver/getatt/unresolved-reads.ts',
  'src/deployment/intrinsic-resolver/getatt/writable-live.ts',
  'src/deployment/intrinsic-resolver/getatt/anomaly-detector-fallback.ts',
  'src/deployment/intrinsic-resolver/getatt-heal.ts',
  'src/deployment/intrinsic-resolver/getatt-stale-shape.ts',
  'src/deployment/intrinsic-resolver/getatt-refusals.ts',
  'src/deployment/intrinsic-resolver/getatt-construct-core.ts',
  'src/deployment/intrinsic-resolver/getatt-construct-app.ts',
  'src/deployment/intrinsic-resolver/getatt-construct-compute.ts',
  'src/deployment/intrinsic-resolver/cross-stack.ts',
  'src/deployment/intrinsic-resolver/cross-stack/reresolve.ts',
  'src/deployment/intrinsic-resolver/cross-stack/read-resolutions.ts',
  'src/deployment/intrinsic-resolver/cross-stack/import-value.ts',
  'src/deployment/intrinsic-resolver/cross-stack/producer-state.ts',
  'src/deployment/intrinsic-resolver/cross-stack/producer-credentials.ts',
  'src/deployment/intrinsic-resolver/cross-stack/derived-name.ts',
  'src/deployment/intrinsic-resolver/cfn-fallback.ts',
  'src/deployment/intrinsic-resolver/cfn-record-name.ts',
  'src/deployment/intrinsic-resolver/stack-output.ts',
  'src/deployment/intrinsic-resolver/stack-output/name-masks.ts',
  'src/deployment/intrinsic-resolver/stack-state.ts',
  'src/deployment/intrinsic-resolver/cdk-cross-account-ref.ts',
  'src/deployment/intrinsic-resolver/params-conditions.ts',
  'src/deployment/intrinsic-resolver/parameter-secrets.ts',
  'src/deployment/intrinsic-resolver/refs.ts',
  'src/deployment/intrinsic-resolver/recorded-reference-routes.ts',
  'src/deployment/intrinsic-resolver/clients.ts',
  'src/deployment/intrinsic-resolver/dynamic-refs.ts',
  'src/deployment/intrinsic-resolver/dynamic-refs/log-twin-pass.ts',
  'src/deployment/intrinsic-resolver/dynamic-ref-lookups.ts',
  'src/deployment/intrinsic-resolver/held-references.ts',
  'src/deployment/intrinsic-resolver/previewed-ssm.ts',
  'src/deployment/intrinsic-resolver/string-functions.ts',
  'src/deployment/intrinsic-resolver/sub.ts',
  'src/deployment/intrinsic-resolver/functions.ts',
  'src/deployment/intrinsic-resolver/functions/conditions.ts',
  'src/deployment/intrinsic-resolver/functions/find-in-map.ts',
  'src/deployment/intrinsic-resolver/functions/base64.ts',
  'src/deployment/intrinsic-resolver/functions/get-azs.ts',
  'src/deployment/intrinsic-resolver/functions/pseudo-parameter.ts',
  'src/deployment/intrinsic-resolver/functions/cidr.ts',
  'src/deployment/intrinsic-resolver/masking.ts',
  'src/deployment/intrinsic-resolver/masking-display.ts',
  'src/deployment/intrinsic-resolver/display-taint.ts',
  'src/deployment/intrinsic-resolver/computed-taint.ts',
  'src/deployment/intrinsic-resolver/stack-id-arn.ts',
  'src/deployment/intrinsic-resolver/pseudo-parameter-values.ts',
  'src/deployment/intrinsic-resolver/condition-section-refusals.ts',
  'src/deployment/intrinsic-resolver/hidden-reads.ts',
  'src/deployment/intrinsic-resolver/withheld-condition-text.ts',
  'src/analyzer/template-parser.ts',
];

export const ALLOW_MARKER = 'allow-template-keyed-bag-read';

/** Bags whose keys cdkd mints itself; each entry is a blind spot, so keep the list small. */
const INTERNAL_BAGS = [
  /^cached[A-Za-z0-9]*$/,
  /^this\.cfnClients$/,
  /^parts$/,
  /^replacements$/,
  /^resolvedList$/,
];

const POSITIONAL_KEY =
  /^(i|j|k|idx|index|cursor|cursor\+\+|\+\+cursor)$|^[\w$.]+\.length(\s*[+-]\s*\d+)?$|\.index$|^\d+$/;

export type Shape = 'in' | 'index-read' | 'index-write';

export interface BagAccessFinding {
  file: string;
  line: number;
  shape: Shape;
  bag: string;
  key: string;
  text: string;
}

export interface BagAccessReport {
  findings: BagAccessFinding[];
  examined: Record<Shape, number>;
}

const normalize = (node: ts.Node, src: ts.SourceFile): string => {
  let n = node;
  for (;;) {
    if (ts.isParenthesizedExpression(n)) n = n.expression;
    else if (ts.isAsExpression(n)) n = n.expression;
    else if (ts.isNonNullExpression(n)) n = n.expression;
    else break;
  }
  return n.getText(src).replace(/\s+/g, '');
};

/** All enclosing scopes: a bag declared in a method can be written from an inner arrow. */
const enclosingScopes = (node: ts.Node): ts.Node[] => {
  const out: ts.Node[] = [];
  let n: ts.Node | undefined = node.parent;
  while (n) {
    if (
      ts.isFunctionDeclaration(n) ||
      ts.isFunctionExpression(n) ||
      ts.isArrowFunction(n) ||
      ts.isMethodDeclaration(n) ||
      ts.isConstructorDeclaration(n)
    ) {
      out.push(n);
    }
    n = n.parent;
  }
  return out;
};

const enclosingFunction = (node: ts.Node): ts.Node => {
  let n: ts.Node | undefined = node.parent;
  while (n) {
    if (
      ts.isFunctionDeclaration(n) ||
      ts.isFunctionExpression(n) ||
      ts.isArrowFunction(n) ||
      ts.isMethodDeclaration(n) ||
      ts.isConstructorDeclaration(n) ||
      ts.isSourceFile(n)
    ) {
      return n;
    }
    n = n.parent;
  }
  return node.getSourceFile();
};

const hasGuardIn = (scope: ts.Node, src: ts.SourceFile, bag: string, key: string): boolean => {
  let found = false;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      normalize(n.expression.expression, src) === 'Object' &&
      n.expression.name.text === 'hasOwn' &&
      n.arguments.length === 2 &&
      normalize(n.arguments[0]!, src) === bag &&
      normalize(n.arguments[1]!, src) === key
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(scope);
  return found;
};

const isNullPrototypeBagIn = (scope: ts.Node, src: ts.SourceFile, bag: string): boolean => {
  let found = false;
  const isCreateNull = (init: ts.Expression | undefined): boolean => {
    if (init === undefined) return false;
    let e: ts.Node = init;
    while (ts.isAsExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression;
    return (
      ts.isCallExpression(e) &&
      ts.isPropertyAccessExpression(e.expression) &&
      normalize(e.expression.expression, src) === 'Object' &&
      e.expression.name.text === 'create' &&
      e.arguments.length === 1 &&
      e.arguments[0]!.kind === ts.SyntaxKind.NullKeyword
    );
  };
  // Every same-named declaration in scope must be null-prototype, or a sibling binding vouches for
  // another.
  let sawAny = false;
  let allCreateNull = true;
  const walk = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && normalize(n.name, src) === bag) {
      sawAny = true;
      if (!isCreateNull(n.initializer)) allCreateNull = false;
    }
    ts.forEachChild(n, walk);
  };
  walk(scope);
  found = sawAny && allCreateNull;
  return found;
};

const isDefinePropertyShadowElse = (write: ts.Node, src: ts.SourceFile): boolean => {
  let n: ts.Node | undefined = write.parent;
  while (n && !ts.isIfStatement(n)) {
    if (ts.isFunctionLike(n)) return false;
    n = n.parent;
  }
  if (!n || !ts.isIfStatement(n) || n.elseStatement === undefined) return false;
  // Must be the ELSE branch: the THEN branch runs exactly when the key is `__proto__`.
  const elseStart = n.elseStatement.getStart(src);
  const elseEnd = n.elseStatement.getEnd();
  const w = write.getStart(src);
  if (w < elseStart || w >= elseEnd) return false;
  const cond = normalize(n.expression, src);
  if (!cond.includes("==='__proto__'")) return false;
  // The then-branch must define the same bag and key the else-branch writes, or it shadows
  // nothing.
  const target = ts.isBinaryExpression(write) && ts.isElementAccessExpression(write.left)
    ? {
        bag: normalize(write.left.expression, src),
        key: normalize(write.left.argumentExpression, src),
      }
    : undefined;
  if (target === undefined) return false;
  let calls = false;
  const walk = (x: ts.Node): void => {
    if (
      ts.isCallExpression(x) &&
      ts.isPropertyAccessExpression(x.expression) &&
      x.expression.name.text === 'defineProperty' &&
      x.arguments.length >= 2 &&
      normalize(x.arguments[0]!, src) === target.bag &&
      normalize(x.arguments[1]!, src) === target.key
    ) {
      calls = true;
    }
    ts.forEachChild(x, walk);
  };
  walk(n.thenStatement);
  return calls;
};

/**
 * Accept the marker anywhere in the contiguous `//` block above: a long reason wraps onto more
 * lines.
 */
const hasAllowMarker = (lines: readonly string[], line: number): boolean => {
  const marked = (s: string): boolean => {
    const i = s.indexOf(ALLOW_MARKER);
    if (i === -1) return false;
    return /allow-template-keyed-bag-read:\s*\S/.test(s.slice(i));
  };
  if (marked(lines[line - 1] ?? '')) return true;
  for (let i = line - 2; i >= 0; i -= 1) {
    const text = (lines[i] ?? '').trim();
    if (!text.startsWith('//')) break;
    if (marked(text)) return true;
  }
  return false;
};

export function findBagAccesses(fileName: string, sourceText: string): BagAccessReport {
  const src = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ES2022, true);
  // A file that did not parse yields zero accesses, which looks the same as a clean file.
  const diagnostics = (src as unknown as { parseDiagnostics?: readonly unknown[] })
    .parseDiagnostics;
  if (diagnostics !== undefined && diagnostics.length > 0) {
    throw new Error(
      `check-template-keyed-bag-reads: ${fileName} did not parse cleanly ` +
        `(${diagnostics.length} diagnostic(s)). A file the checker cannot read is ` +
        `a file it cannot guard.`
    );
  }
  const lines = sourceText.split('\n');
  const findings: BagAccessFinding[] = [];
  const examined: Record<Shape, number> = { in: 0, 'index-read': 0, 'index-write': 0 };

  const walk = (node: ts.Node): void => {
    let shape: Shape | undefined;
    let bagNode: ts.Node | undefined;
    let keyNode: ts.Node | undefined;
    let whole: ts.Node = node;

    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.InKeyword &&
      !ts.isStringLiteralLike(node.left)
    ) {
      shape = 'in';
      bagNode = node.right;
      keyNode = node.left;
    } else if (ts.isElementAccessExpression(node)) {
      const arg = node.argumentExpression;
      const literalKey =
        ts.isStringLiteralLike(arg) || ts.isNumericLiteral(arg) || ts.isPrefixUnaryExpression(arg);
      if (!literalKey) {
        const p = node.parent;
        // Compound assignments (`+=`, `??=`) also go through the inherited setter, so they are
        // writes.
        const isWrite =
          ts.isBinaryExpression(p) &&
          p.left === node &&
          p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          p.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
        shape = isWrite ? 'index-write' : 'index-read';
        bagNode = node.expression;
        keyNode = arg;
        whole = isWrite ? p : node;
      }
    }

    if (shape !== undefined && bagNode !== undefined && keyNode !== undefined) {
      examined[shape] += 1;
      const bag = normalize(bagNode, src);
      const key = normalize(keyNode, src);
      const line = src.getLineAndCharacterOfPosition(node.getStart(src)).line + 1;
      const scope = enclosingFunction(node);

      const accepted =
        INTERNAL_BAGS.some((r) => r.test(bag)) ||
        POSITIONAL_KEY.test(key) ||
        // `hasOwn` clears reads only: a write runs when the key is absent, where `__proto__` hits
        // the setter.
        (shape !== 'index-write' && hasGuardIn(scope, src, bag, key)) ||
        enclosingScopes(node).some((s2) => isNullPrototypeBagIn(s2, src, bag)) ||
        (shape === 'index-write' && isDefinePropertyShadowElse(whole, src)) ||
        hasAllowMarker(lines, line);

      if (!accepted) {
        findings.push({
          file: fileName,
          line,
          shape,
          bag,
          key,
          text: whole.getText(src).replace(/\s+/g, ' ').slice(0, 100),
        });
      }
    }
    ts.forEachChild(node, walk);
  };

  walk(src);
  return { findings, examined };
}

export function scanRepo(read: (p: string) => string = (p) => readFileSync(p, 'utf8')): {
  findings: BagAccessFinding[];
  examined: Record<Shape, number>;
} {
  const findings: BagAccessFinding[] = [];
  const examined: Record<Shape, number> = { in: 0, 'index-read': 0, 'index-write': 0 };
  for (const file of SCANNED_FILES) {
    const report = findBagAccesses(file, read(file));
    findings.push(...report.findings);
    for (const shape of Object.keys(examined) as Shape[]) {
      examined[shape] += report.examined[shape];
    }
  }
  return { findings, examined };
}

/** Enforced by the binary because CI runs it; `in` is 0 because the real tree has no `in` test. */
export const EXAMINED_FLOORS: Record<Shape, number> = {
  in: 0,
  // Keep floors tight enough that a split module missing from SCANNED_FILES (~9 reads) fails.
  'index-read': 40,
  'index-write': 18,
};

const isMain = process.argv[1]?.endsWith('check-template-keyed-bag-reads.ts') === true;
if (isMain) {
  const { findings, examined } = scanRepo();
  const belowFloor = (Object.keys(EXAMINED_FLOORS) as Shape[]).filter(
    (shape) => examined[shape] < EXAMINED_FLOORS[shape]
  );
  if (belowFloor.length > 0) {
    process.stdout.write(
      `check-template-keyed-bag-reads: the walk examined fewer accesses than the ` +
        `floor for ${belowFloor.join(', ')} ` +
        `(${belowFloor.map((s) => `${s}: ${examined[s]} < ${EXAMINED_FLOORS[s]}`).join('; ')}).\n` +
        `That is a checker that stopped seeing its input, not a clean tree.\n`
    );
    process.exit(1);
  }
  process.stdout.write(
    `examined: ${examined.in} in-tests, ${examined['index-read']} index reads, ${examined['index-write']} index writes\n`
  );
  if (findings.length > 0) {
    process.stdout.write(
      `\n${findings.length} unguarded template-keyed bag access(es):\n\n` +
        findings
          .map((f) => `  ${f.file}:${f.line}  [${f.shape}]  ${f.text}`)
          .join('\n') +
        `\n\nGuard with Object.hasOwn(<bag>, <key>), or -- when the key is not ` +
        `template text -- annotate the line with\n  // ${ALLOW_MARKER}: <reason>\n`
    );
    process.exit(1);
  }
  process.stdout.write('no unguarded template-keyed bag accesses\n');
}
