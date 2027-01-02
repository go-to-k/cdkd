import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  applyRoleArnIfSet: vi.fn(),
  recordAssumedRole: vi.fn(),
}));

vi.mock('../../../src/utils/role-arn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/role-arn.js')>();
  return { ...actual, applyRoleArnIfSet: mocks.applyRoleArnIfSet };
});

// Wrap the real recorder: the spy sees the argument, the real write-once state
// is still exercised and reset between cases.
vi.mock('cdk-local/internal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('cdk-local/internal')>();
  // `vi.fn(impl)`: a reset restores the real recorder.
  mocks.recordAssumedRole = vi.fn(actual.recordAssumedRole);
  return { ...actual, recordAssumedRole: mocks.recordAssumedRole };
});

import { assumedRoleRecorded, resetWorkloadIdentity } from 'cdk-local/internal';
import { applyRoleArnForLocal } from '../../../src/local/local-role-arn.js';
import {
  resetAwsClientDefaults,
  setAssumedRoleCredentials,
  setPreAssumeEnvCredentials,
} from '../../../src/utils/aws-client-defaults.js';
import { readLocalStartApiSource } from '../cli/_local-start-api-source.js';
import { readLocalInvokeSource } from '../cli/_local-invoke-source.js';
import { readLocalRunTaskSource } from '../cli/_local-run-task-source.js';
import { readLocalInvokeAgentCoreSource } from '../cli/_local-invoke-agentcore-source.js';

/**
 * go-to-k/cdkd#3240: the four cdkd-owned `local` commands assume `--role-arn`
 * through cdkd's `applyRoleArnIfSet`, which cdk-local never sees. Its workload
 * sites resolve as the caller only once the assume is RECORDED with it, with the
 * caller's pre-assume snapshot.
 */

const ROLE = { accessKeyId: 'ASIAROLEROLEROLE000', secretAccessKey: 'role-secret', sessionToken: 'role-token' };
const CALLER = { accessKeyId: 'AKIACALLERCALLER000', secretAccessKey: 'caller-secret' };

/** What the real `applyRoleArnIfSet` leaves behind: the snapshot, then the role. */
function assume(snapshot: typeof CALLER | undefined): void {
  mocks.applyRoleArnIfSet.mockImplementation(async () => {
    setPreAssumeEnvCredentials(snapshot);
    setAssumedRoleCredentials(ROLE);
  });
}

beforeEach(() => {
  mocks.applyRoleArnIfSet.mockReset();
  mocks.recordAssumedRole.mockClear();
  resetAwsClientDefaults();
  resetWorkloadIdentity();
});

afterEach(() => {
  resetAwsClientDefaults();
  resetWorkloadIdentity();
});

describe('applyRoleArnForLocal', () => {
  const opts = { roleArn: 'arn:aws:iam::222222222222:role/deploy', region: 'us-east-1' };

  it('forwards its options to applyRoleArnIfSet, which renews no session here', async () => {
    await applyRoleArnForLocal(opts);
    expect(mocks.applyRoleArnIfSet).toHaveBeenCalledExactlyOnceWith({ ...opts, refresh: false });
  });

  it("records the assume with the caller's pre-assume snapshot and the role triple (go-to-k/cdkd#5001)", async () => {
    assume(CALLER);
    await applyRoleArnForLocal(opts);
    expect(mocks.recordAssumedRole).toHaveBeenCalledExactlyOnceWith(CALLER, ROLE);
    expect(assumedRoleRecorded()).toBe(true);
  });

  it('passes a copy of the role triple, carrying exactly the three credential keys', async () => {
    assume(CALLER);
    await applyRoleArnForLocal(opts);
    const role = mocks.recordAssumedRole.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(Object.keys(role).sort()).toEqual(['accessKeyId', 'secretAccessKey', 'sessionToken']);
  });

  it('records undefined for the snapshot, but still the role, when there was no caller triple', async () => {
    assume(undefined);
    await applyRoleArnForLocal(opts);
    expect(mocks.recordAssumedRole).toHaveBeenCalledExactlyOnceWith(undefined, ROLE);
    expect(assumedRoleRecorded()).toBe(true);
  });

  it('records nothing when no role was assumed', async () => {
    await applyRoleArnForLocal({ roleArn: undefined, region: 'us-east-1' });
    expect(mocks.recordAssumedRole).not.toHaveBeenCalled();
    expect(assumedRoleRecorded()).toBe(false);
  });

  it('does not record when applyRoleArnIfSet throws', async () => {
    mocks.applyRoleArnIfSet.mockRejectedValue(new Error('refused'));
    await expect(applyRoleArnForLocal(opts)).rejects.toThrow('refused');
    expect(mocks.recordAssumedRole).not.toHaveBeenCalled();
  });
});

