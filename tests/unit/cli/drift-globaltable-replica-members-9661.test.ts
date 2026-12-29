import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { installExpectedBaseline } from '../../../src/deployment/deploy-engine/observed-capture-expected.js';
import { markUnappliedSentKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { baselineAfterRevert } from '../../../src/deployment/rollback-executor/replay-revert-unapplied.js';
import { settleUnsettledPrevious } from '../../../src/deployment/unsettled-convergence.js';
import { collectingTagSends, type TagSend } from '../../../src/provisioning/tag-sends.js';
import { withUnsentTags } from '../../../src/deployment/unsent-tags.js';
import type { ReadCurrentStateContext } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]) => {
    logged.lines.push(args.map(String).join(' '));
  };
  const logger = {
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: log,
    info: log,
    warn: log,
    error: log,
  };
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
const aws = vi.hoisted(() => ({
  send: undefined as unknown as (region: string, command: never) => Promise<unknown>,
}));
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = {
    s3: {},
    iam: { send: vi.fn() },
    dynamoDB: {
      send: (command: never) => aws.send('us-east-1', command),
      config: { region: async () => 'us-east-1' },
    },
    secretsManager: {
      send: async () => ({ SecretString: JSON.stringify({ pw: 'plain-secret-1' }), VersionId: 'v1' }),
      config: { region: async () => 'us-east-1' },
    },
    destroy: () => undefined,
  };
  return {
    AwsClients: vi.fn(() => ({ ...clients, clientsForRegion: () => clients })),
    setAwsClients: vi.fn(),
    runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
    getAwsClients: () => ({ ...clients, clientsForRegion: () => clients }),
  };
});

vi.mock('@aws-sdk/client-dynamodb', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  DynamoDBClient: vi.fn((config?: { region?: string }) => ({
    send: (command: never) => aws.send(config?.region ?? 'us-east-1', command),
    config: { region: async () => config?.region ?? 'us-east-1' },
    destroy: () => undefined,
  })),
}));
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SecretsManagerClient: class {
    config = { region: async () => 'us-east-1' };
    async send(): Promise<unknown> {
      return { SecretString: JSON.stringify({ pw: 'plain-secret-1' }), VersionId: 'v1' };
    }
    destroy(): void {}
  },
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const saved = vi.fn(async (..._args: unknown[]) => '"etag-2"');
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: (...args: unknown[]) => saved(...args),
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const registry = vi.hoisted(() => ({ provider: undefined as unknown }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => registry.provider,
    getProviderFor: () => ({ provider: registry.provider, provisionedBy: 'sdk' }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({ readCurrentState: vi.fn(async () => undefined) })),
}));
// The type's write-only paths: the committed snapshot, no DescribeType.
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { createStateCommand } from '../../../src/cli/commands/state.js';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import {
  answer,
  exitOf,
  LOCAL,
  newWorld,
  REMOTE,
  stackOf,
  streamArn,
  tableArn,
  TYPE,
  type Bag,
  type Tag,
  type World,
} from './_globaltable-drift-world-9661.js';

let world: World;
let state: StackState;
let exit: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logged.lines.length = 0;
  registry.provider = Object.assign(new DynamoDBGlobalTableProvider(), { tagsBaselineRereadDelaysMs: [0, 0] });
  aws.send = (region, command) => answer(world, region, command);
  saved.mockImplementation(async (...args: unknown[]) => {
    state = args.find((arg) => (arg as Partial<StackState>)?.resources !== undefined) as StackState;
    return '"etag-2"';
  });
  mockGetState.mockImplementation(async () => ({ state: structuredClone(state), etag: '"etag-1"' }));
  exit = vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
    throw new Error(`__exit__${code}`);
  }) as never);
});
afterEach(() => exit.mockRestore());

const COMMON = ['--state-bucket', 'b', '--region', LOCAL];
async function drift(...mode: string[]) {
  const cmd = createDriftCommand();
  cmd.exitOverride();
  return exitOf(exit as never, async () => {
    await cmd.parseAsync(['TestStack', ...COMMON, ...mode], { from: 'user' });
  });
}
async function refreshObserved() {
  const cmd = createStateCommand();
  cmd.exitOverride();
  return exitOf(exit as never, async () => {
    await cmd.parseAsync(['refresh-observed', 'TestStack', '--stack-region', LOCAL, '--yes', ...COMMON], { from: 'user' });
  });
}
const code = async (...mode: string[]): Promise<number> => (await drift(...mode)).code;

