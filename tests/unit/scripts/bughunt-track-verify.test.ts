import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * `bughunt-track.sh verify` is what the bughunt-clean gate trusts before a hunt
 * may commit. It must fail while a tracked stack's state.json OR its run-time
 * Lambda log groups remain, and while a listing fails (a throttle proves
 * nothing). The script runs from a copy inside a throwaway git repo, so its
 * sentinel directory is that repo's, with a fake `aws` on PATH.
 */

const SCRIPT = join(import.meta.dirname, '../../../.agents/skills/hunt-bugs/bughunt-track.sh');
const SPAWN_TIMEOUT_MS = 30_000;

let repo: string;
let fakeBin: string;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'cdkd-bughunt-track-'));
  // A failed init would let the script find the real repo's sentinel directory.
  expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
  const dir = join(repo, '.agents/skills/hunt-bugs');
  mkdirSync(dir, { recursive: true });
  copyFileSync(SCRIPT, join(dir, 'bughunt-track.sh'));
  chmodSync(join(dir, 'bughunt-track.sh'), 0o755);
  fakeBin = join(repo, 'bin');
  mkdirSync(fakeBin);
  // head-object fails (state.json gone) unless FAKE_STATE=1; describe-log-groups
  // prints FAKE_LOGS for a prefix containing FAKE_LOGS_PREFIX, fails with
  // FAKE_LOGS_FAIL=1.
  writeFileSync(
    join(fakeBin, 'aws'),
    [
      '#!/bin/sh',
      'case "$2" in',
      '  head-object) [ "${FAKE_STATE:-}" = 1 ] && exit 0; exit 254 ;;',
      '  describe-log-groups)',
      '    [ "${FAKE_LOGS_FAIL:-}" = 1 ] && { echo "Rate exceeded" >&2; exit 255; }',
      '    echo "a CLI warning on stderr" >&2',
      '    case "$*" in *"${FAKE_LOGS_PREFIX:-@none@}"*) printf "%s\\n" "${FAKE_LOGS:-}" ;; esac ;;',
      'esac',
      'exit 0',
      '',
    ].join('\n')
  );
  chmodSync(join(fakeBin, 'aws'), 0o755);
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

function track(args: string[], env: Record<string, string> = {}) {
  const res = spawnSync('/bin/bash', [join(repo, '.agents/skills/hunt-bugs/bughunt-track.sh'), ...args], {
    cwd: repo,
    env: { ...process.env, PATH: `${fakeBin}:/usr/bin:/bin`, CDKD_BUGHUNT_OWNER: 'test-owner', ...env },
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
  });
  return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

const verify = (env: Record<string, string> = {}) =>
  track(['verify', '--state-bucket', 'b', '--region', 'us-east-1'], env);

describe('bughunt-track.sh verify', () => {
  it('checks the nested state key and the generated Lambda name separately', () => {
    track(['add', 'CdkdBughuntr1Fn~Child~Leaf']);
    const prefix = '/aws/lambda/CdkdBughuntr1Fn-Child-Leaf-';
    const r = verify({ FAKE_STATE: '1', FAKE_LOGS_PREFIX: prefix, FAKE_LOGS: `${prefix}Handler` });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('cdkd/CdkdBughuntr1Fn~Child~Leaf/us-east-1/state.json');
    expect(r.stderr).toContain(`STILL PRESENT: log groups under ${prefix}`);
  });

  it(
    'passes once state.json and the Lambda log groups are gone (positive control)',
    () => {
      expect(track(['add', 'CdkdBughuntr1Fn']).status).toBe(0);
      const r = verify();
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('verify OK');
    },
    SPAWN_TIMEOUT_MS
  );

  it(
    'fails while state.json remains',
    () => {
      track(['add', 'CdkdBughuntr1Fn']);
      const r = verify({ FAKE_STATE: '1' });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('STILL PRESENT: s3://b/cdkd/CdkdBughuntr1Fn/us-east-1/state.json');
    },
    SPAWN_TIMEOUT_MS
  );

  for (const prefix of ['/aws/lambda/CdkdBughuntr1Fn-', '/aws/lambda/capacity-provider/CdkdBughuntr1Fn-']) {
    it(
      `fails while a log group remains under ${prefix}, naming the sweep`,
      () => {
        track(['add', 'CdkdBughuntr1Fn']);
        const r = verify({ FAKE_LOGS_PREFIX: prefix, FAKE_LOGS: `${prefix}Handler-1a2b` });
        expect(r.status).toBe(1);
        expect(r.stderr).toContain(`STILL PRESENT: log groups under ${prefix}`);
        expect(r.stderr).toContain('bash tests/integration/cr-log-groups.sh us-east-1 CdkdBughuntr1Fn\n');
      },
      SPAWN_TIMEOUT_MS
    );
  }

  it(
    "checks a CloudFormation A/B stack's 25-character scope too",
    () => {
      const stack = 'CdkdBughuntr1RoutingVeryLongScenarioName';
      track(['add', stack]);
      const prefix = `/aws/lambda/${stack.slice(0, 25)}-`;
      const r = verify({ FAKE_LOGS_PREFIX: prefix, FAKE_LOGS: `${prefix}Handler-AbCdEf123456` });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`STILL PRESENT: log groups under ${prefix}`);
      expect(r.stderr).toContain(
        `bash tests/integration/cr-log-groups.sh us-east-1 ${stack.slice(0, 25)}, once no other stack name starts with '${stack.slice(0, 25)}'`
      );
    },
    SPAWN_TIMEOUT_MS
  );

  it(
    'reads None as no log groups',
    () => {
      track(['add', 'CdkdBughuntr1Fn']);
      const r = verify({ FAKE_LOGS_PREFIX: '/aws/lambda/CdkdBughuntr1Fn-', FAKE_LOGS: 'None' });
      expect(r.status).toBe(0);
    },
    SPAWN_TIMEOUT_MS
  );

  it(
    'fails when the log group listing fails, rather than reading it as none',
    () => {
      track(['add', 'CdkdBughuntr1Fn']);
      const r = verify({ FAKE_LOGS_FAIL: '1' });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('COULD NOT LIST log groups under /aws/lambda/CdkdBughuntr1Fn-');
    },
    SPAWN_TIMEOUT_MS
  );
});
