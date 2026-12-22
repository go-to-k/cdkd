import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { spawn } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LogLevel } from '../../../src/types/config.js';
import { spawnStreaming, type SpawnResult } from '../../../src/utils/docker-cmd.js';
import {
  getLogger,
  releaseStdoutForPayload,
  reserveStdoutForPayload,
} from '../../../src/utils/logger.js';

/**
 * Use real child processes: a mocked `spawn` cannot show which of our fds receives bytes from an
 * OS pipe.
 */

const OUT_TOKEN = 'lane2410-child-stdout-token';
const ERR_TOKEN = 'lane2410-child-stderr-token';

/** stdout and stderr arrive on separate pipes, so their relative order is not guaranteed. */
const BOTH_TOKENS_EITHER_ORDER = [
  `${OUT_TOKEN}${ERR_TOKEN}`,
  `${ERR_TOKEN}${OUT_TOKEN}`,
];

const BOTH_STREAMS_ARGV = ['-c', `printf %s '${OUT_TOKEN}'; printf %s '${ERR_TOKEN}' 1>&2`];

interface Captured {
  ourStdout: string;
  ourStderr: string;
  result: SpawnResult;
}

async function capture(body: () => Promise<SpawnResult>): Promise<Captured> {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    out.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    err.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stderr.write;

  try {
    const result = await body();
    return { ourStdout: out.join(''), ourStderr: err.join(''), result };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

describe("spawnStreaming routes a child's live stdout by the reservation (issue #2410)", () => {
  const itPosix = process.platform === 'win32' ? it.skip : it;
  let levelBefore: LogLevel;

  beforeEach(() => {
    levelBefore = getLogger().getLevel();
    releaseStdoutForPayload();
  });

  afterEach(() => {
    releaseStdoutForPayload();
    getLogger().setLevel(levelBefore);
  });

  itPosix('mirrors the child stdout to OUR stdout when nothing is reserved', async () => {
    const { ourStdout, ourStderr, result } = await capture(() =>
      spawnStreaming('/bin/sh', BOTH_STREAMS_ARGV, { streamLive: true })
    );

    expect(ourStdout).toBe(OUT_TOKEN);
    expect(ourStderr).toBe(ERR_TOKEN);
    expect(result).toEqual({ stdout: OUT_TOKEN, stderr: ERR_TOKEN });
  });

  itPosix('mirrors the child stdout to OUR STDERR while a command holds the reservation', async () => {
    reserveStdoutForPayload();

    const { ourStdout, ourStderr, result } = await capture(() =>
      spawnStreaming('/bin/sh', BOTH_STREAMS_ARGV, { streamLive: true })
    );

    expect(ourStdout).toBe('');
    expect(BOTH_TOKENS_EITHER_ORDER).toContain(ourStderr);

    expect(result).toEqual({ stdout: OUT_TOKEN, stderr: ERR_TOKEN });
  });

  itPosix('routes by the reservation on the DEFAULT streamLive, which is `--verbose`', async () => {
    getLogger().setLevel('debug');
    reserveStdoutForPayload();

    const { ourStdout, ourStderr, result } = await capture(() =>
      spawnStreaming('/bin/sh', BOTH_STREAMS_ARGV)
    );

    expect(ourStdout).toBe('');
    expect(BOTH_TOKENS_EITHER_ORDER).toContain(ourStderr);
    expect(result).toEqual({ stdout: OUT_TOKEN, stderr: ERR_TOKEN });
  });

  itPosix('mirrors to OUR stdout on the default streamLive when nothing is reserved', async () => {
    getLogger().setLevel('debug');

    const { ourStdout, ourStderr, result } = await capture(() =>
      spawnStreaming('/bin/sh', BOTH_STREAMS_ARGV)
    );

    expect(ourStdout).toBe(OUT_TOKEN);
    expect(ourStderr).toBe(ERR_TOKEN);
    expect(result).toEqual({ stdout: OUT_TOKEN, stderr: ERR_TOKEN });
  });

  itPosix('streamLive:false still silences BOTH streams, reserved or not', async () => {
    for (const reserved of [false, true]) {
      releaseStdoutForPayload();
      if (reserved) reserveStdoutForPayload();

      const { ourStdout, ourStderr, result } = await capture(() =>
        spawnStreaming('/bin/sh', BOTH_STREAMS_ARGV, { streamLive: false })
      );

      expect(ourStdout, `reserved=${reserved}`).toBe('');
      expect(ourStderr, `reserved=${reserved}`).toBe('');
      expect(result, `reserved=${reserved}`).toEqual({ stdout: OUT_TOKEN, stderr: ERR_TOKEN });
    }
  });

  itPosix('a failing child still carries both streams on the SpawnError while reserved', async () => {
    reserveStdoutForPayload();

    let caught: unknown;
    const { ourStdout, ourStderr } = await capture(async () => {
      try {
        return await spawnStreaming('/bin/sh', ['-c', `printf %s '${OUT_TOKEN}'; exit 3`], {
          streamLive: true,
        });
      } catch (err) {
        caught = err;
        return { stdout: '', stderr: '' };
      }
    });

    const spawnError = caught as { stdout: string; stderr: string; exitCode: number | null };
    expect(spawnError.stdout).toBe(OUT_TOKEN);
    expect(spawnError.stderr).toBe('');
    expect(spawnError.exitCode).toBe(3);
    expect((caught as Error).message).toBe(OUT_TOKEN);

    expect(ourStdout).toBe('');
    expect(ourStderr).toBe(OUT_TOKEN);
  });
});

/**
 * `'inherit'` bypasses `process.stdout.write`, so observe it from a real child process. The probe
 * needs Node >= 24.
 */
const FOREGROUND_PROBE_SOURCE = `
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// cdkd's source spells relative imports '.js'; node resolves that literally.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      specifier.endsWith('.js') &&
      context.parentURL
    ) {
      const asFile = fileURLToPath(new URL(specifier, context.parentURL));
      if (!existsSync(asFile)) return nextResolve(specifier.slice(0, -3) + '.ts', context);
    }
    return nextResolve(specifier, context);
  },
});

const [dockerCmdUrl, loggerUrl, mode] = process.argv.slice(2);
const { spawnForeground } = await import(dockerCmdUrl);
const { reserveStdoutForPayload } = await import(loggerUrl);
if (mode === 'reserved') reserveStdoutForPayload();
// One token to each of the GRANDCHILD's fds. Both are inherited descriptors,
// so where they land is decided entirely by the stdio array under test.
await spawnForeground('/bin/sh', [
  '-c',
  "printf %s '${OUT_TOKEN}'; printf %s '${ERR_TOKEN}' 1>&2",
]);
`;

interface ForegroundProbe {
  fd1: string;
  fd2: string;
  code: number | null;
}

async function runForegroundProbe(mode: 'plain' | 'reserved'): Promise<ForegroundProbe> {
  const dir = mkdtempSync(join(tmpdir(), 'cdkd-2410-foreground-'));
  try {
    const script = join(dir, 'probe.mjs');
    writeFileSync(script, FOREGROUND_PROBE_SOURCE, 'utf-8');
    const fd1Path = join(dir, 'fd1.txt');
    const fd2Path = join(dir, 'fd2.txt');
    const fd1 = openSync(fd1Path, 'w');
    const fd2 = openSync(fd2Path, 'w');
    try {
      const code = await new Promise<number | null>((resolvePromise, reject) => {
        const child = spawn(
          process.execPath,
          [
            script,
            new URL('../../../src/utils/docker-cmd.ts', import.meta.url).href,
            new URL('../../../src/utils/logger.ts', import.meta.url).href,
            mode,
          ],
          { stdio: ['ignore', fd1, fd2] }
        );
        child.once('error', reject);
        child.once('close', (exitCode) => resolvePromise(exitCode));
      });
      return { fd1: readFileSync(fd1Path, 'utf-8'), fd2: readFileSync(fd2Path, 'utf-8'), code };
    } finally {
      closeSync(fd1);
      closeSync(fd2);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("spawnForeground routes the child's INHERITED fd 1 by the reservation (issue #2410)", () => {
  const itPosix = process.platform === 'win32' ? it.skip : it;

  itPosix(
    'hands the child OUR fd 1 when nothing is reserved',
    async () => {
      const { fd1, fd2, code } = await runForegroundProbe('plain');

      expect(code, `probe exited non-zero; its fd 2 said: ${fd2}`).toBe(0);
      expect(fd1).toBe(OUT_TOKEN);
      expect(fd2).toBe(ERR_TOKEN);
    },
    30_000
  );

  itPosix(
    "redirects the child's fd 1 onto OUR fd 2 while a command holds the reservation",
    async () => {
      const { fd1, fd2, code } = await runForegroundProbe('reserved');

      expect(code, `probe exited non-zero; its fd 2 said: ${fd2}`).toBe(0);
      expect(fd1).toBe('');
      // Order is deterministic here: both descriptors share one open file, unlike the piped case.
      expect(fd2).toBe(`${OUT_TOKEN}${ERR_TOKEN}`);
    },
    30_000
  );
});
