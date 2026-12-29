/**
 * A baseline that an older cdkd stored where the tag read of a replica was refused: `Tags: []`,
 * with no note. The real `drift` and `state refresh-observed` commands, with DynamoDB in memory.
 */
import { PolicyNotFoundException } from '@aws-sdk/client-dynamodb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]) => void logged.lines.push(args.map(String).join(' '));
  const logger = {
    ...{ setLevel: vi.fn(), getLevel: () => 'info' },
    ...{ debug: log, info: log, warn: log, error: log },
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
    ...{ s3: {}, iam: { send: vi.fn() }, destroy: () => undefined },
    dynamoDB: {
      send: (command: never) => aws.send('us-east-1', command),
      config: { region: async () => 'us-east-1' },
    },
    secretsManager: {
      send: async () => ({ SecretString: '{"pw":"plain-secret-1"}', VersionId: 'v1' }),
      config: { region: async () => 'us-east-1' },
    },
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
const store = vi.hoisted(() => ({ state: undefined as unknown }));
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: async () => ({ state: structuredClone(store.state), etag: '"etag-1"' }),
    listStacks: async () => [{ stackName: 'TestStack', region: 'us-east-1' }],
    verifyBucketExists: async () => undefined,
    saveState: async (...args: unknown[]) => {
      store.state = args.find((arg) => (arg as Partial<StackState>)?.resources !== undefined);
      return '"etag-2"';
    },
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
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { createStateCommand } from '../../../src/cli/commands/state.js';
import { installExpectedBaseline } from '../../../src/deployment/deploy-engine/observed-capture-expected.js';
import { markUnappliedSentKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { baselineAfterRevert } from '../../../src/deployment/rollback-executor/replay-revert-unapplied.js';
import {
  replayRollback,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { collectingTagSends, type TagSend } from '../../../src/provisioning/tag-sends.js';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';

type Bag = Record<string, unknown>;
type Tags = { Key: string; Value: string }[];
const [LOCAL, REMOTE] = ['us-east-1', 'eu-west-1'];
const TOKEN = '{{resolve:secretsmanager:s:SecretString:pw}}';
const tagsOf = (team: string, token: string): Tags => [
  { Key: 'team', Value: team },
  { Key: 'token', Value: token },
];

/** The live tags of each replica, and the calls that changed them. */
let live: Record<string, Tags>;
let writes: { region: string; name: string }[];

async function answer(region: string, command: { constructor: { name: string }; input: Bag }) {
  const { name } = command.constructor;
  const { input } = command;
  if (/^(Tag|Untag|Update|Put|Delete)/.test(name)) writes.push({ region, name });
  switch (name) {
    case 'DescribeTableCommand':
      return {
        Table: {
          ...{ TableName: 'gt', TableId: 'id', TableStatus: 'ACTIVE' },
          TableArn: `arn:aws:dynamodb:${region}:123456789012:table/gt`,
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
          BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
          DeletionProtectionEnabled: false,
          Replicas: Object.keys(live)
            .filter((one) => one !== region)
            .map((RegionName) => ({ RegionName, ReplicaStatus: 'ACTIVE' })),
        },
      };
    case 'DescribeContinuousBackupsCommand':
      return {
        ContinuousBackupsDescription: {
          PointInTimeRecoveryDescription: { PointInTimeRecoveryStatus: 'DISABLED' },
        },
      };
    case 'DescribeContributorInsightsCommand':
      return { ContributorInsightsStatus: 'DISABLED' };
    case 'DescribeKinesisStreamingDestinationCommand':
      return { KinesisDataStreamDestinations: [] };
    case 'GetResourcePolicyCommand':
      throw new PolicyNotFoundException({ message: 'no policy', $metadata: {} });
    case 'ListTagsOfResourceCommand':
      return { Tags: live[region] };
    case 'TagResourceCommand': {
      const set = input['Tags'] as Tags;
      live[region] = [
        ...live[region]!.filter(({ Key }) => !set.some((one) => one.Key === Key)),
        ...set,
      ];
      return {};
    }
    case 'UntagResourceCommand':
      live[region] = live[region]!.filter(
        ({ Key }) => !(input['TagKeys'] as string[]).includes(Key)
      );
      return {};
    default:
      return {};
  }
}

let exit: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logged.lines.length = 0;
  writes = [];
  registry.provider = new DynamoDBGlobalTableProvider();
  aws.send = (region, command) => answer(region, command);
  exit = vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
    throw new Error(`__exit__${code}`);
  }) as never);
});
afterEach(() => exit.mockRestore());