const MODE = 'GlobalTableSettingsReplicationMode';
const PW = '{{resolve:secretsmanager:s:SecretString:pw}}';
const tag = (Key: string, Value: string): Tag => ({ Key, Value });
const templateOf = (replicas: Bag[]): Bag => ({
  TableName: 'gt',
  BillingMode: 'PAY_PER_REQUEST',
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
  StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
  Replicas: replicas,
});
const withStreamTags = (tags: Tag[]): Bag => ({ ReplicaStreamSpecification: { Tags: tags } });
const read = (properties: Bag, context?: ReadCurrentStateContext): Promise<Bag> =>
  new DynamoDBGlobalTableProvider().readCurrentState('gt', 'T', TYPE, properties, context) as Promise<Bag>;
const replicaIn = (bag: Bag | undefined, region: string): Bag =>
  (bag!['Replicas'] as Bag[]).find(({ Region }) => Region === region)!;
const observedIn = (region: string): Bag =>
  replicaIn(state.resources['T']!.observedProperties, region);

/** What the record holds next to the template. */
const BASELINES = {
  'a baseline': (replica: Bag) => replica,
  'a baseline of an older cdkd': ({ [MODE]: _mode, ReplicaStreamSpecification: _stream, ...rest }: Bag) =>
    rest,
};
type Baseline = keyof typeof BASELINES;

async function deployed(replicas: Bag[], baseline: Baseline): Promise<void> {
  const properties = templateOf(replicas);
  const observed = await read(properties);
  const text = JSON.stringify({
    ...observed,
    Replicas: (observed['Replicas'] as Bag[]).map(BASELINES[baseline]),
  });
  state = stackOf({
    ...{ physicalId: 'gt', resourceType: TYPE, properties },
    observedProperties: JSON.parse(text.replaceAll('plain-secret-1', PW)) as Bag,
  } as unknown as ResourceState);
}
const streamTags = (region: string): Tag[] => world.regions[region]!.tags.get(streamArn(region)) ?? [];
const setStreamTags = (region: string, ...tags: Tag[]): void => {
  world.regions[region]!.tags.set(streamArn(region), tags);
};
const byKey = (tags: Tag[]): Tag[] => [...tags].sort((a, b) => a.Key.localeCompare(b.Key));

describe.each(Object.keys(BASELINES) as Baseline[])('%s', (baseline) => {
  describe.each([LOCAL, REMOTE])('the stream tags of the %s replica', (region) => {
    const declared = [tag('team', 'core'), tag('env', 'dev')];
    beforeEach(async () => {
      world = newWorld([LOCAL, REMOTE]);
      for (const one of [LOCAL, REMOTE]) setStreamTags(one, ...declared);
      await deployed(
        [LOCAL, REMOTE].map((Region) => ({ Region, ...withStreamTags(declared) })),
        baseline
      );
    });

    it('are no drift as deployed, in any order', async () => {
      expect(await code()).toBe(0);
      setStreamTags(region, ...[...declared].reverse());
      expect(await code()).toBe(0);
    });

    it.each([
      ['another value', [tag('team', 'hand'), tag('env', 'dev')]],
      ['a missing tag', [tag('env', 'dev')]],
      ['no tag at all', []],
      ['a tag someone added', [...declared, tag('extra', 'hand')]],
    ])('are drift with %s, and revert', async (_what, now) => {
      setStreamTags(region, ...now);
      expect(await code()).toBe(1);
      expect(await code('--revert', '--yes')).toBe(0);
      expect(byKey(streamTags(region))).toEqual(byKey(declared));
      expect(await code()).toBe(0);
    });

    it('are taken into the record by --accept', async () => {
      setStreamTags(region, tag('team', 'hand'));
      expect(await code('--accept', '--yes')).toBe(0);
      expect(observedIn(region)).toMatchObject(withStreamTags([tag('team', 'hand')]));
      expect(await code()).toBe(0);
      setStreamTags(region, ...declared);
      expect(await code()).toBe(1);
    });

    it('are read by state refresh-observed, which keeps an edit in sight', async () => {
      expect((await refreshObserved()).code).toBe(0);
      expect(observedIn(region)).toMatchObject(withStreamTags(byKey(declared)));
      expect(await code()).toBe(0);
      setStreamTags(region, tag('team', 'hand'));
      expect((await refreshObserved()).code).toBe(0);
      expect(await code()).toBe(1);
    });

    it('are not compared where they cannot be read', async () => {
      setStreamTags(region);
      world.refuse = (_region, name, input) =>
        name === 'ListTagsOfResourceCommand' && input['ResourceArn'] === streamArn(region)
          ? Object.assign(new Error('no'), { name: 'AccessDeniedException' })
          : undefined;
      const { code: exitCode, out } = await drift();
      expect(exitCode).toBe(2);
      expect(out).toContain(`Replicas (stream Tags, ${region})`);
      expect(logged.lines.join('\n')).toContain('allow dynamodb:ListTagsOfResource');
      const wrote = world.calls.length;
      await drift('--revert', '--yes');
      expect(world.calls.slice(wrote).filter(({ name }) => /^(Tag|Untag|Update)/.test(name))).toEqual([]);
    });
  });

  describe.each([
    ['ENABLED', undefined, 'DISABLED'],
    ['DISABLED', 'ENABLED', 'ENABLED'],
  ])('the replication mode %s', (declared, live, shown) => {
    const deployedMode = declared === 'DISABLED' ? undefined : declared;
    beforeEach(async () => {
      world = newWorld([LOCAL], deployedMode);
      await deployed([{ Region: LOCAL, [MODE]: declared }], baseline);
    });

    it('is no drift as deployed', async () => {
      expect(await code()).toBe(0);
    });

    it('is drift where someone switched it, and reverts', async () => {
      world.mode = live;
      expect(await code()).toBe(1);
      expect(await code('--revert', '--yes')).toBe(0);
      expect(world.mode).toBe(deployedMode);
      expect(await code()).toBe(0);
    });

    it('is taken into the record by --accept', async () => {
      world.mode = live;
      expect(await code('--accept', '--yes')).toBe(0);
      expect(observedIn(LOCAL)[MODE]).toBe(shown);
      expect(await code()).toBe(0);
    });
  });
});

