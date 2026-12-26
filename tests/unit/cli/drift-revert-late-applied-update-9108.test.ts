/**
 * go-to-k/cdkd#9108: a Cloud Control update that reported success and read back the previous value
 * keeps that value in `properties` and marks the key unsettled; once AWS applies the sent value,
 * `cdkd drift --revert` must not send the replaced value back. A failed update's mark, whose record
 * is the deployed one, still reverts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#7025 step 6: this file's fake AWS keeps answering the drifted
// read after an update, so the post-revert re-read is stubbed out here; it is
// covered by `tests/unit/cli/drift-revert-verify-7025.test.ts`.
vi.mock('../../../src/cli/commands/drift/revert-verify.js', () => ({
  verifyRevertedStack: vi.fn(async () => ({ notApplied: 0, unverified: 0 })),
}));
import type { UpdateContext } from '../../../src/types/resource.js';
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

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const ENC = 'DeliveryStreamEncryptionConfigurationInput';

/** `Drifted`'s AWS readback differs from its baseline; `Settled`'s matches. */
function stateWith(extra: { drifted?: Partial<ResourceState>; settled?: Partial<ResourceState> }): StackState {
  const record = (name: string, more: Partial<ResourceState> = {}): ResourceState =>
    ({
      physicalId: name,
      resourceType: TYPE,
      properties: { DeliveryStreamName: name, DeliveryStreamType: 'DirectPut' },
      observedProperties: { DeliveryStreamName: name, DeliveryStreamType: 'DirectPut' },
      attributes: {},
      dependencies: [],
      ...more,
    }) as ResourceState;
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: {
      Drifted: record('drifted', extra.drifted),
      Settled: record('settled', extra.settled),
    },
    outputs: {},
    lastModified: 0,
  };
}

async function runDrift(
  state: StackState,
  flags: string[],
  update: (context?: UpdateContext, properties?: Record<string, unknown>) => Promise<unknown> = async () => ({
    physicalId: 'drifted',
    attributes: {},
  }),
  inTransition?: (
    names: ReadonlySet<string>,
    recordedProperties?: Record<string, unknown>
  ) => Promise<ReadonlySet<string>>,
  revertLands = true,
  awsOf?: (physicalId: string, reverted: boolean) => Record<string, unknown>,
  unreadKey?: string
): Promise<{
  stdout: string;
  saved: StackState | undefined;
  updates: number;
  attempted: Array<Record<string, string[]>>;
}> {
  let updates = 0;
  /** go-to-k/cdkd#5498: each convergence read's attemptedItems, as plain objects. */
  const attempted: Array<Record<string, string[]>> = [];
  // AWS reverts to the baseline once update() succeeds, unless told not to.
  let reverted = false;
  mockGetState.mockResolvedValue({ state, etag: '"etag-1"' });
  const read = async (physicalId: string) =>
    awsOf !== undefined
      ? awsOf(physicalId, reverted && revertLands)
      : physicalId === 'drifted' && !(reverted && revertLands)
      ? { DeliveryStreamName: 'drifted', DeliveryStreamType: 'KinesisStreamAsSource' }
      : { DeliveryStreamName: physicalId, DeliveryStreamType: 'DirectPut' };
  mockGetProvider.mockImplementation(() => ({
    readCurrentState: async (
      physicalId: string,
      _l: string,
      _t: string,
      _p: unknown,
      context?: { unreadKeys?: Set<string> }
    ) => {
      if (unreadKey !== undefined) context?.unreadKeys?.add(unreadKey);
      return read(physicalId);
    },
    readUnsettled: async (physicalId: string, ...rest: unknown[]) => {
      const items = rest[5] as ReadonlyMap<string, ReadonlySet<string>> | undefined;
      attempted.push(Object.fromEntries([...(items ?? [])].map(([k, v]) => [k, [...v]])));
      return read(physicalId);
    },
    update: vi.fn(async (...sent: unknown[]) => {
      updates++;
      const result = await update(sent[5] as UpdateContext | undefined, sent[3] as Record<string, unknown>);
      reverted = true;
      return result;
    }),
    ...(inTransition !== undefined && {
      unsettledInTransition: async (
        _p: string,
        _l: string,
        _t: string,
        names: ReadonlySet<string>,
        recordedProperties?: Record<string, unknown>
      ) => inTransition(names, recordedProperties),
    }),
  }));
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...flags], {
      from: 'user',
    });
  } catch {
    // exit / process.exit stub
  } finally {
    process.stdout.write = original;
  }
  const saved = mockSaveState.mock.calls.at(-1)?.[2] as StackState | undefined;
  return { stdout: chunks.join(''), saved, updates, attempted };
}

const LATE = 'DeliveryStreamType';
/** The deploy sent KinesisStreamAsSource; the record and the read right after kept DirectPut. */
const lateRecord = (more: Partial<ResourceState> = {}): Partial<ResourceState> => ({
  unsettledProperties: [LATE],
  ...more,
});

