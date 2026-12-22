import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

const DRIFT_SOURCE = 'src/cli/commands/drift/secret-resolution.ts';
const REPLAY_SOURCE = 'src/deployment/rollback-executor/replay-secrets.ts';

/** No left-hand side may be a substring of another, or the rewrites become order-dependent. */
const ALIASES: ReadonlyArray<readonly [string, string]> = [
  ['execCtx.importedProducerRegions', 'producerRegions'],
  ['execCtx.region', 'consumerRegion'],
  ['resolverContext', 'ctx'],
];

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      return !trimmed.startsWith('//') && !trimmed.startsWith('*');
    })
    .join('\n');
}

function functionBody(source: string, name: string): string {
  const start = source.indexOf(`async function ${name}(`);
  expect(start, `${name} not found — did it move or get renamed?`).toBeGreaterThan(-1);
  const bodyStart = source.indexOf('): Promise<string> {', start);
  expect(bodyStart, `${name} no longer returns Promise<string>`).toBeGreaterThan(-1);
  const end = source.indexOf('\n}\n', bodyStart);
  expect(end, `${name} has no closing brace in column 0`).toBeGreaterThan(-1);
  return source.slice(bodyStart + '): Promise<string> {'.length, end);
}

function elideThrows(body: string): { text: string; count: number } {
  let count = 0;
  const text = body.replace(/throw [\s\S]*?\n\s*\);/g, () => {
    count++;
    return 'throw THROW;';
  });
  return { text, count };
}

function normalize(text: string): string {
  return text.replace(/\s+/g, '').replace(/,(?=[)\]}])/g, '');
}

function mirroredBody(relative: string, fn: string): { normalized: string; throws: number } {
  const body = functionBody(stripComments(readFileSync(`${REPO_ROOT}${relative}`, 'utf8')), fn);
  const { text, count } = elideThrows(body);
  return { normalized: normalize(text), throws: count };
}

describe('the drift leaf walk mirrors the rollback replay leaf walk (issue #2108)', () => {
  it('is the same program once the declared aliases and the throw texts are normalized', () => {
    const drift = mirroredBody(DRIFT_SOURCE, 'resolveDriftLeafByRegion');
    const replay = mirroredBody(REPLAY_SOURCE, 'resolveLeafByRegion');

    let aliased = replay.normalized;
    for (const [from, to] of ALIASES) {
      aliased = aliased.split(normalize(from)).join(normalize(to));
    }

    expect(aliased).toBe(drift.normalized);
  });

  it('elides exactly the two refusals on each side, and nothing more', () => {
    const drift = mirroredBody(DRIFT_SOURCE, 'resolveDriftLeafByRegion');
    const replay = mirroredBody(REPLAY_SOURCE, 'resolveLeafByRegion');

    expect(drift.throws).toBe(2);
    expect(replay.throws).toBe(2);

    for (const { normalized } of [drift, replay]) {
      expect(normalized).toContain("verdict.kind==='ambiguous'");
      expect(normalized).toContain('resolveDynamicReferences(resolvers.primary,leaf,');
      expect(normalized).toContain('leaf.indexOf(token,cursor)');
      expect(normalized).toContain('out+=leaf.slice(cursor,at)');
      expect(normalized).toContain('cursor=at+token.length');
      expect(normalized).toContain('returnout+leaf.slice(cursor)');
      expect(normalized.length).toBeGreaterThan(400);
    }
  });
});
