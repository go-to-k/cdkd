/**
 * go-to-k/cdkd#9789: `drift --revert` puts back a start time set by hand where the template leaves
 * the time to DLM. The comparison with the template passes any time there, so AWS agreeing with it
 * is no sign that the last deploy sent the value. A value the deploy did send is still refused.
 *
 * Property twin of `CdkdChosenRevert.tla` (HandRestorable, RevertKeepsDeploy).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const logLines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const push =
    (level: string) =>
    (...args: unknown[]): void => {
      logLines.push(`${level} ${args.map(String).join(' ')}`);
    };
  const make = (): Record<string, unknown> => ({
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    child: () => make(),
  });
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => make() };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({}),
}));
const mockSaveState = vi.fn(async (..._args: unknown[]) => '"etag-2"');
const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: mockSaveState,
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => null),
    releaseLock: vi.fn(async () => undefined),
  })),
}));
const mockGetProvider = vi.hoisted(() => vi.fn());
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: (type: string) => mockGetProvider(type),
    getProviderFor: (input: { resourceType: string; provisionedBy?: string }) => ({
      provider: mockGetProvider(input.resourceType),
      provisionedBy: input.provisionedBy ?? 'sdk',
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

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { DLMLifecyclePolicyProvider } from '../../../src/provisioning/providers/dlm-lifecycle-policy-provider.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

type Bag = Record<string, any>;

const TYPE = 'AWS::DLM::LifecyclePolicy';
const schedule = (Name: string, Count: number, time?: string): Bag => ({
  Name,
  CreateRule: { Interval: 12, IntervalUnit: 'HOURS', ...(time !== undefined && { Times: [time] }) },
  RetainRule: { Count },
});
const policy = (picked: Bag): Bag => ({
  Description: 'updated',
  State: 'DISABLED',
  ExecutionRoleArn: 'arn:aws:iam::<ACCOUNT_ID>:role/r',
  PolicyDetails: {
    PolicyType: 'EBS_SNAPSHOT_MANAGEMENT',
    ResourceTypes: ['VOLUME'],
    TargetTags: [{ Key: 'k', Value: 'v' }],
    Schedules: [picked, schedule('Fixed', 1, '09:00')],
  },
});

/** `live` is what AWS holds; an update writes what it is sent over it. */
async function run(record: Partial<ResourceState>, live: Bag, flags: string[]) {
  const state: StackState = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: {
      Policy: {
        physicalId: 'policy-1',
        resourceType: TYPE,
        attributes: {},
        dependencies: [],
        ...record,
      } as ResourceState,
    },
    outputs: {},
    lastModified: 0,
  };
  const aws = { live: structuredClone(live) };
  const sent: Bag[] = [];
  mockGetState.mockResolvedValue({ state, etag: '"etag-1"' });
  mockGetProvider.mockReturnValue(
    // Cloud Control has no provider of its own to know AWS's defaults.
    Object.assign(record.provisionedBy === 'cc-api' ? {} : new DLMLifecyclePolicyProvider(), {
      readCurrentState: async () => structuredClone(aws.live),
      update: async (...args: unknown[]) => {
        sent.push(structuredClone(args[3] as Bag));
        aws.live = structuredClone(args[3] as Bag);
        return { physicalId: 'policy-1', attributes: {} };
      },
    })
  );
  const chunks: string[] = [];
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  }) as never);
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...flags], {
      from: 'user',
    });
  } catch {
    // exit / process.exit stub
  } finally {
    write.mockRestore();
  }
  const saved = mockSaveState.mock.calls.at(-1)?.[2] as StackState | undefined;
  return {
    text: `${chunks.join('')}${logLines.join('\n')}`,
    after: (saved ?? state).resources['Policy']!,
    live: aws.live,
    sent,
  };
}

const REFUSED = 'refused to revert PolicyDetails';
const recordOf = (template: Bag, baseline: Bag, more: Partial<ResourceState> = {}) => ({
  properties: policy(template),
  observedProperties: policy(baseline),
  ...more,
});

describe('drift --revert of a start time DLM chose (go-to-k/cdkd#9789)', () => {
  beforeEach(() => {
    logLines.length = 0;
    mockSaveState.mockClear();
    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const omitted = schedule('Picked', 1);
  const chosen = schedule('Picked', 1, '12:11');
  const byHand = schedule('Picked', 1, '23:58');

  it.each(['sdk', 'cc-api'] as const)('puts the chosen time back over one set by hand (%s), then is clean', async (provisionedBy) => {
    const filled = (one: Bag): Bag => ({
      ...one,
      CopyTags: false,
      CreateRule: { ...one['CreateRule'], Location: 'CLOUD' },
    });
    const record = recordOf(omitted, filled(chosen), { provisionedBy });
    const reverted = await run(record, policy(filled(byHand)), ['--revert', '--yes']);
    expect(reverted.text).not.toContain('refused to revert');
    expect(reverted.sent).toHaveLength(1);
    expect(reverted.live['PolicyDetails'].Schedules[0]).toMatchObject(chosen);
    const again = await run(reverted.after, reverted.live, ['--json']);
    expect(again.text).toContain('"drifted": []');
  });

  it('--accept records the time set by hand, and a later one reverts to it', async () => {
    const accepted = await run(recordOf(omitted, chosen), policy(byHand), ['--accept', '--yes']);
    expect(accepted.sent).toEqual([]);
    expect(accepted.after.observedProperties!['PolicyDetails']).toEqual(policy(byHand)['PolicyDetails']);
    expect(accepted.after.unsettledProperties).toBeUndefined();
    const clean = await run(accepted.after, accepted.live, ['--json']);
    expect(clean.text).toContain('"drifted": []');
    const later = await run(accepted.after, policy(schedule('Picked', 1, '01:02')), ['--revert', '--yes']);
    expect(later.live['PolicyDetails']).toEqual(policy(byHand)['PolicyDetails']);
  });

  // The deploy sent a count of 2. `Times` is the baseline's, then AWS's.
  const sentCount = schedule('Picked', 2);
  it.each<[string, Bag, Bag, Bag, Partial<ResourceState>, boolean]>([
    ['a sent count the baseline lacks', sentCount, schedule('Picked', 1, '12:11'), schedule('Picked', 2, '12:11'), {}, true],
    ['the same, with a time chosen again', sentCount, schedule('Picked', 1, '12:11'), schedule('Picked', 2, '13:20'), {}, true],
    ['a sent time the baseline lacks', schedule('Picked', 1, '10:00'), schedule('Picked', 1, '12:11'), schedule('Picked', 1, '10:00'), {}, true],
    ['a chosen time the read after the write did not show', omitted, chosen, byHand, { sentUnshownKeys: ['PolicyDetails'] }, true],
    ['a count set by hand', sentCount, schedule('Picked', 2, '12:11'), schedule('Picked', 7, '12:11'), {}, false],
    ['a count and a time set by hand', sentCount, schedule('Picked', 2, '12:11'), schedule('Picked', 7, '23:58'), {}, false],
    ['a declared time changed by hand', schedule('Picked', 1, '10:00'), schedule('Picked', 1, '10:00'), byHand, {}, false],
  ])('%s: refused is as expected', async (_what, template, baseline, live, more, refused) => {
    const result = await run(recordOf(template, baseline, more), policy(live), ['--revert', '--yes']);
    expect(result.text.includes(REFUSED)).toBe(refused);
    expect(result.live['PolicyDetails']).toEqual(policy(refused ? live : baseline)['PolicyDetails']);
  });
});