it('names the member that was changed', async () => {
  world = newWorld([LOCAL], 'ENABLED');
  setStreamTags(LOCAL, tag('team', 'core'));
  await deployed(
    [{ Region: LOCAL, ...withStreamTags([tag('team', 'core')]), [MODE]: 'ENABLED' }],
    'a baseline'
  );
  setStreamTags(LOCAL, tag('team', 'hand'));
  world.mode = undefined;
  const shown = await drift();
  expect(shown.out).toContain('ReplicaStreamSpecification');
  expect(shown.out).toContain('DISABLED');
});

it('compares neither member where the template does not declare it, and asks for no stream tags', async () => {
  world = newWorld([LOCAL, REMOTE], 'ENABLED_WITH_OVERRIDES');
  for (const region of [LOCAL, REMOTE]) setStreamTags(region, tag('hand', 'x'));
  await deployed([{ Region: LOCAL }, { Region: REMOTE }], 'a baseline');
  expect(await code()).toBe(0);
  expect(JSON.stringify(state)).not.toMatch(/ReplicationMode|ReplicaStreamSpecification/);
  expect(
    world.calls.filter(({ input }) => String(input['ResourceArn']).includes('/stream/') && 'NextToken' in input)
  ).toEqual([]);
});

it.each(Object.keys(BASELINES) as Baseline[])('stores no secret of a stream tag: %s', async (baseline) => {
  world = newWorld([LOCAL]);
  setStreamTags(LOCAL, tag('team', 'core'), tag('token', 'plain-secret-1'));
  await deployed([{ Region: LOCAL, ...withStreamTags([tag('team', 'core'), tag('token', PW)]) }], baseline);
  expect(await code()).toBe(0);
  setStreamTags(LOCAL, tag('team', 'hand'), tag('token', 'plain-secret-1'));
  const shown = await drift();
  expect(shown.code).toBe(1);
  expect(await code('--revert', '--yes')).toBe(0);
  expect(byKey(streamTags(LOCAL))).toEqual([tag('team', 'core'), tag('token', 'plain-secret-1')]);
  setStreamTags(LOCAL, tag('team', 'hand'), tag('token', 'plain-secret-1'));
  expect(await code('--accept', '--yes')).toBe(0);
  expect(JSON.stringify([state, shown.out, logged.lines])).not.toContain('plain-secret-1');
});

