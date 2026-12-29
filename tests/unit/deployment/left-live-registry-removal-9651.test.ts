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
const CONFIRMED: Record<string, { count: number; evidence: RegExp; why: string }> = {
  'src/deployment/rollback-executor/replay-moved-id-cleanup.ts': {
    count: 1,
    evidence: /goneCause !== undefined/,
    why: "the moved-off id's delete answered gone",
  },
  'src/deployment/rollback-executor/replay-reverse-replacement/finish.ts': {
    count: 1,
    evidence: /goneCause !== undefined/,
    why: "the new copy's delete answered gone",
  },
  'src/deployment/rollback-executor/replay-reverse-replacement.ts': {
    count: 1,
    evidence: /survivor !== 'gone'/,
    why: "the survivor read found the old copy gone",
  },
  'src/deployment/rollback-executor/in-update-repoint.ts': {
    count: 1,
    evidence: /result\.outcome !== 'partial'/,
    why: "the provider's in-update replacement finished, deleting the record's copy",
  },
};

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

/**
 * The evidence `node` runs under within its function: each enclosing `if` condition, and the
 * statements before it in each enclosing block (an early `throw` or `return` guard).
 */
function guards(node: ts.Node, source: ts.SourceFile): string {
  const out: string[] = [];
  let child: ts.Node = node;
  for (let p = node.parent; p !== undefined && !ts.isSourceFile(p); child = p, p = p.parent) {
    if (ts.isIfStatement(p) && child === p.thenStatement) out.push(p.expression.getText(source));
    if (ts.isBlock(p)) {
      for (const st of p.statements) {
        if (st === child) break;
        if (ts.isIfStatement(st)) out.push(st.getText(source));
      }
    }
    if (ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) break;
  }
  return out.join(' && ');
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
      if (ts.isPropertyAccessExpression(n) && /leftLiveReaders$/.test(n.expression.getText(source))) {
        const name = n.name.text;
        if (MUTATORS.has(name)) removals.push(`${path}#${enclosingFunction(n, source)}:${name}`);
      }
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        /leftLiveReaders$/.test(n.left.getText(source))
      ) {
        removals.push(`${path}#${enclosingFunction(n, source)}:assign`);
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
    expect(removals).toEqual([`${GATE}#retire:splice`]);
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
      if (!rule.evidence.test(guard)) unguarded.push(`${path}: guard '${guard}'`);
    }
    expect(unguarded).toEqual([]);
    expect(counts).toEqual(Object.fromEntries(Object.entries(CONFIRMED).map(([p, r]) => [p, r.count])));
  });
});
