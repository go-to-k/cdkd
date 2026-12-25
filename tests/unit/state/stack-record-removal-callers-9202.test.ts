/**
 * go-to-k/cdkd#9202: a state record is deleted only through `removeStackRecord`, which drops the
 * stack's exports-index entries with it. The callers are read from the source, so a new one fails
 * here until it awaits the index; the parameter type refuses a missing one.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vite-plus/test';
import { removeStackRecord, type StackExportsRemover } from '../../../src/state/stack-record-removal.js';
import type { DestroyRunnerContext } from '../../../src/cli/commands/destroy-runner/types.js';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import { ROOT, SRC, isNode, parseOrThrow, scanSites, tsFiles, walkNodes, type Node } from '../_choke-point-sites.js';

const REMOVAL = 'src/state/stack-record-removal.ts';
const BACKEND = /^src\/state\/s3-state-backend(\/|\.ts$)/;
const read = (file: string): string => readFileSync(join(ROOT, file), 'utf8');
const abs = (extra: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(extra).map(([rel, text]) => [join(ROOT, rel), text]));

/** Files that delete a state record without `removeStackRecord`. */
function directDeletes(extra: Record<string, string> = {}): string[] {
  const { sites } = scanSites(new Map([['deleteState', 0], ['deleteLegacyState', 0]]), SRC, abs(extra));
  return sites.filter((s) => s.file !== REMOVAL && !BACKEND.test(s.file)).map((s) => `${s.file}#${s.fn}`);
}

/** Functions that both name a state record's key and delete S3 objects. */
function rawRecordDeletes(extra: Record<string, string> = {}): string[] {
  const files = abs(extra);
  const { sites } = scanSites(
    new Map([['DeleteObjectCommand', 0], ['DeleteObjectsCommand', 0], ['deleteRawObjects', 0]]),
    SRC,
    files
  );
  const named = sites.filter((s) =>
    /\bget(Legacy)?StateKey\(|[/'"`]state\.json['"`]/.test(
      (files[join(ROOT, s.file)] ?? read(s.file)).slice(s.fnStart, s.fnEnd)
    )
  );
  return [...new Set(named.map((s) => `${s.file}#${s.fn}`))].sort();
}

const isCallOf = (node: Node, name: string): boolean =>
  node.type === 'CallExpression' && isNode(node['callee']) && node['callee']['name'] === name;

function callsOf(name: string, file: string, text: string): Node[] {
  const out: Node[] = [];
  walkNodes(parseOrThrow(file, text), (node) => {
    if (isCallOf(node, name)) out.push(node);
  });
  return out;
}

/** For each call of `name`, whether the block it stands in awaits its `indexSettled`. */
function settled(name: string, file: string, text: string): boolean[] {
  const root = parseOrThrow(file, text);
  const blocks: Node[] = [];
  walkNodes(root, (node) => {
    if (node.type === 'BlockStatement') blocks.push(node);
  });
  return callsOf(name, file, text).map((call) => {
    const around = blocks.filter((b) => b.start <= call.start && call.end <= b.end);
    const block = around.reduce((a, b) => (b.end - b.start < a.end - a.start ? b : a));
    let awaited = false;
    walkNodes(block, (node) => {
      if (node.type !== 'AwaitExpression' || node.start < call.end) return;
      const target = node['argument'] as Node;
      const all = target.type === 'CallExpression' ? ((target['arguments'] as Node[])[0]?.['elements'] as Node[]) : [];
      if ([target, ...(all ?? [])].some((n) => n?.type === 'Identifier' && n['name'] === 'indexSettled')) awaited = true;
    });
    return awaited;
  });
}

const sources = (): Array<[string, string]> => tsFiles(SRC).map((path) => [path, readFileSync(path, 'utf8')]);

describe('every path that deletes a state record drops its exports-index entries', { timeout: CONTENDED_CASE_TIMEOUT_MS }, () => {
  it('no source file deletes a record on its own', () => {
    expect(directDeletes()).toEqual([]);
    expect(rawRecordDeletes()).toEqual([
      'src/state/s3-state-backend/state-record.ts#deleteLegacyState',
      'src/state/s3-state-backend/state-record.ts#deleteState',
      'src/state/s3-state-backend/state-record.ts#saveState',
    ]);
  });

  it('a new caller that does is caught, however it spells the key', () => {
    const rel = 'src/cli/commands/new.ts';
    const fn = (body: string): Record<string, string> => ({ [rel]: `export async function drop(b, s3) { ${body} }` });
    expect(directDeletes(fn('await b.deleteState("S", "r");'))).toEqual([`${rel}#drop`]);
    for (const body of [
      'await b.deleteRawObjects([b.getStateKey("S", "r")]);',
      'const Key = b.getLegacyStateKey("S"); await s3.send(new DeleteObjectCommand({ Bucket, Key }));',
      'const Key = `${p}/S/r/state.json`; await s3.send(new DeleteObjectCommand({ Bucket, Key }));',
    ]) {
      expect(rawRecordDeletes(fn(body)), body).toContain(`${rel}#drop`);
    }
  });

  it('no caller can leave the index out', () => {
    expectTypeOf<Parameters<typeof removeStackRecord>[1]>().toEqualTypeOf<StackExportsRemover>();
    expectTypeOf<undefined>().not.toExtend<DestroyRunnerContext['exportIndexStore']>();
  });

  it('every call awaits the index', () => {
    let calls = 0;
    for (const [path, text] of sources()) {
      const file = path.slice(ROOT.length + 1);
      if (file === REMOVAL || !text.includes('removeStackRecord(')) continue;
      const each = settled('removeStackRecord', path, text);
      calls += each.length;
      // It returns the promise to its own caller, checked below.
      if (file === 'src/cli/commands/destroy-runner/state-and-receiver.ts') {
        expect(each).toEqual([false]);
        expect(text).toContain('return removal;');
        continue;
      }
      expect(each, file).toEqual(each.map(() => true));
    }
    expect(calls).toBe(7);
    const runner = 'src/cli/commands/destroy-runner/under-lock.ts';
    expect(settled('deleteStateAndReceiver', runner, read(runner))).toEqual([true]);
  });

  it('only a destroy that has read the record may say it exports nothing', () => {
    const says: Record<string, string[]> = {};
    for (const [path, text] of sources()) {
      for (const call of callsOf('removeStackRecord', path, text)) {
        const stack = (call['arguments'] as Node[])[2]!;
        const value = (stack['properties'] as Node[]).find((p) => (p['key'] as Node)['name'] === 'mayPublish')!['value'] as Node;
        (says[path.slice(ROOT.length + 1)] ??= []).push(text.slice(value.start, value.end));
      }
    }
    expect(says).toEqual({
      'src/cli/commands/destroy-runner/preflight.ts': ['true'],
      'src/cli/commands/destroy-runner/state-and-receiver.ts': ['mayPublishImportedExports(state)'],
      'src/cli/commands/export/per-stack-plan.ts': ['true'],
      'src/cli/commands/rollback/ledger-hold.ts': ['true'],
      'src/cli/commands/state/orphan.ts': ['true', 'true'],
      'src/deployment/retained-nested-child.ts': ['true'],
    });
  });
});
