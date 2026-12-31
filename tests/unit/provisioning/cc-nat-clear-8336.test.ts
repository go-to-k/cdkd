import {
  GetResourceCommand,
  GetResourceRequestStatusCommand,
  UpdateResourceCommand,
} from '@aws-sdk/client-cloudcontrol';
import fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { withRetry } from '../../../src/deployment/retry.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { waitUnlessInterrupted } from '../../../src/provisioning/cloud-control/handler-settle.js';
import { confirmNatClear } from '../../../src/provisioning/cloud-control/nat-clear.js';

const { send, describeType } = vi.hoisted(() => ({ send: vi.fn(), describeType: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: describeType },
  }),
}));

vi.mock('../../../src/provisioning/cloud-control/handler-settle.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../../src/provisioning/cloud-control/handler-settle.js')
  >()),
  waitUnlessInterrupted: vi.fn(async (sleep: (ms: number) => Promise<void>, ms: number) => {
    await sleep(ms);
    return true;
  }),
}));

const TYPE = 'AWS::EC2::NatGateway';
const ID = 'nat-1';
const EMPTY = { NatGatewayId: ID, SubnetId: 'subnet-1', ConnectivityType: 'private' };
const ADDRESSES = ['10.0.1.42'];
const STALE = { ...EMPTY, SecondaryPrivateIpAddressCount: 1, SecondaryPrivateIpAddresses: ADDRESSES };

