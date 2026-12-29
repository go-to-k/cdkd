/**
 * go-to-k/cdkd#9651: the left-live registry is seeded with every copy that may be live, so a
 * forgotten note over-holds; the one way it can delete under a reader is an entry removed while
 * its copy is live. Removal is fenced: nothing outside the gate's `retire` takes an entry out,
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
  'src/deployment/rollback-executor/replay-moved-id-cleanup.ts': {
    count: 1,
    guard: 'goneCause !== undefined',
    why: "the moved-off id's delete answered gone",
  },
  'src/deployment/rollback-executor/replay-reverse-replacement/finish.ts': {
    count: 1,
    guard: 'goneCause !== undefined',
    why: "the new copy's delete answered gone",
  },
  'src/deployment/rollback-executor/replay-reverse-replacement.ts': {
    count: 1,
    guard: "if (survivor !== 'gone') throw survivorUnprovenRefusal(s, oldType, survivor);",
    why: 'the survivor read found the old copy gone',
  },
  'src/deployment/rollback-executor/replay-failed.ts': {
    count: 1,
    guard: 'oldCopyGoneCause(error, op.resourceType) !== undefined',
    why: "the failed CREATE's delete answered gone",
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
      }
      ts.forEachChild(n, visit);
    };
    visit(source);
  }

  it('sees the registry it fences', () => {
    expect(pushes).toBeGreaterThanOrEqual(1);
    expect(retires.length).toBeGreaterThanOrEqual(2);
  });

  it("only the gate's retire takes an entry out", () => {
    // `leftLiveReadersOf` creates a host's array the first time, when it holds nothing yet.
    expect(removals).toEqual([
      `${GATE}#retire:splice`,
      'src/deployment/rollback-executor/replay-moved-id-cleanup.ts#leftLiveReadersOf:assign',
    ]);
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

  it("every registry identity match goes through sameCopyIdentity (id and type)", () => {
    const files = [
      'src/deployment/rollback-executor/delete-gate.ts',
      'src/deployment/rollback-executor/left-live-seed.ts',
      'src/deployment/rollback-executor/left-live-new-copies.ts',
      'src/deployment/rollback-executor/replay-moved-id-cleanup.ts',
    ];
    const blind: string[] = [];
    let seen = 0;
    for (const { path, source } of sources.filter((f) => files.includes(f.path))) {
      const visit = (n: ts.Node): void => {
        if (
          ts.isBinaryExpression(n) &&
          (n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
            n.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)
        ) {
          const sides = [n.left.getText(source), n.right.getText(source)];
          if (sides.some((t) => /\.record\??\.physicalId$|\.state\.physicalId$/.test(t))) {
            seen++;
            if (enclosingFunction(n, source) !== 'sameCopyIdentity') {
              blind.push(`${path}#${enclosingFunction(n, source)}: ${n.getText(source)}`);
            }
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(source);
    }
    expect(seen).toBeGreaterThanOrEqual(1);
    expect(blind).toEqual([]);
  });
});
