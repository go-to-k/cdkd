import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { ccSend, latticeSend, latticeClient, warn } = vi.hoisted(() => ({
  ccSend: vi.fn(),
  latticeSend: vi.fn(),
  latticeClient: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: ccSend, config: { region: () => Promise.resolve('us-west-2') } },
    cloudFormation: {
      send: () =>
        Promise.resolve({
          Schema: JSON.stringify({
            createOnlyProperties: [],
            writeOnlyProperties: [],
            readOnlyProperties: [],
          }),
        }),
    },
  }),
}));

vi.mock('@aws-sdk/client-vpc-lattice', () => ({
  VPCLatticeClient: class {
    constructor(config: unknown) {
      latticeClient(config);
    }
    send = latticeSend;
    destroy = vi.fn();
  },
  ListTargetsCommand: class ListTargetsCommand {
    constructor(readonly input: Record<string, unknown>) {}
  },
  RegisterTargetsCommand: class RegisterTargetsCommand {
    constructor(readonly input: Record<string, unknown>) {}
  },
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), child: () => child };
  return { getLogger: () => child };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { confirmedUpdate } from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import { interruptWatchTestSeam, resetInterruptWatchLatch } from '../../../src/provisioning/interrupt-watch.js';
import { CC_SILENT_NOOP_TAG } from '../../../src/provisioning/cloud-control/unapplied-update.js';

const TYPE = 'AWS::VpcLattice::TargetGroup';
const ARN = 'arn:aws:vpc-lattice:us-west-2:123456789012:targetgroup/tg-0123456789abcdef0';
const KEPT = { Id: '10.0.0.1', Port: 80 };
const TAKEN_OFF = { Id: '10.0.0.2', Port: 80 };

function serve(live: Record<string, unknown>): void {
  ccSend.mockImplementation(async (command: { constructor: { name: string } }) => {
    switch (command.constructor.name) {
      case 'UpdateResourceCommand':
        return { ProgressEvent: { RequestToken: 'tok', OperationStatus: 'IN_PROGRESS' } };
      case 'GetResourceRequestStatusCommand':
        return { ProgressEvent: { OperationStatus: 'SUCCESS' } };
      case 'GetResourceCommand':
        return { ResourceDescription: { Properties: JSON.stringify(live) } };
      default:
        return {};
    }
  });
}

const status = (target: { Id: string; Port: number }, state: string) => ({
  id: target.Id,
  port: target.Port,
  status: state,
});

const takeOff = (context?: { desiredFromAwsReadback: true }) =>
  new CloudControlProvider().update(
    'Tg',
    ARN,
    TYPE,
    { Targets: [KEPT] },
    { Targets: [KEPT, TAKEN_OFF] },
    context
  );
const warned = (): string => warn.mock.calls.map((call) => String(call[0])).join('\n');

describe('a VPC Lattice target AWS is still draining (go-to-k/cdkd#9083)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearCreateOnlyPropertiesCache();
    serve({ Arn: ARN, Targets: [KEPT, TAKEN_OFF] });
    latticeSend.mockResolvedValue({
      items: [status(KEPT, 'HEALTHY'), status(TAKEN_OFF, 'DRAINING')],
    });
  });

  it('counts as taken off by a revert', async () => {
    const result = await takeOff({ desiredFromAwsReadback: true });
    expect(result.leftUnsettled).toBeUndefined();
    expect(warned()).not.toContain(CC_SILENT_NOOP_TAG);
  });

  it('counts as taken off by a deploy', async () => {
    const result = await takeOff();
    expect(result.leftUnsettled).toBeUndefined();
    expect(result.effectiveProperties).toBeUndefined();
    expect(warned()).not.toContain(CC_SILENT_NOOP_TAG);
    expect(latticeClient).toHaveBeenCalledWith(expect.objectContaining({ region: 'us-west-2' }));
  });

  it('is found on a later page', async () => {
    latticeSend
      .mockResolvedValueOnce({ items: [status(KEPT, 'HEALTHY')], nextToken: 'next' })
      .mockResolvedValueOnce({ items: [status(TAKEN_OFF, 'DRAINING')] });
    await takeOff({ desiredFromAwsReadback: true });
    expect(latticeSend.mock.calls[1]![0].input).toMatchObject({ nextToken: 'next' });
  });

  it.each([
    ['is still registered', { items: [status(KEPT, 'HEALTHY'), status(TAKEN_OFF, 'UNUSED')] }],
    [
      'drains on another port only',
      {
        items: [
          { id: TAKEN_OFF.Id, port: 81, status: 'DRAINING' },
          status(TAKEN_OFF, 'HEALTHY'),
        ],
      },
    ],
  ])('fails the revert where the target %s', async (_name, listed) => {
    latticeSend.mockResolvedValue(listed);
    await expect(takeOff({ desiredFromAwsReadback: true })).rejects.toThrow(CC_SILENT_NOOP_TAG);
  });

  it('fails the revert where the states cannot be read', async () => {
    latticeSend.mockRejectedValue(new Error('AccessDeniedException'));
    await expect(takeOff({ desiredFromAwsReadback: true })).rejects.toThrow(CC_SILENT_NOOP_TAG);
  });

  it('does not hide another target that is still registered', async () => {
    const other = { Id: '10.0.0.3', Port: 80 };
    serve({ Arn: ARN, Targets: [KEPT, TAKEN_OFF, other] });
    latticeSend.mockResolvedValue({
      items: [status(KEPT, 'HEALTHY'), status(TAKEN_OFF, 'DRAINING'), status(other, 'HEALTHY')],
    });
    const result = await new CloudControlProvider().update(
      'Tg',
      ARN,
      TYPE,
      { Targets: [KEPT] },
      { Targets: [KEPT, TAKEN_OFF, other] }
    );
    expect(result.leftUnsettled).toEqual(['Targets']);
    expect(warned()).toContain(CC_SILENT_NOOP_TAG);
  });

  it('does not hide a target without a port that is still registered', async () => {
    serve({ Arn: ARN, Config: { Port: 80 }, Targets: [KEPT, TAKEN_OFF] });
    latticeSend.mockResolvedValue({ items: [status(KEPT, 'HEALTHY'), status(TAKEN_OFF, 'HEALTHY')] });
    const result = await new CloudControlProvider().update(
      'Tg',
      ARN,
      TYPE,
      { Targets: [{ Id: KEPT.Id }] },
      { Targets: [{ Id: KEPT.Id }, { Id: TAKEN_OFF.Id }] }
    );
    expect(result.leftUnsettled).toEqual(['Targets']);
    expect(latticeSend).toHaveBeenCalledTimes(1);
  });

  it('asks nothing where the targets do not change', async () => {
    await new CloudControlProvider().update(
      'Tg',
      ARN,
      TYPE,
      { Name: 'b', Targets: [KEPT] },
      { Name: 'a', Targets: [KEPT] }
    );
    expect(latticeSend).not.toHaveBeenCalled();
  });

  describe('that the update declares again', () => {
    beforeEach(() => serve({ Arn: ARN, Config: { Port: 80 }, Targets: [KEPT, TAKEN_OFF] }));
    const again = (target: object = TAKEN_OFF, context?: Parameters<typeof takeOff>[0]) =>
      new CloudControlProvider().update(
        'Tg',
        ARN,
        TYPE,
        { Config: { Port: 80 }, Targets: [KEPT, target] },
        { Config: { Port: 80 }, Targets: [KEPT] },
        context
      );
    const answer = (register: () => unknown) =>
      latticeSend.mockImplementation(async (command: { constructor: { name: string } }) =>
        command.constructor.name === 'RegisterTargetsCommand'
          ? register()
          : { items: [status(KEPT, 'HEALTHY'), status(TAKEN_OFF, 'DRAINING')] }
      );
    const registered = () =>
      latticeSend.mock.calls
        .filter(([command]) => command.constructor.name === 'RegisterTargetsCommand')
        .map(([command]) => command.input);

    it.each([
      ['with its port', TAKEN_OFF],
      ['with the port of its group', { Id: TAKEN_OFF.Id }],
    ])('is registered again, %s', async (_name, target) => {
      answer(() => ({ unsuccessful: [] }));
      const result = await again(target);
      expect(registered()).toEqual([
        { targetGroupIdentifier: ARN, targets: [{ id: TAKEN_OFF.Id, port: 80 }] },
      ]);
      expect(result.leftUnsettled).toBeUndefined();
    });

    it.each([
      [
        'refuses it',
        () => ({ unsuccessful: [{ id: TAKEN_OFF.Id, failureMessage: 'AccessDeniedException' }] }),
      ],
      [
        'fails',
        () => {
          throw new Error('AccessDeniedException');
        },
      ],
    ])('is sent again by the next deploy where AWS %s', async (_name, register) => {
      answer(register);
      const result = await again();
      expect(result.leftUnsettled).toEqual(['Targets']);
      expect(result.effectiveProperties).toMatchObject({ Targets: [KEPT] });
      expect(warned()).toContain('AccessDeniedException');
    });

    it('is not taken as registered where the states cannot be read', async () => {
      latticeSend.mockRejectedValue(new Error('InternalServerException'));
      const result = await again();
      expect(result.leftUnsettled).toEqual(['Targets']);
      expect(warned()).toContain('InternalServerException');
    });

    it('fails a revert where AWS refuses it', async () => {
      answer(() => ({ unsuccessful: [{ id: TAKEN_OFF.Id }] }));
      await expect(again(TAKEN_OFF, { desiredFromAwsReadback: true })).rejects.toThrow(
        CC_SILENT_NOOP_TAG
      );
    });
  });

  it('is registered again where the drain ended before the states are read', async () => {
    latticeSend.mockImplementation(async (command: { constructor: { name: string } }) =>
      command.constructor.name === 'RegisterTargetsCommand'
        ? { unsuccessful: [] }
        : { items: [status(KEPT, 'HEALTHY')] }
    );
    await new CloudControlProvider().update(
      'Tg',
      ARN,
      TYPE,
      { Targets: [KEPT, TAKEN_OFF] },
      { Targets: [KEPT] }
    );
    expect(latticeSend.mock.calls.at(-1)![0].input).toEqual({
      targetGroupIdentifier: ARN,
      targets: [{ id: TAKEN_OFF.Id, port: 80 }],
    });
  });

  // The property twin of AppliedIsTrue and NoFalseNoop in specs/tla/lattice-target-drain.
  const STATES = ['HEALTHY', 'DRAINING', undefined] as const;
  it.each(
    STATES.flatMap((state) => [true, false].map((wanted) => [wanted, state ?? 'gone', state] as const))
  )('wanted %s, AWS says %s: the verdict is the state AWS ends in', async (wanted, _name, state) => {
    let held = state === 'HEALTHY';
    serve({ Arn: ARN, Targets: state === undefined ? [KEPT] : [KEPT, TAKEN_OFF] });
    latticeSend.mockImplementation(async (command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'RegisterTargetsCommand') {
        held = true;
        return { unsuccessful: [] };
      }
      return {
        items: [status(KEPT, 'HEALTHY'), ...(state === undefined ? [] : [status(TAKEN_OFF, state)])],
      };
    });
    const [on, off] = [{ Targets: [KEPT, TAKEN_OFF] }, { Targets: [KEPT] }];
    const result = await new CloudControlProvider().update(
      'Tg',
      ARN,
      TYPE,
      wanted ? on : off,
      wanted ? off : on
    );
    expect(result.leftUnsettled === undefined).toBe(held === wanted);
    expect(held || !wanted).toBe(true);
  });

  describe('while its group is deleted', () => {
    const deleted = () =>
      ccSend.mock.calls.filter(([command]) => command.constructor.name === 'DeleteResourceCommand');
    const remove = (type = TYPE) => {
      const provider = new CloudControlProvider();
      const sleep = vi
        .spyOn(provider as unknown as { sleep: (ms: number) => Promise<void> }, 'sleep')
        .mockResolvedValue(undefined);
      ccSend.mockImplementation(async (command: { constructor: { name: string } }) =>
        command.constructor.name === 'GetResourceCommand'
          ? { ResourceDescription: { Properties: '{}' } }
          : { ProgressEvent: { RequestToken: 'tok', OperationStatus: 'SUCCESS' } }
      );
      return { sleep, done: provider.delete('Tg', ARN, type, {}) };
    };

    it('is waited for before the delete is sent', async () => {
      latticeSend.mockReset();
      latticeSend
        .mockImplementationOnce(async () => {
          expect(deleted()).toHaveLength(0);
          return { items: [status(TAKEN_OFF, 'DRAINING')] };
        })
        .mockImplementationOnce(async () => {
          expect(deleted()).toHaveLength(0);
          return { items: [status(KEPT, 'HEALTHY')] };
        });
      const { sleep, done } = remove();
      await done;
      expect(latticeSend).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalled();
      expect(deleted()).toHaveLength(1);
    });

    it('ends the delete with a named reason where it does not drain in 5 minutes', async () => {
      let now = 0;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      latticeSend.mockImplementation(async () => {
        now += 2_000;
        return { items: [status(TAKEN_OFF, 'DRAINING')] };
      });
      try {
        const { sleep, done } = remove();
        sleep.mockImplementation(async (ms) => {
          now += ms;
        });
        await expect(done).rejects.toThrow(/still draining its targets after 5 minutes/);
        expect(now).toBeLessThan(310_000);
        expect(deleted()).toHaveLength(0);
      } finally {
        clock.mockRestore();
      }
    });

    it('is read again after a throttled read', async () => {
      latticeSend.mockReset();
      latticeSend
        .mockResolvedValueOnce({ items: [status(TAKEN_OFF, 'DRAINING')] })
        .mockRejectedValueOnce(
          Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })
        )
        .mockResolvedValueOnce({ items: [] });
      await remove().done;
      expect(latticeSend).toHaveBeenCalledTimes(3);
      expect(deleted()).toHaveLength(1);
    });

    it('does not hold the delete where the states cannot be read', async () => {
      latticeSend.mockRejectedValue(new Error('AccessDeniedException'));
      await remove().done;
      expect(deleted()).toHaveLength(1);
    });

    it.each([
      ['finds it gone', () => ({ items: [] })],
      [
        'is refused',
        () => {
          throw new Error('ExpiredTokenException');
        },
      ],
    ])('sends no delete after Ctrl-C during the read that %s', async (_name, read) => {
      interruptWatchTestSeam.commandOwnsInterrupts = () => true;
      resetInterruptWatchLatch();
      const keep = vi.fn();
      process.on('SIGINT', keep);
      latticeSend.mockReset();
      latticeSend
        .mockResolvedValueOnce({ items: [status(TAKEN_OFF, 'DRAINING')] })
        .mockImplementationOnce(async () => {
          process.emit('SIGINT');
          return read();
        });
      try {
        await expect(remove().done).rejects.toThrow(/interrupted by user \(SIGINT\)/);
        expect(deleted()).toHaveLength(0);
      } finally {
        process.off('SIGINT', keep);
        delete interruptWatchTestSeam.commandOwnsInterrupts;
        resetInterruptWatchLatch();
      }
    });

    it('sends no delete after Ctrl-C', async () => {
      interruptWatchTestSeam.commandOwnsInterrupts = () => true;
      resetInterruptWatchLatch();
      const keep = vi.fn();
      process.on('SIGINT', keep);
      try {
        const { sleep, done } = remove();
        sleep.mockImplementation(async () => {
          process.emit('SIGINT');
        });
        await expect(done).rejects.toThrow(/interrupted by user \(SIGINT\)/);
        expect(deleted()).toHaveLength(0);
      } finally {
        process.off('SIGINT', keep);
        delete interruptWatchTestSeam.commandOwnsInterrupts;
        resetInterruptWatchLatch();
      }
    });

    it('costs another type nothing', async () => {
      await remove('AWS::Demo::Group').done;
      expect(latticeSend).not.toHaveBeenCalled();
    });
  });

  it('does not confirm a re-sent list', async () => {
    const read = vi.fn().mockResolvedValue({ Targets: [KEPT, TAKEN_OFF] });
    vi.useFakeTimers();
    try {
      const done = confirmedUpdate(
        {
          readCcResourceModel: read,
          sleep: async (ms) => {
            vi.advanceTimersByTime(ms);
          },
          cloudControlClient: { config: { region: () => Promise.resolve('us-west-2') } },
        },
        {
          logicalId: 'Tg',
          resourceType: TYPE,
          physicalId: ARN,
          desired: { Targets: [KEPT, TAKEN_OFF] },
          previous: { Targets: [KEPT] },
          context: { unsettledProperties: new Set(['Targets']) },
          log: { debug: vi.fn(), warn: vi.fn() } as never,
        },
        async () => ({ physicalId: ARN, wasReplaced: false })
      );
      expect((await done).leftUnsettled).toEqual(['Targets']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not in what drift compares or a snapshot stores', async () => {
    const read = await new CloudControlProvider().readCurrentState(ARN, 'Tg', TYPE, {
      Targets: [KEPT],
    });
    expect(read).toMatchObject({ Targets: [KEPT] });
  });

  it('leaves an empty list where every target drains', async () => {
    latticeSend.mockResolvedValue({
      items: [status(KEPT, 'DRAINING'), status(TAKEN_OFF, 'DRAINING')],
    });
    const read = await new CloudControlProvider().readCurrentState(ARN, 'Tg', TYPE, {});
    expect(read).toMatchObject({ Targets: [] });
  });

  it.each([
    ['a group without targets', TYPE, { Targets: [] }],
    ['another type', 'AWS::Demo::Group', { Targets: [KEPT] }],
  ])('asks nothing for %s', async (_name, type, live) => {
    serve(live);
    await new CloudControlProvider().readCurrentState(ARN, 'Tg', type, {});
    expect(latticeSend).not.toHaveBeenCalled();
  });
});