describe('the four cdkd-owned local commands publish through applyRoleArnForLocal (via activateLocalAwsAndRoleArn)', () => {
  // The handlers are not reachable from a unit test past their first await, so
  // the wiring is pinned at the source: a command calling cdkd's bare
  // `applyRoleArnIfSet` assumes the role without telling cdk-local.
  const strip = (src: string): string[] =>
    src.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line));

  it.each([
    'local-invoke.ts',
    'local-start-api.ts',
    'local-run-task.ts',
    'local-invoke-agentcore.ts',
  ])('%s', (file) => {
    // `local-start-api`, `local-invoke`, `local-run-task` and
    // `local-invoke-agentcore` are read whole: each handler sits under its
    // `<cmd>/` directory (go-to-k/cdkd#5835).
    const source =
      file === 'local-start-api.ts'
        ? readLocalStartApiSource()
        : file === 'local-invoke.ts'
          ? readLocalInvokeSource()
          : file === 'local-run-task.ts'
            ? readLocalRunTaskSource()
            : file === 'local-invoke-agentcore.ts'
              ? readLocalInvokeAgentCoreSource()
          : readFileSync(join(__dirname, '../../../src/cli/commands', file), 'utf8');
    const lines = strip(source);
    // Through `activateLocalAwsAndRoleArn` (`src/local/local-aws-wiring.ts`),
    // which calls `applyRoleArnForLocal` after the `--aws-emulator` wiring
    // (go-to-k/cdkd#6132); its own test pins that call.
    expect(lines.filter((l) => l.includes('await activateLocalAwsAndRoleArn('))).toHaveLength(1);
    expect(lines.filter((l) => /\bapplyRoleArnIfSet\b/.test(l))).toEqual([]);
  });
});

describe('applyRoleArnForLocal in AWS Emulator mixed mode (go-to-k/cdkd#6150)', () => {
  const OVERRIDE = { endpoint: 'https://127.0.0.1:9381', credentials: { accessKeyId: 'EMU', secretAccessKey: 'e' } };
  afterEach(async () => {
    const { setActiveWorkloadAwsWiring } = await import('cdk-local/internal');
    const { setAwsEndpointOverrideSource } = await import('../../../src/utils/aws-client-defaults.js');
    setActiveWorkloadAwsWiring(undefined);
    setAwsEndpointOverrideSource(undefined);
    mocks.applyRoleArnIfSet.mockReset();
  });

  it('runs the --role-arn hop on REAL AWS (it establishes the real identity); under --aws-emulator alone, on the emulator', async () => {
    const { setActiveWorkloadAwsWiring } = await import('cdk-local/internal');
    const { awsClientDefaults, setAwsEndpointOverrideSource } = await import(
      '../../../src/utils/aws-client-defaults.js'
    );
    const { mixedModeEmulatorOverride } = await import('../../../src/local/local-aws-wiring.js');
    const seen: Array<string | undefined> = [];
    mocks.applyRoleArnIfSet.mockImplementation(async () => {
      // The endpoint the hop's STS client would be built with.
      seen.push(awsClientDefaults({ ignoreAssumedRole: true }).endpoint);
    });
    setAwsEndpointOverrideSource(mixedModeEmulatorOverride);

    setActiveWorkloadAwsWiring({
      mode: 'forward',
      mixed: { realServices: ['STS'], emulatorClientOverride: OVERRIDE },
      dispose: () => {},
    } as never);
    await applyRoleArnForLocal({ roleArn: 'arn:aws:iam::123456789012:role/Deploy', region: 'us-east-1' });

    setActiveWorkloadAwsWiring(undefined);
    setAwsEndpointOverrideSource(() => OVERRIDE);
    await applyRoleArnForLocal({ roleArn: 'arn:aws:iam::123456789012:role/Deploy', region: 'us-east-1' });

    expect(seen).toEqual([undefined, OVERRIDE.endpoint]);
  });
});
