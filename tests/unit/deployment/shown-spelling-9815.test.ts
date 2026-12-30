/**
 * go-to-k/cdkd#9815: which reads right after a deploy show what it sent. The drift comparison folds
 * a default AWS filled in and another spelling; a stale value must not pass by the same folds.
 */
import { describe, expect, it } from 'vite-plus/test';
import { markUnappliedSentKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { withoutFilledInEntries } from '../../../src/deployment/aws-filled-members.js';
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
  } as ResourceState;
  const prior = {
    ...base,
    properties: args.previous,
    observedProperties: args.before,
    ...(args.marks && { sentUnshownKeys: args.marks }),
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
    expect([...(stale.sentUnshownKeys ?? []), ...(stale.unsettledProperties ?? [])]).toEqual([key]);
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
  it('goes where the baseline takes the new read', async () => {
    expect((await run(at(2), at(2))).sentUnshownKeys).toBeUndefined();
  });
  it('goes where AWS shows the same as after the write', async () => {
    expect((await run(at(1), at(1))).sentUnshownKeys).toBeUndefined();
  });
});