describe('drift --revert of a value AWS applied after the deploy read it (go-to-k/cdkd#9108)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    logLines.length = 0;
    mockGetState.mockReset();
    mockGetProvider.mockReset();
    mockSaveState.mockClear();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });
  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('refuses a key whose record keeps the replaced value, sends nothing, keeps the marks', async () => {
    const { saved, updates, stdout } = await runDrift(
      stateWith({ drifted: lateRecord({ unsettledReplacedKeys: [LATE] }) }),
      ['--revert', '--yes']
    );
    expect(updates).toBe(0);
    const refusal = `TestStack/Drifted (${TYPE}): refused to revert ${LATE}: AWS may apply the last deploy's value after its update reported success`;
    expect(stdout).toContain(refusal);
    expect(logLines.some((l) => l.startsWith('error ') && l.includes(refusal))).toBe(true);
    expect(logLines.join('\n')).toContain("'cdkd deploy' sends the template's value again");
    expect(logLines.join('\n')).toContain('go-to-k/cdkd#9108');
    expect(logLines.join('\n')).not.toContain('go-to-k/cdkd#8610');
    if (saved !== undefined) {
      expect(saved.resources['Drifted']?.unsettledProperties).toEqual([LATE]);
      expect(saved.resources['Drifted']?.unsettledReplacedKeys).toEqual([LATE]);
    }
    expect(exitSpy.mock.calls.some((call: unknown[]) => call[0] !== 0)).toBe(true);
  });

  it("a failed update's mark (no replaced-key record) still reverts", async () => {
    const { updates } = await runDrift(stateWith({ drifted: lateRecord() }), ['--revert', '--yes']);
    expect(updates).toBe(1);
    expect(logLines.join('\n')).not.toContain('refused to revert');
  });

  it('a replaced-key entry with no unsettled mark refuses nothing', async () => {
    const { updates } = await runDrift(
      stateWith({ drifted: { unsettledReplacedKeys: [LATE] } }),
      ['--revert', '--yes']
    );
    expect(updates).toBe(1);
    expect(logLines.join('\n')).not.toContain('refused to revert');
  });

  it('a resource holding both kinds names each with its own reason', async () => {
    const { updates, stdout } = await runDrift(
      stateWith({
        drifted: {
          properties: { DeliveryStreamName: 'renamed', DeliveryStreamType: 'DirectPut' },
          unsettledProperties: ['DeliveryStreamName', LATE],
          unsettledReplacedKeys: [LATE],
        },
      }),
      ['--revert', '--yes']
    );
    expect(updates).toBe(0);
    expect(stdout).toContain(
      `refused to revert DeliveryStreamName, ${LATE}: DeliveryStreamName: the last deploy sent a value AWS was not seen taking`
    );
    expect(stdout).toContain(`(go-to-k/cdkd#8610). ${LATE}: AWS may apply the last deploy's value`);
  });

  it('--dry-run names the refusal in the plan', async () => {
    const { stdout, updates } = await runDrift(
      stateWith({ drifted: lateRecord({ unsettledReplacedKeys: [LATE] }) }),
      ['--revert', '--dry-run']
    );
    expect(updates).toBe(0);
    expect(stdout).toContain(`refused to revert ${LATE}: AWS may apply`);
  });

  describe('a revert of the resource\'s other keys keeps the refused key\'s stamp', () => {
    const KEY_TYPE = 'KeyType';
    /** The deploy landed `KinesisStreamAsSource`; ENC drifted out of band and the revert puts it back. */
    const awsOf =
      (encLanded: boolean) =>
      (physicalId: string, reverted: boolean): Record<string, unknown> =>
        physicalId === 'drifted'
          ? {
              DeliveryStreamName: 'drifted',
              [LATE]: 'KinesisStreamAsSource',
              [ENC]: { [KEY_TYPE]: reverted || encLanded ? 'AWS_OWNED_CMK' : 'CUSTOMER_MANAGED_CMK' },
            }
          : { DeliveryStreamName: physicalId, DeliveryStreamType: 'DirectPut' };
    const stamped = (more: Partial<ResourceState>): Partial<ResourceState> => ({
      properties: { DeliveryStreamName: 'drifted', [LATE]: 'DirectPut', [ENC]: { [KEY_TYPE]: 'AWS_OWNED_CMK' } },
      observedProperties: { DeliveryStreamName: 'drifted', [LATE]: 'DirectPut', [ENC]: { [KEY_TYPE]: 'AWS_OWNED_CMK' } },
      unsettledReplacedKeys: [LATE],
      ...more,
    });

    async function twoReverts(
      record: Partial<ResourceState>,
      rebuilds: boolean,
      update?: (context?: UpdateContext, properties?: Record<string, unknown>) => Promise<unknown>
    ): Promise<{ first: StackState; sent: Array<Record<string, unknown>> }> {
      const sent: Array<Record<string, unknown>> = [];
      const initial = stateWith({ drifted: record });
      const first = await runDrift(
        initial,
        ['--revert', '--yes'],
        async (context, properties) => {
          sent.push(properties ?? {});
          return update !== undefined ? update(context, properties) : { physicalId: 'drifted', attributes: {} };
        },
        undefined,
        true,
        awsOf(false)
      );
      expect(first.updates).toBe(1);
      expect(sent[0]?.[ENC]).toEqual({ [KEY_TYPE]: 'AWS_OWNED_CMK' });
      expect(sent[0]?.[LATE]).not.toBe('DirectPut');
      expect(first.stdout).toContain(`refused to revert ${LATE}: AWS may apply the last deploy's value`);
      // A revert that rebuilds no mark leaves the state as it was.
      expect(first.saved !== undefined).toBe(rebuilds);
      const after = first.saved ?? initial;
      const record1 = after.resources['Drifted']!;
      expect(record1.unsettledProperties).toContain(LATE);
      expect(record1.unsettledReplacedKeys).toEqual([LATE]);

      logLines.length = 0;
      mockSaveState.mockClear();
      const second = await runDrift(after, ['--revert', '--yes'], undefined, undefined, true, awsOf(true));
      expect(second.updates).toBe(0);
      expect(second.stdout).toContain(`refused to revert ${LATE}: AWS may apply the last deploy's value`);
      return { first: after, sent };
    }

    it('when the revert settles a failed update\'s mark on another key', async () => {
      await twoReverts(stamped({ unsettledProperties: [ENC, LATE].sort() }), true);
    });

    it('when the revert\'s own update leaves another key unsettled', async () => {
      const { first } = await twoReverts(stamped({ unsettledProperties: [LATE] }), true, async () => ({
        physicalId: 'drifted',
        attributes: {},
        leftUnsettled: [ENC],
      }));
      expect(first.resources['Drifted']?.unsettledProperties).toEqual([ENC, LATE].sort());
    });

    it('when the drift is the only change besides the stamped key', async () => {
      await twoReverts(stamped({ unsettledProperties: [LATE] }), false);
    });
  });

  it('drift --accept keeps the stamp of a key it leaves unsettled', async () => {
    const { saved } = await runDrift(
      stateWith({
        drifted: {
          properties: { DeliveryStreamName: 'renamed', DeliveryStreamType: 'DirectPut' },
          unsettledProperties: ['DeliveryStreamName', LATE],
          unsettledReplacedKeys: [LATE],
        },
      }),
      ['--accept', '--yes'],
      undefined,
      async () => new Set([LATE])
    );
    expect(saved).toBeDefined();
    expect(saved!.resources['Drifted']?.unsettledProperties).toEqual([LATE]);
    expect(saved!.resources['Drifted']?.unsettledReplacedKeys).toEqual([LATE]);
  });
});

