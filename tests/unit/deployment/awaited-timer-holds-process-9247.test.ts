/**
 * go-to-k/cdkd#9247 (recurrence of #3939): a wait a command awaits on an unref'd timer lets Node
 * drain its loop, so the command ends partway with exit 70 and the stack lock held.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript-v6';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import { isolatedChildEnv, writeSourceLoaderHooks } from '../source-loader-hooks.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SRC = join(REPO_ROOT, 'src');

/** Refs its timer again once a command awaits it; `promoted-backoff-exit.test.ts` runs that. */
const REFS_ON_AWAIT = ['provisioning/describe-type.ts'];

/**
 * Reviewed: the scan below sees only an unref inside the executor, so each file's unrefs anywhere
 * else are counted here once nothing awaits that timer alone (a heartbeat, a renderer, or an abort
 * timer or poll beside a pending call).
 */
const NOT_AWAITED = {
  'deployment/deploy-engine/deploy-flow/used-assets-check.ts': 1,
  'deployment/deploy-engine/execute/expiry-checkpoint.ts': 1,
  'deployment/noecho-mac-key-notice.ts': 2,
  'deployment/noecho-value-macs.ts': 1,
  'provisioning/cloud-control/create-slot.ts': 1,
  'provisioning/lambda-policy-turn.ts': 1,
  'state/deployment-events-store.ts': 1,
  'state/gc-marker.ts': 1,
  'state/lock-manager.ts': 1,
  'utils/live-renderer.ts': 2,
};

/** Lines calling `.unref` inside a `new Promise(...)` executor: whoever awaits it waits on that. */
function unrefsInsidePromise(fileName: string, text: string): number[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const lines: number[] = [];
  const visit = (node: ts.Node, inPromise: boolean): void => {
    if (inPromise && ts.isPropertyAccessExpression(node) && node.name.text === 'unref') {
      lines.push(source.getLineAndCharacterOfPosition(node.name.getStart(source)).line + 1);
    }
    const entersPromise =
      ts.isNewExpression(node) && node.expression.getText(source) === 'Promise';
    ts.forEachChild(node, (child) => visit(child, inPromise || entersPromise));
  };
  visit(source, false);
  return lines;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith('.ts'))
    .map((e) => join(e.parentPath, e.name));
}

describe('no awaited wait sits on an unref timer (#9247)', () => {
  it.each([
    ['chained', 'new Promise((r) => { setTimeout(r, 1).unref(); });'],
    ['optional call', 'new Promise((r) => { const t = setTimeout(r, 1); t.unref?.(); });'],
    ['cast', 'new Promise((r) => { (t as { unref?: () => void }).unref?.(); });'],
    ['nested function', 'new Promise((r) => { const p = () => { setTimeout(p, 1).unref(); }; });'],
  ])('the scan sees the %s spelling', (_name, text) => {
    expect(unrefsInsidePromise('x.ts', text)).toEqual([1]);
  });

  it('the scan ignores a timer no promise waits on', () => {
    expect(unrefsInsidePromise('x.ts', 'const t = setInterval(f, 1); t.unref();')).toEqual([]);
  });

  it('holds for all of src outside the local emulation servers', () => {
    const files = sourceFiles(SRC).filter((f) => !relative(SRC, f).startsWith('local/'));
    expect(files.length).toBeGreaterThan(500);
    const hits = files.flatMap((file) => {
      const rel = relative(SRC, file);
      const text = readFileSync(file, 'utf8');
      if (!text.includes('unref')) return [];
      return unrefsInsidePromise(file, text).map((line) => `${rel}:${line}`);
    });
    expect(hits.filter((h) => !REFS_ON_AWAIT.includes(h.split(':')[0]!))).toEqual([]);
    // The exempt file must still be one the scan would report.
    expect(hits.map((h) => h.split(':')[0])).toEqual(REFS_ON_AWAIT);
    const unrefs = Object.fromEntries(
      files.flatMap((file) => {
        const count = readFileSync(file, 'utf8').match(/\.unref\b/g)?.length;
        return count === undefined ? [] : [[relative(SRC, file), count]];
      })
    );
    expect(unrefs).toEqual({ 'provisioning/describe-type.ts': 1, ...NOT_AWAITED });
  }, CONTENDED_CASE_TIMEOUT_MS);
});

const scratchDirs: string[] = [];
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const src = (path: string): string => JSON.stringify(pathToFileURL(join(SRC, path)).href);

const WAITS: Record<string, string> = {
  'a throttled guard read': `
    const { withGuardReadRetry } = await import(${src('deployment/guard-read-retry.ts')});
    let sends = 0;
    await withGuardReadRetry(async () => {
      if (++sends === 1) {
        throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
      }
    }, 'AWS::Test::Type');`,
  'the wait for a just-deleted name': `
    const { DEFAULT_TIMING } = await import(${src('deployment/generated-name-guard/types.ts')});
    await DEFAULT_TIMING.sleep(50);`,
  'a read that never answers': `
    const { withReadDeadline } = await import(
      ${src('provisioning/cloud-control/companion-read-deadline.ts')});
    await withReadDeadline(() => new Promise(() => {}), 50).catch(() => undefined);`,
};

describe('a command awaiting only that wait stays alive until it ends (#9247)', () => {
  it.each(Object.keys(WAITS))('%s', (name) => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-9247-'));
    scratchDirs.push(dir);
    const hooks = writeSourceLoaderHooks(dir);
    const script = join(dir, 'child.ts');
    writeFileSync(
      script,
      `import { runCli } from ${src('cli/run-cli.ts')};
runCli(async () => {${WAITS[name]}
  console.log('finished');
});
`
    );
    const proc = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', '--import', pathToFileURL(hooks).href, script],
      { encoding: 'utf8', cwd: REPO_ROOT, timeout: CONTENDED_CASE_TIMEOUT_MS, env: isolatedChildEnv() }
    );
    expect(proc.stdout, proc.stderr).toContain('finished');
    expect(proc.status, proc.stderr).toBe(0);
  }, CONTENDED_CASE_TIMEOUT_MS + 5_000);
});