async function codeOf(run: () => Promise<unknown>): Promise<number> {
  exit.mockClear();
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
    logged.lines.push(String(text));
    return true;
  });
  try {
    await run();
    return 0;
  } catch (error) {
    const [first] = exit.mock.calls as unknown[][];
    if (first === undefined) throw error;
    return Number(first[0]);
  } finally {
    write.mockRestore();
  }
}
const COMMON = ['--state-bucket', 'b', '--region', LOCAL];
const drift = (...mode: string[]) =>
  codeOf(async () => {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', ...COMMON, ...mode], { from: 'user' });
  });
const refreshObserved = () =>
  codeOf(async () => {
    const cmd = createStateCommand();
    cmd.exitOverride();
    await cmd.parseAsync(
      ['refresh-observed', 'TestStack', '--stack-region', LOCAL, '--yes', ...COMMON],
      { from: 'user' }
    );
  });

const recorded = (): ResourceState => (store.state as StackState).resources['T']!;
const recordedTags = (): Record<string, unknown> =>
  Object.fromEntries(
    (recorded().observedProperties!['Replicas'] as Bag[]).map((one) => [one['Region'], one['Tags']])
  );

/** AWS holds the declared tags; the baseline holds none for the Regions in `neverRead`. */
function given(regions: string[], neverRead: string[], token: string): void {
  const declared = tagsOf('core', token);
  const sent = tagsOf('core', token === 'x' ? token : 'plain-secret-1');
  live = Object.fromEntries(regions.map((region) => [region, structuredClone(sent)]));
  const properties = {
    TableName: 'gt',
    BillingMode: 'PAY_PER_REQUEST',
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
    Replicas: regions.map((Region) => ({ Region, Tags: declared })),
  };
  const Replicas = regions.map((Region) => ({
    ...{ Region, TableClass: 'STANDARD', DeletionProtectionEnabled: false },
    ContributorInsightsSpecification: { Enabled: false },
    PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: false },
    Tags: neverRead.includes(Region) ? [] : declared,
  }));
  store.state = {
    ...{ version: 17, stackName: 'TestStack', region: LOCAL, outputs: {}, lastModified: 0 },
    resources: {
      T: {
        ...{ physicalId: 'gt', resourceType: 'AWS::DynamoDB::GlobalTable', provisionedBy: 'sdk' },
        ...{ properties, observedProperties: { ...properties, Replicas } },
        ...{ attributes: {}, dependencies: [] },
        ...(token === '***' && {
          noEchoLeaves: regions.map((_region, i) => ['Replicas', i, 'Tags', 1, 'Value']),
        }),
      },
    },
  };
}

const FORMS = { 'plain values': 'x', 'a value by reference': TOKEN, 'a NoEcho value': '***' };
const TABLES: Record<string, [regions: string[], neverRead: string[]]> = {
  'both replicas': [[REMOTE!, LOCAL!], [REMOTE!, LOCAL!]],
  'the remote replica': [[REMOTE!, LOCAL!], [REMOTE!]],
  'the local replica': [[REMOTE!, LOCAL!], [LOCAL!]],
  'a table of one Region': [[LOCAL!], [LOCAL!]],
};
const ROWS = Object.keys(TABLES).flatMap((table) =>
  Object.keys(FORMS).map((form) => [table, form as keyof typeof FORMS] as const)
);

describe.each(ROWS)('tags never read of %s, %s', (table, form) => {
  const [regions, neverRead] = TABLES[table]!;
  const token = FORMS[form];

  it('is not compared, and a revert keeps every tag', async () => {
    given(regions, neverRead, token);
    const before = structuredClone(live);

    // A mask in the other replica reads as a change; the revert below refuses it.
    const isMaskBeside = form === 'a NoEcho value' && neverRead.length < regions.length;
    expect(await drift()).toBe(isMaskBeside ? 1 : 2);
    const said = logged.lines.join('\n');
    for (const region of neverRead) expect(said).toContain(`Replicas[Region=${region}]`);
    expect(said).not.toContain(', Tags could');
    expect(said).not.toContain('plain-secret-1');
    await drift('--revert', '--yes');

    expect(live).toEqual(before);
    expect(writes).toEqual([]);
  });

  it('is recorded by refresh-observed, and is no drift after it', async () => {
    given(regions, neverRead, token);

    expect(await refreshObserved()).toBe(0);

    expect(recordedTags()).toEqual(
      Object.fromEntries(regions.map((region) => [region, tagsOf('core', token)]))
    );
    expect(JSON.stringify(store.state)).not.toContain('plain-secret-1');
    expect(await drift()).toBe(0);
  });

  it('never takes a tag changed by hand as the baseline', async () => {
    given(regions, neverRead, token);
    for (const region of regions) live[region]![0]!.Value = 'by-hand';

    await refreshObserved();

    expect(JSON.stringify(store.state)).not.toContain('by-hand');
    expect(JSON.stringify(store.state)).not.toContain('plain-secret-1');
    expect(await drift()).not.toBe(0);
    await drift('--revert', '--yes');
    expect(writes.filter(({ name }) => name === 'UntagResourceCommand')).toEqual([]);
  });
});

