import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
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
  registry.provider = new DynamoDBGlobalTableProvider();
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

async function run(command: { exitOverride(): unknown; parseAsync(a: string[], o: object): Promise<unknown> }, args: string[]) {
  command.exitOverride();
  return exitOf(exit as never, () =>
    command.parseAsync([...args, '--state-bucket', 'b', '--region', LOCAL], { from: 'user' })
  );
}
const drift = (...mode: string[]) => run(createDriftCommand(), ['TestStack', ...mode]);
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
      const refresh = () =>
        run(createStateCommand(), ['refresh-observed', 'TestStack', '--stack-region', LOCAL, '--yes']);
      expect((await refresh()).code).toBe(0);
      expect(observedIn(region)).toMatchObject(withStreamTags(byKey(declared)));
      expect(await code()).toBe(0);
      setStreamTags(region, tag('team', 'hand'));
      expect((await refresh()).code).toBe(0);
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
    for (const [recorded, desired] of [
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
