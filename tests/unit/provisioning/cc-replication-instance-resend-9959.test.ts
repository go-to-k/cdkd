import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { REPLICATION_INSTANCE_TYPE } from '../../../src/provisioning/cloud-control/replication-instance-resend.js';
import {
  beginCommandInterruptScope,
  endCommandInterruptScope,
} from '../../../src/provisioning/interrupt-watch.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';

const { cc, cfn } = vi.hoisted(() => ({ cc: vi.fn(), cfn: vi.fn() }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: cc, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: cfn },
  }),
}));

/**
 * go-to-k/cdkd#9959, on the handler as measured on 2027-01-01: it waits about 640 s for the
 * instance and then reports an InternalFailure. DMS refuses a change while it applies another, and
 * the handler then waits all the same and reports success without having changed anything.
 */
type Bag = Record<string, unknown>;
type Command = { constructor: { name: string }; input: Bag };

const HANDLER_WAIT_S = 640;
const ID = 'arn:aws:dms:us-east-1:123456789012:rep:A';
const instance = (cls: string, over: Bag = {}): Bag => ({
  ReplicationInstanceClass: cls,
  AllocatedStorage: 20,
  MultiAZ: false,
  ...over,
});

let live: Bag;
/** The change DMS applies now, and when it ends. */
let applying: { model: Bag; until: number } | undefined;
/** How long DMS applies a change, in seconds. */
let applyS: number;
let sends: number;
let accepted: number;
let request: { started: number; quick?: string };

const now = (): number => Date.now() / 1000;
function settle(): void {
  if (applying !== undefined && now() >= applying.until) {
    live = applying.model;
    applying = undefined;
  }
}

function newProvider(): CloudControlProvider {
  const provider = new CloudControlProvider();
  provider.sleep = (ms) => {
    vi.setSystemTime(Date.now() + ms);
    return Promise.resolve();
  };
  return provider;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  clearCreateOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearWriteOnlyPropertiesCache();
  [live, applying, applyS, sends, accepted] = [instance('dms.t3.small'), undefined, 900, 0, 0];
  let quick: string | undefined;
  cfn.mockRejectedValue(new Error('no DescribeType here'));
  cc.mockImplementation(({ constructor, input }: Command) => {
    settle();
    switch (constructor.name) {
      case 'GetResourceCommand':
        return Promise.resolve({
          ResourceDescription: { Identifier: ID, Properties: JSON.stringify(live) },
        });
      case 'UpdateResourceCommand': {
        sends++;
        quick = live['quickFailure'] as string | undefined;
        request = { started: now(), ...(quick !== undefined && { quick }) };
        if (applying === undefined && quick === undefined) {
          const model = { ...live };
          for (const op of JSON.parse(input['PatchDocument'] as string) as Bag[])
            model[(op['path'] as string).slice(1)] = op['value'];
          accepted++;
          applying = { model, until: now() + applyS };
        }
        return Promise.resolve({ ProgressEvent: { RequestToken: `t-${sends}` } });
      }
      default: {
        const failed = request.quick !== undefined || now() - request.started >= HANDLER_WAIT_S;
        const OperationStatus =
          failed && (applying !== undefined || request.quick !== undefined)
            ? 'FAILED'
            : applying !== undefined
              ? 'IN_PROGRESS'
              : 'SUCCESS';
        return Promise.resolve({
          ProgressEvent: {
            OperationStatus,
            Identifier: ID,
            ...(OperationStatus === 'FAILED' && {
              ErrorCode: request.quick ?? 'InternalFailure',
              StatusMessage: 'Internal Failure',
            }),
          },
        });
      }
    }
  });
});
afterEach(() => {
  vi.useRealTimers();
});

const update = (desired: Bag, previous: Bag, type = REPLICATION_INSTANCE_TYPE) =>
  newProvider().update('Ri', ID, type, desired, previous);

