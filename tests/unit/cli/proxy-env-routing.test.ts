import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vite-plus/test';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const cliPath = join(repoRoot, 'dist', 'cli.js');

const DEAD_PROXY = 'http://127.0.0.1:1';

/**
 * Set every spelling: `proxy-from-env` prefers lower-case, so a developer's `https_proxy` would
 * win.
 */
const DEAD_PROXY_ENV = {
  HTTPS_PROXY: DEAD_PROXY,
  https_proxy: DEAD_PROXY,
  HTTP_PROXY: DEAD_PROXY,
  http_proxy: DEAD_PROXY,
};

/** Static keys make the API call the first network call, not credential resolution. */
const FAKE_IDENTITY = {
  AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
  AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  AWS_REGION: 'us-east-1',
};

const CLEARED = [
  'AWS_PROFILE',
  'AWS_SESSION_TOKEN',
  'NO_PROXY',
  'no_proxy',
  'ALL_PROXY',
  'all_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
] as const;

function runCli(extraEnv: Record<string, string>): { status: number | null; output: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, ...FAKE_IDENTITY };
  for (const name of CLEARED) delete env[name];
  Object.assign(env, extraEnv);

  // Use `state list`: `bootstrap` creates real resources and skips the `config-loader.ts` probe.
  const result = spawnSync(process.execPath, [cliPath, 'state', 'list'], {
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

const distMissing = !existsSync(cliPath);
const skipUnbuilt = distMissing && !process.env['CDKD_EXPECT_DIST'];

describe.skipIf(skipUnbuilt)('the CLI routes AWS traffic through the proxy variables', () => {
  function requireBuiltCli(): void {
    expect(
      distMissing,
      'CDKD_EXPECT_DIST is set but dist/cli.js is absent — `vp run build` must run ' +
        'before `vp run test` in .github/workflows/ci.yml.'
    ).toBe(false);
  }

  it('fails, naming the unreachable proxy, when pointed at one that cannot work', () => {
    requireBuiltCli();
    const { status, output } = runCli(DEAD_PROXY_ENV);

    expect(status, `expected a non-zero exit; output was:\n${output}`).not.toBe(0);
    expect(
      output,
      'the run must show a connection ATTEMPT to the configured proxy — without ' +
        'that, a non-zero exit proves only that something failed'
    ).toContain('127.0.0.1:1');
  }, 90_000);

  it('does not name that proxy when no proxy is configured — the control', () => {
    // The failure reason is unasserted: it varies with the machine's network and credentials.
    requireBuiltCli();
    const { status, output } = runCli({});

    expect(status).not.toBe(0);
    expect(output).not.toContain('127.0.0.1:1');
  }, 90_000);
});
