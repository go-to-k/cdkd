import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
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
const send = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = {
    s3: {},
    iam: { send: vi.fn() },
    secretsManager: {
      send: async () => ({ SecretString: JSON.stringify({ pw: 'plain-secret-1', flag: 'true' }), VersionId: 'v1' }),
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

vi.mock('@aws-sdk/client-auto-scaling', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  AutoScalingClient: vi.fn(() => ({ send, config: { region: async () => 'us-east-1' } })),
}));
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SecretsManagerClient: class {
    config = { region: async () => 'us-east-1' };
    async send(): Promise<unknown> {
      return { SecretString: JSON.stringify({ pw: 'plain-secret-1', flag: 'true' }), VersionId: 'v1' };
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

const registry = vi.hoisted(() => ({ provider: undefined as unknown, route: 'sdk' }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => registry.provider,
    getProviderFor: () => ({ provider: registry.provider, provisionedBy: registry.route }),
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

import { createStateRefreshObservedCommand } from '../../../src/cli/commands/state/refresh-observed.js';
import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { ASGProvider } from '../../../src/provisioning/providers/asg-provider.js';

/** go-to-k/cdkd#9658: `CreateOrUpdateTags` refuses a tag without `PropagateAtLaunch`. */
const TYPE = 'AWS::AutoScaling::AutoScalingGroup';
const PW = '{{resolve:secretsmanager:s:SecretString:pw}}';
const FLAG = '{{resolve:secretsmanager:s:SecretString:flag}}';
type Bag = Record<string, unknown>;
interface Tag {
  Key: string;
  Value: string;
  PropagateAtLaunch?: unknown;
}

let live: Tag[] = [];
let state: StackState;
const upserts: Tag[][] = [];

/** The group as Auto Scaling answers it, tags included. */
async function autoScaling(command: { constructor: { name: string }; input: Bag }): Promise<unknown> {
  const sent = (command.input['Tags'] ?? []) as Tag[];
  switch (command.constructor.name) {
    case 'DescribeAutoScalingGroupsCommand':
      return {
        AutoScalingGroups: [
          {
            ...{ AutoScalingGroupName: 'asg', MinSize: 0, MaxSize: 0, DesiredCapacity: 0 },
            Tags: live.map((tag) => ({ ...tag, ResourceId: 'asg', ResourceType: 'auto-scaling-group' })),
          },
        ],
      };
    case 'CreateOrUpdateTagsCommand':
      if (sent.some((tag) => typeof tag.PropagateAtLaunch !== 'boolean')) {
        throw Object.assign(new Error('Incomplete tags information.'), { name: 'ValidationError' });
      }
      upserts.push(sent);
      for (const { Key, Value, PropagateAtLaunch } of sent) {
        live = [...live.filter((tag) => tag.Key !== Key), { Key, Value, PropagateAtLaunch }];
      }
      return {};
    case 'DeleteTagsCommand':
      live = live.filter((tag) => !sent.some(({ Key }) => Key === tag.Key));
      return {};
    default:
      return {};
  }
}

let exit: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logged.lines.length = 0;
  upserts.length = 0;
  saved.mockClear();
  registry.provider = new ASGProvider();
  registry.route = 'sdk';
  send.mockImplementation(autoScaling);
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

async function drift(...mode: string[]): Promise<{ code: number; paths: string[] }> {
  const out: string[] = [];
  const write = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(((chunk: string) => (out.push(String(chunk)), true)) as never);
  exit.mockClear();
  const command = createDriftCommand();
  command.exitOverride();
  await command
    .parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...mode], { from: 'user' })
    .catch(() => undefined);
  write.mockRestore();
  const code = (exit.mock.calls.at(-1)?.[0] as number | undefined) ?? 0;
  if (!mode.includes('--json')) return { code, paths: [] };
  const [report] = [JSON.parse(out.join(''))].flat() as { drifted: { changes: { path: string }[] }[] }[];
  return { code, paths: report!.drifted.flatMap(({ changes }) => changes.map(({ path }) => path)) };
}

const tag = (Key: string, Value: string, flag?: unknown): Tag => ({
  Key,
  Value,
  ...(flag !== undefined && { PropagateAtLaunch: flag }),
});
const withoutFlags = (tags: Tag[]): Tag[] => tags.map(({ Key, Value }) => ({ Key, Value }));

/** What the record holds next to the template. */
const BASELINES = {
  'no baseline': () => undefined,
  'a baseline': (tags: Tag[]) => tags,
  'a baseline of an older cdkd': withoutFlags,
};
type Baseline = keyof typeof BASELINES;

/** The stack as deployed: AWS holds what a create sent. */
async function deployed(declared: Tag[], baseline: Baseline): Promise<void> {
  live = declared.map((one) => ({
    ...one,
    Value: one.Value.replace(PW, 'plain-secret-1'),
    PropagateAtLaunch: String(one.PropagateAtLaunch ?? false) === 'true',
  }));
  const read = (await new ASGProvider().readCurrentState('asg', 'R', TYPE)) as Bag;
  const stored = (read['Tags'] as Tag[]).map((one) => ({
    ...one,
    Value: one.Value.replace('plain-secret-1', PW),
  }));
  const Tags = BASELINES[baseline](stored);
  state = {
    ...{ version: 3, stackName: 'TestStack', region: 'us-east-1', outputs: {}, lastModified: 0 },
    resources: {
      R: {
        ...{ physicalId: 'asg', resourceType: TYPE },
        properties: { MinSize: '0', MaxSize: '0', Tags: declared },
        ...(Tags && { observedProperties: { ...read, Tags } }),
      } as ResourceState,
    },
  };
}

describe.each(Object.keys(BASELINES) as Baseline[])('%s', (baseline) => {
  describe.each([
    ['true', true, true],
    ['false', false, false],
    ['the text "true"', 'true', true],
    ['nothing', undefined, false],
  ])('the template says %s', (_name, declared, created) => {
    const template = [tag('other', 'x', true), tag('team', 'core', declared)];

    it('is no drift as deployed', async () => {
      await deployed(template, baseline);
      expect(await drift('--json')).toEqual({ code: 0, paths: [] });
    });

    it('is drift where someone switched it, and reverts', async () => {
      await deployed(template, baseline);
      live = [tag('other', 'x', true), tag('team', 'core', !created)];
      const { code, paths } = await drift('--json');
      expect(code).toBe(1);
      expect(paths.every((path) => path.startsWith('Tags'))).toBe(true);
      expect((await drift('--revert', '--yes')).code).toBe(0);
      expect(upserts).toEqual([[expect.objectContaining(tag('team', 'core', created))]]);
      expect(await drift('--json')).toEqual({ code: 0, paths: [] });
    });

    it.each([
      ['another value', [tag('other', 'x', true), tag('team', 'hand', created)]],
      ['no such tag', [tag('other', 'x', true)]],
      ['no tag at all', []],
    ])('puts it back where AWS has %s', async (_what, now) => {
      await deployed(template, baseline);
      live = now;
      expect((await drift('--json')).code).toBe(1);
      expect((await drift('--revert', '--yes')).code).toBe(0);
      expect(logged.lines.join('\n')).toContain('1 reverted');
      expect(live.find(({ Key }) => Key === 'team')).toEqual(tag('team', 'core', created));
      expect(live.find(({ Key }) => Key === 'other')).toEqual(tag('other', 'x', true));
      expect(await drift('--json')).toEqual({ code: 0, paths: [] });
    });
  });

  it('takes a tag away that someone added', async () => {
    await deployed([tag('team', 'core', true)], baseline);
    live = [...live, tag('extra', 'hand', false)];
    expect((await drift('--json')).code).toBe(1);
    expect((await drift('--revert', '--yes')).code).toBe(0);
    // Against the template alone, a revert keeps a tag the template does not have.
    const kept = baseline === 'no baseline' ? [tag('extra', 'hand', false)] : [];
    expect(live).toEqual([tag('team', 'core', true), ...kept]);
    expect(upserts).toEqual([]);
  });

  it('stores no secret of another tag', async () => {
    await deployed([tag('team', 'core', true), tag('token', PW, true)], baseline);
    live = live.map((one) => (one.Key === 'team' ? tag('team', 'hand', false) : one));
    expect((await drift('--revert', '--yes')).code).toBe(0);
    expect(live.find(({ Key }) => Key === 'team')).toEqual(tag('team', 'core', true));
    expect(live.find(({ Key }) => Key === 'token')).toEqual(tag('token', 'plain-secret-1', true));
    expect(JSON.stringify([state, saved.mock.calls])).not.toContain('plain-secret-1');
    expect(logged.lines.join('\n')).not.toContain('plain-secret-1');
    expect((await drift('--json')).code).toBe(0);
  });
});

describe.each([true, false])('an accepted tag the template lacks, live flag %s', (flag) => {
  beforeEach(async () => {
    await deployed([tag('team', 'core', true)], 'a baseline of an older cdkd');
    live = [...live, tag('extra', 'hand', flag)];
    (state.resources['R']!.observedProperties!['Tags'] as Tag[]).push(tag('extra', 'hand'));
  });

  it('is no drift', async () => {
    expect(await drift('--json')).toEqual({ code: 0, paths: [] });
  });

  it('gets its value back and keeps the live flag', async () => {
    live = [tag('team', 'core', true), tag('extra', 'edited', flag)];
    expect((await drift('--revert', '--yes')).code).toBe(0);
    expect(live).toContainEqual(tag('extra', 'hand', flag));
    expect(await drift('--json')).toEqual({ code: 0, paths: [] });
  });
});

it('`--accept` records a switched flag', async () => {
  await deployed([tag('team', 'core', true)], 'a baseline of an older cdkd');
  live = [tag('team', 'core', false)];
  expect((await drift('--accept', '--yes')).code).toBe(0);
  expect(state.resources['R']!.observedProperties!['Tags']).toEqual([tag('team', 'core', false)]);
  expect(await drift('--json')).toEqual({ code: 0, paths: [] });
});

/** Any spelling but `true` / `false` tells nothing, and is neither compared nor sent. */
describe.each(['no baseline', 'a baseline of an older cdkd'] as const)('a flag from a reference, %s', (baseline) => {
  it.each([
    ['as deployed', [tag('team', 'core', true)], 0],
    ['edited', [tag('team', 'hand', true)], 1],
  ])('%s', async (_name, now, code) => {
    await deployed([tag('team', 'core', FLAG)], baseline);
    live = now;
    expect((await drift('--json')).code).toBe(code);
    expect((await drift('--revert', '--yes')).code).toBe(0);
    expect(live).toEqual([tag('team', 'core', true)]);
    expect(await drift('--json')).toEqual({ code: 0, paths: [] });
  });
});

async function refresh(): Promise<void> {
  const command = createStateRefreshObservedCommand();
  command.exitOverride();
  await command.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', '--yes'], {
    from: 'user',
  });
}

