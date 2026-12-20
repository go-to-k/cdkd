import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import fc from 'fast-check';

const mockCloudControlSend = vi.fn();
const mockCloudFormationSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: vi.fn().mockResolvedValue('us-east-1') },
    },
    cloudFormation: { send: mockCloudFormationSend },
    dynamoDB: { send: vi.fn() },
    apiGateway: { send: vi.fn() },
    cloudFront: { send: vi.fn() },
    lambda: { send: vi.fn() },
    eventBridge: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => child),
  };
  return {
    getLogger: () => ({
      child: () => child,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control/shared.js';
import {
  CONFLICT_RESEND_DELAYS_MS,
  isUpdateResourceConflict,
  resendUpdateOnConflict,
} from '../../../src/provisioning/cloud-control/update-conflict-resend.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

/**
 * go-to-k/cdkd#8748: a deploy's Cloud Control update whose handler failed
 * `ResourceConflict` (an RDS instance `backing-up` after the volume removal it
 * had just applied) is re-sent once the resource settles, as CloudFormation
 * completes it.
 */

const failed = (code: string | undefined, op = 'UPDATE') =>
  new CloudControlOperationFailedError('x', 'AWS::RDS::DBInstance', 'Db', 'db-1', code, op);

describe('resendUpdateOnConflict (go-to-k/cdkd#8748)', () => {
  const sleep = vi.fn((_ms: number) => Promise.resolve());
  const info = vi.fn();
  beforeEach(() => vi.clearAllMocks());

  it('re-sends an UPDATE its handler failed ResourceConflict, after a wait', async () => {
    const attempt = vi.fn().mockRejectedValueOnce(failed('ResourceConflict')).mockResolvedValue('ok');
    await expect(resendUpdateOnConflict(attempt, { logicalId: 'Db', sleep, info })).resolves.toBe('ok');
    expect(attempt).toHaveBeenCalledTimes(2);
    const waited = sleep.mock.calls.reduce((sum, [ms]) => sum + ms, 0);
    expect(waited).toBe(CONFLICT_RESEND_DELAYS_MS[0]);
    expect(info).toHaveBeenCalledTimes(1);
  });

  it('finds the verdict through a wrapping error', () => {
    const wrapped = new ProvisioningError('outer', 'T', 'Db', 'db-1', failed('ResourceConflict'));
    expect(isUpdateResourceConflict(wrapped)).toBe(true);
  });

  it.each([
    ['NotUpdatable', 'UPDATE'],
    ['InvalidRequest', 'UPDATE'],
    [undefined, 'UPDATE'],
    ['ResourceConflict', 'CREATE'],
    ['ResourceConflict', 'DELETE'],
  ])('never re-sends %s on %s', async (code, op) => {
    const error = failed(code, op);
    const attempt = vi.fn().mockRejectedValue(error);
    await expect(resendUpdateOnConflict(attempt, { logicalId: 'Db', sleep, info })).rejects.toBe(error);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  // Property twin of specs/tla/cc-update-settle/CdkdCcUpdateSettle.tla
  // (NoFailedAppliedUpdate): an update whose resource settles within the
  // re-sends always succeeds; past them, the last conflict surfaces.
  it('property: an update whose resource settles within the re-sends succeeds', async () => {
    const budget = 4; // the model's Budget (specs/tla/cc-update-settle/U.cfg)
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: budget + 2 }), async (busy) => {
        let sends = 0;
        const attempt = () =>
          ++sends <= busy ? Promise.reject(failed('ResourceConflict')) : Promise.resolve('ok');
        const outcome = await resendUpdateOnConflict(attempt, { logicalId: 'Db', sleep, info }).then(
          () => 'ok',
          () => 'failed'
        );
        expect(outcome).toBe(busy <= budget ? 'ok' : 'failed');
        expect(sends).toBe(Math.min(busy, budget) + 1);
      }),
      { numRuns: 40 }
    );
  });

  it('gives up with the last error after its re-sends', async () => {
    const error = failed('ResourceConflict');
    const attempt = vi.fn().mockRejectedValue(error);
    await expect(resendUpdateOnConflict(attempt, { logicalId: 'Db', sleep, info })).rejects.toBe(error);
    expect(attempt).toHaveBeenCalledTimes(CONFLICT_RESEND_DELAYS_MS.length + 1);
  });
});

describe('CloudControlProvider.update re-sends a ResourceConflict on the deploy path (go-to-k/cdkd#8748)', () => {
  let provider: CloudControlProvider;
  let statuses: Array<Record<string, unknown>>;

  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify({}) });
    statuses = [
      {
        OperationStatus: 'FAILED',
        ErrorCode: 'ResourceConflict',
        StatusMessage: 'Database instance is not in available state.',
      },
      { OperationStatus: 'SUCCESS', Identifier: 'db-1' },
    ];
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'UpdateResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({ ProgressEvent: statuses.shift() ?? statuses[0] });
      }
      return Promise.resolve({});
    });
    provider = new CloudControlProvider();
    vi.spyOn(provider, 'sleep').mockResolvedValue(undefined);
  });

  const updates = () =>
    mockCloudControlSend.mock.calls.filter((c) => c[0]?.constructor?.name === 'UpdateResourceCommand');

  const removal = [
    'Db',
    'db-1',
    'AWS::RDS::DBInstance',
    { Engine: 'sqlserver-se' },
    { Engine: 'sqlserver-se', AdditionalStorageVolumes: [{ VolumeName: 'rdsdbdata2' }] },
  ] as const;

  it('sends the update again and succeeds', async () => {
    const markUnsettled = vi.fn();
    await provider.update(...removal, { markUnsettled });
    expect(updates()).toHaveLength(2);
    for (const [cmd] of updates()) {
      expect(JSON.parse((cmd as { input: { PatchDocument: string } }).input.PatchDocument)).toEqual([
        { op: 'remove', path: '/AdditionalStorageVolumes' },
      ]);
    }
  });

  it('does not re-send outside the deploy update (a revert re-sends on its own)', async () => {
    await expect(provider.update(...removal)).rejects.toThrow(/not in available state/);
    expect(updates()).toHaveLength(1);
  });
});