describe('a replication instance that changes for longer than its handler waits (go-to-k/cdkd#9959)', () => {
  it('waits for DMS, which takes the change once', async () => {
    await update(instance('dms.t3.medium'), instance('dms.t3.small'));
    expect(live['ReplicationInstanceClass']).toBe('dms.t3.medium');
    expect([sends, accepted]).toEqual([2, 1]);
  });

  it('sends once when the handler outwaits DMS', async () => {
    applyS = 300;
    await update(instance('dms.t3.medium'), instance('dms.t3.small'));
    expect([sends, accepted]).toEqual([1, 1]);
  });

  it('applies the change after one that was already running, whatever both take', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 3000 }),
        fc.integer({ min: 1, max: 3000 }),
        fc.constantFrom('dms.t3.small', 'dms.t3.medium', 'dms.t3.large'),
        fc.constantFrom('dms.t3.medium', 'dms.t3.large'),
        async (left, takes, other, wanted) => {
          [live, applyS] = [instance('dms.t3.small'), takes];
          applying = left === 0 ? undefined : { model: instance(other), until: now() + left };
          await update(instance(wanted), instance('dms.t3.small'));
          settle();
          expect(live['ReplicationInstanceClass']).toBe(wanted);
          expect(applying).toBeUndefined();
        }
      ),
      { numRuns: 60 }
    );
  });

  it.each(['InternalFailure', 'InvalidRequest', 'ServiceInternalError'])(
    'reports a %s that comes at once',
    async (code) => {
      live = { ...live, quickFailure: code };
      await expect(update(instance('dms.t3.medium'), instance('dms.t3.small'))).rejects.toThrow();
      expect(sends).toBe(1);
    }
  );

  it('leaves another type alone', async () => {
    await expect(
      update({ Description: 'b' }, { Description: 'a' }, 'AWS::DMS::ReplicationSubnetGroup')
    ).rejects.toThrow('Internal Failure');
    expect(sends).toBe(1);
  });

  it('ends with the failure when DMS never finishes, also without a resource deadline', async () => {
    applyS = Number.POSITIVE_INFINITY;
    const start = now();
    await expect(
      update(instance('dms.t3.medium'), instance('dms.t3.small'))
    ).rejects.toThrow('Internal Failure');
    expect((now() - start) / 60).toBeLessThan(140);
    expect(accepted).toBe(1);
  });

  it('never reports a value AWS does not hold, when another change outlasts the limit', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 6000, max: 9000 }), async (left) => {
        live = instance('dms.t3.small');
        applying = { model: instance('dms.t3.medium'), until: now() + left };
        const reported = await update(instance('dms.t3.large'), instance('dms.t3.small')).then(
          () => true,
          () => false
        );
        settle();
        if (reported) expect(live['ReplicationInstanceClass']).toBe('dms.t3.large');
      }),
      { numRuns: 60 }
    );
  });

  it('sends the update again when AWS does not let cdkd read the instance', async () => {
    const answer = cc.getMockImplementation()!;
    cc.mockImplementation((command: Command) =>
      command.constructor.name === 'GetResourceCommand'
        ? Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }))
        : answer(command)
    );
    applying = { model: instance('dms.t3.medium'), until: now() + 100 };
    applyS = 60;
    await update(instance('dms.t3.large'), instance('dms.t3.small'));
    expect(live['ReplicationInstanceClass']).toBe('dms.t3.large');
  });

  it('sends nothing more after Ctrl-C', async () => {
    beginCommandInterruptScope();
    try {
      const provider = newProvider();
      const sleep = provider.sleep;
      provider.sleep = (ms) => {
        if (now() - request.started > 100) process.emit('SIGINT');
        return sleep(ms);
      };
      await expect(
        provider.update('Ri', ID, REPLICATION_INSTANCE_TYPE, instance('dms.t3.medium'), instance('dms.t3.small'))
      ).rejects.toThrow();
      expect(sends).toBe(1);
    } finally {
      endCommandInterruptScope();
    }
  });

  it('sends an engine version again that DMS refused', async () => {
    live = instance('dms.t3.small', { EngineVersion: '3.4.7' });
    applying = { model: { ...live }, until: now() + 100 };
    await update(
      instance('dms.t3.small', { EngineVersion: '3.5' }),
      instance('dms.t3.small', { EngineVersion: '3.4' })
    );
    expect([sends, accepted]).toEqual([3, 1]);
  });

  it('does not take the tags and the engine version AWS reads back for an unapplied change', async () => {
    applyS = 60;
    live = { ...live, EngineVersion: '3.5.4', Tags: [{ Key: 'aws:x', Value: '1' }] };
    await update(
      instance('dms.t3.small', { Tags: [{ Key: 'a', Value: '2' }], EngineVersion: '3.5' }),
      instance('dms.t3.small', { Tags: [{ Key: 'a', Value: '1' }], EngineVersion: '3.4' })
    );
    expect(sends).toBe(1);
  });

  it('gives up sending a value AWS keeps spelling another way', async () => {
    applyS = 60;
    const spelled = (window: string) => instance('dms.t3.small', { PreferredMaintenanceWindow: window });
    const provider = newProvider();
    const answer = cc.getMockImplementation()!;
    cc.mockImplementation(async (command: Command) => {
      const out = (await answer(command)) as { ResourceDescription?: { Properties: string } };
      if (out.ResourceDescription !== undefined)
        out.ResourceDescription.Properties = JSON.stringify(spelled('another'));
      return out;
    });
    await provider.update('Ri', ID, REPLICATION_INSTANCE_TYPE, spelled('tue:03:00-tue:04:00'), spelled('mon:03:00-mon:04:00'));
    expect(sends).toBe(3);
  });
});
