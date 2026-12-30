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

vi.mock('@aws-sdk/client-cloudtrail', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CloudTrailClient: vi.fn(() => ({ send, config: { region: async () => 'us-east-1' } })),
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

import { createStateRefreshObservedCommand } from '../../../src/cli/commands/state/refresh-observed.js';
import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { CloudTrailProvider } from '../../../src/provisioning/providers/cloudtrail-provider.js';

/** go-to-k/cdkd#9658: `PutInsightSelectors` takes a selector without categories as management events. */
const TYPE = 'AWS::CloudTrail::Trail';
const ARN = 'arn:aws:cloudtrail:us-east-1:123456789012:trail/t';
type Bag = Record<string, unknown>;
interface Selector {
  InsightType: string;
  EventCategories?: string[];
}

let live: Selector[] = [];
let state: StackState;
/** Whether AWS says the default. */
let saysDefault = true;

async function cloudTrail(command: { constructor: { name: string }; input: Bag }): Promise<unknown> {
  switch (command.constructor.name) {
    case 'GetTrailCommand':
      return { Trail: { Name: 't', TrailARN: ARN, S3BucketName: 'logs' } };
    case 'GetTrailStatusCommand':
      return { IsLogging: true };
    case 'GetInsightSelectorsCommand':
      return {
        InsightSelectors: live.map(({ InsightType, EventCategories }) =>
          !saysDefault && String(EventCategories) === 'Management'
            ? { InsightType }
            : { InsightType, EventCategories }
        ),
      };
    case 'PutInsightSelectorsCommand':
      live = (command.input['InsightSelectors'] as Selector[]).map((one) => ({
        InsightType: one.InsightType,
        EventCategories: one.EventCategories ?? ['Management'],
      }));
      return {};
    default:
      return {};
  }
}

let exit: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  registry.provider = new CloudTrailProvider();
  send.mockImplementation(cloudTrail);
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

const BASELINES = {
  'no baseline': () => undefined,
  'a baseline': (read: Selector[]) => read,
  'a baseline of an older cdkd': (read: Selector[]) =>
    read.map(({ InsightType }) => ({ InsightType })),
};
type Baseline = keyof typeof BASELINES;

async function deployed(declared: Selector[], baseline: Baseline): Promise<void> {
  live = declared.map((one) => ({ EventCategories: ['Management'], ...one }));
  const read = (await new CloudTrailProvider().readCurrentState(ARN, 'R', TYPE)) as Bag;
  const InsightSelectors = BASELINES[baseline](read['InsightSelectors'] as Selector[]);
  state = {
    ...{ version: 3, stackName: 'TestStack', region: 'us-east-1', outputs: {}, lastModified: 0 },
    resources: {
      R: {
        ...{ physicalId: ARN, resourceType: TYPE },
        properties: { TrailName: 't', S3BucketName: 'logs', IsLogging: true, InsightSelectors: declared },
        ...(InsightSelectors && { observedProperties: { ...read, InsightSelectors } }),
      } as ResourceState,
    },
  };
}

const RATE = 'ApiCallRateInsight';
const ERRORS = 'ApiErrorRateInsight';
describe.each([true, false])('AWS says the default category: %s', (says) => {
  beforeEach(() => void (saysDefault = says));
  describe.each(Object.keys(BASELINES) as Baseline[])('%s', (baseline) => {
    describe.each([
      ['both categories', ['Management', 'Data']],
      ['data events alone', ['Data']],
      ['none', undefined],
    ])('the template names %s', (_name, categories) => {
      const template: Selector[] = [
        { InsightType: RATE, ...(categories && { EventCategories: categories }) },
        { InsightType: ERRORS, EventCategories: ['Data'] },
      ];
      const created = categories ?? ['Management'];

      it('is no drift as deployed, in any order', async () => {
        await deployed(template, baseline);
        expect(await drift('--json')).toEqual({ code: 0, paths: [] });
        live = live
          .map((one) => ({ ...one, EventCategories: [...one.EventCategories!].reverse() }))
          .reverse();
        expect(await drift('--json')).toEqual({ code: 0, paths: [] });
      });

      it.each([
        ['other categories', [{ InsightType: RATE, EventCategories: created[0] === 'Data' ? ['Management'] : ['Data'] }, { InsightType: ERRORS, EventCategories: ['Data'] }]],
        ['one selector less', [{ InsightType: ERRORS, EventCategories: ['Data'] }]],
      ])('is drift where AWS has %s, and reverts', async (_what, now) => {
        await deployed(template, baseline);
        live = now;
        expect((await drift('--json')).code).toBe(1);
        expect((await drift('--revert', '--yes')).code).toBe(0);
        expect(live).toHaveLength(2);
        expect(live.find((one) => one.InsightType === RATE)?.EventCategories).toEqual(created);
        expect(live.find((one) => one.InsightType === ERRORS)?.EventCategories).toEqual(['Data']);
        expect(await drift('--json')).toEqual({ code: 0, paths: [] });
      });
    });
  });
});

/** A reference tells nothing about what AWS should hold, so AWS's categories stand. */
it.each([
  ['a list of references', ['{{resolve:secretsmanager:s:SecretString:pw}}']],
  ['a masked list', ['***']],
  ['an intrinsic', { Ref: 'Categories' }],
])('compares and sends no text of %s', async (_name, declared) => {
  await deployed([{ InsightType: RATE, EventCategories: ['Data'] }], 'a baseline of an older cdkd');
  state.resources['R']!.properties['InsightSelectors'] = [
    { InsightType: RATE, EventCategories: declared },
  ];
  expect(await drift('--json')).toEqual({ code: 0, paths: [] });
  live = [...live, { InsightType: ERRORS, EventCategories: ['Management'] }];
  expect((await drift('--json')).code).toBe(1);
  expect((await drift('--revert', '--yes')).code).toBe(0);
  expect(live).toEqual([{ InsightType: RATE, EventCategories: ['Data'] }]);
});

async function refresh(): Promise<void> {
  const command = createStateRefreshObservedCommand();
  command.exitOverride();
  await command.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', '--yes'], {
    from: 'user',
  });
}

describe.each(Object.keys(BASELINES) as Baseline[])('refresh-observed, %s', (baseline) => {
  it.each([
    ['categories declared', ['Management'], ['Data']],
    ['none declared', undefined, ['Data']],
    ['none declared, one added', undefined, ['Management', 'Data']],
  ])('keeps a change by hand as drift, %s', async (_name, declared, now) => {
    await deployed([{ InsightType: RATE, ...(declared && { EventCategories: declared }) }], baseline);
    live = [{ InsightType: RATE, EventCategories: now }];
    await refresh();
    expect((await drift('--json')).code).toBe(1);
    expect((await drift('--revert', '--yes')).code).toBe(0);
    expect(live).toEqual([{ InsightType: RATE, EventCategories: ['Management'] }]);
    expect(await drift('--json')).toEqual({ code: 0, paths: [] });
  });
});
