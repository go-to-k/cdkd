/**
 * go-to-k/cdkd#8713: a Cloud Control DELETE answered `FAILED` / `NotFound` for
 * a resource Cloud Control still reads is not recorded deleted.
 *
 * Measured (us-east-1, 2026-12-20): the `AWS::EC2::Host` handler answered
 * `NotFound` while the stack's own instance, deleted in the same level, was
 * still on the host; cdkd dropped the record and the host stayed allocated.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCloudControlSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn() },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: (): unknown => child };
  return { getLogger: () => child };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { RecordedIdentityError } from '../../../src/provisioning/recorded-identity.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';
import { FALSE_NOT_FOUND_RESENDS } from '../../../src/provisioning/cloud-control/delete-false-not-found.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control/shared.js';
import * as handlerSettle from '../../../src/provisioning/cloud-control/handler-settle.js';
import { InterruptedWaitError } from '../../../src/provisioning/interrupt-watch.js';

const HOST = 'AWS::EC2::Host';
const ID = 'h-0123456789abcdef0';

/**
 * Every delete is answered NotFound; `GetResource` reads the host for the first
 * `readsLeft` reads, then reports it gone.
 */
function wire(readsLeft: number): void {
  let reads = readsLeft;
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    if (name === 'DeleteResourceCommand') return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({
        ProgressEvent: {
          OperationStatus: 'FAILED',
          TypeName: HOST,
          ErrorCode: 'NotFound',
          StatusMessage: `Resource of type '${HOST}' with identifier '${ID}' was not found.`,
        },
      });
    }
    if (name === 'GetResourceCommand') {
      if (reads-- > 0) {
        return Promise.resolve({ ResourceDescription: { Identifier: ID, Properties: JSON.stringify({ HostId: ID }) } });
      }
      return Promise.reject(Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' }));
    }
    return Promise.resolve({});
  });
}
const deletes = () => mockCloudControlSend.mock.calls.filter((c) => c[0].constructor.name === 'DeleteResourceCommand');

describe('a Cloud Control delete answered NotFound for a resource still read (#8713)', () => {
  let provider: CloudControlProvider;
  beforeEach(() => {
    mockCloudControlSend.mockReset();
    provider = new CloudControlProvider();
    vi.spyOn(provider as unknown as { sleep: (ms: number) => Promise<void> }, 'sleep').mockResolvedValue(undefined);
  });
  const del = () => provider.delete('Host', ID, HOST, {}, { expectedRegion: 'us-east-1' });

  it('is sent again while the host still reads, and completes once it reads gone', async () => {
    wire(2);
    await expect(del()).resolves.toBeUndefined();
    expect(deletes()).toHaveLength(3);
  });

  it('a resource that reads gone at once is already deleted (one delete, as before)', async () => {
    wire(0);
    await expect(del()).resolves.toBeUndefined();
    expect(deletes()).toHaveLength(1);
  });

  it('another one that took the name before the re-send is refused, not deleted', async () => {
    wire(0);
    const respond = mockCloudControlSend.getMockImplementation()!;
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'GetResourceCommand'
        ? Promise.resolve({
            ResourceDescription: {
              Properties: JSON.stringify({ RoleId: deletes().length === 0 ? 'mine' : 'other' }),
            },
          })
        : respond(cmd)
    );
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    let done = false;
    try {
      const outcome = provider
        .delete('Role', 'r', 'AWS::IAM::Role', {}, {
          expectedRegion: 'us-east-1',
          recordedAttributes: { RoleId: 'mine' },
        })
        .catch((e: unknown) => e)
        .finally(() => {
          done = true;
        });
      while (!done) await vi.advanceTimersByTimeAsync(1000);
      expect(await outcome).toBeInstanceOf(RecordedIdentityError);
    } finally {
      vi.useRealTimers();
    }
    expect(deletes()).toHaveLength(1);
  });

  it('a read that fails keeps the old verdict (gone), as before the confirm', async () => {
    wire(0);
    const respond = mockCloudControlSend.getMockImplementation()!;
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'GetResourceCommand'
        ? Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }))
        : respond(cmd)
    );
    await expect(del()).resolves.toBeUndefined();
    expect(deletes()).toHaveLength(1);
  });

  it('another type that never reads gone is refused with the generic remedy', async () => {
    wire(Number.MAX_SAFE_INTEGER);
    const error = await provider.delete('Q', 'q-1', 'AWS::SQS::Queue', {}, { expectedRegion: 'us-east-1' }).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(error?.message).toMatch(/Check what still holds it, then run the delete again/);
    expect(error?.message).not.toMatch(/Dedicated Host/);
  });

  it('an interrupted re-send wait keeps the record and says it was interrupted', async () => {
    wire(Number.MAX_SAFE_INTEGER);
    vi.spyOn(handlerSettle, 'waitUnlessInterrupted').mockResolvedValue(false);
    const error = await del().then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(InterruptedWaitError);
    expect(isMarkedNotGone(error)).toBe(true);
    expect(deletes()).toHaveLength(1);
  });

  it('a host that never reads gone is refused, kept in the state, and not retried', async () => {
    wire(Number.MAX_SAFE_INTEGER);
    const error = await del().then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(ProvisioningError);
    expect((error as Error).message).toMatch(/answered NotFound, but it still reads h-0123456789abcdef0/);
    expect((error as Error).message).toMatch(/Dedicated Host is not released while an instance is placed on it/);
    expect(isMarkedNotGone(error)).toBe(true);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect((error as Error).cause).toBeInstanceOf(CloudControlOperationFailedError);
    expect(deletes()).toHaveLength(FALSE_NOT_FOUND_RESENDS + 1);
  });
});
