import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#7779: `cdkd drift --revert` tells a provider which top-level
 * properties the record's TEMPLATE side declares with a value, by NAME only. An
 * EventBus baseline captured before the after-write DLQ settle can record
 * `DeadLetterConfig: { Arn: '' }` while the template declares a queue; only a
 * template declaring none licenses the revert to clear the live DLQ.
 */

vi.mock('../../../src/utils/logger.js', () => ({
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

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
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({}),
}));

const mockGetState =
  vi.fn<(stackName: string, region: string) => Promise<{ state: StackState; etag: string } | null>>();
const mockListStacks = vi.fn<() => Promise<Array<{ stackName: string; region?: string }>>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: mockListStacks,
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: vi.fn(async () => '"etag-2"'),
  })),
}));

vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const mockRegistryGetProvider = vi.fn<(resourceType: string) => unknown>();
let route = 'sdk';
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: mockRegistryGetProvider,
    getProviderFor: (input: { resourceType: string }) => ({
      provider: mockRegistryGetProvider(input.resourceType),
      provisionedBy: route,
    }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({
    readCurrentState: vi.fn(async () => undefined),
  })),
}));

import { declaredMembers } from '../../../src/cli/commands/drift/baseline-keys.js';
import { declaredAnywhere } from '../../../src/provisioning/cc-named-member-retry.js';
import { createDriftCommand, declaredSetProperties } from '../../../src/cli/commands/drift.js';

const DLQ = 'arn:aws:sqs:us-east-1:123:dlq';

describe('declaredSetProperties (go-to-k/cdkd#7779)', () => {
  it.each([
    ['a struct with an ARN', { Arn: DLQ }],
    ['a non-empty string', 'x'],
    ['a number', 0],
    ['false', false],
    ['a list holding a value', ['', 'x']],
    ['a nested value', { A: { B: 'x' } }],
    ['the NoEcho mask', '***'],
    ['a dynamic reference', '{{resolve:ssm:/p}}'],
    ['an intrinsic object', { 'Fn::GetAtt': ['Q', 'Arn'] }],
  ])('a declared %s is in the set', (_l, value) => {
    expect(declaredSetProperties({ DeadLetterConfig: value })).toEqual(
      new Set(['DeadLetterConfig'])
    );
  });

  it.each([
    ["''", ''],
    ["' '", ' '],
    ['{}', {}],
    ["{ Arn: '' }", { Arn: '' }],
    ['[]', []],
    ["['']", ['']],
    ['null', null],
    ['a struct of nulls', { Arn: null }],
  ])('a declared %s is not in the set', (_l, value) => {
    expect(declaredSetProperties({ DeadLetterConfig: value }).size).toBe(0);
  });

  it.each([undefined, null, 'x', [{ Arn: DLQ }]])('a non-object record (%s) declares nothing', (v) => {
    expect(declaredSetProperties(v).size).toBe(0);
  });
});

const BUS = 'AWS::Events::EventBus';

function busRecord(templateDeclares: Record<string, unknown>): ResourceState {
  return {
    physicalId: 'b-1',
    resourceType: BUS,
    properties: { Name: 'b-1', ...templateDeclares },
    // The baseline records no DLQ whatever the template says.
    observedProperties: { Name: 'b-1', DeadLetterConfig: { Arn: '' } },
  };
}

function stateWith(record: ResourceState): { state: StackState; etag: string } {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: { Bus: record },
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

async function runRevert(): Promise<void> {
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--revert', '--yes'], { from: 'user' });
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    process.stdout.write = original;
  }
}