describe('drift --revert of a key its read could not read (go-to-k/cdkd#9359)', () => {
  beforeEach(() => {
    mockSaveState.mockClear();
    logLines.length = 0;
  });

  const run = (unsettled: string[], unread?: string) =>
    runDrift(
      stateWith({ drifted: { unsettledProperties: unsettled } }),
      ['--revert', '--yes'],
      undefined,
      undefined,
      true,
      undefined,
      unread
    );

  it('refuses the resource, sends nothing and keeps every mark', async () => {
    for (const unsettled of [[ENC], [ENC, LATE].sort()]) {
      mockSaveState.mockClear();
      logLines.length = 0;
      const token = '{{resolve:secretsmanager:s:SecretString:k::}}';
      const state = stateWith({
        drifted: {
          unsettledProperties: unsettled,
          referenceProvenance: {
            [token]: { region: 'us-east-1', versions: ['v1'], versionsSent: true },
          },
        } as Partial<ResourceState>,
      });
      const before = structuredClone(state.resources['Drifted']);
      mockSaveState.mockClear();
      const { updates, attempted } = await runDrift(
        state,
        ['--revert', '--yes'],
        undefined,
        undefined,
        true,
        undefined,
        ENC
      );
      expect(updates).toBe(0);
      expect(attempted).toEqual([]);
      expect(logLines.join('\n')).toContain(`left ${ENC} unsettled and cdkd could not read it`);
      expect(logLines.join('\n')).toContain('unapplied-write refused');
      for (const call of mockSaveState.mock.calls) {
        expect((call[2] as StackState).resources['Drifted']).toEqual(before);
      }
    }
  });

  it('--dry-run names the refusal in the plan', async () => {
    const { stdout, updates } = await runDrift(
      stateWith({ drifted: { unsettledProperties: [ENC] } }),
      ['--revert', '--dry-run'],
      undefined,
      undefined,
      true,
      undefined,
      ENC
    );
    expect(updates).toBe(0);
    expect(stdout).toContain(`refused to revert — an earlier failed update left ${ENC} unsettled`);
  });

  it('negative control: the same unsettled key, read, converges and reverts', async () => {
    const { updates, attempted } = await run([ENC]);
    expect(updates).toBe(1);
    expect(attempted.length).toBeGreaterThan(0);
  });
});
