import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * Issue #7424: the `held` rows of `DELETE_NAME_HOLD` whose wait had no test of
 * its own. Each `delete()` below must not resolve until its wait for the
 * resource to be gone does, since AWS holds the name until then.
 */

const send = vi.hoisted(() => vi.fn());

function client() {
  return vi.fn(() => ({ send, config: { region: () => Promise.resolve('us-east-1') } }));
}

vi.mock('@aws-sdk/client-docdb', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  DocDBClient: client(),
}));
vi.mock('@aws-sdk/client-neptune', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  NeptuneClient: client(),
}));
vi.mock('@aws-sdk/client-auto-scaling', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  AutoScalingClient: client(),
}));
vi.mock('@aws-sdk/client-servicediscovery', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ServiceDiscoveryClient: client(),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({ child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

import { DocDBProvider } from '../../../src/provisioning/providers/docdb-provider.js';
import { NeptuneProvider } from '../../../src/provisioning/providers/neptune-provider.js';
import { ASGProvider } from '../../../src/provisioning/providers/asg-provider.js';
import { ServiceDiscoveryProvider } from '../../../src/provisioning/providers/servicediscovery-provider.js';

type Deleter = { delete(logicalId: string, physicalId: string, type: string): Promise<void> };

/**
 * Runs `provider.delete()` with its wait (`method`) held open, and asserts the
 * delete is still pending after its delete command was sent, then resolves
 * once the wait does. Returns the wait's spy.
 */
async function assertDeleteWaits(
  provider: object,
  method: string,
  deleteCommand: string,
  type: string
): Promise<ReturnType<typeof vi.fn>> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const wait = vi
    .spyOn(provider as Record<string, (...args: unknown[]) => Promise<unknown>>, method)
    .mockImplementation(() => gate);
  let settled = false;
  const run = (provider as Deleter).delete('Res', 'res-1', type).then(() => {
    settled = true;
  });
  await vi.waitFor(() => expect(wait).toHaveBeenCalled());
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(send.mock.calls.map(([cmd]) => (cmd as object).constructor.name)).toContain(deleteCommand);
  expect(settled).toBe(false);
  release();
  await run;
  expect(settled).toBe(true);
  return wait as unknown as ReturnType<typeof vi.fn>;
}

beforeEach(() => {
  send.mockReset();
  send.mockResolvedValue({});
});

describe('delete() waits until the name-holding resource is gone (#7424)', () => {
  it('DocDB DBInstance delete resolves only after waitForInstanceDeleted does', async () => {
    const wait = await assertDeleteWaits(
      new DocDBProvider(),
      'waitForInstanceDeleted',
      'DeleteDBInstanceCommand',
      'AWS::DocDB::DBInstance'
    );
    expect(wait).toHaveBeenCalledWith(expect.any(String), 'res-1');
  });

  it('Neptune DBInstance delete resolves only after waitForInstanceDeleted does', async () => {
    const wait = await assertDeleteWaits(
      new NeptuneProvider(),
      'waitForInstanceDeleted',
      'DeleteDBInstanceCommand',
      'AWS::Neptune::DBInstance'
    );
    expect(wait).toHaveBeenCalledWith(expect.any(String), 'res-1');
  });

  it('AutoScalingGroup delete resolves only after waitForGroupDeleted does', async () => {
    const wait = await assertDeleteWaits(
      new ASGProvider(),
      'waitForGroupDeleted',
      'DeleteAutoScalingGroupCommand',
      'AWS::AutoScaling::AutoScalingGroup'
    );
    expect(wait).toHaveBeenCalledWith('res-1');
  });

  it.each([
    'AWS::ServiceDiscovery::PrivateDnsNamespace',
    'AWS::ServiceDiscovery::HttpNamespace',
    'AWS::ServiceDiscovery::PublicDnsNamespace',
  ])('Cloud Map namespace delete resolves only after its DeleteNamespace operation does: %s', async (type) => {
    send.mockResolvedValue({ OperationId: 'op-del' });
    const wait = await assertDeleteWaits(
      new ServiceDiscoveryProvider(),
      'pollOperation',
      'DeleteNamespaceCommand',
      type
    );
    expect(wait.mock.calls[0]?.[0]).toBe('op-del');
  });
});
