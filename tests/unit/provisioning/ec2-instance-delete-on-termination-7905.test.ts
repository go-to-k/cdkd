import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateTagsCommand,
  DeleteTagsCommand,
  DescribeIamInstanceProfileAssociationsCommand,
  DescribeInstancesCommand,
  ModifyInstanceAttributeCommand,
  StartInstancesCommand,
  StopInstancesCommand,
} from '@aws-sdk/client-ec2';

// go-to-k/cdkd#7905: an AWS::EC2::Instance update that removes
// BlockDeviceMappings[].Ebs.DeleteOnTermination (its Ebs kept) used to send
// the create default `true`, arming a volume declared `false` for deletion.
// CloudFormation fails that update and keeps `false` (real A/B, #7683 batch
// 8). An update now never sends a default for the omitted member: a template
// removal is refused before any call, and a rollback revert restores the
// restored record's observed reading, or keeps the live flag with a warning.

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

const logs = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: logs.warn,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: logs.warn,
      error: vi.fn(),
    }),
  };
});

import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { isRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';
import type { UpdateContext } from '../../../src/types/resource.js';

const ID = 'i-0123456789abcdef0';
const MUTATING = [
  StopInstancesCommand,
  StartInstancesCommand,
  ModifyInstanceAttributeCommand,
  CreateTagsCommand,
  DeleteTagsCommand,
];

beforeEach(() => {
  vi.clearAllMocks();
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof DescribeInstancesCommand) {
      return Promise.resolve({
        Reservations: [{ Instances: [{ InstanceId: ID, State: { Name: 'running' }, RootDeviceType: 'ebs', VpcId: 'vpc-1' }] }],
      });
    }
    if (command instanceof DescribeIamInstanceProfileAssociationsCommand) {
      return Promise.resolve({ IamInstanceProfileAssociations: [] });
    }
    return Promise.resolve({});
  });
});

const mutatingCalls = () =>
  mockSend.mock.calls
    .map((c) => c[0])
    .filter((cmd) => MUTATING.some((K) => cmd instanceof K))
    .map((cmd) => ({ name: (cmd as object).constructor.name, input: (cmd as { input: unknown }).input }));

/** The DeleteOnTermination values sent per device, across every ModifyInstanceAttribute. */
const sentFlags = (): Array<[string, unknown]> =>
  mockSend.mock.calls
    .map((c) => c[0])
    .filter((cmd) => cmd instanceof ModifyInstanceAttributeCommand)
    .flatMap((cmd) =>
      ((cmd as ModifyInstanceAttributeCommand).input.BlockDeviceMappings ?? []).map(
        (m) => [m.DeviceName!, m.Ebs?.DeleteOnTermination] as [string, unknown]
      )
    );

const BASE = { ImageId: 'ami-1', InstanceType: 't3.nano', SubnetId: 'subnet-1' };
const OMIT = Symbol('omit');
const bag = (...dots: unknown[]) => ({
  ...BASE,
  BlockDeviceMappings: dots.map((dot, i) => ({
    DeviceName: `/dev/sd${String.fromCharCode(102 + i)}`,
    Ebs: { VolumeSize: 8, VolumeType: 'gp3', ...(dot !== OMIT && { DeleteOnTermination: dot }) },
  })),
});
const observed = (...dots: unknown[]) => ({
  BlockDeviceMappings: dots.map((dot, i) => ({
    DeviceName: `/dev/sd${String.fromCharCode(102 + i)}`,
    Ebs: { VolumeSize: 8, VolumeType: 'gp3', ...(dot !== OMIT && { DeleteOnTermination: dot }) },
  })),
});

async function update(
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  context?: UpdateContext
) {
  return new EC2Provider().update('Inst', ID, 'AWS::EC2::Instance', desired, previous, context);
}

