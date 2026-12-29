import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, it, expect, afterAll } from 'vite-plus/test';

import {
  activeStreamFence,
  createStreamFence,
  streamFenceDisabled,
  type FenceableStream,
} from '../stream-fence.js';

function fakeStream(returns = true): FenceableStream & {
  printed: string[];
  calls: unknown[][];
} {
  const printed: string[] = [];
  const calls: unknown[][] = [];
  return {
    printed,
    calls,
    write(chunk: string | Uint8Array, ...rest: unknown[]) {
      printed.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      calls.push([chunk, ...rest]);
      return returns;
    },
  };
}

describe('createStreamFence', () => {
  it('passes writes straight through before a test begins', () => {
    const fence = createStreamFence();
    const err = fakeStream();
    fence.attach(err, 'stderr');

    err.write('module top level\n');

    expect(err.printed).toEqual(['module top level\n']);
    expect(fence.capturing()).toBe(false);
    expect(fence.buffered()).toBeUndefined();
  });

  it('forwards every argument of a passed-through write and returns the stream own value', () => {
    const fence = createStreamFence();
    const err = fakeStream(false);
    fence.attach(err, 'stderr');

    const callback = (): void => {};
    const returned = err.write('body\n', 'utf8', callback);

    expect(returned).toBe(false);
    expect(err.calls).toEqual([['body\n', 'utf8', callback]]);
  });

  it('buffers writes made during a test instead of printing them', () => {
    const fence = createStreamFence();
    const err = fakeStream();
    fence.attach(err, 'stderr');

    fence.begin();
    err.write('Warning: a stderr notice\n');

    expect(err.printed).toEqual([]);
    expect(fence.capturing()).toBe(true);
    expect(fence.buffered()?.map((w) => w.text)).toEqual([
      'Warning: a stderr notice\n',
    ]);
  });

  it('replays the buffer to the stream each line was written to, in order', () => {
    const fence = createStreamFence();
    const out = fakeStream();
    const err = fakeStream();
    fence.attach(out, 'stdout');
    fence.attach(err, 'stderr');

    fence.begin();
    err.write('first\n');
    out.write('second\n');
    err.write('third\n');
    fence.replay();

    expect(err.printed).toEqual(['first\n', 'third\n']);
    expect(out.printed).toEqual(['second\n']);
  });

  it('heads the replay with the failing test name, on stderr', () => {
    const fence = createStreamFence();
    const out = fakeStream();
    const err = fakeStream();
    fence.attach(out, 'stdout');
    fence.attach(err, 'stderr');

    fence.begin();
    out.write('a stdout notice\n');
    fence.replay('destroy.test.ts > destroy > releases the lock');

    expect(err.printed).toEqual(['stderr | destroy.test.ts > destroy > releases the lock\n']);
    expect(out.printed).toEqual(['a stdout notice\n']);
  });

  it('emits no header when the replay is unlabelled', () => {
    const fence = createStreamFence();
    const err = fakeStream();
    fence.attach(err, 'stderr');

    fence.begin();
    err.write('body\n');
    fence.replay();

    expect(err.printed).toEqual(['body\n']);
  });

  it('falls back to an attached stream for the header when stderr is not one', () => {
    const fence = createStreamFence();
    const out = fakeStream();
    fence.attach(out, 'stdout');

    fence.begin();
    out.write('body\n');
    fence.replay('some > test');

    expect(out.printed).toEqual(['stderr | some > test\n', 'body\n']);
  });

  it('does not print the same line twice when replayed more than once', () => {
    const fence = createStreamFence();
    const err = fakeStream();
    fence.attach(err, 'stderr');

    fence.begin();
    err.write('once\n');
    fence.replay();
    fence.replay();

    expect(err.printed).toEqual(['once\n']);
  });

  it('invokes the completion callback of a swallowed write in both call shapes', () => {
    const fence = createStreamFence();
    const err = fakeStream();
    fence.attach(err, 'stderr');
    fence.begin();

    let twoArg = false;
    let threeArg = false;
    err.write('a\n', () => {
      twoArg = true;
    });
    err.write('b\n', 'utf8', () => {
      threeArg = true;
    });

    expect(twoArg).toBe(true);
    expect(threeArg).toBe(true);
    expect(err.printed).toEqual([]);
  });

  it('decodes a Uint8Array chunk so the replay is readable text', () => {
    const fence = createStreamFence();
    const err = fakeStream();
    fence.attach(err, 'stderr');

    fence.begin();
    err.write(new TextEncoder().encode('bytes\n'));
    fence.replay();

    expect(err.printed).toEqual(['bytes\n']);
  });

  it('replays a non-utf8 encoding faithfully, and renders it decoded', () => {
    const fence = createStreamFence();
    const err = fakeStream();
    fence.attach(err, 'stderr');

    fence.begin();
    err.write('6869', 'hex');

    expect(fence.buffered()?.map((w) => w.text)).toEqual(['hi']);

    fence.replay();
    expect(err.calls).toEqual([['6869', 'hex']]);
  });

  it('stops capturing at finish() but keeps the buffer for a later replay', () => {
    const fence = createStreamFence();
    const err = fakeStream();
    fence.attach(err, 'stderr');

    fence.begin();
    err.write('during the test\n');
    fence.finish();
    err.write('after the test\n');

    expect(fence.capturing()).toBe(false);
    expect(err.printed).toEqual(['after the test\n']);

    fence.replay();
    expect(err.printed).toEqual(['after the test\n', 'during the test\n']);
  });

  it('discards the previous test buffer at begin()', () => {
    const fence = createStreamFence();
    const err = fakeStream();
    fence.attach(err, 'stderr');

    fence.begin();
    err.write('from the passing test\n');
    fence.finish();
    fence.begin();
    fence.replay();

    expect(err.printed).toEqual([]);
  });
});