/** `cdkd state refresh-observed` accepts nothing: an edit made before it is still drift after it. */
describe.each(['sdk', 'cc-api'] as const)('refresh-observed, route %s', (route) => {
  const baselines = (Object.keys(BASELINES) as Baseline[]).filter(
    // Cloud Control always returned the member.
    (baseline) => route === 'sdk' || baseline !== 'a baseline of an older cdkd'
  );
  describe.each(baselines)('%s', (baseline) => {
    describe.each([
      ['a secret in another tag', PW, 'plain-secret-1'],
      ['no secret', 'x', 'x'],
    ])('%s', (_name, declared, value) => {
      const other = tag('other', value, true);
      it.each([
        ['the value', [tag('team', 'hand', true), other]],
        ['the flag', [tag('team', 'core', false), other]],
        ['the value and the flag', [tag('team', 'hand', false), other]],
        ['the flag of the other tag', [tag('team', 'core', true), tag('other', value, false)]],
      ])('keeps an edit of %s', async (_what, now) => {
        await deployed([tag('team', 'core', true), tag('other', declared, true)], baseline);
        const before = live;
        state.resources['R']!.provisionedBy = route;
        registry.route = route;
        if (route === 'cc-api') {
          registry.provider = {
            readCurrentState: async () => ({
              ...{ MinSize: '0', MaxSize: '0' },
              ...state.resources['R']!.observedProperties,
              Tags: live,
            }),
          };
        }
        live = now;
        await refresh();
        const { code, paths } = await drift('--json');
        expect(code).toBe(1);
        expect(paths.every((path) => path.startsWith('Tags'))).toBe(true);
        live = before;
        expect(await drift('--json')).toEqual({ code: 0, paths: [] });
        expect(JSON.stringify([state, saved.mock.calls])).not.toContain('plain-secret-1');
      });
    });
  });
});