/** A deploy, `cdkd rollback` and an automatic rollback: the update, then the capture after it. */
describe('the baseline after an update', () => {
  const update = async (from: Bag[], to: Bag[], context?: object): Promise<Bag> => {
    const provider = new DynamoDBGlobalTableProvider();
    provider.tagsBaselineRereadDelaysMs = [0, 0];
    registry.provider = provider;
    await provider.update('T', 'gt', TYPE, templateOf(to), templateOf(from), context as never);
    return provider.readCurrentState('gt', 'T', TYPE, templateOf(to), {
      afterOwnWrite: true,
    }) as Promise<Bag>;
  };
  const stale = (...answers: Tag[][]): void => void world.staleTags.set(streamArn(LOCAL), answers);
  const local = (...tags: Tag[]): Bag => ({ Region: LOCAL, ...withStreamTags(tags) });

  it('holds what was sent where the tag read lags', async () => {
    world = newWorld([LOCAL]);
    setStreamTags(LOCAL, tag('team', 'a'), tag('old', 'x'));
    stale([tag('team', 'a'), tag('old', 'x')], [], [tag('old', 'x')]);
    const after = await update([local(tag('team', 'a'), tag('old', 'x'))], [local(tag('team', 'b'))]);
    expect(replicaIn(after, LOCAL)).toMatchObject(withStreamTags([tag('team', 'b')]));
  });

  it('holds what was declared where the tags cannot be read', async () => {
    world = newWorld([LOCAL]);
    world.refuse = (_region, name, input) =>
      name === 'ListTagsOfResourceCommand' && String(input['ResourceArn']).includes('/stream/')
        ? Object.assign(new Error('no'), { name: 'AccessDeniedException' })
        : undefined;
    const after = await update([local()], [local(tag('team', 'b'))]);
    expect(replicaIn(after, LOCAL)).toMatchObject(withStreamTags([tag('team', 'b')]));
  });

  it('keeps the tags and the mode apart from a change of another tag', async () => {
    world = newWorld([LOCAL], 'ENABLED');
    setStreamTags(LOCAL, tag('team', 'a'));
    const replica = { ...local(tag('team', 'a')), [MODE]: 'ENABLED' };
    const after = await update(
      [{ ...replica, Tags: [tag('x', '1')] }],
      [{ ...replica, Tags: [tag('x', '2')] }]
    );
    expect(replicaIn(after, LOCAL)).toMatchObject(replica);
  });

  it('drops both members with their declaration', async () => {
    world = newWorld([LOCAL], 'ENABLED');
    setStreamTags(LOCAL, tag('team', 'a'));
    const after = await update([{ ...local(tag('team', 'a')), [MODE]: 'ENABLED' }], [{ Region: LOCAL }]);
    expect(streamTags(LOCAL)).toEqual([]);
    expect(world.mode).toBeUndefined();
    expect(replicaIn(after, LOCAL)).not.toHaveProperty(MODE);
    expect(replicaIn(after, LOCAL)).not.toHaveProperty('ReplicaStreamSpecification');
  });

  it('shows the mode to the convergence of a failed update, from either side', async () => {
    world = newWorld([LOCAL], 'ENABLED');
    setStreamTags(LOCAL, tag('team', 'b'));
    const provider = new DynamoDBGlobalTableProvider();
    const wanted = { ...local(tag('team', 'b')), [MODE]: 'ENABLED' };
    for (const [recorded, desired] of <Bag[][]>[
      [{ Region: LOCAL }, wanted],
      [wanted, { Region: LOCAL }],
    ]) {
      const live = (await provider.readUnsettled(
        ...(['gt', 'T', TYPE, new Set(['Replicas'])] as const),
        templateOf([recorded!]),
        templateOf([desired!])
      )) as Bag;
      expect(replicaIn(live, LOCAL)[MODE]).toBe('ENABLED');
      // As for the tags of a replica, the record's stay.
      expect(replicaIn(live, LOCAL)['ReplicaStreamSpecification']).toEqual(
        recorded!['ReplicaStreamSpecification']
      );
    }
  });

  describe('where a deploy changes another tag of the replica', () => {
    const replicas = (color: string, tags?: Tag[]): Bag => ({
      Replicas: [
        {
          Region: LOCAL,
          Tags: [tag('color', color)],
          ReplicaStreamSpecification: { ResourcePolicy: { PolicyDocument: {} }, ...(tags && { Tags: tags }) },
        },
      ],
    });
    const declared = [tag('team', 'core')];
    const baselineOf = (earlier: Bag | undefined): Tag[] => {
      const read = replicas('blue', [tag('team', 'hand'), tag('extra', 'x')]);
      const [before, after] = [replicas('red', declared), replicas('blue', declared)];
      const baseline = withUnsentTags(structuredClone(read), {
        resourceType: TYPE, key: 'Replicas', read, before: [before], after, earlier,
      });
      return byKey(streamTags_(replicaIn(baseline, LOCAL)));
    };
    const streamTags_ = (replica: Bag): Tag[] => (replica['ReplicaStreamSpecification'] as { Tags: Tag[] }).Tags;

    it('an edited stream tag stays drift', () => {
      expect(baselineOf(replicas('red', declared))).toEqual(declared);
    });
    it('an earlier baseline that lists no tags says there were none', () => {
      expect(baselineOf(replicas('red', []))).toEqual([]);
    });
    it('one of an older cdkd says nothing, so the template does', () => {
      const expected = [tag('extra', 'x'), tag('team', 'core')];
      expect(baselineOf(replicas('red'))).toEqual(expected);
      expect(baselineOf(undefined)).toEqual(expected);
    });
  });
});

