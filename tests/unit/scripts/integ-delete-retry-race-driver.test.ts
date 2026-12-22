import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const VERIFY_SH = join(
  import.meta.dirname,
  '../../../tests/integration/dynamodb-globaltable/verify.sh'
);
const TABLE = 'GsiDeleteRetryTable-abc';
const SIGNAL = `Deregistered auto-scaling target table/${TABLE} (dynamodb:table:WriteCapacityUnits)`;
const AWS_STDERR =
  'An error occurred (ResourceInUseException) when calling the UpdateTable ' +
  'operation: Table is being deleted';

function extractDriver(): string {
  const script = readFileSync(VERIFY_SH, 'utf8');
  const start = script.indexOf('delete_retry_race_driver() {');
  expect(start).toBeGreaterThan(-1);
  const end = script.indexOf('\n}\n', start);
  expect(end).toBeGreaterThan(start);
  return script.slice(start, end + 3);
}

function runDriver(opts: { awsExitCode: number }): { marker: string; status: number | null } {
  const dir = mkdtempSync(join(tmpdir(), 'cdkd-delete-retry-driver-'));
  try {
    const bin = join(dir, 'bin');
    const awsStub = join(bin, 'aws');
    writeFileSync(
      join(dir, 'log'),
      // Pre-seeded so the driver fires at once instead of polling for its 600 s budget.
      `[cdkd] some earlier line\n${SIGNAL}\n`
    );
    spawnSync('mkdir', ['-p', bin]);
    writeFileSync(
      awsStub,
      `#!/usr/bin/env bash\n` +
        // stdout noise on both paths: the `2>&1 >/dev/null` under test must drop it.
        `echo '{"TableDescription":{"TableName":"stub"}}'\n` +
        `if [ "${opts.awsExitCode}" -ne 0 ]; then\n` +
        `  echo ${JSON.stringify(AWS_STDERR)} >&2\n` +
        `  exit ${opts.awsExitCode}\n` +
        `fi\n` +
        `exit 0\n`
    );
    chmodSync(awsStub, 0o755);

    const harness = join(dir, 'harness.sh');
    writeFileSync(
      harness,
      `#!/usr/bin/env bash\nset -euo pipefail\nREGION=us-east-1\n${extractDriver()}\n` +
        `delete_retry_race_driver "${join(dir, 'log')}" "${TABLE}" "${join(dir, 'marker')}"\n`
    );
    const run = spawnSync('bash', [harness], {
      env: { ...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}` },
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(run.status).toBe(0);
    return { marker: readFileSync(join(dir, 'marker'), 'utf8'), status: run.status };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("verify.sh delete_retry_race_driver (issue #1830 fixture's marker)", () => {
  it('records `fired` when the out-of-band UpdateTable is accepted', () => {
    expect(runDriver({ awsExitCode: 0 }).marker).toBe('fired');
  });

  it("carries AWS's own refusal text into the marker on `update-rejected`", () => {
    const { marker } = runDriver({ awsExitCode: 254 });
    expect(marker.startsWith('update-rejected: ')).toBe(true);
    expect(marker).toContain(AWS_STDERR);
    expect(marker).not.toContain('TableDescription');
  });

  it('gives step 15b a marker it can strip the prefix off', () => {
    const { marker } = runDriver({ awsExitCode: 254 });
    expect(marker.replace(/^update-rejected: /, '')).toBe(AWS_STDERR);
  });
});
