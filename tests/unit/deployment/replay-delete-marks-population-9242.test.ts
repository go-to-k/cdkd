/**
 * go-to-k/cdkd#9242: every replay delete is sent inside `markedReplayDelete`, and every revert
 * update carries `replayReplaceHooks`, unless an exemption below says why no record names what it
 * deletes when it is sent. A new replay arm that deletes or updates fails here until it is marked
 * or exempted.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript-v6';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ROOT = join(repoRoot, 'src', 'deployment', 'rollback-executor');

const DELETE_EXEMPT: Record<string, { count: number; reason: string }> = {
  'src/deployment/rollback-executor/replay-moved-id-cleanup.ts': {
    count: 1,
    reason: 'the id moved off; an id a record names is refused before the send',
  },
  'src/deployment/rollback-executor/replay-reverse-replacement/failures.ts': {
    count: 1,
    reason: 'what a failed re-create made, which no record names',
  },
};
const UPDATE_EXEMPT: Record<string, { count: number; reason: string }> = {
  'src/deployment/rollback-executor/replay-put-back.ts': {
    count: 1,
    reason: "puts an inline policy back on the record's own values: nothing replaces",
  },
};

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return files(p);
    return name.endsWith('.ts') ? [p] : [];
  });
}

interface Sites {
  providerDeletes: number;
  deletes: number;
  markedDeletes: number;
  updates: number;
  hookedUpdates: number;
}

function calleeName(node: ts.CallExpression): string | undefined {
  return ts.isIdentifier(node.expression) ? node.expression.text : undefined;
}

function insideCallTo(node: ts.Node, name: string): boolean {
  for (let p = node.parent; p !== undefined; p = p.parent) {
    if (ts.isCallExpression(p) && calleeName(p) === name) return true;
  }
  return false;
}

/** Names bound to `replayInUpdateRepoint(...)`, whose `.hooks` carry `replayReplaceHooks`. */
function repointBindings(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer !== undefined &&
      ts.isCallExpression(n.initializer) &&
      calleeName(n.initializer) === 'replayInUpdateRepoint'
    ) {
      names.add(n.name.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(source);
  return names;
}

/** An update's context literal spreads `replayReplaceHooks(...)`, or a repoint binding's hooks. */
function hooked(call: ts.CallExpression, repoints: ReadonlySet<string>): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && calleeName(n) === 'replayReplaceHooks') found = true;
    if (
      ts.isSpreadAssignment(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'hooks' &&
      ts.isIdentifier(n.expression.expression) &&
      repoints.has(n.expression.expression.text)
    ) {
      found = true;
    }
    ts.forEachChild(n, visit);
  };
  for (const arg of call.arguments) visit(arg);
  return found;
}

function sitesOf(path: string): Sites {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const sites: Sites = { providerDeletes: 0, deletes: 0, markedDeletes: 0, updates: 0, hookedUpdates: 0 };
  const repoints = repointBindings(source);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === 'delete' &&
        /provider$/i.test(callee.expression.getText(source))
      ) {
        sites.providerDeletes++;
      }
      const name = calleeName(node);
      if (name === 'deleteWithRollbackRetry') {
        sites.deletes++;
        if (insideCallTo(node, 'markedReplayDelete')) sites.markedDeletes++;
      }
      if (name === 'updateWithRollbackRetry') {
        sites.updates++;
        if (hooked(node, repoints)) sites.hookedUpdates++;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

describe('every replay delete and revert update is marked or exempted (#9242)', () => {
  const all = files(ROOT).map((p) => ({ path: relative(repoRoot, p), sites: sitesOf(p) }));

  it('sees the sites it guards', () => {
    const sum = (pick: (s: Sites) => number): number => all.reduce((n, f) => n + pick(f.sites), 0);
    expect(sum((s) => s.deletes)).toBeGreaterThanOrEqual(7);
    expect(sum((s) => s.markedDeletes)).toBeGreaterThanOrEqual(5);
    expect(sum((s) => s.updates)).toBeGreaterThanOrEqual(3);
    expect(sum((s) => s.hookedUpdates)).toBeGreaterThanOrEqual(2);
  });

  it('every provider delete is sent through the retried send the fence counts', () => {
    const sum = all.reduce((n, f) => n + f.sites.providerDeletes, 0);
    expect(sum).toBeGreaterThanOrEqual(7);
    const outside = all.filter((f) => f.sites.providerDeletes > f.sites.deletes).map((f) => f.path);
    expect(outside).toEqual([]);
  });

  it('an unmarked delete is one an exemption counts', () => {
    const unmarked = Object.fromEntries(
      all
        .filter((f) => f.sites.deletes > f.sites.markedDeletes)
        .map((f) => [f.path, f.sites.deletes - f.sites.markedDeletes])
    );
    expect(unmarked).toEqual(
      Object.fromEntries(Object.entries(DELETE_EXEMPT).map(([p, e]) => [p, e.count]))
    );
  });

  it('an update without the replace hooks is one an exemption counts', () => {
    const unhooked = Object.fromEntries(
      all
        .filter((f) => f.sites.updates > f.sites.hookedUpdates)
        .map((f) => [f.path, f.sites.updates - f.sites.hookedUpdates])
    );
    expect(unhooked).toEqual(
      Object.fromEntries(Object.entries(UPDATE_EXEMPT).map(([p, e]) => [p, e.count]))
    );
  });
});