/** The comparison of what was sent with the read right after it: a mismatch refuses `--revert`. */
describe.each(Object.keys(BASELINES) as Baseline[])('the capture after a write: %s', (baseline) => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
  const two = [tag('team', 'core'), tag('env', 'dev')];
  const local = (color: string, members: Bag): Bag => ({ Region: LOCAL, Tags: [tag('color', color)], ...members });
  const CHANGES: Record<string, [Bag, Bag]> = {
    'another tag': [
      local('red', { ...withStreamTags(two), [MODE]: 'ENABLED' }),
      local('blue', { ...withStreamTags(two), [MODE]: 'ENABLED' }),
    ],
    'a stream tag': [local('red', withStreamTags(two)), local('red', withStreamTags([tag('team', 'new'), two[1]!]))],
    'the first stream tags and mode': [
      local('red', {}), local('red', { ...withStreamTags(two), [MODE]: 'ENABLED' }),
    ],
    'the last stream tags and mode': [
      local('red', { ...withStreamTags(two), [MODE]: 'ENABLED' }), local('red', {}),
    ],
    'an empty list of stream tags': [local('red', withStreamTags(two)), local('red', withStreamTags([]))],
    'the mode turned off': [local('red', { [MODE]: 'ENABLED' }), local('red', { [MODE]: 'DISABLED' })],
    'a mode of no value': [local('red', { [MODE]: 'DISABLED' }), local('blue', { [MODE]: 'DISABLED' })],
    'a numeric stream tag': [
      local('red', withStreamTags(two)), local('red', withStreamTags([tag('team', 7 as never), two[1]!])),
    ],
  };
  const HAND: Record<string, () => void> = {
    'nothing': () => undefined,
    'a stream tag edited': () => setStreamTags(LOCAL, tag('team', 'hand'), two[1]!),
    'a stream tag added': () => setStreamTags(LOCAL, ...two, tag('extra', 'x')),
    'the mode turned off': () => void (world.mode = undefined),
  };
  const spelled = (tags: Tag[] | undefined): Tag[] => byKey(tags ?? []).map((one) => tag(one.Key, String(one.Value)));

  async function start(from: Bag, byHand: () => void): Promise<void> {
    world = newWorld([LOCAL], (from[MODE] as string) === 'ENABLED' ? 'ENABLED' : undefined);
    world.regions[LOCAL]!.tags.set(tableArn(LOCAL), from['Tags'] as Tag[]);
    setStreamTags(LOCAL, ...(((from['ReplicaStreamSpecification'] as Bag)?.['Tags'] ?? []) as Tag[]));
    await deployed([from], baseline);
    byHand();
  }

  /** `previous`: what the update starts from, where a failed one left it unsettled. */
  async function write(kind: string, to: Bag, previous?: Bag): Promise<void> {
    const prior = state.resources['T']!;
    const target = { ...structuredClone(prior), properties: templateOf([to]) };
    delete target.observedProperties;
    delete target.unsettledProperties;
    const provider = new DynamoDBGlobalTableProvider();
    provider.tagsBaselineRereadDelaysMs = [0, 0];
    const sends: TagSend[] = [];
    await collectingTagSends(sends, () =>
      provider.update('T', 'gt', TYPE, templateOf([to]), previous ?? prior.properties!)
    );
    // AWS lists tags in an order of its own.
    setStreamTags(LOCAL, ...[...streamTags(LOCAL)].reverse());
    const live = await read(target.properties, { afterOwnWrite: true });
    if (kind === 'rollback') {
      const { baseline: observed } = await baselineAfterRevert({
        ...{ logicalId: 'T', record: { ...target, observedProperties: prior.observedProperties! } },
        ...{ earlier: prior.observedProperties!, proof: prior.observedProperties!, tagSends: sends },
        ...{ reverted: [prior.properties!], converged: new Set<string>(), read: live, provider, logger },
      });
      state = stackOf({ ...target, observedProperties: observed! });
      return;
    }
    const deps = { logger, providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never };
    target.observedProperties = structuredClone(live);
    await installExpectedBaseline(
      deps, 'T', target, structuredClone(live), { T: target }, prior, undefined, [], undefined, sends
    );
    await markUnappliedSentKeys(logger, { provider }, 'T', target, prior, live, undefined, { sends });
    expect([target.sentUnshownKeys, target.unsettledProperties]).toEqual([undefined, undefined]);
    state = stackOf(target);
  }

  describe.each(['deploy', 'rollback'])('%s', (kind) => {
    const rows = Object.keys(CHANGES).flatMap((change) => Object.keys(HAND).map((hand) => [change, hand] as const));
    it.each(rows)('of %s, with by hand %s', async (change, hand) => {
      const [from, to] = CHANGES[change]!;
      await start(from, HAND[hand]!);
      await write(kind, to);
      const declared = (to['ReplicaStreamSpecification'] as Bag | undefined)?.['Tags'] as Tag[] | undefined;
      const left = declared !== undefined && hand === 'a stream tag added';
      expect(streamTags(LOCAL).some(({ Key }) => Key === 'extra')).toBe(hand === 'a stream tag added');
      // Only an earlier read of declared tags says that a tag no template names is new.
      const isKnown = baseline === 'a baseline' && from['ReplicaStreamSpecification'] !== undefined;
      expect(await code()).toBe(left && isKnown ? 1 : 0);
      if (declared === undefined && to[MODE] === undefined) return;
      const expected = [...(declared ?? []), ...(left && !isKnown ? [tag('extra', 'x')] : [])];
      // An edit after it is reported and never refused.
      if (declared !== undefined) setStreamTags(LOCAL, tag('team', 'later'));
      if (to[MODE] === 'ENABLED') world.mode = undefined;
      if (to[MODE] === 'DISABLED') world.mode = 'ENABLED';
      expect(await code()).toBe(1);
      expect(await code('--revert', '--yes')).toBe(0);
      expect(world.mode).toBe(to[MODE] === 'ENABLED' ? 'ENABLED' : undefined);
      if (declared !== undefined) expect(spelled(streamTags(LOCAL))).toEqual(spelled(expected));
      expect(await code()).toBe(0);
    });
  });

  /**
   * The failed update reached AWS; the next deploy has the template of either side. A change of the
   * replica's own tags is left out: its journal says which were attempted.
   */
  const failed = Object.keys(CHANGES).filter((change) => !['another tag', 'a mode of no value'].includes(change)).flatMap((change) => (['from', 'to'] as const).map((next) => [change, next] as const));
  it.each(failed)('after a failed update of %s, a deploy of "%s" settles', async (change, next) => {
    const [from, to] = CHANGES[change]!;
    const wanted = next === 'from' ? from : to;
    await start(from, () => undefined);
    const provider = new DynamoDBGlobalTableProvider();
    await provider.update('T', 'gt', TYPE, templateOf([to]), templateOf([from]));
    const record = state.resources['T']!;
    record.unsettledProperties = ['Replicas'];
    const previous = await settleUnsettledPrevious({
      ...{ provider, logicalId: 'T', physicalId: 'gt', resourceType: TYPE },
      ...{ recordedProperties: record.properties!, previous: record.properties! },
      ...{ names: new Set(['Replicas']), sent: [templateOf([to])], desired: templateOf([wanted]) },
    });
    await write('deploy', wanted, previous);
    expect(world.mode).toBe(wanted[MODE] === 'ENABLED' ? 'ENABLED' : undefined);
    const declared = (wanted['ReplicaStreamSpecification'] as Bag | undefined)?.['Tags'] as Tag[] | undefined;
    if (declared !== undefined) expect(spelled(streamTags(LOCAL))).toEqual(spelled(declared));
    expect(await code()).toBe(0);
    if (declared === undefined) return;
    setStreamTags(LOCAL, tag('team', 'later'));
    expect(await code()).toBe(1);
    expect(await code('--revert', '--yes')).toBe(0);
    expect(await code()).toBe(0);
  });
});