describe('an empty tag list that is no failed read', () => {
  it('is still compared where the template declares no tags', async () => {
    given([LOCAL!], [LOCAL!], 'x');
    delete (recorded().properties['Replicas'] as Bag[])[0]!['Tags'];
    expect(await drift()).toBe(1);
  });

  it('is still no drift where AWS holds no tags either', async () => {
    given([LOCAL!], [LOCAL!], 'x');
    live[LOCAL!] = [];
    expect(await drift()).toBe(0);
  });

  it('leaves a hand edit of another replica reported and reverted', async () => {
    given([REMOTE!, LOCAL!], [REMOTE!], 'x');
    live[LOCAL!]![0]!.Value = 'by-hand';
    expect(await drift()).toBe(1);
    await drift('--revert', '--yes');
    expect(live[LOCAL!]).toEqual(expect.arrayContaining(tagsOf('core', 'x')));
    expect(live[REMOTE!]).toEqual(tagsOf('core', 'x'));
  });
});

/** The rule is a declared key in AWS: without one, the empty list can be a removal that was accepted. */
describe.each([[[LOCAL!]], [[REMOTE!]], [[REMOTE!, LOCAL!]]])('at %s, an empty recorded tag list', (at) => {
  const EXTRA = { Key: 'extra', Value: 'x' };
  const tagsNow = (): Tags[] => at.map((region) => live[region]!);
  const all = (tags: Tags): Tags[] => at.map(() => tags);
  async function acceptedRemoval(): Promise<void> {
    given([REMOTE!, LOCAL!], [], 'x');
    for (const region of at) live[region] = [];
    await drift('--accept', '--yes');
    expect(at.map((region) => recordedTags()[region])).toEqual(all([]));
    for (const region of at) live[region] = [EXTRA];
    writes = [];
  }

  it('reports and reverts an undeclared tag after an accepted removal', async () => {
    await acceptedRemoval();
    expect(await drift()).toBe(1);
    await drift('--revert', '--yes');
    expect(tagsNow()).toEqual(all([]));
    expect(await drift()).toBe(0);
  });

  it('accepts it', async () => {
    await acceptedRemoval();
    await drift('--accept', '--yes');
    expect(await drift()).toBe(0);
    expect(tagsNow()).toEqual(all([EXTRA]));
  });

  it('never puts the removed tags back after refresh-observed', async () => {
    await acceptedRemoval();
    await refreshObserved();
    await drift('--revert', '--yes');
    for (const tags of tagsNow()) expect(tags.map(({ Key }) => Key)).not.toContain('team');
    expect(await drift()).toBe(0);
  });

  it.each([[[]], [[EXTRA]]])('counts as never read with one declared key left, beside %j', async (beside) => {
    given([REMOTE!, LOCAL!], at, 'x');
    for (const region of at) live[region] = [tagsOf('core', 'x')[1]!, ...beside];
    const before = structuredClone(live);
    expect(await drift()).toBe(2);
    await drift('--revert', '--yes');
    expect(live).toEqual(before);
    await refreshObserved();
    expect(at.map((region) => recordedTags()[region])).toEqual(all(tagsOf('core', 'x')));
    expect(await drift()).toBe(1);
  });
});