const FORWARD: UpdateContext = { changedProperties: new Set(['BlockDeviceMappings']) } as UpdateContext;
const replay = (restored?: Record<string, unknown>): UpdateContext =>
  ({
    changedProperties: new Set(['BlockDeviceMappings']),
    replayingState: true,
    restoredObservedProperties: restored,
  }) as UpdateContext;

describe('a template that removes DeleteOnTermination (#7905)', () => {
  it.each([
    ['false (the measured case)', false],
    ['true (measured too)', true],
    ["the string 'false'", 'false'],
    ["the string 'TRUE'", 'TRUE'],
    ['an unreadable value', 'yes'],
  ])('refuses the removal of %s before any mutating call, as CloudFormation fails it', async (_n, was) => {
    const err = await update(bag(OMIT), bag(was), FORWARD).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(
      /BlockDeviceMappings Ebs\.DeleteOnTermination of \/dev\/sdf was removed from the template, and CloudFormation fails that update/
    );
    expect(isRefusedBeforeApplying(err, 'Inst')).toBe(true);
    expect(mutatingCalls()).toEqual([]);
  });

  it('refuses with no context too (a direct call compares the two bags)', async () => {
    await expect(update(bag(OMIT), bag(false))).rejects.toThrow(/was removed from the template/);
    expect(mutatingCalls()).toEqual([]);
  });

  it('names every refused device, and applies the declared flip of none', async () => {
    await expect(update(bag(OMIT, true, OMIT, OMIT), bag(false, false, 'false', true), FORWARD)).rejects.toThrow(
      /of \/dev\/sdf, \/dev\/sdh, \/dev\/sdi was removed/
    );
    expect(mutatingCalls()).toEqual([]);
  });

  it('a record that never declared it is no removal: nothing is sent', async () => {
    await update({ ...bag(OMIT), Tags: [{ Key: 'k', Value: 'v' }] }, bag(OMIT), FORWARD);
    expect(sentFlags()).toEqual([]);
  });

  it('drift --revert (desired from the readback) is never refused and sends nothing', async () => {
    await update(bag(OMIT), bag(false), { desiredFromAwsReadback: true } as UpdateContext);
    expect(sentFlags()).toEqual([]);
  });
});

describe('a declared DeleteOnTermination', () => {
  it.each([
    [false, OMIT, [['/dev/sdf', false]]],
    // A record without the member may follow a rollback that kept or restored
    // a value, so an explicit `true` against none is sent, not assumed.
    [true, OMIT, [['/dev/sdf', true]]],
    [true, false, [['/dev/sdf', true]]],
    ['true', true, []],
    ['FALSE', false, []],
  ])('desired %s over recorded %s sends %j', async (want, had, expected) => {
    await update(bag(want), bag(had), FORWARD);
    expect(sentFlags()).toEqual(expected);
  });

  it('refuses a value that is neither true nor false, before any call', async () => {
    await expect(update(bag('yes'), bag(true), FORWARD)).rejects.toThrow(
      /Ebs\.DeleteOnTermination of \/dev\/sdf is neither true nor false/
    );
    expect(mutatingCalls()).toEqual([]);
  });
});

