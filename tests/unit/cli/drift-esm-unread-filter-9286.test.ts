/**
 * go-to-k/cdkd#9286: a filter Lambda could not decrypt is unread, so `cdkd drift --revert` of
 * another property must not overwrite the one AWS holds. Real command, real provider, a mocked
 * Lambda client.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
const lambdaSend = vi.hoisted(() => vi.fn());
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
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: vi.fn() };
    },
    clientsForRegion: () => ({}),
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({
    lambda: { send: lambdaSend, config: { region: async () => 'us-east-1' } },
  }),
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const saved = vi.hoisted(() => vi.fn());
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
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});

vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-sts')>()),
  STSClient: function STSClient() {
    return { send: async () => ({ Account: '000000000000' }), config: {} };
  },
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { stampCcUnsetKeysAtCapture } from '../../../src/provisioning/cc-unset-at-capture.js';
import { settleUnreadKeysAtCapture } from '../../../src/provisioning/unread-keys.js';
import { LambdaEventSourceMappingProvider } from '../../../src/provisioning/providers/lambda-eventsource-provider.js';

type Bag = Record<string, unknown>;
const UUID = 'abcdef12-3456-7890-abcd-ef1234567890';
const QUEUE = 'arn:aws:sqs:us-east-1:000000000000:q';
const FILTER = { Filters: [{ Pattern: '{"body":["a"]}' }] };
const declared = { FunctionName: 'fn', EventSourceArn: QUEUE, BatchSize: 10, FilterCriteria: FILTER };

let live: Bag;
const updates = (): Bag[] =>
  lambdaSend.mock.calls
    .map(([cmd]) => cmd as { constructor: { name: string }; input: Bag })
    .filter((cmd) => cmd.constructor.name === 'UpdateEventSourceMappingCommand')
    .map((cmd) => cmd.input);

async function runDrift(...args: string[]): Promise<void> {
  const cmd = createDriftCommand();
  cmd.exitOverride();
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    logged.lines.push(String(chunk));
    return true;
  });
  await cmd
    .parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...args], {
      from: 'user',
    })
    .catch(() => undefined)
    .finally(() => stdout.mockRestore());
}

let exitSpy: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  logged.lines.length = 0;
  live = {
    UUID,
    FunctionArn: 'arn:aws:lambda:us-east-1:000000000000:function:fn',
    EventSourceArn: QUEUE,
    BatchSize: 10,
    FilterCriteria: FILTER,
    State: 'Enabled',
  };
  lambdaSend.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Bag }) => {
      if (cmd.constructor.name === 'GetEventSourceMappingCommand') return structuredClone(live);
      if (cmd.constructor.name === 'UpdateEventSourceMappingCommand') {
        for (const key of ['BatchSize', 'FilterCriteria']) {
          if (cmd.input[key] !== undefined) live[key] = cmd.input[key];
        }
      }
      return { UUID };
    }
  );
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
  const provider = new LambdaEventSourceMappingProvider();
  registry.provider = provider;
  const resource: ResourceState = {
    physicalId: UUID,
    resourceType: 'AWS::Lambda::EventSourceMapping',
    properties: declared,
    observedProperties: (await provider.readCurrentState(
      UUID,
      'M',
      'AWS::Lambda::EventSourceMapping',
      declared
    )) as Bag,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  };
  mockGetState.mockResolvedValue({
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: { M: resource },
      outputs: {},
      lastModified: 0,
    } as StackState,
    etag: '"etag-1"',
  });
  saved.mockReset().mockResolvedValue('"etag-2"');
});
afterEach(() => exitSpy.mockRestore());

const undecryptable = (): void => {
  delete live['FilterCriteria'];
  live['FilterCriteriaError'] = { ErrorCode: 'KMSAccessDeniedException', Message: 'key text' };
};

it('names the mapping it could not read and reports no filter drift', async () => {
  undecryptable();
  await runDrift();
  const out = logged.lines.join('\n');
  expect(out).toMatch(/Event source mapping M: FilterCriteria not read .*kms:Decrypt/);
  expect(out).not.toContain('key text');
  expect(updates()).toEqual([]);
});

it('reverts another property without sending the filter it could not read', async () => {
  undecryptable();
  live['BatchSize'] = 20;
  await runDrift('--revert', '--yes');
  expect(updates()).toHaveLength(1);
  expect(updates()[0]).toMatchObject({ BatchSize: 10 });
  expect(updates()[0]).not.toHaveProperty('FilterCriteria');
});

it('sends the filter when it was read and changed', async () => {
  live['FilterCriteria'] = { Filters: [{ Pattern: '{"body":["b"]}' }] };
  await runDrift('--revert', '--yes');
  expect(updates()[0]).toMatchObject({ FilterCriteria: FILTER });
});

it.each([
  ['unreadable at capture: not reported once it can be read', true, false],
  ['unset at capture: an added filter is reported', false, true],
])('an undeclared filter %s', async (_label, unreadable, reported) => {
  if (unreadable) undecryptable();
  else delete live['FilterCriteria'];
  const { state } = (await mockGetState())!;
  const { FilterCriteria: _declared, ...properties } = declared;
  const provider = registry.provider as LambdaEventSourceMappingProvider;
  const unread = new Set<string>();
  const resource: ResourceState = {
    ...state.resources['M']!,
    properties,
    observedProperties: (await provider.readCurrentState(
      UUID,
      'M',
      'AWS::Lambda::EventSourceMapping',
      properties,
      { unreadKeys: unread }
    )) as Bag,
  };
  stampCcUnsetKeysAtCapture(resource, provider);
  settleUnreadKeysAtCapture(resource, unread);
  state.resources['M'] = resource;
  mockGetState.mockResolvedValue({ state, etag: '"etag-1"' });
  delete live['FilterCriteriaError'];
  live['FilterCriteria'] = FILTER;
  await runDrift();
  const out = logged.lines.join('\n');
  expect(/FilterCriteria: \{/.test(out)).toBe(reported);
});