/** The next deploy, or the revert of a failed one, beside a replica whose tags were never read. */
describe.each(['deploy', 'rollback'])('the baseline after a %s', (kind) => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
  const TYPE = 'AWS::DynamoDB::GlobalTable';

  async function write(change: (properties: Bag) => void): Promise<void> {
    const prior = structuredClone(recorded());
    const properties = structuredClone(prior.properties);
    change(properties);
    const provider = new DynamoDBGlobalTableProvider();
    provider.tagsBaselineRereadDelaysMs = [0, 0];
    const sends: TagSend[] = [];
    await collectingTagSends(sends, () =>
      provider.update('T', 'gt', TYPE, properties, prior.properties)
    );
    const read = (await provider.readCurrentState('gt', 'T', TYPE, properties, {
      afterOwnWrite: true,
    })) as Bag;
    const target: ResourceState = { ...prior, properties };
    if (kind === 'rollback') {
      const earlier = prior.observedProperties!;
      const { baseline } = await baselineAfterRevert({
        ...{ logicalId: 'T', record: target, earlier, proof: earlier, tagSends: sends },
        ...{ reverted: [prior.properties], converged: new Set<string>(), read, provider, logger },
      });
      target.observedProperties = baseline!;
    } else {
      const registryOf = { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never;
      target.observedProperties = structuredClone(read);
      await installExpectedBaseline(
        ...([{ logger, providerRegistry: registryOf }, 'T', target, structuredClone(read)] as const),
        ...([{ T: target }, prior, undefined, [], undefined, sends] as const)
      );
      await markUnappliedSentKeys(logger, { provider }, 'T', target, prior, read, undefined, { sends });
    }
    (store.state as StackState).resources['T'] = target;
  }

  const EDITS: Record<string, (tags: Tags) => Tags> = {
    nothing: (tags) => tags,
    'a tag added': (tags) => [...tags, { Key: 'extra', Value: 'x' }],
    'a tag changed': (tags) => tags.map((one) => (one.Key === 'team' ? { ...one, Value: 'by-hand' } : one)),
    'a tag removed': (tags) => tags.filter(({ Key }) => Key !== 'team'),
  };
  const setToken = (properties: Bag, region: string): void => {
    for (const one of properties['Replicas'] as Bag[]) {
      if (one['Region'] === region) one['Tags'] = tagsOf('core', 'y');
    }
  };
  const [UNREAD, READ] = ['the unread replica', 'the read replica'];
  const WRITES = [UNREAD, READ, 'both', 'another property'];
  const rows = [LOCAL!, REMOTE!].flatMap((unread) =>
    WRITES.flatMap((sent) =>
      Object.keys(EDITS).flatMap((edit) =>
        (edit === 'nothing' ? [READ] : [READ, UNREAD]).map((where) => [unread, sent, edit, where!] as const)
      )
    )
  );
  it.each(rows)('%s unread, sent: %s, by hand: %s at %s', async (unread, sent, edit, where) => {
    const read = unread === LOCAL ? REMOTE! : LOCAL!;
    given([REMOTE!, LOCAL!], [unread], 'x');
    const edited = where === UNREAD ? unread : read;
    live[edited] = EDITS[edit]!(live[edited]!);

    await write((properties) => {
      if (sent === UNREAD || sent === 'both') setToken(properties, unread);
      if (sent === READ || sent === 'both') setToken(properties, read);
      if (sent === 'another property') {
        properties['TimeToLiveSpecification'] = { AttributeName: 'ttl', Enabled: true };
      }
    });

    // Without tags in the write, tags that are not as declared stay unread.
    const isStillUnread = sent === 'another property' && edit !== 'nothing' && where === UNREAD;
    // AWS then holds only the tag this write sent, as it does after an accepted removal of them all.
    const isLikeAcceptedRemoval =
      (sent === UNREAD || sent === 'both') && edit === 'a tag removed' && where === UNREAD;
    const isQuiet = edit === 'nothing' || isLikeAcceptedRemoval;
    expect(await drift()).toBe(isStillUnread ? 2 : isQuiet ? 0 : 1);
    await drift('--revert', '--yes');
    if (isStillUnread || isLikeAcceptedRemoval) return;
    const declared = (recorded().properties['Replicas'] as Bag[]).find((one) => one['Region'] === edited)!;
    const byKey = (tags: Tags): Tags => [...tags].sort((a, b) => a.Key.localeCompare(b.Key));
    expect(byKey(live[edited]!)).toEqual(byKey(declared['Tags'] as Tags));
  });

  const REMOVED_AT = [[LOCAL!], [REMOTE!], [REMOTE!, LOCAL!]];
  const afterRemoval = REMOVED_AT.flatMap((at) => REMOVED_AT.map((sent) => [at, sent] as const));
  it.each(afterRemoval)('all tags removed and accepted, one added at %s, sent: %s', async (at, sent) => {
    given([REMOTE!, LOCAL!], [], 'x');
    for (const region of at) live[region] = [];
    await drift('--accept', '--yes');
    for (const region of at) live[region] = [{ Key: 'extra', Value: 'x' }];

    await write((properties) => {
      for (const region of sent) setToken(properties, region);
    });

    expect(await drift()).toBe(1);
    await drift('--revert', '--yes');
    for (const region of at) {
      expect(live[region]).toEqual(sent.includes(region) ? [{ Key: 'token', Value: 'y' }] : []);
    }
  });

  it('every tag key replaced on the unread replica is no drift', async () => {
    given([REMOTE!, LOCAL!], [REMOTE!], 'x');
    await write((properties) => {
      (properties['Replicas'] as Bag[])[0]!['Tags'] = [{ Key: 'squad', Value: 'core' }];
    });
    expect(await drift()).toBe(0);
  });
});

