/**
 * go-to-k/cdkd#9815: which reads right after a deploy show what it sent. The drift comparison folds
 * a default AWS filled in and another spelling; a stale value must not pass by the same folds.
 */
import { describe, expect, it } from 'vite-plus/test';
import { markUnappliedSentKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { droppedMembers, withoutFilledInEntries } from '../../../src/deployment/aws-filled-members.js';
import {
  sentValueComparator,
  sentValueUnheld,
  unsettledAfterUpdate,
} from '../../../src/deployment/unsettled-convergence.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { loadProviderRegistries } from '../_provider-registries.js';

type Bag = Record<string, any>;

const { realAws } = loadProviderRegistries();

async function capture(args: {
  type: string;
  provider?: ResourceProvider;
  previous: Bag;
  before: Bag;
  sent: Bag;
  read: Bag;
  kept?: Bag;
  marks?: string[];
  /** More of the earlier record. */
  prior?: Partial<ResourceState>;
  /** More of the new record. */
  current?: Partial<ResourceState>;
}): Promise<ResourceState> {
  const real = args.provider ?? realAws.getProviderFor({ resourceType: args.type }).provider;
  // Neither may be asked: that is an AWS call.
  const provider = Object.create(real, {
    ownUpdateInTransition: { value: undefined },
    unsettledInTransition: { value: undefined },
  }) as ResourceProvider;
  const base = { physicalId: 'p-1', resourceType: args.type, attributes: {}, dependencies: [] };
  const record = {
    ...base,
    properties: args.sent,
    observedProperties: structuredClone(args.kept ?? args.read),
    ...args.current,
  } as ResourceState;
  const prior = {
    ...base,
    properties: args.previous,
    observedProperties: args.before,
    ...(args.marks && { sentUnshownKeys: args.marks }),
    ...args.prior,
  } as ResourceState;
  await markUnappliedSentKeys(
    { warn: () => {} },
    { provider },
    'R',
    record,
    prior,
    structuredClone(args.read)
  );
  return record;
}

const ECS = 'AWS::ECS::Service';
const connect = (port: number, fill = false): Bag => ({
  ServiceConnectConfiguration: {
    Enabled: true,
    Namespace: 'ns',
    Services: [
      {
        PortName: 'web',
        ...(fill && { DiscoveryName: 'web' }),
        ClientAliases: [{ Port: port, ...(fill && { DnsName: 'web.ns' }) }],
      },
    ],
  },
});
const volume = (size: number, fill = false): Bag => ({
  VolumeConfigurations: [
    {
      Name: 'data',
      ManagedEBSVolume: {
        RoleArn: 'arn:aws:iam::<ACCOUNT_ID>:role/r',
        SizeInGiB: size,
        ...(fill && { FilesystemType: 'xfs' }),
      },
    },
  ],
});

const EMR = 'AWS::EMR::Cluster';
const ebs = {
  EbsBlockDeviceConfigs: [
    { VolumeSpecification: { VolumeType: 'gp2', SizeInGB: 32 }, VolumesPerInstance: 2 },
  ],
};
const group = (Name: string, count: number, fill: boolean): Bag => ({
  InstanceCount: count,
  InstanceType: 'm5.xlarge',
  Name,
  ...(fill && { Market: 'ON_DEMAND', EbsConfiguration: ebs }),
});
const instances = (count: number, fill = false): Bag => ({
  Instances: {
    MasterInstanceGroup: group('m', 1, fill),
    CoreInstanceGroup: group('c', 1, fill),
    TaskInstanceGroups: [group('t', count, fill)],
    ...(fill && { UnhealthyNodeReplacement: true }),
  },
});

/** The reads are those a real deploy got (us-west-2). */
describe('the read of a real deploy (go-to-k/cdkd#9815)', () => {
  it.each<[string, string, (n: number, fill?: boolean) => Bag]>([
    ['an ECS Service Connect port', ECS, connect],
    ['an ECS managed volume size', ECS, volume],
    ['an EMR task group count', EMR, instances],
  ])('%s: shown when applied, named when stale', async (_what, type, value) => {
    const states = { type, previous: value(1), before: value(1, true), sent: value(2) };
    const applied = await capture({ ...states, read: value(2, true) });
    expect(applied.sentUnshownKeys).toBeUndefined();
    expect(applied.observedProperties).toEqual(value(2, true));
    const stale = await capture({ ...states, read: value(1, true) });
    const key = Object.keys(value(1))[0]!;
    // Proven, though the read before the write shows the filled member too.
    expect(stale.unsettledProperties).toEqual([key]);
  });

  it('names a Service Connect alias name the template dropped', async () => {
    const record = await capture({
      type: ECS,
      previous: connect(1, true),
      before: connect(1, true),
      sent: connect(2),
      read: connect(2, true),
    });
    expect(record.sentUnshownKeys).toEqual(['ServiceConnectConfiguration']);
  });
});

/** AWS lower-cases `Name` and answers `Flag: 'DEFAULT'` where none is set; drift folds both. */
const folding = {
  canonicalizeDriftProperties: (_type: string, properties: Bag): Bag => {
    const fold = (value: any): any => {
      if (Array.isArray(value)) return value.map(fold);
      const { Flag, ...rest } = value as Bag;
      return {
        ...rest,
        Name: rest['Name'].toLowerCase(),
        ...(Flag !== undefined && Flag !== 'DEFAULT' && { Flag }),
      };
    };
    return Object.fromEntries(Object.entries(properties).map(([k, v]) => [k, fold(v)]));
  },
} as unknown as ResourceProvider;

const shownByAws = (value: Bag): Bag => ({
  ...value,
  Name: value['Name'].toLowerCase(),
  Flag: value['Flag'] ?? 'DEFAULT',
});

const entries: Bag[] = ['a', 'A', 'b'].flatMap((Name) =>
  [undefined, 'DEFAULT', 'ON'].flatMap((Flag) =>
    [1, 2].map((Size) => ({ Name, Size, ...(Flag !== undefined && { Flag }) }))
  )
);
const same = (a: unknown, b: unknown): boolean =>
  JSON.stringify(Object.entries(a as Bag).sort()) === JSON.stringify(Object.entries(b as Bag).sort());

describe('every write of an entry with a default and a spelling AWS folds', () => {
  for (const shape of ['list', 'block'] as const) {
    it(`${shape}: named exactly where AWS does not hold the write`, async () => {
      const wrap = (entry: Bag): Bag => ({ Setting: shape === 'list' ? [entry] : entry });
      const wrong: string[] = [];
      let applied = 0;
      let stale = 0;
      for (const previous of entries) {
        for (const sent of entries) {
          if (same(previous, sent)) continue;
          const outcomes: [string, Bag][] = [
            ['applied', shownByAws(sent)],
            ['stale', shownByAws(previous)],
          ];
          for (const [outcome, read] of outcomes) {
            const record = await capture({
              type: 'Test::Fold::Entry',
              provider: folding,
              previous: wrap(previous),
              before: wrap(shownByAws(previous)),
              sent: wrap(sent),
              read: wrap(read),
            });
            const named =
              record.sentUnshownKeys !== undefined ||
              record.unsettledProperties !== undefined ||
              JSON.stringify(record.observedProperties) !== JSON.stringify(wrap(read));
            // The two values are one to AWS, so nothing tells them apart and either answer is safe.
            if (same(shownByAws(previous), shownByAws(sent))) continue;
            const dropsFlag = previous['Flag'] !== undefined && sent['Flag'] === undefined;
            if (outcome === 'applied') {
              applied += 1;
              // A default left from an earlier template is not told from one AWS filled in.
              if (named && !dropsFlag) {
                wrong.push(`named: ${JSON.stringify([previous, sent, read])}`);
              }
            } else {
              stale += 1;
              // A block is compared by the members the template names: a dropped one is not seen.
              const onlyFlag = same({ ...shownByAws(previous), Flag: 0 }, { ...shownByAws(sent), Flag: 0 });
              if (!named && !(shape === 'block' && dropsFlag && onlyFlag)) {
                wrong.push(`passed: ${JSON.stringify([previous, sent, read])}`);
              }
            }
          }
        }
      }
      expect(wrong).toEqual([]);
      expect(Math.min(applied, stale)).toBeGreaterThan(150);
    });
  }
});

it('names a stale value the fold makes equal to the sent one', async () => {
  // AWS keeps the case here, so the two are different values to it.
  const [previous, sent] = [{ Setting: { Name: 'a' } }, { Setting: { Name: 'A' } }];
  const record = await capture({
    type: 'Test::Fold::Entry',
    provider: folding,
    previous,
    before: previous,
    sent,
    read: previous,
  });
  expect(record.unsettledProperties).toEqual(['Setting']);
});

describe('a member only AWS shows in a list entry', () => {
  const read = [{ Id: 'x', N: 2, Extra: 'v' }];
  const sent = [{ Id: 'x', N: 2 }];
  const kept = read;
  const gone = sent;
  const settled = { beforeRead: true, unsettled: false };
  const unsettled = { beforeRead: true, unsettled: true };
  it.each([
    ['an earlier value names it', { ...settled, named: [read], before: read }, kept],
    ['no earlier value names it', { ...settled, named: [sent], before: read }, gone],
    ['the property is new and AWS showed it before', { ...settled, named: [], before: read }, kept],
    ['the property is new and AWS showed another', { ...settled, named: [], before: [{ Id: 'x', Extra: 'w' }] }, gone],
    ['the property is new and was not read before', { ...settled, beforeRead: false, named: [], before: undefined }, kept],
    ['an earlier value is a mask', { ...settled, named: ['***'], before: read }, kept],
    ['unsettled, and the last baseline shows it', { ...unsettled, named: [sent], before: read }, gone],
    ['unsettled, and no baseline shows it', { ...unsettled, named: [sent], before: sent }, kept],
    ['unsettled, with no earlier value', { ...unsettled, named: [], before: read }, kept],
    ['unsettled, and an update dropped it', { ...unsettled, named: [sent], before: read, dropped: new Set(['/-/Extra']) }, kept],
    ['the template names it and the provider does not send it', { ...settled, named: [sent], before: read, declared: read }, kept],
  ])('%s', (_what, sides, want) => {
    expect(withoutFilledInEntries(read, sent, sides)).toEqual(want);
  });
});

describe('what the earlier record says of a member only AWS shows', () => {
  const plain = {} as ResourceProvider;
  const list = (Size: number, more: Bag = {}): Bag => ({ Setting: [{ Id: 'x', Size, ...more }] });
  const X = { Extra: 'v' };
  const unsettled = { unsettledProperties: ['Setting'] };
  const extra = droppedMembers([list(1, X)['Setting']], list(2)['Setting']);
  const dropped = { unsettledItems: { 'Setting.dropped': extra } };

  it.each<[string, { before?: Bag; previous?: Bag; prior?: Partial<ResourceState> }, boolean]>([
    ['settled: nobody named it', {}, false],
    ['settled: the property is new', { previous: {}, before: {} }, false],
    ['the property is new and AWS had it before', { previous: {}, before: list(1, X) }, true],
    [
      'the property is new and the read before was missed',
      { previous: {}, before: {}, prior: { observedCaptureMissed: true } },
      true,
    ],
    [
      'the property is new and the read before could not show it',
      { previous: {}, before: {}, prior: { unreadKeysAtCapture: ['Setting'] } },
      true,
    ],
    ['unsettled: the baseline lacks it', { before: list(1), prior: unsettled }, true],
    ['unsettled: the baseline has it', { before: list(1, X), prior: unsettled }, false],
    [
      'unsettled: the baseline has it, and a failed update dropped it',
      { before: list(1, X), prior: { ...unsettled, ...dropped } },
      true,
    ],
  ])('%s', async (_what, given, named) => {
    const record = await capture({
      type: 'Test::Earlier::Entry',
      provider: plain,
      previous: list(1),
      before: list(1, X),
      sent: list(2),
      read: list(2, X),
      ...given,
    });
    const marks = [...(record.sentUnshownKeys ?? []), ...(record.unsettledProperties ?? [])];
    expect(marks.includes('Setting')).toBe(named);
  });

  it.each<[string, Bag, Bag, Map<string, ReadonlySet<string>> | undefined, boolean]>([
    ['the baseline shows it', list(1, X), list(1), undefined, false],
    ['the baseline lacks it', list(1), list(1), undefined, true],
    ['the record names it', list(1, X), list(1, X), undefined, true],
    [
      'a failed update dropped it',
      list(1, X),
      list(1),
      new Map([['Setting.dropped', new Set(extra)]]),
      true,
    ],
  ])('the settle check after an update: %s', async (_what, before, recorded, items, kept) => {
    const names = await unsettledAfterUpdate({
      provider: {
        readCurrentState: () => Promise.resolve(list(2, X)),
      } as unknown as ResourceProvider,
      resourceType: 'Test::Earlier::Entry',
      physicalId: 'p-1',
      logicalId: 'R',
      names: new Set(['Setting']),
      desired: list(2),
      recordedProperties: recorded,
      restoredObserved: before,
      attemptedItems: items,
    } as Parameters<typeof unsettledAfterUpdate>[0]);
    expect(names).toEqual(kept ? ['Setting'] : []);
  });

  it('an unsettled key is not settled by a drift fold', async () => {
    const entry = (Name: string, Size: number): Bag => ({ Setting: { Name, Size } });
    const states = { type: 'Test::Earlier::Fold', provider: folding, previous: entry('b', 1) };
    const args = { ...states, before: entry('b', 1), sent: entry('A', 2), read: entry('a', 2) };
    expect((await capture(args)).sentUnshownKeys).toBeUndefined();
    const record = await capture({ ...args, prior: unsettled });
    const marks = [...(record.sentUnshownKeys ?? []), ...(record.unsettledProperties ?? [])];
    expect(marks).toContain('Setting');
  });

  it('a member the send leaves out was still declared', async () => {
    const drops = {
      canonicalizeDesiredProperties: (_type: string, bag: Bag): Bag => ({
        ...bag,
        Setting: bag['Setting'].map(({ Extra: _left, ...rest }: Bag) => rest),
      }),
      canonicalizeDriftProperties: folding.canonicalizeDriftProperties,
    } as unknown as ResourceProvider;
    const type = 'Test::Earlier::Desired';
    const own = (Size: number, Name: string, more: Bag = {}): Bag => list(Size, { Name, ...more });
    const desired = own(2, 'a', { Extra: 'mine' });
    const cmp = await sentValueComparator(drops, type, 'p-1', desired);
    const sent = own(2, 'a');
    const sides = { named: [own(1, 'a')['Setting']], before: undefined, beforeRead: true };
    const unheld = (read: Bag, from = sent): boolean =>
      sentValueUnheld(cmp, 'Setting', desired, from, read, 'p-1', { ...sides, unsettled: false });
    // AWS holds another value of the declared member, and then only another spelling of the name.
    expect(unheld(own(2, 'a', { Extra: 'v' }))).toBe(true);
    expect(unheld(own(2, 'A'))).toBe(true);
  });

  it('pairs a member the send leaves out by entry where AWS reorders the list', async () => {
    const provider = { getDriftUnorderedPaths: () => ['Setting'] } as unknown as ResourceProvider;
    const other = { Id: 'y', Size: 2 };
    const desired = { Setting: [{ Id: 'x', Size: 2, Extra: 'mine' }, other] };
    const sent = { Setting: [{ Id: 'x', Size: 2 }, other] };
    const read = { Setting: [other, { Id: 'x', Size: 2, ...X }] };
    const cmp = await sentValueComparator(provider, 'Test::Earlier::Desired', 'p-1', desired);
    const previous = [{ Id: 'x', Size: 1 }, other];
    const sides = { named: [previous], before: previous, beforeRead: true, unsettled: false };
    expect(sentValueUnheld(cmp, 'Setting', desired, sent, read, 'p-1', sides)).toBe(true);
    expect(sentValueUnheld(cmp, 'Setting', sent, sent, read, 'p-1', sides)).toBe(false);
  });
});

describe('an EMR group whose spelling AWS changes', () => {
  const scaling = (count: number, more: Bag = {}): Bag => ({
    Constraints: { MinCapacity: 1, MaxCapacity: count },
    Rules: [
      {
        Name: 'r',
        Action: { ...more, SimpleScalingPolicyConfiguration: { ScalingAdjustment: 1 } },
        Trigger: { CloudWatchAlarmDefinition: { MetricName: 'm', Period: 300, Threshold: 1 } },
      },
    ],
  });
  // EMR does not store it for a group.
  const market = { Market: 'ON_DEMAND' };
  const cluster = (size: number, devices: Bag[], policy: Bag): Bag => ({
    Instances: {
      TaskInstanceGroups: [
        {
          Name: 't',
          InstanceCount: size,
          EbsConfiguration: { EbsBlockDeviceConfigs: devices },
          AutoScalingPolicy: policy,
        },
      ],
    },
  });
  const spec = { VolumeSpecification: { VolumeType: 'gp2', SizeInGB: 32 } };
  const sent = (n: number): Bag => cluster(n, [{ ...spec, VolumesPerInstance: 2 }], scaling(n, market));
  const shown = (n: number): Bag => cluster(n, [spec, spec], scaling(n));

  it('one device per volume is the count sent, and a stale read is not', async () => {
    const states = { type: EMR, previous: sent(1), before: shown(1), sent: sent(2) };
    const applied = await capture({ ...states, read: shown(2) });
    expect([applied.sentUnshownKeys, applied.unsettledProperties]).toEqual([undefined, undefined]);
    const stale = await capture({ ...states, read: shown(1) });
    expect(stale.unsettledProperties).toEqual(['Instances']);
  });

  it('so is the scaling policy of a group declared by itself', async () => {
    const group = (n: number, more?: Bag): Bag => ({ AutoScalingPolicy: scaling(n, more) });
    const states = { previous: group(1, market), before: group(1), sent: group(2, market) };
    const type = 'AWS::EMR::InstanceGroupConfig';
    const applied = await capture({ type, ...states, read: group(2) });
    expect([applied.sentUnshownKeys, applied.unsettledProperties]).toEqual([undefined, undefined]);
    const stale = await capture({ type, ...states, read: group(1) });
    expect(stale.unsettledProperties).toEqual(['AutoScalingPolicy']);
  });
});

it('keeps the note of a deploy with no provider to read with', async () => {
  const base = { physicalId: 'p-1', resourceType: 'Test::A', attributes: {}, dependencies: [] };
  const bags = { properties: { Setting: 2 }, observedProperties: { Setting: 1 } };
  const record = { ...base, ...structuredClone(bags) } as ResourceState;
  const prior = { ...base, ...bags, sentUnshownKeys: ['Setting'] } as ResourceState;
  await markUnappliedSentKeys({ warn: () => {} }, undefined, 'R', record, prior, { Setting: 2 });
  expect(record.sentUnshownKeys).toEqual(['Setting']);
});

describe('list entries', () => {
  const group = (Name: string, more: Bag = {}): Bag => ({ Name, InstanceCount: 1, ...more });
  const groups = (...of: Bag[]): Bag => ({ Instances: { TaskInstanceGroups: of } });
  const spot = group('a', { Market: 'SPOT' });
  const filled = { Market: 'ON_DEMAND' };

  it('a new entry is not held to a member another entry names', async () => {
    const states = { type: EMR, previous: groups(spot), before: groups(spot) };
    const sent = groups(spot, group('b'));
    const applied = await capture({ ...states, sent, read: groups(spot, group('b', filled)) });
    expect(applied.sentUnshownKeys).toBeUndefined();
    const stale = await capture({ ...states, sent, read: groups(spot) });
    expect([stale.sentUnshownKeys, stale.unsettledProperties]).toContainEqual(['Instances']);
  });

  it('a reordered list pairs its entries by name', async () => {
    const before = groups(spot, group('b', filled));
    const sent = groups(group('b', { InstanceCount: 2 }), group('a'));
    const read = groups(group('b', { InstanceCount: 2, ...filled }), spot);
    // `a` dropped its Market, and AWS still shows it.
    const states = { type: EMR, previous: groups(spot, group('b')), before, sent };
    expect((await capture({ ...states, read })).sentUnshownKeys).toEqual(['Instances']);
  });

  it('an entry two members name pairs with every entry either names', () => {
    const named = [[{ Name: 'A', Region: 't', RoleArn: 'r' }, { Name: 'B', Region: 'o' }]];
    const sent = [{ Name: 'A', Region: 'o' }, { Name: 'B', Region: 't' }];
    const read = [{ Name: 'A', Region: 'o', RoleArn: 'r' }, { Name: 'B', Region: 't' }];
    const sides = { named, before: named[0], beforeRead: true, unsettled: false };
    expect(withoutFilledInEntries(read, sent, sides)).toEqual(read);
  });

  it('an unsettled new entry is not proven by another entry of the baseline', () => {
    const before = [{ Name: 'web', Dns: 'mine' }];
    const read = [{ Name: 'api', Dns: 'mine' }];
    const sides = { named: [[{ Name: 'web' }]], before, beforeRead: true, unsettled: true };
    expect(withoutFilledInEntries(read, [{ Name: 'api' }], sides)).toEqual(read);
  });

  it('two entries of one name: the member one of them dropped stays', async () => {
    const records = (more: Bag = {}): Bag => ({
      HostedZoneId: 'Z1',
      RecordSets: [
        { Name: 'a.example.com.', Type: 'A', TTL: '60', ResourceRecords: ['192.0.2.1'], ...more },
        { Name: 'a.example.com.', Type: 'AAAA', TTL: '60', ResourceRecords: ['2001:db8::1'] },
      ],
    });
    const old = records({ HealthCheckId: 'h' });
    const type = 'AWS::Route53::RecordSetGroup';
    const states = { type, previous: old, before: old, sent: records() };
    expect((await capture({ ...states, read: old })).unsettledProperties).toEqual(['RecordSets']);
  });

  it('the previous value never reads as the sent one, whatever names the entries', () => {
    const some = [undefined, 'a', 'b'].flatMap((Name) =>
      [undefined, 'x', 'y'].flatMap((Region) =>
        [undefined, 'v'].map((Extra) =>
          Object.fromEntries(
            Object.entries({ Name, Region, Extra }).filter(([, value]) => value !== undefined)
          )
        )
      )
    );
    const lists = some.flatMap((one, i) => some.slice(i).map((two) => [one, two]));
    const text = (list: unknown): string =>
      JSON.stringify((list as Bag[]).map((entry) => JSON.stringify(entry)).sort());
    const wrong: string[] = [];
    // The rule only takes members away, so no other read can come out as the sent list.
    const canBecome = (read: Bag[], sent: Bag[]): boolean =>
      [sent, [...sent].reverse()].some((order) =>
        order.every((entry, i) => Object.entries(entry).every(([k, v]) => read[i]![k] === v))
      );
    let decided = 0;
    for (const previous of lists) {
      for (const sent of [...lists, ...lists.map((list) => [...list].reverse())]) {
        // Not applied at all, and applied to one of the two entries.
        const reads = [previous, [previous[0]!, sent[1]!], [sent[0]!, previous[1]!]];
        for (const read of reads) {
          if (text(read) === text(sent) || !canBecome(read, sent)) continue;
          for (const unsettled of [false, true]) {
            const sides = { named: [previous], before: previous, beforeRead: true, unsettled };
            decided += 1;
            if (text(withoutFilledInEntries(read, sent, sides)) === text(sent)) {
              wrong.push([previous, sent, read, unsettled].map((v) => JSON.stringify(v)).join(' '));
            }
          }
        }
      }
    }
    expect(decided).toBeGreaterThan(10_000);
    expect(wrong.slice(0, 5)).toEqual([]);
  });

  it('an entry another shown one is only by half of its names may still be this one', () => {
    const named = [{ Name: 'A', Region: 't', RoleArn: 'r' }];
    const sent = [
      { Name: 'B', Region: 't' },
      { Name: 'C', Region: 'q' },
    ];
    const read = [sent[0], { ...sent[1], RoleArn: 'r' }];
    const sides = { named: [named], before: named, beforeRead: true, unsettled: false };
    expect(withoutFilledInEntries(read, sent, sides)).toEqual(read);
  });

  it('an entry that shares its name is still the only one an earlier entry can be', () => {
    const named = [{ Name: 'a', Region: 'y', Extra: 'v' }];
    const sent = [{ Name: 'a', Region: 'x' }, { Name: 'a' }];
    const read = [sent[0], { ...sent[1], Extra: 'v' }];
    const sides = { named: [named], before: named, beforeRead: true, unsettled: false };
    expect(withoutFilledInEntries(read, sent, sides)).toEqual(read);
  });

  it('an entry that may have been renamed does not make up for a missed read', () => {
    const read = [{ Name: 'B', Times: ['09:00'] }];
    const sides = { before: undefined, beforeRead: false, unsettled: false };
    const own = (Name: string): unknown =>
      withoutFilledInEntries(read, [{ Name: 'B' }], { ...sides, named: [[{ Name }]] });
    expect(own('A')).toEqual(read);
    expect(own('B')).toEqual([{ Name: 'B' }]);
  });

  it('an entry renamed outside cdkd keeps what the template named before', () => {
    const read = [{ Name: 'B', Times: ['09:00'] }];
    const sent = [{ Name: 'B' }];
    const sides = { beforeRead: true, unsettled: false };
    const old = (Name: string): Bag[] => [{ Name, Times: ['09:00'] }];
    for (const named of [old('A'), old('***')]) {
      const earlier = { ...sides, named: [named], before: named };
      expect(withoutFilledInEntries(read, sent, earlier)).toEqual(read);
    }
    const hidden = { ...sides, named: [], before: old('***') };
    expect(withoutFilledInEntries(read, sent, hidden)).toEqual(read);
  });

  it('an unsettled entry no member names needs every earlier entry to have shown the value', () => {
    const read = [{ Size: 2, Extra: 'v' }];
    const sides = { named: [[{ Size: 1 }]], beforeRead: true, unsettled: true };
    const own = (...before: Bag[]): unknown =>
      withoutFilledInEntries(read, [{ Size: 2 }], { ...sides, before });
    expect(own({ Size: 1, Extra: 'v' }, { Size: 3 })).toEqual(read);
    expect(own({ Size: 1, Extra: 'v' }, { Size: 3, Extra: 'v' })).toEqual([{ Size: 2 }]);
  });

  it('a baseline kept as a mask may hold the member', () => {
    const sides = { named: [], before: [{ Id: 'x', Extra: '***' }], beforeRead: true };
    const read = [{ Id: 'x', Extra: 'v' }];
    for (const unsettled of [false, true]) {
      expect(withoutFilledInEntries(read, [{ Id: 'x' }], { ...sides, unsettled })).toEqual(read);
    }
  });
});

it('names a key changed back while the read still shows what it showed before the last write', async () => {
  const alias = (Port: number, more: Bag = {}): Bag => ({
    ServiceConnectConfiguration: {
      Enabled: true,
      Services: [{ PortName: 'web', ClientAliases: [{ Port, ...more }] }],
    },
  });
  const old = alias(80, { DnsName: 'x' });
  const states = { type: ECS, previous: alias(81), before: old, sent: alias(80) };
  const marks = ['ServiceConnectConfiguration'];
  expect((await capture({ ...states, read: old, marks })).sentUnshownKeys).toEqual(marks);
  const applied = await capture({ ...states, read: alias(80, { DnsName: 'web.ns' }), marks });
  expect(applied.sentUnshownKeys).toBeUndefined();
});

it('names a policy text whose dropped member AWS still shows', async () => {
  const statement = [{ Sid: 's', Effect: 'Allow', Principal: '*', Action: 'ecr:GetImage' }];
  const text = (more: Bag): Bag => ({
    RepositoryPolicyText: JSON.stringify({ ...more, Statement: statement }),
  });
  const old = text({ Version: '2012-10-17', Id: 'i' });
  const states = { type: 'AWS::ECR::Repository', previous: old, before: old, sent: text({}) };
  const record = await capture({ ...states, read: old });
  expect(record.unsettledProperties).toEqual(['RepositoryPolicyText']);
});

it.each<[string, Bag | undefined, boolean]>([
  ['the default window, which it leaves out', undefined, false],
  ['the window before it', { WallClock: {} }, true],
])('an alarm put on the default window: AWS shows %s', async (_what, window, named) => {
  const bag = (EvaluationWindow?: Bag): Bag => ({
    AlarmName: 'a',
    ...(EvaluationWindow && { EvaluationWindow }),
  });
  const old = bag({ WallClock: {} });
  const record = await capture({
    type: 'AWS::CloudWatch::Alarm',
    previous: old,
    before: old,
    sent: bag({ SlidingWindow: {} }),
    read: bag(window),
  });
  const marks = [...(record.sentUnshownKeys ?? []), ...(record.unsettledProperties ?? [])];
  expect(marks.includes('EvaluationWindow')).toBe(named);
});

const IPV6 = (cidr: string): Bag => ({ Addresses: [cidr, '2001:db8:9::/48'] });
const LINK = 'EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic';
it.each<[string, string, Bag, Bag, Bag, boolean]>([
  [
    'an IPv6 address WAF writes its own way',
    'AWS::WAFv2::IPSet',
    IPV6('2001:db8:2::/48'),
    IPV6('2001:0DB8:1::/48'),
    IPV6('2001:db8:1::/48'),
    false,
  ],
  [
    'the address before it',
    'AWS::WAFv2::IPSet',
    IPV6('2001:db8:2::/48'),
    IPV6('2001:0DB8:1::/48'),
    IPV6('2001:db8:2::/48'),
    true,
  ],
  [
    'no private link enforcement, which is on',
    'AWS::ElasticLoadBalancingV2::LoadBalancer',
    { [LINK]: 'off' },
    { [LINK]: 'on' },
    {},
    false,
  ],
  [
    'no private link enforcement where off was sent',
    'AWS::ElasticLoadBalancingV2::LoadBalancer',
    { [LINK]: 'on' },
    { [LINK]: 'off' },
    {},
    true,
  ],
  [
    'the enforcement still off',
    'AWS::ElasticLoadBalancingV2::LoadBalancer',
    { [LINK]: 'off' },
    { [LINK]: 'on' },
    { [LINK]: 'off' },
    true,
  ],
])('AWS shows %s', async (_what, type, previous, sent, read, named) => {
  const record = await capture({ type, previous, before: previous, sent, read });
  const marks = [...(record.sentUnshownKeys ?? []), ...(record.unsettledProperties ?? [])];
  expect(marks).toEqual(named ? Object.keys(previous) : []);
});

/**
 * The capture does not use a pair fold: it answers by copying a side or by asking AWS. A new one
 * fails here until it is known why no update needs it, or its default gets a per-side hook.
 */
const PAIR_FOLDS: Record<string, string> = {
  ACMCertificateProvider: 'completes an older baseline',
  ApiGatewayV2Provider: 'completes an older baseline',
  AppSyncProvider: 'reads S3; a schema text has a per-side fold',
  ASGProvider: 'the metrics AWS lists for an entry without any are a filled-in member',
  BudgetsBudgetProvider: 'drops a limit whose month passed since the baseline',
  CloudControlProvider:
    'CIDR spellings are folded for every type; the rest asks EC2 or SSM, or completes an older baseline',
  CloudTrailProvider: 'completes an older baseline',
  CloudWatchAlarmProvider: 'per-side hook',
  CodeBuildProvider: 'completes an older baseline; the rest has a per-side fold',
  CodeCommitRepositoryProvider: 'per-side hook',
  CognitoUserPoolProvider: 'corrects an older baseline',
  DLMLifecyclePolicyProvider: 'per-side hook',
  DocDBProvider: 'per-side hook; a KMS alias is looked up by drift --revert',
  DynamoDBGlobalTableProvider: 'per-side hook; the rest completes an older baseline or asks KMS',
  DynamoDBTableProvider: 'corrects an older baseline; the rest has a per-side fold',
  EC2Provider: 'per-side hook; the rest asks EC2',
  ECSProvider: 'the names ECS adds are filled-in members',
  ELBv2Provider: 'its own verdict takes the default AWS omits; the rest drops an attribute no longer returned',
  EMRClusterProvider: 'per-side hook; the rest are filled-in members',
  FSxFileSystemProvider: 'completes an older baseline',
  FirehoseProvider: 'completes an older baseline',
  GlueJobProvider: 'covers members the template leaves out, which no update compares',
  GlueProvider: 'copies a member no read returns',
  LambdaEventSourceMappingProvider: 'completes an older baseline',
  LambdaFunctionProvider: 'completes an older baseline; a KMS alias is looked up by drift --revert',
  LambdaMicrovmImageProvider: 'a KMS alias is looked up by drift --revert',
  LambdaNetworkConnectorProvider: 'an update that sends None reads back None',
  NeptuneProvider: 'per-side hook',
  RDSProvider: 'per-side hook; the rest copies a member no read returns or asks KMS',
  S3BucketProvider: 'its own verdict adopts the ids S3 generates',
  S3TablesProvider: 'completes an older baseline',
  StepFunctionsProvider: 'the per-side fold, on the baseline only',
};

it('knows every provider with a pair fold', () => {
  const found = new Map(
    [...realAws.getRegisteredTypes(), 'AWS::Nothing::Registered'].map((resourceType) => {
      const { provider } = realAws.getProviderFor({ resourceType });
      return [provider.constructor.name, provider];
    })
  );
  const folding = [...found].filter(([, provider]) => provider.canonicalizeDriftPair !== undefined);
  expect(folding.map(([name]) => name).sort()).toEqual(Object.keys(PAIR_FOLDS).sort());
  for (const [name, provider] of folding) {
    if (!PAIR_FOLDS[name]!.startsWith('per-side hook')) continue;
    expect(provider.canonicalizeUnsettledProperties, name).toBeDefined();
  }
});

describe('the mark over a deploy that does not send the key', () => {
  const at = (n: number): Bag => ({ Setting: { Size: n } });
  const run = (read: Bag, kept: Bag) =>
    capture({
      type: 'Test::Mark::Entry',
      provider: {} as ResourceProvider,
      previous: { ...at(2), Note: 'a' },
      before: { ...at(1), Note: 'a' },
      sent: { ...at(2), Note: 'b' },
      read: { ...read, Note: 'b' },
      kept: { ...kept, Note: 'b' },
      marks: ['Setting'],
    });

  it('stays where the baseline is still the late read and AWS has moved on', async () => {
    expect((await run(at(2), at(1))).sentUnshownKeys).toEqual(['Setting']);
  });
  describe.each(['{{resolve:secretsmanager:s:SecretString:p}}', '***'])(
    'where the key holds a secret recorded as %s',
    (Recorded) => {
      const bag = (Secret: string, Note: string, more: Bag = {}): Bag => ({
        Setting: { Size: 2, Secret, ...more },
        Note,
      });
      const filled = { Filled: 'x' };
      const unsettledProperties = ['Setting'];
      it.each<[string, Bag, Partial<ResourceState>, boolean]>([
        ['stays', filled, {}, true],
        ['goes where AWS shows the template itself', {}, {}, false],
        ['goes where the key was sent again and settled', filled, { unsettledProperties }, false],
        [
          'stays where it settled but this read is the late one',
          { Size: 1 },
          { unsettledProperties },
          true,
        ],
      ])('%s', async (_what, more, prior, stays) => {
        const record = await capture({
          type: 'Test::Mark::Entry',
          provider: {} as ResourceProvider,
          previous: bag(Recorded, 'a'),
          before: { ...bag(Recorded, 'a'), Setting: { Size: 1, Secret: Recorded } },
          sent: bag('plain', 'b'),
          read: bag('plain', 'b', more),
          marks: ['Setting'],
          prior,
        });
        expect(record.sentUnshownKeys).toEqual(stays ? ['Setting'] : undefined);
      });
    }
  );
  it('stays where a key that holds a secret was sent again and is unsettled still', async () => {
    const unsettledProperties = ['Setting'];
    const bag = (Secret: string, more: Bag = {}): Bag => ({ Setting: { Size: 2, Secret, ...more } });
    const record = await capture({
      type: 'Test::Mark::Entry',
      provider: {} as ResourceProvider,
      previous: bag('***'),
      before: { Setting: { Size: 1, Secret: '***' } },
      sent: bag('plain'),
      read: bag('plain', { Filled: 'x' }),
      marks: ['Setting'],
      prior: { unsettledProperties },
      current: { unsettledProperties },
    });
    expect(record.sentUnshownKeys).toEqual(['Setting']);
  });
  it('stays over a member AWS chooses again, though AWS still shows the late read', async () => {
    const policy = (Count: number, Description: string, Times?: string[]): Bag => ({
      Description,
      PolicyDetails: {
        Schedules: [{ Name: 's', CreateRule: { Interval: 12, ...(Times && { Times }) }, RetainRule: { Count } }],
      },
    });
    const late = policy(1, 'b', ['09:00']);
    const record = await capture({
      type: 'AWS::DLM::LifecyclePolicy',
      previous: policy(1, 'a'),
      before: policy(1, 'a', ['09:00']),
      sent: policy(1, 'b'),
      read: late,
      marks: ['PolicyDetails'],
    });
    expect(record.sentUnshownKeys).toEqual(['PolicyDetails']);
  });
  it('goes where the baseline takes the new read', async () => {
    expect((await run(at(2), at(2))).sentUnshownKeys).toBeUndefined();
  });
  it('goes where AWS shows the same as after the write', async () => {
    expect((await run(at(1), at(1))).sentUnshownKeys).toBeUndefined();
  });
});
