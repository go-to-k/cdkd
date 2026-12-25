/**
 * go-to-k/cdkd#4705 (review CB-5, G4): `cdkd state orphan` of a whole stack
 * releases the stack's registry marker and clears its `retained.json`; with
 * NO record left (after a destroy that kept resources), it still clears the
 * `retained.json` -- in every region that has one, or the `--stack-region`
 * named -- and releases the marker there.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { setStdinIsTty } from '../../stdin-tty.js';

const infoSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: infoSpy,
    warn: warnSpy,
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({ get s3() { return {}; }, destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: vi.fn(),
}));

const backend = vi.hoisted(() => ({
  prefix: 'cdkd',
  destroyClient: vi.fn(),
  verifyBucketExists: vi.fn(async () => undefined),
  listStacks: vi.fn(async (): Promise<Array<{ stackName: string; region?: string }>> => []),
  stateExists: vi.fn(async () => true),
  deleteState: vi.fn(async () => undefined),
  deleteLegacyState: vi.fn(async () => undefined),
  listRawKeys: vi.fn(async (): Promise<string[]> => []),
  saveRetainedResources: vi.fn(async () => undefined),
  releaseRegistryMarker: vi.fn(async () => 'released' as const),
}));
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => backend),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    isLocked: vi.fn(async () => false),
    forceReleaseLock: vi.fn(async () => undefined),
    getLockInfo: vi.fn(async () => null),
  })),
}));

import { createStateCommand } from '../../../src/cli/commands/state.js';

async function orphan(args: string[]): Promise<void> {
  const cmd = createStateCommand();
  cmd.exitOverride();
  cmd.commands.forEach((sub) => sub.exitOverride());
  await cmd.parseAsync(['orphan', ...args, '--yes'], { from: 'user' });
}

let tty: boolean | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  tty = process.stdin.isTTY;
  setStdinIsTty(true);
  backend.listStacks.mockResolvedValue([]);
  backend.listRawKeys.mockResolvedValue([]);
});
afterEach(() => setStdinIsTty(tty));

// Whole-stack `state orphan` forgets the stack's kept access keys with its record.
const FORGET = { forgetKeptKeys: true };

describe('cdkd state orphan and the registry (go-to-k/cdkd#4705)', () => {
  it('G4 / n1: a recorded stack: the record goes, then retained.json is cleared (the tombstone), then the marker is released', async () => {
    backend.listStacks.mockResolvedValue([{ stackName: 'App', region: 'us-east-1' }]);
    await orphan(['App']);
    expect(backend.deleteState).toHaveBeenCalledWith('App', 'us-east-1', FORGET);
    expect(backend.releaseRegistryMarker).toHaveBeenCalledWith('App', 'us-east-1');
    expect(backend.saveRetainedResources).toHaveBeenCalledWith('App', 'us-east-1', [], FORGET);
    expect(backend.saveRetainedResources.mock.invocationCallOrder[0]!).toBeGreaterThan(
      backend.deleteState.mock.invocationCallOrder[0]!
    );
    expect(backend.releaseRegistryMarker.mock.invocationCallOrder[0]!).toBeGreaterThan(
      backend.saveRetainedResources.mock.invocationCallOrder[0]!
    );
  });

  it('CB-5: no record, but a retained.json a destroy left: cleared in each region that has one, marker released', async () => {
    backend.listRawKeys.mockResolvedValue([
      'cdkd/App/us-east-1/retained.json',
      'cdkd/App/eu-west-1/retained.json',
      'cdkd/App/us-east-1/deployments/index.json',
    ]);
    await orphan(['App']);
    expect(backend.listRawKeys).toHaveBeenCalledWith('cdkd/App/');
    expect(backend.saveRetainedResources.mock.calls).toEqual([
      ['App', 'us-east-1', [], FORGET],
      ['App', 'eu-west-1', [], FORGET],
    ]);
    expect(backend.releaseRegistryMarker.mock.calls).toEqual([
      ['App', 'us-east-1'],
      ['App', 'eu-west-1'],
    ]);
    expect(backend.deleteState).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledWith(expect.stringMatching(/Cleared the kept-resource record of App/));
  });

  it('CB-5: --stack-region narrows that to its region', async () => {
    backend.listRawKeys.mockResolvedValue(['cdkd/App/us-east-1/retained.json', 'cdkd/App/eu-west-1/retained.json']);
    await orphan(['App', '--stack-region', 'eu-west-1']);
    expect(backend.saveRetainedResources.mock.calls).toEqual([['App', 'eu-west-1', [], FORGET]]);
  });

  it("D-1: no record and no retained.json, but an older cdkd's event history: the empty tombstone ends its license", async () => {
    backend.listRawKeys.mockResolvedValue([
      'cdkd/App/us-east-1/deployments/index.json',
      'cdkd/App/us-east-1/deployments/20260901T000000Z-abc.jsonl',
    ]);
    await orphan(['App']);
    expect(backend.saveRetainedResources.mock.calls).toEqual([['App', 'us-east-1', [], FORGET]]);
  });

  it('E-7: a tombstone that cannot be written is warned, and the success line is not printed', async () => {
    backend.listRawKeys.mockResolvedValue(['cdkd/App/us-east-1/retained.json']);
    backend.saveRetainedResources.mockRejectedValueOnce(new Error('AccessDenied'));
    await orphan(['App']);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/Could not empty the kept-resource record of App/));
    expect(infoSpy).not.toHaveBeenCalledWith(expect.stringMatching(/Cleared the kept-resource record/));
  });

  it('a pure legacy (region-less) record: deleted, then the tombstone and the release in each region directory the stack has here', async () => {
    backend.listStacks.mockResolvedValue([{ stackName: 'App' }]);
    backend.listRawKeys.mockResolvedValue([
      'cdkd/App/state.json',
      'cdkd/App/us-east-1/deployments/index.json',
    ]);
    await orphan(['App']);
    expect(backend.deleteLegacyState).toHaveBeenCalledWith('App');
    expect(backend.deleteState).not.toHaveBeenCalled();
    expect(backend.saveRetainedResources.mock.calls).toEqual([['App', 'us-east-1', [], FORGET]]);
    expect(backend.releaseRegistryMarker.mock.calls).toEqual([['App', 'us-east-1']]);
    expect(backend.deleteLegacyState.mock.invocationCallOrder[0]!).toBeLessThan(
      backend.saveRetainedResources.mock.invocationCallOrder[0]!
    );
    expect(backend.saveRetainedResources.mock.invocationCallOrder[0]!).toBeLessThan(
      backend.releaseRegistryMarker.mock.invocationCallOrder[0]!
    );
  });

  it('O-m1: a legacy record plus a region that still has its own record: that region is untouched; one without a record is tombstoned and released', async () => {
    backend.listStacks.mockResolvedValue([{ stackName: 'App' }]);
    backend.listRawKeys.mockResolvedValue([
      'cdkd/App/state.json',
      'cdkd/App/eu-west-1/state.json',
      'cdkd/App/eu-west-1/retained.json',
      'cdkd/App/us-east-1/retained.json',
    ]);
    await orphan(['App']);
    expect(backend.deleteLegacyState).toHaveBeenCalledWith('App');
    expect(backend.saveRetainedResources.mock.calls).toEqual([['App', 'us-east-1', [], FORGET]]);
    expect(backend.releaseRegistryMarker.mock.calls).toEqual([['App', 'us-east-1']]);
  });

  it('O-m1: the no-record path is unchanged -- every region without a record is swept', async () => {
    backend.listRawKeys.mockResolvedValue([
      'cdkd/App/us-east-1/retained.json',
      'cdkd/App/eu-west-1/deployments/index.json',
    ]);
    await orphan(['App']);
    expect(backend.saveRetainedResources.mock.calls).toEqual([
      ['App', 'us-east-1', [], FORGET],
      ['App', 'eu-west-1', [], FORGET],
    ]);
  });

  it('a pure legacy record whose region listing fails: warned, never fatal', async () => {
    backend.listStacks.mockResolvedValue([{ stackName: 'App' }]);
    backend.listRawKeys.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('AccessDenied'));
    await expect(orphan(['App'])).resolves.toBeUndefined();
    expect(backend.deleteLegacyState).toHaveBeenCalledWith('App');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/Could not look for a kept-resource record of App/));
  });

  it('no record and nothing kept: the idempotent skip, no write', async () => {
    await orphan(['App']);
    expect(backend.saveRetainedResources).not.toHaveBeenCalled();
    expect(backend.releaseRegistryMarker).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledWith(expect.stringMatching(/No state found for stack: App/));
  });
});