describe('Cloud Control NAT clear observations (#8336)', () => {
  // ConfirmVisible (CdkdNatClear.tla:71) -> every readable clear within the budget succeeds.
  // ConfirmedRead (CdkdNatClear.tla:77) -> stale, unknown, refused and interrupted reads cannot confirm.
  it('matches nat-clear/N for every visibility tick and first fault, with bounded waits and reads', async () => {
    const faults = [
      { tick: 0, kind: 'none' },
      ...[1, 2, 3].flatMap((tick) => [
        { tick, kind: 'unknown' },
        { tick, kind: 'refused' },
        { tick, kind: 'interrupted' },
      ]),
    ];
    const scenarios = [0, 1, 2, 3, 4].flatMap((visibleAt) =>
      faults.map((fault) => ({ visibleAt, fault }))
    );
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...scenarios), async ({ visibleAt, fault }) => {
        const observations: Array<number | 'read'> = [];
        let tick = 0;
        const sleep = async (ms: number) => {
          observations.push(ms);
        };
        vi.mocked(waitUnlessInterrupted).mockImplementation(async (pause, ms) => {
          tick++;
          if (tick === fault.tick && fault.kind === 'interrupted') return false;
          await pause(ms);
          return true;
        });
        const reread = async () => {
          observations.push('read');
          if (tick === fault.tick && fault.kind === 'unknown') return { unanswered: true };
          if (tick === fault.tick && fault.kind === 'refused') return {};
          return { model: tick >= visibleAt ? EMPTY : STALE };
        };

        const result = await confirmNatClear(visibleAt === 0 ? EMPTY : STALE, reread, sleep);
        const interruptedAt = fault.kind === 'interrupted' ? fault.tick : Infinity;
        const refusedAt = fault.kind === 'refused' ? fault.tick : Infinity;
        // An unanswered reread hides that tick only.
        const clearAt =
          visibleAt + (fault.kind === 'unknown' && visibleAt === fault.tick ? 1 : 0);
        const confirmed = clearAt <= 3 && clearAt < Math.min(interruptedAt, refusedAt);
        expect(result).toBe(confirmed ? EMPTY : undefined);
        const lastTick = Math.min(3, clearAt, interruptedAt, refusedAt);
        const expected = Array.from({ length: lastTick }, (_, index) => index + 1).flatMap(
          (attempt) => attempt === interruptedAt ? [] : [5_000, 'read']
        );
        expect(tick).toBe(lastTick);
        expect(observations).toEqual(expected);
      }),
      {
        seed: Number(process.env['CDKD_PBT_SEED'] ?? 8336),
        numRuns: Number(process.env['CDKD_PBT_RUNS'] ?? 100),
        timeout: 1_000,
        examples: scenarios.map((scenario) => [scenario]),
      }
    );
  });

  it.each([
    { ...EMPTY, SecondaryPrivateIpAddressCount: 0, SecondaryPrivateIpAddresses: ADDRESSES },
    { ...EMPTY, SecondaryPrivateIpAddressCount: 1, SecondaryPrivateIpAddresses: [] },
    { ...EMPTY, SecondaryPrivateIpAddressCount: '0', SecondaryPrivateIpAddresses: [] },
    { ...EMPTY, SecondaryPrivateIpAddressCount: 0, SecondaryPrivateIpAddresses: '' },
    {},
    { SecondaryPrivateIpAddressCount: 0, SecondaryPrivateIpAddresses: [] },
  ])('does not confirm a stale or unrecognizable model %#', async (model) => {
    const reread = vi.fn(async () => ({ model }));
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
    await expect(confirmNatClear(model, reread, sleep)).resolves.toBeUndefined();
    expect(reread).toHaveBeenCalledTimes(3);
  });

  it.each([
    { NatGatewayId: ID },
    { SubnetId: EMPTY.SubnetId },
    { ...EMPTY, SecondaryPrivateIpAddressCount: 0, SecondaryPrivateIpAddresses: [] },
  ])('confirms an already empty NAT model %# without any waits or reads', async (model) => {
    const reread = vi.fn();
    const sleep = vi.fn();
    await expect(confirmNatClear(model, reread, sleep)).resolves.toBe(model);
    expect(reread).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe('CloudControlProvider.update NAT clear (#8336)', () => {
  const oldProperties = {
    SubnetId: EMPTY.SubnetId,
    ConnectivityType: EMPTY.ConnectivityType,
    SecondaryPrivateIpAddresses: ADDRESSES,
    Tags: [{ Key: 'Name', Value: 'before' }],
  };
  const tags = [{ Key: 'Name', Value: 'after' }];
  const desired = { ...oldProperties, SecondaryPrivateIpAddresses: [], Tags: tags };

  beforeEach(() => {
    describeType.mockResolvedValue({
      Schema: JSON.stringify({
        createOnlyProperties: ['/properties/SubnetId', '/properties/ConnectivityType'],
        readOnlyProperties: ['/properties/NatGatewayId'],
        writeOnlyProperties: [],
      }),
    });
  });

  function serve(observation: Record<string, unknown>, success: Record<string, unknown> = STALE) {
    const afterSuccess: string[] = [];
    let completed = false;
    send.mockImplementation(async (command: unknown) => {
      if (command instanceof UpdateResourceCommand) {
        return { ProgressEvent: { RequestToken: 'nat-clear', OperationStatus: 'IN_PROGRESS' } };
      }
      if (command instanceof GetResourceRequestStatusCommand) {
        completed = true;
        return {
          ProgressEvent: {
            Identifier: ID,
            OperationStatus: 'SUCCESS',
            ResourceModel: JSON.stringify({ ...success, Tags: tags }),
          },
        };
      }
      if (command instanceof GetResourceCommand) {
        expect(command.input).toMatchObject({ TypeName: TYPE, Identifier: ID });
        if (completed) afterSuccess.push('GetResource');
        const model = completed ? { ...observation, Tags: tags } : { ...STALE, Tags: oldProperties.Tags };
        return { ResourceDescription: { Identifier: ID, Properties: JSON.stringify(model) } };
      }
      throw new Error('Unexpected Cloud Control command');
    });
    const provider = new CloudControlProvider();
    const sleep = vi.spyOn(provider, 'sleep').mockImplementation(async (ms) => {
      if (completed) afterSuccess.push(String(ms));
    });
    return { provider, sleep, afterSuccess };
  }

  function writes(): UpdateResourceCommand[] {
    return send.mock.calls.flatMap(([cmd]) => cmd instanceof UpdateResourceCommand ? [cmd] : []);
  }

  it('returns the fresh empty model after a stale SUCCESS, with one write', async () => {
    const { provider, afterSuccess } = serve(EMPTY);
    const result = await provider.update('Nat', ID, TYPE, desired, oldProperties, {
      desiredFromAwsReadback: true,
    });

    const sent = writes();
    expect(sent).toHaveLength(1);
    const patch: unknown = JSON.parse(sent[0]?.input.PatchDocument ?? 'null');
    expect(patch).toContainEqual({ op: 'add', path: '/SecondaryPrivateIpAddresses', value: [] });
    expect(afterSuccess).toEqual(['5000', 'GetResource']);
    expect(result.attributes).toHaveProperty('NatGatewayId', ID);
    expect(result.attributes).not.toHaveProperty('SecondaryPrivateIpAddressCount');
    expect(result.attributes).not.toHaveProperty('SecondaryPrivateIpAddresses');
  });

  it('never resends a stale clear even when the logical ID matches a retry pattern', async () => {
    const { provider, afterSuccess } = serve(STALE);
    const id = 'DependencyViolationNat';
    const retrySleep = vi.fn().mockResolvedValue(undefined);
    await expect(
      withRetry(
        () => provider.update(id, ID, TYPE, desired, oldProperties, { desiredFromAwsReadback: true }),
        id,
        { maxRetries: 1, sleep: retrySleep }
      )
    ).rejects.toThrow(/could not confirm removal.*Check the gateway in EC2/);

    expect(writes()).toHaveLength(1);
    expect(retrySleep).not.toHaveBeenCalled();
    expect(afterSuccess).toEqual(['5000', 'GetResource', '5000', 'GetResource', '5000', 'GetResource']);
  });

  it('does not wait for a clear when the revert assigns a different address', async () => {
    const assigned = ['10.0.1.43'];
    const next = { ...STALE, SecondaryPrivateIpAddresses: assigned };
    const { provider, afterSuccess } = serve(next, next);
    const result = await provider.update(
      'Nat', ID, TYPE, { ...desired, SecondaryPrivateIpAddresses: assigned }, oldProperties,
      { desiredFromAwsReadback: true }
    );
    expect(writes()).toHaveLength(1);
    expect(afterSuccess).toEqual([]);
    expect(writes()[0]!.input.PatchDocument).toContain(assigned[0]!);
    expect(result.attributes?.['SecondaryPrivateIpAddresses']).toHaveLength(1);
  });

  it.each([false, true])('does not poll outside a read-back clear (read-back: %s)', async (readback) => {
    const { provider, afterSuccess, sleep } = serve(STALE);
    await provider.update(
      'Nat',
      ID,
      TYPE,
      readback ? { ...oldProperties, Tags: tags } : desired,
      oldProperties,
      readback ? { desiredFromAwsReadback: true } : undefined
    );

    expect(writes()).toHaveLength(1);
    expect(afterSuccess).toEqual([]);
    expect(sleep).not.toHaveBeenCalled();
  });
});
