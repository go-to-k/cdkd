/**
 * `cdkd drift --revert` saves a nested stack's record, and marks its row in the parent afterwards,
 * so the next deploy runs the child and sends what the revert left.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#7025 step 6: this file's fake AWS keeps answering the drifted
// read after an update, so the post-revert re-read is stubbed out here; it is
// covered by `tests/unit/cli/drift-revert-verify-7025.test.ts`.
vi.mock('../../../src/cli/commands/drift/revert-verify.js', () => ({
  verifyRevertedStack: vi.fn(async () => ({ notApplied: 0, unverified: 0 })),
}));
import type { ResourceState, StackState } from '../../../src/types/state.js';

const logLines = vi.hoisted(() => [] as string[]);
const stacks = ['P', 'P~C', 'Q'];
let held = false;
let laterStackLocked = true;
const asked: string[] = [];
const parentHeld = (): boolean => held;
const saves = (): string[] => mockSaveState.mock.calls.map(([name]) => String(name));
vi.mock('../../../src/utils/logger.js', () => {
  const push =
    (level: string) =>
    (...args: unknown[]): void => {
      logLines.push(`${level} ${args.map(String).join(' ')}`);
    };
  const make = (): Record<string, unknown> => ({
    setLevel: vi.fn(),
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
const mockGetState = vi.fn<(name: string) => Promise<{ state: StackState; etag: string } | null>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => stacks.map((stackName) => ({ stackName, region: 'us-east-1' }))),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: mockSaveState,
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: async (name: string) =>
      asked.push(name) > 0 &&
      !(name === 'Q' && laterStackLocked) && !(name === 'P' && parentHeld() && saves().includes('P~C')),
    getLockInfo: vi.fn(async () => null),
    releaseLock: vi.fn(async () => undefined),
  })),
}));
const mockGetProvider = vi.hoisted(() => vi.fn());
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: (type: string) => mockGetProvider(type),
    getProviderFor: (input: { resourceType: string }) => ({
      provider: mockGetProvider(input.resourceType),
      provisionedBy: 'sdk',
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

import { TAKEN_AWAY_MOVED_ATTRS } from '../../../src/analyzer/diff-calculator/moved-attr-lifetime.js';
import { lockInterruptGuardTestSeam } from '../../../src/state/lock-interrupt-guard.js';
import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const TYPE = 'AWS::KinesisFirehose::DeliveryStream';


const row = (resourceType: string, properties: Record<string, unknown>): ResourceState =>
  ({
    physicalId: 'x',
    resourceType,
    properties,
    observedProperties: properties,
    attributes: {},
    dependencies: [],
  }) as ResourceState;
const recordOf = (stackName: string, resources: Record<string, ResourceState>): StackState => ({
  version: STATE_SCHEMA_VERSION_CURRENT,
  stackName,
  region: 'us-east-1',
  resources,
  outputs: {},
  lastModified: 0,
});

describe("drift --revert of a nested stack's resource", () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  const stored = new Map<string, StackState>();
  beforeEach(() => {
    logLines.length = 0;
    held = false;
    laterStackLocked = true;
    asked.length = 0;
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
    stored.clear();
    stored.set('P', recordOf('P', { C: row('AWS::CloudFormation::Stack', { TemplateURL: 'u' }) }));
    stored.set('Q', recordOf('Q', { S: row(TYPE, { DeliveryStreamType: 'DirectPut' }) }));
    stored.set('P~C', recordOf('P~C', { S: row(TYPE, { DeliveryStreamType: 'DirectPut' }) }));
    mockGetState.mockImplementation(async (name) => ({
      state: structuredClone(stored.get(name)!),
      etag: `"${name}"`,
    }));
    mockSaveState.mockImplementation(async (...[name, , state]: unknown[]) => {
      stored.set(name as string, state as StackState);
      return '"next"';
    });
    mockGetProvider.mockImplementation(() => ({
      readCurrentState: async () => ({ DeliveryStreamType: 'KinesisStreamAsSource' }),
      update: async () => ({
        physicalId: 'x',
        wasReplaced: false,
        attributes: {},
        leftUnsettled: ['DeliveryStreamType'],
      }),
    }));
  });
  afterEach(() => exitSpy.mockRestore());
  const revert = async (...more: string[]): Promise<void> => {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    const args = ['P', ...more, '--state-bucket', 'b', '--region', 'us-east-1', '--revert', '--yes'];
    await cmd.parseAsync(args, { from: 'user' }).catch(() => undefined);
  };
  const child = (): Record<string, unknown> => stored.get('P')!.resources['C']!.properties;

  it("marks the parent's row after the nested stack is saved", async () => {
    await revert();
    expect(stored.get('P~C')!.resources['S']!.unsettledProperties).toEqual(['DeliveryStreamType']);
    expect(child()).toEqual({ TemplateURL: 'u', 'cdkd:ChildRecordChanged': true });
    expect(saves().at(-1)).toBe('P');
  });

  it('marks the row although a later stack is locked', async () => {
    await revert('Q');
    expect(saves()).toEqual(['P~C', 'P']);
    expect(child()).toEqual({ TemplateURL: 'u', 'cdkd:ChildRecordChanged': true });
  });

  it('one Ctrl-C still marks the row, and starts no later stack (#10004)', async () => {
    laterStackLocked = false;
    const others = process.listeners('SIGINT');
    process.removeAllListeners('SIGINT');
    const delivered: string[][] = [];
    lockInterruptGuardTestSeam.deliver = () => void delivered.push(saves());
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const update = vi.fn(async () => {
      process.emit('SIGINT', 'SIGINT');
      return {
        physicalId: 'x',
        wasReplaced: false,
        attributes: {},
        leftUnsettled: ['DeliveryStreamType'],
      };
    });
    mockGetProvider.mockImplementation(() => ({
      readCurrentState: async () => ({ DeliveryStreamType: 'KinesisStreamAsSource' }),
      update,
    }));
    try {
      await revert('Q');
      await new Promise((done) => setImmediate(done));
      expect(update).toHaveBeenCalledTimes(1);
      expect(asked).not.toContain('Q');
      expect(saves()).toEqual(['P~C', 'P']);
      expect(delivered).toEqual([['P~C', 'P']]);
      expect(child()).toEqual({ TemplateURL: 'u', 'cdkd:ChildRecordChanged': true });
      expect(logLines.join('\n')).toMatch(/Interrupted: reverted 1 resource\(s\); 1 not/);
    } finally {
      delete lockInterruptGuardTestSeam.deliver;
      stderr.mockRestore();
      for (const listener of others) process.on('SIGINT', listener);
    }
  });

  it('leaves the parent alone when the revert left nothing to send', async () => {
    let live = 'KinesisStreamAsSource';
    mockGetProvider.mockImplementation(() => ({
      readCurrentState: async () => ({ DeliveryStreamType: live }),
      update: async () => {
        live = 'DirectPut';
        return { physicalId: 'x', wasReplaced: false, attributes: { Arn: 'new' } };
      },
    }));
    await revert();
    expect(live).toBe('DirectPut');
    expect(saves()).not.toContain('P');
  });

  it('marks the row when the revert moved an address its readers still hold', async () => {
    const [type, [attr]] = Object.entries(TAKEN_AWAY_MOVED_ATTRS).map(
      ([name, attrs]) => [name, [...attrs]] as const
    )[0]!;
    const S = { ...row(type, { DebugLogging: false }), attributes: { [attr!]: 'old' } };
    stored.set('P~C', recordOf('P~C', { S }));
    let live = true;
    mockGetProvider.mockImplementation(() => ({
      readCurrentState: async () => ({ DebugLogging: live }),
      update: async () => {
        live = false;
        return { physicalId: 'x2', wasReplaced: true, attributes: { [attr!]: 'new' } };
      },
    }));
    await revert();
    expect(stored.get('P~C')!.resources['S']!.attributes).toMatchObject({ [attr!]: 'new' });
    expect(stored.get('P~C')!.resources['S']!.unsettledProperties).toBeUndefined();
    expect(child()).toEqual({ TemplateURL: 'u', 'cdkd:ChildRecordChanged': true });
  });

  it('says so when another run holds the parent, and leaves its record alone', async () => {
    held = true;
    await revert();
    expect(saves()).toContain('P~C');
    expect(child()).toEqual({ TemplateURL: 'u' });
    expect(logLines.join('\n')).toMatch(/warn P~C .*could not note in the parent stack.*P is locked by another run/);
  });
});
