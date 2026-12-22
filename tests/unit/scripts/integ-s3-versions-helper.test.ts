import { describe, it, expect, beforeAll, afterAll } from 'vite-plus/test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const HELPER = join(import.meta.dirname, '../../../tests/integration/s3-versions.sh');

let sandbox: string;
let fakeBin: string;
let marker: string;

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'cdkd-s3v-'));
  fakeBin = join(sandbox, 'bin');
  marker = join(sandbox, 'aws-was-called');
  execFileSync('mkdir', ['-p', fakeBin]);
  const fake = join(fakeBin, 'aws');
  writeFileSync(
    fake,
    ['#!/bin/sh', `echo "$@" >> "${marker}"`, 'echo "fake aws: refusing" >&2', 'exit 255', ''].join(
      '\n'
    )
  );
  chmodSync(fake, 0o755);
});

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

interface Run {
  readonly status: number;
  readonly stderr: string;
  readonly stdout: string;
  readonly awsCalled: boolean;
}

/** `spawnSync`, not `execFileSync`: exit code and stderr are needed on both success and failure. */
function run(snippet: string): Run {
  if (existsSync(marker)) rmSync(marker);
  const script = [
    'set -uo pipefail',
    `. ${JSON.stringify(HELPER)}`,
    'BUCKET=cdkd-state-000000000000',
    snippet,
  ].join('\n');
  const res = spawnSync('/bin/bash', ['-c', script], {
    env: { ...process.env, PATH: `${fakeBin}:/usr/bin:/bin` },
    encoding: 'utf8',
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    awsCalled: existsSync(marker),
  };
}

const MALFORMED = [
  ['', 'empty — would scope to the WHOLE bucket'],
  ['cdkd/', 'bucket-wide cdkd prefix — every stack, including other lanes'],
  ['cdkd///', 'both segments empty (unset STACK and REGION)'],
  ['cdkd//us-east-1/', 'empty stack segment (unset STACK)'],
  ['cdkd/CdkdFoo//', 'empty region segment (unset REGION)'],
  ['cdkd/CdkdFoo/us-east-1', 'no trailing slash — would also match CdkdFooBar'],
  ['/cdkd/CdkdFoo/us-east-1/', 'leading slash — not a cdkd key'],
  ['other/CdkdFoo/us-east-1/', 'not under cdkd/'],
] as const;

describe('tests/integration/s3-versions.sh prefix guard', () => {
  it('finds the helper it claims to test', () => {
    expect(existsSync(HELPER)).toBe(true);
    const body = readFileSync(HELPER, 'utf8');
    expect(body).toContain('s3_assert_versions_swept()');
    expect(body).toContain('_s3v_check_prefix()');
  });

  it('the fake aws records a call when it IS reached (positive control)', () => {
    const r = run(
      's3_assert_versions_swept "$BUCKET" "cdkd/CdkdFoo/us-east-1/" "well-formed"'
    );
    expect(r.awsCalled).toBe(true);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('could not list object versions');
    expect(r.stderr).not.toContain('0 surviving object versions');
  });

  for (const [prefix, why] of MALFORMED) {
    it(`s3_assert_versions_swept REFUSES ${JSON.stringify(prefix)} (${why})`, () => {
      const r = run(
        `s3_assert_versions_swept "$BUCKET" ${JSON.stringify(prefix)} "probe"`
      );
      expect(r.status).toBe(1);
      expect(r.stdout).not.toContain('OK:');
      expect(r.stderr).toContain('malformed prefix');
      expect(r.awsCalled).toBe(false);
    });

    it(`s3_count_versions REFUSES ${JSON.stringify(prefix)}`, () => {
      const r = run(
        `s3_count_versions "$BUCKET" ${JSON.stringify(prefix)}; echo "rc=$?"`
      );
      expect(r.stdout.trim()).toBe('rc=1');
      expect(r.awsCalled).toBe(false);
    });

    it(`s3_purge_prefix_versions REFUSES ${JSON.stringify(prefix)}`, () => {
      const r = run(
        `s3_purge_prefix_versions "$BUCKET" ${JSON.stringify(prefix)} all; echo "rc=$?"`
      );
      expect(r.stdout.trim()).toBe('rc=1');
      expect(r.awsCalled).toBe(false);
    });
  }

  it('s3_stack_prefix produces a prefix the guard ACCEPTS (round trip)', () => {
    const r = run('s3_stack_prefix CdkdSecretsDynamicRefExample us-east-1');
    expect(r.stdout.trim()).toBe('cdkd/CdkdSecretsDynamicRefExample/us-east-1/');
    const accepted = run(
      's3_count_versions "$BUCKET" "$(s3_stack_prefix CdkdFoo us-east-1)"; echo "rc=$?"'
    );
    expect(accepted.awsCalled).toBe(true);
    expect(accepted.stderr).toContain('could not list versions');
  });
});