/**
 * A deploy changed one tag, another resource failed, a tag edit was taken with `drift --accept`, then
 * `cdkd rollback`: the accepted tags are the baseline, whatever the older one could not read.
 */
describe('cdkd rollback after drift --accept', () => {
  const ACCEPTED: Record<string, (value: string) => Record<string, string>> = {
    'a tag added': (token) => ({ team: 'core', token, extra: 'x' }),
    'a tag changed': (token) => ({ team: 'by-hand', token }),
    'a tag removed': (token) => ({ token }),
    'all tags removed': () => ({}),
    'all tags removed and another added': () => ({ extra: 'x' }),
  };
  const listOf = (tags: Record<string, string>): Tags =>
    Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));

  async function rollBack(properties: Bag, observedProperties: Bag, provider: object) {
    const previousState = structuredClone(recorded());
    const resources = { T: { ...structuredClone(previousState), properties, observedProperties } };
    const quiet = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn() };
    const ctx = {
      ...{ region: LOCAL, logger: { ...quiet, child: () => quiet }, recordEvent: () => undefined },
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    } as unknown as RollbackExecutorContext;
    const operation = {
      ...{ logicalId: 'T', changeType: 'UPDATE' as const, previousState, properties },
      ...{ physicalId: previousState.physicalId, resourceType: previousState.resourceType },
      ...{ provisionedBy: 'sdk' as const, oldResourceRetained: false },
    };
    await replayRollback([operation], resources, 'TestStack', ctx, { isInterrupted: () => false });
    (store.state as StackState).resources = resources;
  }

  const both = [REMOTE!, LOCAL!];
  const rows = [[], [LOCAL!], [REMOTE!], both].flatMap((unread) =>
    [[LOCAL!], [REMOTE!], both].flatMap((sent) =>
      both.flatMap((edited) => Object.keys(ACCEPTED).map((edit) => [unread, sent, edited, edit] as const))
    )
  );
  it.each(rows)('never read: %s, deployed: %s, accepted at %s: %s', async (unread, sent, edited, edit) => {
    given(both, [...unread], 'x');
    const tokenOf = (region: string): string => (sent.includes(region) ? 'y' : 'x');
    const withTags = (bag: Bag, tags: (region: string) => Tags): Bag => ({
      ...bag,
      Replicas: (bag['Replicas'] as Bag[]).map((one) => ({ ...one, Tags: tags(one['Region'] as string) })),
    });
    const { properties, observedProperties } = recorded();
    const deployed = withTags(properties, (region) => tagsOf('core', tokenOf(region)));
    for (const region of both) live[region] = tagsOf('core', tokenOf(region));
    live[edited] = listOf(ACCEPTED[edit]!(tokenOf(edited)));
    const accepted = withTags(observedProperties!, (region) => structuredClone(live[region]!));
    const provider = new DynamoDBGlobalTableProvider();
    provider.tagsBaselineRereadDelaysMs = [0, 0];

    await rollBack(deployed, accepted, provider);

    const expected = Object.fromEntries(both.map((region) => [region, { team: 'core', token: 'x' }]));
    const now = Object.fromEntries(
      both.map((region) => [region, Object.fromEntries(live[region]!.map((one) => [one.Key, one.Value]))])
    );
    // The rollback sends the tag that the deploy changed, also where all were removed.
    const left = { ...ACCEPTED[edit]!('x'), ...(sent.includes(edited) && { token: 'x' }) };
    const isBare = Object.keys(left).length === 0;
    expect(now).toEqual({ ...expected, [edited]: left });
    expect(await drift()).toBe(0);
    live[edited] = tagsOf('later', 'x');
    // An empty recorded list beside declared tags counts as never read once AWS holds tags.
    expect(await drift()).toBe(isBare ? 2 : 1);
  });

  /** A deploy of `env`, beside a secret that no write changed. */
  const secretRows = Object.keys(ACCEPTED).slice(0, 3).flatMap((edit) =>
    [TOKEN, '***'].flatMap((token) => [true, false].map((isRead) => [edit, token, isRead] as const))
  );
  it.each(secretRows)('beside a secret, %s: %s, older tags read: %s', async (edit, token, isRead) => {
    given([LOCAL!], [LOCAL!], token);
    const withEnv = (tags: Tags, env: string): Tags => [...tags, { Key: 'env', Value: env }];
    const { properties, observedProperties } = recorded();
    const replicaOf = (bag: Bag): Bag => (bag['Replicas'] as Bag[])[0]!;
    const withTags = (bag: Bag, Tags: Tags): Bag => ({ ...bag, Replicas: [{ ...replicaOf(bag), Tags }] });
    recorded().properties = withTags(properties, withEnv(tagsOf('core', token), 'a'));
    if (isRead) {
      recorded().observedProperties = withTags(observedProperties!, withEnv(tagsOf('core', token), 'a'));
    }
    live[LOCAL!] = withEnv(listOf(ACCEPTED[edit]!('plain-secret-1')), 'b');
    const provider = new DynamoDBGlobalTableProvider();
    provider.tagsBaselineRereadDelaysMs = [0, 0];

    await rollBack(
      withTags(properties, withEnv(tagsOf('core', token), 'b')),
      withTags(observedProperties!, withEnv(listOf(ACCEPTED[edit]!(token)), 'b')),
      provider
    );

    expect(JSON.stringify([recorded(), logged.lines])).not.toContain('plain-secret-1');
    const now = Object.fromEntries(live[LOCAL!]!.map((one) => [one.Key, one.Value]));
    expect(now).toEqual({ ...ACCEPTED[edit]!('plain-secret-1'), env: 'a' });
    const stored = Object.fromEntries((recordedTags()[LOCAL!] as Tags).map((one) => [one.Key, one.Value]));
    // Beside a secret, a text the template does not hold is masked, with the older tags read or not.
    const isMasked = edit === 'a tag added' || (edit === 'a tag changed' && token === '***');
    const masked = edit === 'a tag added' ? { extra: '***' } : { team: '***' };
    expect(stored).toEqual({ ...ACCEPTED[edit]!(token), env: 'a', ...(isMasked && masked) });
    expect(await drift()).toBe(edit === 'a tag added' && token === TOKEN ? 2 : 0);
  });

  // Any live tag shows a Glue list as never read, so there an accepted removal of all is not kept.
  const glueRows = Object.keys(ACCEPTED)
    .flatMap((edit) => [true, false].map((isRead) => [edit, isRead] as const))
    .filter(([edit, isRead]) => isRead || edit !== 'all tags removed');
  it.each(glueRows)('the tags of a Glue job, accepted: %s, older tags read: %s', async (edit, isRead) => {
    let tags = ACCEPTED[edit]!('y');
    const provider = {
      readCurrentState: async () => ({ Name: 'job', Tags: { ...tags } }),
      update: async (...[, , , desired, previous]: [string, string, string, Bag, Bag]) => {
        const [to, from] = [desired, previous].map((bag) => bag['Tags'] as Record<string, string>);
        for (const [key, value] of Object.entries(to!)) if (from![key] !== value) tags[key] = value;
        return { physicalId: 'job', wasReplaced: false };
      },
    };
    registry.provider = provider;
    const properties = { Name: 'job', Tags: { team: 'core', token: 'x' } };
    store.state = {
      ...{ version: 17, stackName: 'TestStack', region: LOCAL, outputs: {}, lastModified: 0 },
      resources: {
        T: {
          ...{ physicalId: 'job', resourceType: 'AWS::Glue::Job', provisionedBy: 'sdk' },
          ...{ properties, observedProperties: { Name: 'job', Tags: isRead ? properties.Tags : [] } },
          ...{ attributes: {}, dependencies: [] },
        },
      },
    };

    await rollBack(
      { Name: 'job', Tags: { team: 'core', token: 'y' } },
      { Name: 'job', Tags: { ...tags } },
      provider
    );

    expect(tags).toEqual({ ...ACCEPTED[edit]!('x'), token: 'x' });
    expect(await drift()).toBe(0);
    tags = { team: 'later', token: 'x' };
    expect(await drift()).toBe(1);
  });
});