describe('cdkd drift --revert threads declaredSetProperties to update() (go-to-k/cdkd#7779)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    route = 'sdk';
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockRegistryGetProvider.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it.each([
    // Not the DLQ AWS holds: that one is the deploy's own value (go-to-k/cdkd#9108).
    ['declares a DLQ', { DeadLetterConfig: { Arn: `${DLQ}-template` } }, ['Name', 'DeadLetterConfig']],
    ['declares DeadLetterConfig: {}', { DeadLetterConfig: {} }, ['Name']],
    ['does not declare one', {}, ['Name']],
  ])('a template that %s', async (_label, templateDeclares, expected) => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'b-1' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(stateWith(busRecord(templateDeclares)));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Name: 'b-1', DeadLetterConfig: { Arn: DLQ } }),
      update,
    });

    await runRevert();

    expect(update).toHaveBeenCalledTimes(1);
    const context = update.mock.calls[0]![5] as {
      desiredFromAwsReadback?: boolean;
      declaredSetProperties?: ReadonlySet<string>;
      declaredMembers?: Record<string, unknown>;
    };
    expect(context.desiredFromAwsReadback).toBe(true);
    expect(context.declaredSetProperties).toEqual(new Set(expected));
    expect(context.declaredMembers).toEqual({
      Name: true,
      ...('DeadLetterConfig' in templateDeclares && {
        DeadLetterConfig: 'Arn' in templateDeclares.DeadLetterConfig! ? { Arn: true } : {},
      }),
    });
  });

  it('gives the provider no recorded value, only names', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'b-1' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      stateWith(
        busRecord({
          Description: '***',
          DeadLetterConfig: { Arn: 'zz-recorded-arn' },
          Tags: [{ Key: 'zz-recorded-key', Value: 987654 }, 'zz-recorded-item'],
        })
      )
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Name: 'b-1', DeadLetterConfig: { Arn: DLQ } }),
      update,
    });
    await runRevert();
    const context = update.mock.calls[0]![5] as { declaredMembers?: unknown };
    expect(context.declaredMembers).toEqual({
      Name: true,
      Description: true,
      DeadLetterConfig: { Arn: true },
      Tags: [{ Key: true, Value: true }, true],
    });
    const passed = JSON.stringify(context, (_key, value: unknown) => (value instanceof Set ? [...value] : value));
    for (const value of ['***', 'zz-recorded', '987654']) expect(passed).not.toContain(value);
  });

  it.each([
    ['cc-api', undefined, true],
    ['sdk', undefined, false],
    ['cc-api', ['Name'], false],
  ] as const)('%s route, unsettled %s: the recorded values are passed: %s', async (provisionedBy, unsettled, passed) => {
    route = provisionedBy;
    const update = vi.fn().mockResolvedValue({ physicalId: 'b-1' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    const declares = { DeadLetterConfig: { Arn: `${DLQ}-template` } };
    const record = { ...busRecord(declares), provisionedBy, ...(unsettled && { unsettledProperties: [...unsettled] }) };
    mockGetState.mockResolvedValueOnce(stateWith(record as ResourceState));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Name: 'b-1', DeadLetterConfig: { Arn: DLQ } }),
      update,
    });
    await runRevert();
    expect(update).toHaveBeenCalledTimes(1);
    const { declaredBag } = update.mock.calls[0]![5] as { declaredBag?: unknown };
    expect(declaredBag).toEqual(passed ? { Name: 'b-1', ...declares } : undefined);
  });

  it('decides which members are declared as the recorded values do', () => {
    const recorded = {
      Text: 'a', Empty: '', Zero: 0, Off: false, Null: null, NoMembers: {}, NoItems: [],
      Nested: { Inner: { Leaf: 'b' }, NoMembers: {} },
      List: [{ First: 1 }, { Second: { Leaf: null } }, 'scalar', [], [{ Deep: 1 }]],
    };
    const names = declaredMembers(recorded);
    const steps = [...Object.keys(recorded), 'Inner', 'Leaf', 'First', 'Second', 'Deep', 'Other', '0', '4'];
    let declared = 0;
    for (const a of steps) {
      for (const b of [undefined, ...steps]) {
        for (const c of [undefined, ...steps]) {
          for (const d of [undefined, 'Leaf', 'Deep', 'Other']) {
            const path = [a, b, c, d].filter((step) => step !== undefined);
            expect(declaredAnywhere(names, path), path.join('.')).toBe(declaredAnywhere(recorded, path));
            if (declaredAnywhere(recorded, path)) declared++;
          }
        }
      }
    }
    expect(declared).toBeGreaterThan(100);
  });

  it('gives no template while the record is unsettled, as it can lack a declared member', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'b-1' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      stateWith({ ...busRecord({}), unsettledProperties: ['Name'] } as ResourceState)
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Name: 'b-1', DeadLetterConfig: { Arn: DLQ } }),
      update,
    });
    await runRevert();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]![5]).not.toHaveProperty('declaredMembers');
  });
});
