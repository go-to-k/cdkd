/**
 * go-to-k/cdkd#9651: the left-live registry is seeded with every copy that may be live, so a
 * forgotten note over-holds; the one way it can delete under a reader is an entry removed while
 * its copy is live. Removal is fenced: nothing outside the gate's `retire` (and, for a failed
 * update's attempt, `settleRevertedAttempt` on its landed revert) takes an entry out,
 * `retire` runs only after a delete the gate sent succeeded or from `confirmGone`, and each
 * `confirmGone` call sits where AWS answered the copy gone or a provider's replacement deleted it.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript-v6';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const GATE = 'src/deployment/rollback-executor/delete-gate.ts';

/** Every `confirmGone` call outside the gate, by the evidence its branch reads. */
/**
 * Every `confirmGone` call outside the gate, with the exact guard (whitespace collapsed) it sits
 * under: the nearest enclosing `if` condition, or the early-exit `if` just before it.
 */
const CONFIRMED: Record<string, { count: number; guard: string; why: string }> = {
  'src/deployment/rollback-executor/replay-reverse-replacement.ts': {
    count: 1,
    guard: "if (survivor !== 'gone') throw survivorUnprovenRefusal(s, oldType, survivor);",
    why: 'the survivor read found the old copy gone',
  },
  'src/deployment/rollback-executor/replay-failed.ts': {
    count: 1,
    guard: "verdict === 'gone'",
    why: "the failed CREATE's own read found what it made gone",
  },
  'src/deployment/rollback-executor/in-update-repoint.ts': {
    count: 1,
    guard:
      "result?.wasReplaced === true && result.outcome !== 'partial' && result.oldRetained !== true && result.oldPhysicalIdLeftForCleanup !== true && result.physicalId !== current.physicalId",
    why: "the provider's in-update replacement finished, deleting the record's copy",
  },
};
/** A name the registry array is held under, a parameter alias included. */
const REGISTRY = /(^|\.)(leftLiveReaders|leftLive)$/;

const MUTATORS = new Set(['splice', 'pop', 'shift']);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return files(p);
    return name.endsWith('.ts') ? [p] : [];
  });
}

function enclosingFunction(node: ts.Node, source: ts.SourceFile): string {
  for (let p = node.parent; p !== undefined; p = p.parent) {
    if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name) return p.name.getText(source);
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) && p.initializer && ts.isArrowFunction(p.initializer)) {
      return p.name.text;
    }
  }
  return '<module>';
}