describe('a rollback revert to a record without DeleteOnTermination', () => {
  it('restores the observed reading of the restored record', async () => {
    await update(bag(OMIT), bag(false), replay(observed(true)));
    expect(sentFlags()).toEqual([['/dev/sdf', true]]);
    expect(logs.warn).not.toHaveBeenCalled();
  });

  it('sends nothing when the reading equals what the failed deploy declared', async () => {
    await update(bag(OMIT), bag(false), replay(observed(false)));
    expect(sentFlags()).toEqual([]);
  });

  it('matches the reading by device name, not position', async () => {
    const restored = { BlockDeviceMappings: [...observed(OMIT, true).BlockDeviceMappings].reverse() };
    restored.BlockDeviceMappings[0]!.DeviceName = '/dev/sdg';
    restored.BlockDeviceMappings[1]!.DeviceName = '/dev/sdf';
    restored.BlockDeviceMappings[1]!.Ebs = { DeleteOnTermination: false } as never;
    await update(bag(OMIT, OMIT), bag(true, OMIT), replay(restored));
    expect(sentFlags()).toEqual([['/dev/sdf', false]]);
  });

  it.each([
    ['no snapshot', undefined],
    ['a snapshot without the list', {}],
    ['a snapshot without the device', { BlockDeviceMappings: [{ DeviceName: '/dev/sdz', Ebs: { DeleteOnTermination: true } }] }],
    ['the device twice', { BlockDeviceMappings: [...observed(true).BlockDeviceMappings, ...observed(false).BlockDeviceMappings] }],
    ['a string reading', observed('true')],
    ['a redaction mask', observed('***')],
    ['no reading', observed(OMIT)],
  ])('with %s keeps the live flag and warns', async (_n, restored) => {
    await update(bag(OMIT), bag(false), replay(restored as Record<string, unknown> | undefined));
    expect(sentFlags()).toEqual([]);
    expect(logs.warn).toHaveBeenCalledTimes(1);
    expect(String(logs.warn.mock.calls[0]![0])).toMatch(
      /declares no readable BlockDeviceMappings Ebs\.DeleteOnTermination for \/dev\/sdf.*leaves it at the value the failed deploy set/
    );
  });

  it('a failed record that declared none changed nothing: nothing is sent, no warning', async () => {
    await update(bag(OMIT), bag(OMIT), replay(observed(false)));
    expect(sentFlags()).toEqual([]);
    expect(logs.warn).not.toHaveBeenCalled();
  });
});

// The mechanism's input space: every recorded spelling × every desired
// omission × every caller. No call may ever carry a DeleteOnTermination that
// is neither declared by the desired side nor read from the restored snapshot.
describe('generated: an omitted DeleteOnTermination is never sent as a default', () => {
  const RECORDED = [OMIT, true, false, 'true', 'false', 'TRUE'];
  // OMIT / null: the member removed; 'yes': a declared value that reads as
  // neither boolean.
  const DESIRED_OMITTED = [OMIT, null, 'yes'];
  const SNAPSHOTS: Array<[string, Record<string, unknown> | undefined, boolean | undefined]> = [
    ['no snapshot', undefined, undefined],
    ['observed true', observed(true), true],
    ['observed false', observed(false), false],
    ['observed mask', observed('***'), undefined],
  ];
  const CALLERS: Array<[string, (s: Record<string, unknown> | undefined) => UpdateContext | undefined]> = [
    ['forward', () => FORWARD],
    ['direct', () => undefined],
    ['replay', (s) => replay(s)],
    ['drift-revert', () => ({ desiredFromAwsReadback: true }) as UpdateContext],
  ];
  const cases = RECORDED.flatMap((rec) =>
    DESIRED_OMITTED.flatMap((des) =>
      SNAPSHOTS.flatMap(([sn, snap, obs]) =>
        CALLERS.map(([cn, ctx]) => ({ rec, des, sn, snap, obs, cn, ctx }))
      )
    )
  );

  it('covers the whole space', () => {
    expect(cases.length).toBe(RECORDED.length * DESIRED_OMITTED.length * SNAPSHOTS.length * CALLERS.length);
  });

  it.each(cases.map((c) => [`${String(c.rec)} -> ${String(c.des)} | ${c.cn} | ${c.sn}`, c]))(
    '%s',
    async (_n, c) => {
      const desired = bag(c.des);
      const previous = bag(c.rec);
      const result = await update(desired, previous, c.ctx(c.snap)).then(
        () => 'ok',
        (e: unknown) => e
      );
      const declaredBefore = c.rec !== OMIT;
      const unreadable = c.des === 'yes';
      const forwardRemoval = declaredBefore && (c.cn === 'forward' || c.cn === 'direct');
      // An unreadable desired value is refused everywhere but a rollback.
      if (forwardRemoval || (unreadable && (c.cn === 'forward' || c.cn === 'direct'))) {
        expect(isRefusedBeforeApplying(result, 'Inst')).toBe(true);
        expect(mutatingCalls()).toEqual([]);
        return;
      }
      expect(result).toBe('ok');
      const sent = sentFlags();
      if (c.cn === 'replay' && (declaredBefore || unreadable) && c.obs !== undefined) {
        // Only ever the snapshot's reading, and only when it differs from
        // the failed record's (a record without one always differs).
        const had = declaredBefore ? String(c.rec).toLowerCase() === 'true' : undefined;
        expect(sent).toEqual(c.obs === had ? [] : [['/dev/sdf', c.obs]]);
      } else {
        expect(sent).toEqual([]);
      }
    }
  );
});

