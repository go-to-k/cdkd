/**
 * go-to-k/cdkd#9242, #9651: every replay delete is sent by the delete gate (`delete-gate.ts`), the
 * only provider `.delete(` of the rollback executor, which reads the left-live registry at send
 * time; a gated send is marked unless its kind deletes an id no record names. Every revert update
 * carries `replayInUpdateRepoint(...).hooks` (#9386), unless an exemption below says why.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript-v6';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ROOT = join(repoRoot, 'src', 'deployment', 'rollback-executor');

const GATE = 'src/deployment/rollback-executor/delete-gate.ts';
const PLAN = 'src/cli/commands/rollback/preview-holds.ts';
/** The run's left-live registry as every site names it. */
const RUN_QUEUE = /^(?:[\w.]+\.)?(?:movedIdCleanups|queue)$/;
const GATED_SENDS = new Set(['sendGatedDelete', 'gatedDeleteSend']);
/** Kinds whose target no record names when it is sent, so no delete marker applies. */
const UNMARKED_KINDS: Record<string, string> = {
  'moved-off': 'the id moved off; an id a record names is refused before the send',
  'recreate-leftover': 'what a failed re-create made, which no record names',
  'kept-copy': 'sent only after a save that lists it and names the old copy in its record',
};
const KINDS = ['new-copy', 'readopt', 'kept-copy', 'created', 'moved-off', 'recreate-leftover', 'failed-create'];
const UPDATE_EXEMPT: Record<string, { count: number; reason: string }> = {
  'src/deployment/rollback-executor/recreate-marker.ts': {
    count: 1,
    reason: 'both bags hold the same create-only values and only additions or one tag differ: nothing replaces',
  },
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

interface GatedSend {
  kind: string | undefined;
  registry: string | undefined;
  marked: boolean;
}

interface Sites {
  providerDeletes: number;
  retriedDeletes: number;
  markCalls: number;
  gated: GatedSend[];
  repointQueues: string[];
  updates: number;
  hookedUpdates: number;
}

function propertyOf(obj: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === name) {
      return p.initializer;
    }
  }
  return undefined;
}

function gatedSendOf(call: ts.CallExpression, source: ts.SourceFile): GatedSend {
  const arg = call.arguments[0];
  if (arg === undefined || !ts.isObjectLiteralExpression(arg)) {
    return { kind: undefined, registry: undefined, marked: false };
  }
  const target = propertyOf(arg, 'target');
  const kindNode =
    target !== undefined && ts.isObjectLiteralExpression(target)
      ? propertyOf(target, 'kind')
      : undefined;
  const registry = propertyOf(arg, 'registry');
  return {
    kind: kindNode !== undefined && ts.isStringLiteral(kindNode) ? kindNode.text : undefined,
    registry: registry?.getText(source),
    marked: propertyOf(arg, 'marks') !== undefined,
  };
}

function calleeName(node: ts.CallExpression): string | undefined {
  return ts.isIdentifier(node.expression) ? node.expression.text : undefined;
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

/** An update's context literal spreads a repoint binding's hooks. */
function hooked(call: ts.CallExpression, repoints: ReadonlySet<string>): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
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
  const sites: Sites = {
    providerDeletes: 0,
    retriedDeletes: 0,
    markCalls: 0,
    gated: [],
    repointQueues: [],
    updates: 0,
    hookedUpdates: 0,
  };
  const repoints = repointBindings(source);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      // A provider's delete takes the logical and physical ids; a Map or Set's takes one key.
      if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === 'delete' &&
        (/provider$/i.test(callee.expression.getText(source)) || node.arguments.length >= 2)
      ) {
        sites.providerDeletes++;
      }
      if (
        ts.isElementAccessExpression(callee) &&
        ts.isStringLiteralLike(callee.argumentExpression) &&
        callee.argumentExpression.text === 'delete' &&
        node.arguments.length >= 2
      ) {
        sites.providerDeletes++;
      }
      const name = calleeName(node);
      if (name === 'deleteWithRollbackRetry') sites.retriedDeletes++;
      if (name === 'markedReplayDelete') sites.markCalls++;
      if (name !== undefined && GATED_SENDS.has(name)) sites.gated.push(gatedSendOf(node, source));
      if (name === 'replayInUpdateRepoint') {
        const arg = node.arguments[0];
        const visitArg = (n: ts.Node): void => {
          if (ts.isPropertyAssignment(n) && n.name.getText(source) === 'hooks') {
            sites.repointQueues.push(n.initializer.getText(source));
          }
          ts.forEachChild(n, visitArg);
        };
        if (arg !== undefined) visitArg(arg);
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

  const gated = all
    .filter((f) => f.path !== GATE)
    .flatMap((f) => f.sites.gated.map((g) => ({ ...g, path: f.path })));

  it('sees the sites it guards', () => {
    const sum = (pick: (s: Sites) => number): number => all.reduce((n, f) => n + pick(f.sites), 0);
    expect(gated.length).toBeGreaterThanOrEqual(7);
    for (const kind of KINDS) expect(gated.filter((g) => g.kind === kind).length).toBeGreaterThan(0);
    expect(sum((s) => s.updates)).toBeGreaterThanOrEqual(3);
    expect(sum((s) => s.hookedUpdates)).toBeGreaterThanOrEqual(2);
  });

  it('the gate holds the only provider delete, retried send and delete marker', () => {
    const outside = (pick: (s: Sites) => number): string[] =>
      all.filter((f) => f.path !== GATE && pick(f.sites) > 0).map((f) => f.path);
    expect(outside((s) => s.providerDeletes)).toEqual([]);
    expect(outside((s) => s.retriedDeletes)).toEqual([]);
    expect(outside((s) => s.markCalls)).toEqual([]);
    const gate = all.find((f) => f.path === GATE)!.sites;
    expect([gate.providerDeletes, gate.retriedDeletes, gate.markCalls]).toEqual([1, 1, 1]);
  });

  it('every gated send names its kind and passes the run registry', () => {
    expect(gated.filter((g) => g.kind === undefined || !KINDS.includes(g.kind))).toEqual([]);
    // The run's queue by name: never an empty, literal or freshly built registry.
    expect(gated.filter((g) => g.registry === undefined || !RUN_QUEUE.test(g.registry))).toEqual(
      []
    );
  });

  it('only the plan asks the gate over an empty registry', () => {
    const empty = [...files(ROOT), ...files(join(repoRoot, 'src'))]
      .filter((p, i, all) => all.indexOf(p) === i)
      .map((p) => relative(repoRoot, p))
      .filter((p) => p !== GATE && p !== PLAN)
      .filter((p) => readFileSync(join(repoRoot, p), 'utf8').includes('EMPTY_DELETE_REGISTRY'));
    expect(empty).toEqual([]);
  });

  it("the in-update replace hooks get the run's queue", () => {
    const hooks = all.flatMap((f) => f.sites.repointQueues.map((q) => ({ path: f.path, q })));
    expect(hooks.length).toBeGreaterThanOrEqual(2);
    expect(hooks.filter((h) => !RUN_QUEUE.test(h.q))).toEqual([]);
  });

  it('a gated send is marked unless its kind deletes what no record names', () => {
    expect(gated.filter((g) => g.marked === (g.kind! in UNMARKED_KINDS))).toEqual([]);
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