const flat = (text: string): string => text.replace(/\s+/g, ' ').replace(/\( /g, '(').trim();

/** The nearest guard `node` runs under: its enclosing `if` condition, or the `if` just before it. */
function guards(node: ts.Node, source: ts.SourceFile): string {
  let child: ts.Node = node;
  for (let p = node.parent; p !== undefined && !ts.isSourceFile(p); child = p, p = p.parent) {
    if (ts.isIfStatement(p) && child === p.thenStatement) return flat(p.expression.getText(source));
    if (ts.isBlock(p)) {
      const before = p.statements.slice(0, p.statements.indexOf(child as ts.Statement));
      const last = [...before].reverse().find((st) => ts.isIfStatement(st));
      if (last !== undefined) return flat(last.getText(source));
    }
    if (ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) break;
  }
  return '';
}

describe('the left-live registry loses an entry only to a confirmed delete (#9651)', () => {
  const sources = [...files(join(repoRoot, 'src', 'deployment')), ...files(join(repoRoot, 'src', 'cli'))].map(
    (p) => ({ path: relative(repoRoot, p), source: ts.createSourceFile(p, readFileSync(p, 'utf8'), ts.ScriptTarget.Latest, true) })
  );
  const removals: string[] = [];
  const retires: string[] = [];
  const confirms: Array<{ path: string; guard: string }> = [];
  const releases: Array<{ path: string; guard: string }> = [];
  const landedAs: string[] = [];
  let pushes = 0;
  for (const { path, source } of sources) {
    const visit = (n: ts.Node): void => {
      if (ts.isPropertyAccessExpression(n) && REGISTRY.test(n.expression.getText(source))) {
        const name = n.name.text;
        if (MUTATORS.has(name)) removals.push(`${path}#${enclosingFunction(n, source)}:${name}`);
      }
      // Any other name for the array would escape the name match above.
      if (
        ts.isVariableDeclaration(n) &&
        n.initializer !== undefined &&
        ts.isPropertyAccessExpression(n.initializer) &&
        n.initializer.name.text === 'leftLiveReaders' &&
        !(ts.isIdentifier(n.name) && REGISTRY.test(n.name.text))
      ) {
        removals.push(`${path}#${enclosingFunction(n, source)}:alias`);
      }
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const left = n.left.getText(source);
        if (REGISTRY.test(left)) removals.push(`${path}#${enclosingFunction(n, source)}:assign`);
        if (ts.isPropertyAccessExpression(n.left) && n.left.name.text === 'length' && REGISTRY.test(n.left.expression.getText(source))) {
          removals.push(`${path}#${enclosingFunction(n, source)}:length`);
        }
      }
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
        if (n.expression.text === 'noteLeftLive') pushes++;
        if (n.expression.text === 'retire') retires.push(`${path}#${enclosingFunction(n, source)}`);
        if (n.expression.text === 'confirmGone' && path !== GATE) confirms.push({ path, guard: guards(n, source) });
        if (n.expression.text === 'settleRevertedAttempt') {
          releases.push({ path, guard: flat(n.arguments[2]?.getText(source) ?? '') });
        }
      }
      if (ts.isVariableDeclaration(n) && n.name.getText(source) === 'revertLanded') {
        landedAs.push(flat(n.initializer?.getText(source) ?? ''));
      }
      ts.forEachChild(n, visit);
    };
    visit(source);
  }

  it('sees the registry it fences', () => {
    expect(pushes).toBeGreaterThanOrEqual(1);
    expect(retires.length).toBeGreaterThanOrEqual(2);
  });

  it("only the gate's retire, and a landed revert's release, take an entry out", () => {
    // `leftLiveReadersOf` creates a host's array the first time, when it holds nothing yet.
    expect(removals).toEqual([
      `${GATE}#retire:splice`,
      `${GATE}#settleRevertedAttempt:splice`,
      'src/deployment/rollback-executor/replay-moved-id-cleanup.ts#leftLiveReadersOf:assign',
    ]);
  });

  it("an attempt's reads leave only where its revert landed whole (#9667)", () => {
    expect(releases).toEqual([
      // The abandoned call returned failed and marked nothing: AWS took no attempt.
      { path: 'src/deployment/deploy-engine/rollback/unsettled-revert.ts', guard: 'true' },
      { path: 'src/deployment/rollback-executor/replay-failed.ts', guard: 'revertLanded' },
    ]);
    expect(landedAs).toEqual(["(landed || action === 'skip-failed-noop') && !pending.has(op)"]);
  });

  it('retire runs after a sent delete succeeded, or for confirmGone', () => {
    expect([...new Set(retires)].sort()).toEqual([`${GATE}#confirmGone`, `${GATE}#gatedDeleteSend`]);
  });

  it('each confirmGone sits on the branch its evidence opens', () => {
    const counts = Object.fromEntries(Object.keys(CONFIRMED).map((p) => [p, 0]));
    const unguarded: string[] = [];
    for (const { path, guard } of confirms) {
      const rule = CONFIRMED[path];
      if (rule === undefined) {
        unguarded.push(`${path}: not a reviewed site`);
        continue;
      }
      counts[path]!++;
      if (guard !== flat(rule.guard)) unguarded.push(`${path}: guard '${guard}'`);
    }
    expect(unguarded).toEqual([]);
    expect(counts).toEqual(Object.fromEntries(Object.entries(CONFIRMED).map(([p, r]) => [p, r.count])));
  });

  it('every registry identity match goes through namesCopy or mayNameCopy (the resource: type, id, scope)', () => {
    // Every file that touches the registry, found by name rather than listed.
    const touching = sources.filter(({ source }) =>
      /\b(leftLiveReaders|LeftLiveReader|holdingEntries|noteLeftLive)\b/.test(source.text)
    );
    const RECEIVER = /(^|\.)(leftLiveReaders|leftLive|holding)$|^holdingEntries\(/;
    const IDENTITY = /(^|\.)(physicalId|resourceType)$/;
    const literal = (e: ts.Expression): boolean =>
      ts.isStringLiteralLike(e) || ts.isTypeOfExpression(e) || e.kind === ts.SyntaxKind.UndefinedKeyword ||
      (ts.isIdentifier(e) && e.text === 'undefined');
    const rootOf = (e: ts.Expression): string => {
      let x: ts.Expression = e;
      while (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) || ts.isNonNullExpression(x)) x = x.expression;
      return ts.isIdentifier(x) ? x.text : '';
    };
    const names = (b: ts.BindingName): string[] =>
      ts.isIdentifier(b) ? [b.text] : b.elements.flatMap((el) => (ts.isOmittedExpression(el) ? [] : names(el.name)));
    const blind: string[] = [];
    let files = 0;
    let sites = 0;
    for (const { path, source } of touching) {
      files++;
      // Names bound to a registry entry: a callback's or loop's element over the registry or an
      // array taken from it, and what is taken from that element.
      // Keyed by the top-level function a name lives in: the same local name elsewhere is another value.
      const top = (n: ts.Node): ts.Node => {
        let t = n;
        for (let p = n.parent; p !== undefined && !ts.isSourceFile(p); p = p.parent) t = p;
        return t;
      };
      const scoped = (n: ts.Node, name: string): string => `${top(n).pos}:${name}`;
      const receivers = new Set<string>();
      const receiver = (e: ts.Expression): boolean => {
        const text = e.getText(source).replace(/\s+/g, '');
        if (RECEIVER.test(text) || receivers.has(scoped(e, text))) return true;
        return ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && receiver(e.expression.expression);
      };
      const bound = new Set<string>();
      const bind = (n: ts.Node): void => {
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined && receiver(n.initializer)) {
          receivers.add(scoped(n, n.name.text));
        }
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && receiver(n.expression.expression)) {
          const fn = n.arguments[0];
          if (fn !== undefined && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && fn.parameters[0]) {
            for (const name of names(fn.parameters[0].name)) bound.add(scoped(n, name));
            sites++;
          }
        }
        if (ts.isForOfStatement(n) && receiver(n.expression) && ts.isVariableDeclarationList(n.initializer)) {
          for (const d of n.initializer.declarations) for (const name of names(d.name)) bound.add(scoped(n, name));
          sites++;
        }
        // An element read by index (`leftLiveReaders[i]!`) is an entry too.
        const indexed = (e: ts.Expression): boolean =>
          ts.isNonNullExpression(e) ? indexed(e.expression) : ts.isElementAccessExpression(e) && receiver(e.expression);
        if (ts.isVariableDeclaration(n) && n.initializer !== undefined && indexed(n.initializer)) {
          for (const name of names(n.name)) bound.add(scoped(n, name));
          sites++;
        }
        if (ts.isVariableDeclaration(n) && n.initializer !== undefined && bound.has(scoped(n, rootOf(n.initializer)))) {
          for (const name of names(n.name)) bound.add(scoped(n, name));
        }
        ts.forEachChild(n, bind);
      };
      bind(source);
      bind(source);
      // A local function that hands back an id or a type: a comparison of its call is one of that.
      const getters = new Set<string>();
      const findGetters = (n: ts.Node): void => {
        const fn =
          ts.isVariableDeclaration(n) && n.initializer !== undefined && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))
            ? { name: n.name, body: n.initializer.body }
            : ts.isFunctionDeclaration(n) && n.name !== undefined && n.body !== undefined
              ? { name: n.name, body: n.body }
              : undefined;
        if (fn !== undefined && ts.isIdentifier(fn.name)) {
          const returned = ts.isBlock(fn.body)
            ? fn.body.statements.flatMap((st) => (ts.isReturnStatement(st) && st.expression ? [st.expression] : []))
            : [fn.body];
          if (returned.some((e) => IDENTITY.test(e.getText(source)))) getters.add(fn.name.text);
        }
        ts.forEachChild(n, findGetters);
      };
      findGetters(source);
      const viaGetter = (e: ts.Expression): boolean =>
        ts.isCallExpression(e) && ts.isIdentifier(e.expression) && getters.has(e.expression.text);
      const visit = (n: ts.Node): void => {
        if (
          ts.isBinaryExpression(n) &&
          (n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
            n.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken) &&
          !literal(n.left) &&
          !literal(n.right)
        ) {
          const sides = [n.left, n.right];
          const entry = sides.some(
            (e) => (bound.has(scoped(e, rootOf(e))) && IDENTITY.test(e.getText(source))) || viaGetter(e)
          );
          const recordForm = sides.some((e) => /\.(record|state)\??\.(physicalId|resourceType)$/.test(e.getText(source)));
          if ((entry || recordForm) && !['namesCopy', 'mayNameCopy'].includes(enclosingFunction(n, source))) {
            blind.push(`${path}#${enclosingFunction(n, source)}: ${n.getText(source)}`);
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(source);
    }
    expect(files).toBeGreaterThanOrEqual(6);
    // It sees the entries it fences: callbacks and loops over the registry bind names.
    expect(sites).toBeGreaterThanOrEqual(20);
    expect(blind).toEqual([]);
  });
});
