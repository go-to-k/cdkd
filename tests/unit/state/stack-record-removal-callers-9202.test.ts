/**
 * go-to-k/cdkd#9202: a state record is deleted only through `removeStackRecord`, which drops the
 * stack's exports-index entries with it. The callers are read from the source, so a new one fails
 * here until it hands over an index and awaits it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { ROOT, SRC, parseOrThrow, scanSites, sitesIn, tsFiles, walkNodes, type Node } from '../_choke-point-sites.js';

const REMOVAL = 'src/state/stack-record-removal.ts';
const BACKEND = /^src\/state\/s3-state-backend(\/|\.ts$)/;

const read = (file: string): string => readFileSync(join(ROOT, file), 'utf8');

/** Files that delete a state record without `removeStackRecord`. */
function directDeletes(extra: Record<string, string> = {}): string[] {
  const abs = Object.fromEntries(Object.entries(extra).map(([rel, text]) => [join(ROOT, rel), text]));
  const { sites } = scanSites(new Map([['deleteState', 0], ['deleteLegacyState', 0]]), SRC, abs);
  return sites.filter((s) => s.file !== REMOVAL && !BACKEND.test(s.file)).map((s) => `${s.file}#${s.fn}`);
}

const callee = (node: Node): string | undefined => {
  const target = node['callee'] as Node | undefined;
  return target?.type === 'Identifier' ? (target['name'] as string) : undefined;
};

/** Each call of `name` in a source, as its argument nodes. */
function callsOf(name: string, file: string, text: string): Node[][] {
  const out: Node[][] = [];
  walkNodes(parseOrThrow(file, text), (node) => {
    if (node.type === 'CallExpression' && callee(node) === name) out.push(node['arguments'] as Node[]);
  });
  return out;
}

const sources = (): Array<[string, string]> => tsFiles(SRC).map((path) => [path, readFileSync(path, 'utf8')]);

describe('every path that deletes a state record drops its exports-index entries', () => {
  it('no source file deletes a record on its own', () => {
    expect(directDeletes()).toEqual([]);
  });

  it('a new caller that does is caught', () => {
    expect(
      directDeletes({ 'src/cli/commands/new.ts': 'export async function drop(b) { await b.deleteState("S", "r"); }' })
    ).toEqual(['src/cli/commands/new.ts#drop']);
  });

  it('every caller hands over an index and settles it', () => {
    const { sites } = scanSites(new Map([['removeStackRecord', 1]]), SRC);
    const callers = sites.filter((s) => s.file !== REMOVAL);
    expect(callers.length).toBeGreaterThanOrEqual(6);
    for (const site of callers) {
      expect(site.saved, site.key).toMatch(/exportIndex(Store)?$/);
      const body = read(site.file).slice(site.fnStart, site.fnEnd);
      // `deleteStateAndReceiver` hands the promise to its own caller, checked below.
      expect(/await indexSettled|indexSettled,\s*\]\);|return removal;/.test(body), site.key).toBe(true);
    }
    const handedOn = sitesIn(new Map([['deleteStateAndReceiver', 0]]), 'under-lock.ts', read('src/cli/commands/destroy-runner/under-lock.ts'));
    expect(handedOn.length).toBeGreaterThan(0);
    expect(read('src/cli/commands/destroy-runner/under-lock.ts').match(/indexSettled/g)?.length).toBe(3);
  });

  it('every destroy is given the index', () => {
    let calls = 0;
    for (const [path, text] of sources()) {
      if (!text.includes('runDestroyForStack(')) continue;
      for (const args of callsOf('runDestroyForStack', path, text)) {
        calls++;
        expect(text.slice(args[2]!.start, args[2]!.end), path).toContain('exportIndexStore');
      }
    }
    expect(calls).toBe(3);
  });

  it('only the backend deletes the state.json key itself', () => {
    const files = sources()
      .filter(([, text]) => /DeleteObjectCommand\(\{[^}]*Key: \S*get(Legacy)?StateKey\(/.test(text))
      .map(([path]) => path.slice(ROOT.length + 1));
    expect(files).toEqual(['src/state/s3-state-backend/state-record.ts']);
  });
});