describe('a rollback revert to a record declaring an unreadable value', () => {
  it('is not refused: it restores the observed reading', async () => {
    await update(bag('yes'), bag(false), replay(observed(true)));
    expect(sentFlags()).toEqual([['/dev/sdf', true]]);
  });

  it('with no usable reading, sends nothing and warns', async () => {
    await update(bag('yes'), bag(false), replay(undefined));
    expect(sentFlags()).toEqual([]);
    expect(logs.warn).toHaveBeenCalledTimes(1);
  });
});

describe('create: an unreadable declared DeleteOnTermination (#7905)', () => {
  const ebsBag = (dot: unknown) => ({
    BlockDeviceMappings: [
      { DeviceName: '/dev/sdf', Ebs: { VolumeSize: 8, ...(dot !== OMIT && { DeleteOnTermination: dot }) } },
    ],
  });
  const build = (dot: unknown, warn?: (m: string) => void) =>
    new EC2Provider().buildBlockDeviceMappings(ebsBag(dot), 'Inst', warn)?.[0]?.Ebs?.DeleteOnTermination;

  it.each([['0'], ['no'], ['yes'], [1], [{}]])('refuses %j on the template path', (dot) => {
    expect(() => build(dot)).toThrow(
      /BlockDeviceMappings\[0\]\.Ebs\.DeleteOnTermination is a \w+ that is neither true nor false/
    );
  });

  it.each([
    [OMIT, true],
    [null, true],
    [true, true],
    [false, false],
    ['false', false],
    ['FALSE', false],
    ['True', true],
  ])('%s launches with %s', (dot, want) => {
    expect(build(dot)).toBe(want);
  });

  it('a state-record replay warns and launches with the default instead', () => {
    const warn = vi.fn();
    expect(build('no', warn)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/neither true nor false.*launched with DeleteOnTermination true/));
  });

  it('create() refuses before RunInstances on the template path', async () => {
    await expect(
      new EC2Provider().create('Inst', 'AWS::EC2::Instance', { ...BASE, ...ebsBag('no') })
    ).rejects.toThrow(/neither true nor false/);
    expect(mockSend).not.toHaveBeenCalled();
  });
});

describe('drift --revert over a state bag declaring an unreadable value', () => {
  it('is not refused and sends nothing for that device', async () => {
    await update(bag('yes'), bag(false), { desiredFromAwsReadback: true } as UpdateContext);
    expect(sentFlags()).toEqual([]);
  });
});

describe('create: Encrypted reads case-insensitively, like DeleteOnTermination', () => {
  const enc = (v: unknown) =>
    new EC2Provider().buildBlockDeviceMappings(
      { BlockDeviceMappings: [{ DeviceName: '/dev/sdf', Ebs: { VolumeSize: 8, Encrypted: v } }] },
      'Inst'
    )?.[0]?.Ebs?.Encrypted;

  it.each([
    ['True', true],
    ['FALSE', false],
    ['true', true],
    [false, false],
  ])('%s -> %s', (v, want) => {
    expect(enc(v)).toBe(want);
  });

  it('still refuses a value that is neither', () => {
    expect(() => enc('yes')).toThrow(/Encrypted is a string that is neither true nor false/);
  });
});