it('refresh-observed without a baseline keeps a flag the template leaves out as drift', async () => {
  await deployed([tag('team', 'core')], 'no baseline');
  live = [tag('team', 'core', true)];
  await refresh();
  expect((await drift('--json')).code).toBe(1);
  expect((await drift('--revert', '--yes')).code).toBe(0);
  expect(live).toEqual([tag('team', 'core', false)]);
});

it('refresh-observed keeps a flag accepted before a secret came, not the template one', async () => {
  await deployed([tag('team', 'core', true), tag('token', PW, true)], 'a baseline');
  const stored = state.resources['R']!.observedProperties!['Tags'] as Tag[];
  stored.find(({ Key }) => Key === 'team')!.PropagateAtLaunch = false;
  await refresh();
  expect((await drift('--json')).code).toBe(1);
  expect((await drift('--revert', '--yes')).code).toBe(0);
  expect(live.find(({ Key }) => Key === 'team')).toEqual(tag('team', 'core', false));
});

/** A deploy, `cdkd rollback` and an automatic rollback send the template's list of one side. */
describe('an update from one template to another', () => {
  const update = (from: Tag[], to: Tag[]) =>
    new ASGProvider().update('R', 'asg', TYPE, { Tags: to }, { Tags: from });
  it.each([
    ['with the flag', [tag('team', 'a', true)], [tag('team', 'b', true)], [tag('team', 'b', true)]],
    ['the flag as text', [tag('team', 'a', true)], [tag('team', 'b', 'False')], [tag('team', 'b', false)]],
    ['only the flag', [tag('team', 'a', true)], [tag('team', 'a', false)], [tag('team', 'a', false)]],
    ['a new tag without it', [], [tag('team', 'b')], [tag('team', 'b', false)]],
    ['a kept tag without it', [tag('team', 'a', true)], [tag('team', 'b')], [tag('team', 'b', true)]],
  ])('%s', async (_name, from, to, sent) => {
    live = [];
    await update(from, to);
    expect(upserts).toEqual([sent.map((one) => expect.objectContaining(one))]);
  });

  it('sends nothing where nothing changed', async () => {
    await update([tag('team', 'a'), tag('u', 'x', true)], [tag('u', 'x', true), tag('team', 'a')]);
    expect(upserts).toEqual([]);
  });
});