describe('streamFenceDisabled', () => {
  it('is off by default and on only for the exact opt-out value', () => {
    expect(streamFenceDisabled({})).toBe(false);
    expect(streamFenceDisabled({ CDKD_TEST_STREAM_PASSTHROUGH: '0' })).toBe(false);
    expect(streamFenceDisabled({ CDKD_TEST_STREAM_PASSTHROUGH: 'true' })).toBe(false);
    expect(streamFenceDisabled({ CDKD_TEST_STREAM_PASSTHROUGH: '1' })).toBe(true);
  });
});

describe('the fence installed over the real process streams', () => {
  const passthrough = streamFenceDisabled(process.env);

  it.skipIf(passthrough)('is active while this very test runs', () => {
    const fence = activeStreamFence();
    expect(fence).toBeDefined();
    expect(fence?.capturing()).toBe(true);

    const marker = 'stream-fence live check — this line must not reach the run output\n';
    process.stderr.write(marker);

    expect(fence?.buffered()?.some((w) => w.text === marker)).toBe(true);
  });

  it.skipIf(!passthrough)('is not installed under CDKD_TEST_STREAM_PASSTHROUGH=1', () => {
    expect(activeStreamFence()).toBeUndefined();
  });
});

// `afterAll` runs after the last test's `onTestFinished`, so capture must already be off here.
afterAll(() => {
  if (streamFenceDisabled(process.env)) return;
  expect(activeStreamFence()?.capturing()).toBe(false);
});

describe('the fence assumes tests within a file run serially', () => {
  const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

  // Keep `exactly: 0` for `src`: `atLeast: 0` asserts nothing. These roots must match
  // vite.config.ts `include`.
  const ROOTS = [
    { name: 'tests', atLeast: 800 },
    { name: 'src', exactly: 0 },
  ] as const;

  it('the roots scanned below are the ones vitest collects from', () => {
    const config = readFileSync(join(REPO_ROOT, 'vite.config.ts'), 'utf8');
    const include = /include: \[([^\]]*)\]/.exec(config)?.[1] ?? '';
    expect(include).toContain("'tests/**/*.test.ts'");
    expect(include).toContain("'src/**/*.test.ts'");
    expect(include.split(',').filter((p) => p.trim().length > 0)).toHaveLength(2);
  });

  /**
   * Line-based on purpose: a block-comment regex is fooled by the `/*` inside glob literals in
   * vite.config.ts.
   */
  const stripComments = (text: string): string =>
    text
      .split('\n')
      // `*` needs whitespace, `*`, `/` or end of line after it, so a shell `*)` case arm in a
      // template literal survives.
      .filter((line) => !/^\s*(?:\/\/|\/\*|\*(?=[\s*/]|$))/.test(line))
      .join('\n');

  const testFilesUnder = (root: string): string[] => {
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith('.test.ts')) found.push(full);
      }
    };
    walk(root);
    return found;
  };

  it('no suite opts into vitest concurrent mode', () => {
    const offenders: string[] = [];
    for (const spec of ROOTS) {
      const files = testFilesUnder(join(REPO_ROOT, spec.name));
      if ('exactly' in spec) {
        expect(
          files.length,
          `the scan of ${spec.name} found ${files.length} test files, not the ${spec.exactly} ` +
            'recorded here. If test files now live there, give this root a real floor instead ' +
            'of an equality -- an arm that reaches nothing reports clean forever.'
        ).toBe(spec.exactly);
      } else {
        expect(
          files.length,
          `the scan of ${spec.name} found ${files.length} test files, under the ${spec.atLeast} ` +
            'it should reach -- a checker that sees nothing reports clean forever'
        ).toBeGreaterThanOrEqual(spec.atLeast);
      }

      for (const file of files) {
        const text = stripComments(readFileSync(file, 'utf8'));
        if (/\.concurrent\s*[(.<]/.test(text) || /concurrent\s*:\s*true/.test(text)) {
          offenders.push(file);
        }
      }
    }

    expect(
      offenders,
      'these suites run concurrently, which the stream fence single buffer cannot ' +
        `serve correctly:\n  ${offenders.join('\n  ')}`
    ).toEqual([]);
    // Reads every test file in the tree: a loaded CI runner needs more than the 5 s default.
  }, 60_000);

  it('nothing turns concurrency on globally', () => {
    const config = stripComments(readFileSync(join(REPO_ROOT, 'vite.config.ts'), 'utf8'));
    for (const pattern of [/concurrent\s*:\s*true/, /sequence\.concurrent/]) {
      expect(
        pattern.test(config),
        'vite.config.ts enables vitest concurrency globally; the stream fence in ' +
          'tests/stream-fence.ts keeps one buffer per worker and cannot serve that'
      ).toBe(false);
    }

    const competing = readdirSync(REPO_ROOT).filter((entry) =>
      /^vitest\.(config|workspace)\./.test(entry)
    );
    expect(
      competing,
      `${competing.join(', ')} takes precedence over vite.config.ts, so the assertion above ` +
        'now reads a file vitest does not load. Move the check, or fold the config back in.'
    ).toEqual([]);
  });
});
