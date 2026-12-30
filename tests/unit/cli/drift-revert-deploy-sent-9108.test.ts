/**
 * go-to-k/cdkd#9108 cases 2-4: the read right after a deploy's update was stale, so the drift
 * baseline keeps the old value; once AWS applies the deploy, `cdkd drift --revert` must not send
 * the old value back. A key AWS holds at the value the deploy sent is refused, and so is a key the
 * template dropped that AWS no longer holds when the record names the removal its read still
 * showed; every other drifted key still reverts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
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
import { withoutAcceptedNotes } from '../../../src/cli/commands/drift/accept-notes.js';
import type { PropertyDrift } from '../../../src/analyzer/drift-calculator.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';


const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const KIND = 'DeliveryStreamType';
const ENC = 'DeliveryStreamEncryptionConfigurationInput';
const SENT = 'KinesisStreamAsSource';
const STALE = 'DirectPut';

function stateOf(record: Partial<ResourceState>): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: {
      Drifted: {
        physicalId: 'drifted',
        resourceType: TYPE,
        properties: { DeliveryStreamName: 'drifted', [KIND]: SENT },
        observedProperties: { DeliveryStreamName: 'drifted', [KIND]: STALE },
        attributes: {},
        dependencies: [],
        ...record,
      } as ResourceState,
    },
    outputs: {},
    lastModified: 0,
  };
}

/** `live` is what AWS holds; a landed revert writes the sent bag over it. */
async function runDrift(
  state: StackState,
  flags: string[],
  live: Record<string, unknown>,
  provider: Record<string, unknown> = {}
): Promise<{ stdout: string; saved: StackState | undefined; sent: Array<Record<string, unknown>> }> {
  const sent: Array<Record<string, unknown>> = [];
  let current = live;
  mockGetState.mockResolvedValue({ state, etag: '"etag-1"' });
  mockGetProvider.mockImplementation(() => ({
    readCurrentState: async () => structuredClone(current),
    update: vi.fn(async (...args: unknown[]) => {
      const properties = args[3] as Record<string, unknown>;
      sent.push(structuredClone(properties));
      current = structuredClone(properties);
      return { physicalId: 'drifted', attributes: {} };
    }),
    ...provider,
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
  return { stdout: chunks.join(''), saved, sent };
}

const REASON = 'AWS holds what the last deploy left there';

describe('drift --revert of a key AWS holds at the value the deploy sent (go-to-k/cdkd#9108)', () => {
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

  it('refuses it, sends nothing, keeps the baseline and points to --accept', async () => {
    const state = stateOf({});
    const { stdout, saved, sent } = await runDrift(state, ['--revert', '--yes'], {
      DeliveryStreamName: 'drifted',
      [KIND]: SENT,
    });
    expect(sent).toEqual([]);
    expect(stdout).toContain(`TestStack/Drifted (${TYPE}): refused to revert ${KIND}: ${REASON}`);
    const log = logLines.join('\n');
    expect(log).toContain(`refused to revert ${KIND}: ${REASON}`);
    expect(log).toContain("'cdkd drift --accept' records what AWS holds (go-to-k/cdkd#9108)");
    expect(log).toContain("1 holding the last deploy's value refused");
    expect(log).not.toContain('unapplied-write refused');
    // Names only: the refusal prints neither value.
    const refusals = `${stdout}${log}`.split('\n').filter((l) => l.includes('refused to revert'));
    expect(refusals.length).toBeGreaterThan(0);
    for (const line of refusals) {
      expect(line).not.toContain(SENT);
      expect(line).not.toContain(STALE);
    }
    // Nothing reverted, so the record is not rewritten and keeps its baseline.
    expect(saved).toBeUndefined();
    expect(state.resources['Drifted']?.observedProperties?.[KIND]).toBe(STALE);
    expect(exitSpy.mock.calls.some((call: unknown[]) => call[0] !== 0)).toBe(true);
  });

  it('--dry-run names the refusal in the plan', async () => {
    const { stdout, sent } = await runDrift(stateOf({}), ['--revert', '--dry-run'], {
      DeliveryStreamName: 'drifted',
      [KIND]: SENT,
    });
    expect(sent).toEqual([]);
    expect(stdout).toContain(`refused to revert ${KIND}: ${REASON}`);
  });

  it('a value neither the deploy sent nor the baseline holds still reverts', async () => {
    const { sent } = await runDrift(stateOf({}), ['--revert', '--yes'], {
      DeliveryStreamName: 'drifted',
      [KIND]: 'OutOfBand',
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.[KIND]).toBe(STALE);
    expect(logLines.join('\n')).not.toContain('refused to revert');
  });

  it('a record whose baseline is its properties refuses nothing', async () => {
    const { sent } = await runDrift(
      stateOf({ observedProperties: undefined }),
      ['--revert', '--yes'],
      { DeliveryStreamName: 'drifted', [KIND]: 'OutOfBand' }
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.[KIND]).toBe(SENT);
  });

  it('equality uses drift\'s own normalization: a reordered tag list is the sent value', async () => {
    const tags = [
      { Key: 'b', Value: '2' },
      { Key: 'a', Value: '1' },
    ];
    const { sent, stdout } = await runDrift(
      stateOf({
        properties: { DeliveryStreamName: 'drifted', [KIND]: STALE, Tags: tags },
        observedProperties: {
          DeliveryStreamName: 'drifted',
          [KIND]: STALE,
          Tags: [{ Key: 'a', Value: '1' }],
        },
      }),
      ['--revert', '--yes'],
      { DeliveryStreamName: 'drifted', [KIND]: STALE, Tags: [...tags].reverse() }
    );
    expect(sent).toEqual([]);
    expect(stdout).toContain(`refused to revert Tags: ${REASON}`);
  });

  describe('a resource with real drift beside the refused key', () => {
    const record = (): Partial<ResourceState> => ({
      properties: { DeliveryStreamName: 'drifted', [KIND]: SENT, [ENC]: { KeyType: 'AWS_OWNED_CMK' } },
      observedProperties: {
        DeliveryStreamName: 'drifted',
        [KIND]: STALE,
        [ENC]: { KeyType: 'AWS_OWNED_CMK' },
      },
    });
    const live = {
      DeliveryStreamName: 'drifted',
      [KIND]: SENT,
      [ENC]: { KeyType: 'CUSTOMER_MANAGED_CMK' },
    };

    it('reverts the other key, keeps AWS\'s value of the refused one, and refuses it again', async () => {
      const initial = stateOf(record());
      const first = await runDrift(initial, ['--revert', '--yes'], live);
      expect(first.sent).toHaveLength(1);
      expect(first.sent[0]?.[ENC]).toEqual({ KeyType: 'AWS_OWNED_CMK' });
      expect(first.sent[0]?.[KIND]).toBe(SENT);
      expect(first.stdout).toContain(
        `refused to revert ${KIND}: ${REASON}, and the drift baseline is the read taken before AWS applied it`
      );
      expect(first.stdout).toContain('cdkd still tries to revert its other drifted properties.');
      expect(logLines.join('\n')).not.toContain('which did not drift before the revert');
      // The revert's echo matches what it sent, so the record is not rewritten: its baseline stays.
      expect(first.saved).toBeUndefined();
      const after = initial;
      expect(after.resources['Drifted']?.observedProperties?.[KIND]).toBe(STALE);

      logLines.length = 0;
      mockSaveState.mockClear();
      const second = await runDrift(after, ['--revert', '--yes'], {
        ...live,
        [ENC]: { KeyType: 'AWS_OWNED_CMK' },
      });
      expect(second.sent).toEqual([]);
      expect(second.stdout).toContain(`refused to revert ${KIND}: ${REASON}`);

      logLines.length = 0;
      mockSaveState.mockClear();
      const accepted = await runDrift(after, ['--accept', '--yes'], {
        ...live,
        [ENC]: { KeyType: 'AWS_OWNED_CMK' },
      });
      expect(accepted.saved?.resources['Drifted']?.observedProperties?.[KIND]).toBe(SENT);
    });

    it('refuses the whole key when a nested member holds the sent value, an added sibling too', async () => {
      const { sent, stdout } = await runDrift(
        stateOf({
          properties: { DeliveryStreamName: 'drifted', [ENC]: { KeyType: 'AWS_OWNED_CMK' } },
          observedProperties: {
            DeliveryStreamName: 'drifted',
            [ENC]: { KeyType: 'CUSTOMER_MANAGED_CMK' },
          },
        }),
        ['--revert', '--yes'],
        { DeliveryStreamName: 'drifted', [ENC]: { KeyType: 'AWS_OWNED_CMK', KeyARN: 'arn:x' } }
      );
      // A revert sends a key's whole baseline value, which holds the stale member.
      expect(stdout).toContain(`refused to revert ${ENC}: ${REASON}`);
      expect(sent).toEqual([]);
    });
  });

  describe('a masked leaf leaves only itself out', () => {
    const masked = (live: Record<string, unknown>): Partial<ResourceState> => ({
      properties: { DeliveryStreamName: 'drifted', [ENC]: { KeyType: 'AWS_OWNED_CMK', KeyARN: '***' } },
      observedProperties: {
        DeliveryStreamName: 'drifted',
        [ENC]: { KeyType: 'CUSTOMER_MANAGED_CMK', KeyARN: '***' },
      },
      noEchoLeaves: [[ENC, 'KeyARN']],
      observedMaskedLeaves: [[ENC, 'KeyARN']],
      ...live,
    });

    it('a sibling AWS holds at the sent value is refused', async () => {
      const { sent, stdout } = await runDrift(stateOf(masked({})), ['--revert', '--yes'], {
        DeliveryStreamName: 'drifted',
        [ENC]: { KeyType: 'AWS_OWNED_CMK', KeyARN: 'arn:aws:kms:us-east-1:000000000000:key/k' },
      });
      expect(stdout).toContain(`refused to revert ${ENC}: ${REASON}`);
      expect(stdout).not.toContain('arn:aws:kms');
      expect(sent).toEqual([]);
    });

    it('a sibling AWS holds at a third value still reverts', async () => {
      const { sent } = await runDrift(stateOf(masked({})), ['--revert', '--yes'], {
        DeliveryStreamName: 'drifted',
        [ENC]: { KeyType: 'OUT_OF_BAND', KeyARN: 'arn:aws:kms:us-east-1:000000000000:key/k' },
      });
      expect(logLines.join('\n')).not.toContain(REASON);
      expect(sent).toHaveLength(1);
    });
  });

  describe('a masked position is never compared', () => {
    it('a NoEcho leaf of the key is not sent, though its baseline holds it in clear', async () => {
      const { sent } = await runDrift(
        stateOf({ noEchoLeaves: [[KIND]] }),
        ['--revert', '--yes'],
        { DeliveryStreamName: 'drifted', [KIND]: SENT }
      );
      expect(logLines.join('\n')).not.toContain(REASON);
      expect(sent).toEqual([]);
    });

    it('an observed masked leaf of the key is not sent, though its baseline holds it in clear', async () => {
      const { sent } = await runDrift(
        stateOf({ observedMaskedLeaves: [[KIND]] }),
        ['--revert', '--yes'],
        { DeliveryStreamName: 'drifted', [KIND]: SENT }
      );
      expect(logLines.join('\n')).not.toContain(REASON);
      expect(sent).toEqual([]);
    });
  });

  describe('a key the template dropped (case 2)', () => {
    const removal = (more: Partial<ResourceState>): Partial<ResourceState> => ({
      properties: { DeliveryStreamName: 'drifted' },
      observedProperties: { DeliveryStreamName: 'drifted', [KIND]: STALE },
      provisionedBy: 'cc-api',
      ...more,
    });

    it('is refused when the record names the removal its read still showed and AWS no longer holds it', async () => {
      const { sent, stdout } = await runDrift(
        stateOf(removal({ ccRemovalShownKeys: [KIND] })),
        ['--revert', '--yes'],
        { DeliveryStreamName: 'drifted' }
      );
      expect(sent).toEqual([]);
      expect(stdout).toContain(`refused to revert ${KIND}: ${REASON}`);
    });

    it.each([
      ['an empty string', ''],
      ['an empty list', []],
      ['an empty object', {}],
    ])('is refused when AWS reads it back as %s', async (_what, empty) => {
      const { sent, stdout } = await runDrift(
        stateOf(removal({ ccRemovalShownKeys: [KIND] })),
        ['--revert', '--yes'],
        { DeliveryStreamName: 'drifted', [KIND]: empty }
      );
      expect(stdout).toContain(`refused to revert ${KIND}: ${REASON}`);
      expect(sent).toEqual([]);
    });

    it('is refused for a dropped block AWS now holds empty', async () => {
      const { sent, stdout } = await runDrift(
        stateOf(
          removal({
            observedProperties: { DeliveryStreamName: 'drifted', [ENC]: { KeyType: 'AWS_OWNED_CMK' } },
            ccRemovalShownKeys: [ENC],
          })
        ),
        ['--revert', '--yes'],
        { DeliveryStreamName: 'drifted', [ENC]: {} }
      );
      expect(stdout).toContain(`refused to revert ${ENC}: ${REASON}`);
      expect(sent).toEqual([]);
    });

    describe('changed outside cdkd on the SDK route: the removal is sent again (go-to-k/cdkd#9781)', () => {
      const LEFT = { KeyType: 'AWS_OWNED_CMK' };
      const BY_HAND = { KeyType: 'CUSTOMER_MANAGED_CMK' };
      const NAME = 'DeliveryStreamName';
      const contexts: UpdateContext[] = [];
      /** An update that drops the key leaves `after`. */
      const resetting = (after: unknown): Record<string, unknown> => {
        let live: Record<string, unknown> = { [NAME]: 'drifted', [ENC]: BY_HAND };
        return {
          readCurrentState: async () => structuredClone(live),
          update: async (...args: unknown[]) => {
            const properties = args[3] as Record<string, unknown>;
            contexts.push(args[5] as UpdateContext);
            updates.push(structuredClone(properties));
            live = ENC in properties ? structuredClone(properties) : { ...properties, [ENC]: after };
            return { physicalId: 'drifted', attributes: {}, effectiveProperties: properties };
          },
        };
      };
      const updates: Array<Record<string, unknown>> = [];
      const shown = (more: Partial<ResourceState> = {}): StackState =>
        stateOf({
          properties: { [NAME]: 'drifted' },
          observedProperties: { [NAME]: 'drifted', [ENC]: LEFT },
          sdkRemovalShownKeys: [ENC],
          ...more,
        });
      const drifted = { [NAME]: 'drifted', [ENC]: BY_HAND };
      beforeEach(() => {
        contexts.length = 0;
        updates.length = 0;
        // The verify waits between its re-reads.
        const real = globalThis.setTimeout;
        vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => real(fn, 0)) as never);
      });
      afterEach(() => {
        vi.mocked(globalThis.setTimeout).mockRestore();
      });

      it('sends no value for it, tells the provider it was removed, and ends clean', async () => {
        const { stdout, saved } = await runDrift(shown(), ['--revert', '--yes'], drifted, resetting(LEFT));
        expect(updates).toEqual([{ [NAME]: 'drifted' }]);
        expect([...contexts[0]!.removedProperties!]).toEqual([ENC]);
        expect(stdout).toContain(`removes ${ENC} again, as the last deploy did`);
        expect(stdout).toMatch(new RegExp(`${ENC}[^\\n]* → \\(property removed\\)`));
        expect(`${stdout}${logLines.join('\n')}`).not.toContain('refused to revert');
        expect(logLines.join('\n')).toContain('Revert summary: 1 reverted.');
        expect(exitSpy.mock.calls.filter((call: unknown[]) => call[0] !== 0)).toEqual([]);
        expect(saved).toBeUndefined();
      });

      it('never sends the baseline when it is the removed value, and says what to do', async () => {
        await runDrift(shown(), ['--revert', '--yes'], drifted, resetting({ KeyType: 'DEFAULT' }));
        expect(updates).toEqual([{ [NAME]: 'drifted' }]);
        const log = logLines.join('\n');
        expect(log).toContain(`the last deploy removed ${ENC} and the revert sent that removal again`);
        expect(log).toContain("'cdkd drift --accept' records what AWS holds");
        expect(log).toContain('1 holding another value after a removal was sent again');
        expect(log).not.toContain('not applied by AWS');
        expect(log).not.toContain('please report');
        expect(exitSpy.mock.calls.some((call: unknown[]) => call[0] !== 0)).toBe(true);
      });

      it('exits non-zero when the removal landed and left nothing while the baseline holds a value', async () => {
        await runDrift(shown(), ['--revert', '--yes'], drifted, resetting(undefined));
        expect(updates).toEqual([{ [NAME]: 'drifted' }]);
        expect(logLines.join('\n')).toContain('1 holding another value after a removal was sent again');
        expect(exitSpy.mock.calls.some((call: unknown[]) => call[0] !== 0)).toBe(true);
      });

      it('still exits non-zero when the comparison with the sent value fails', async () => {
        const provider = resetting({ KeyType: 'DEFAULT' });
        let afterUpdate = 0;
        await runDrift(shown(), ['--revert', '--yes'], drifted, {
          ...provider,
          canonicalizeDriftProperties: (_type: string, bag: Record<string, unknown>) => {
            // Each re-read compares baseline and AWS first, then the sent bag.
            if (updates.length > 0 && ++afterUpdate % 3 === 0) throw new Error('unexpected shape');
            return bag;
          },
        });
        expect(afterUpdate).toBeGreaterThanOrEqual(3);
        expect(logLines.join('\n')).toContain('1 holding another value after a removal was sent again');
        expect(exitSpy.mock.calls.some((call: unknown[]) => call[0] !== 0)).toBe(true);
      });

      it("sends a provider's declared reset value and records none of it", async () => {
        const { saved } = await runDrift(shown(), ['--revert', '--yes'], drifted, {
          ...resetting(LEFT),
          removalDefaults: new Map([[TYPE, new Map([[ENC, LEFT]])]]),
        });
        expect(updates).toEqual([{ [NAME]: 'drifted', [ENC]: LEFT }]);
        expect(saved).toBeUndefined();
      });

      it('names a property AWS did not take beside it separately', async () => {
        const other = 'HttpEndpointDestinationConfiguration';
        const { stdout } = await runDrift(
          shown({
            properties: { [NAME]: 'drifted', [other]: { BufferingHints: 1 } },
            observedProperties: { [NAME]: 'drifted', [ENC]: LEFT, [other]: { BufferingHints: 1 } },
          }),
          ['--revert', '--yes'],
          {},
          {
            readCurrentState: async () => ({ ...drifted, [other]: { BufferingHints: 2 } }),
            update: async () => ({ physicalId: 'drifted', attributes: {} }),
          }
        );
        expect(stdout).toContain(`removes ${ENC} again`);
        const log = logLines.join('\n');
        expect(log).toContain(`the last deploy removed ${ENC}`);
        const notApplied = log.split('\n').filter((l) => l.includes('not applied by AWS —'));
        expect(notApplied).toHaveLength(1);
        expect(notApplied[0]).toContain(other);
        expect(notApplied[0]).not.toContain(ENC);
      });

      it('refuses it, and sends no removal, while AWS may still apply an earlier value', async () => {
        const { stdout } = await runDrift(
          shown({ unsettledProperties: [ENC], unsettledReplacedKeys: [ENC] }),
          ['--revert', '--yes'],
          drifted,
          resetting(LEFT)
        );
        expect(updates).toEqual([]);
        expect(stdout).toContain(`refused to revert ${ENC}`);
        expect(stdout).not.toContain('again, as the last deploy did');
      });

      it("gives a provider's own reason for not sending the removal", async () => {
        await runDrift(shown(), ['--revert', '--yes'], {}, {
          readCurrentState: async () => structuredClone(drifted),
          update: async () => ({
            physicalId: 'drifted',
            attributes: {},
            withheld: [{ path: ENC, reason: 'the cluster sets it' }],
          }),
        });
        const log = logLines.join('\n');
        expect(log).toContain('the cluster sets it');
        expect(log).not.toContain('sent that removal again');
        expect(log).toContain('1 withheld by cdkd');
        expect(exitSpy.mock.calls.some((call: unknown[]) => call[0] !== 0)).toBe(true);
      });

      it('checks the whole property it removed, not only the members that drifted', async () => {
        const recorded = { KeyType: 'CUSTOMER_MANAGED_CMK', KeyARN: 'arn:k' };
        await runDrift(
          shown({ observedProperties: { [NAME]: 'drifted', [ENC]: recorded } }),
          ['--revert', '--yes'],
          { [NAME]: 'drifted', [ENC]: { ...recorded, KeyType: 'BY_HAND' } },
          {
            ...(() => {
              let live: Record<string, unknown> = {
                [NAME]: 'drifted',
                [ENC]: { ...recorded, KeyType: 'BY_HAND' },
              };
              return {
                readCurrentState: async () => structuredClone(live),
                update: async () => {
                  live = { [NAME]: 'drifted', [ENC]: { KeyType: recorded.KeyType } };
                  return { physicalId: 'drifted', attributes: {} };
                },
              };
            })(),
          }
        );
        expect(logLines.join('\n')).toContain('sent that removal again');
        expect(exitSpy.mock.calls.some((call: unknown[]) => call[0] !== 0)).toBe(true);
      });

      it('--dry-run names it and sends nothing', async () => {
        const { stdout } = await runDrift(shown(), ['--revert', '--dry-run'], drifted, resetting(LEFT));
        expect(updates).toEqual([]);
        expect(stdout).toContain(`removes ${ENC} again`);
      });
    });

    it.each([
      ['Cloud Control', { ccRemovalShownKeys: [KIND] }],
      ['SDK, for a create-only property,', { provisionedBy: 'sdk', sdkRemovalShownKeys: [KIND] }],
    ] as const)(
      'on the %s route is refused and marked unsettled when AWS holds another value: the baseline is the removed value',
      async (_route, more) => {
        const { sent, stdout, saved } = await runDrift(
          stateOf(removal(more as unknown as Partial<ResourceState>)),
          ['--revert', '--yes'],
          { DeliveryStreamName: 'drifted', [KIND]: 'OutOfBand' }
        );
        expect(sent).toEqual([]);
        expect(stdout).toContain(
          `refused to revert ${KIND}: the read right after the last deploy did not show what it left there`
        );
        expect(saved?.resources['Drifted']?.unsettledProperties).toEqual([KIND]);
      }
    );

    it('a key the template never declared (the baseline captured AWS\'s value) still reverts', async () => {
      const { sent } = await runDrift(stateOf(removal({})), ['--revert', '--yes'], {
        DeliveryStreamName: 'drifted',
      });
      expect(logLines.join('\n')).not.toContain(REASON);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.[KIND]).toBe(STALE);
    });

    it.each([
      ['an SDK-route record in the Cloud Control list', { provisionedBy: 'sdk', ccRemovalShownKeys: [KIND] }],
      ['a Cloud Control record in the SDK list', { sdkRemovalShownKeys: [KIND] }],
      ['an SDK-route record with a malformed list', { provisionedBy: 'sdk', sdkRemovalShownKeys: KIND }],
    ] as const)('%s still reverts', async (_what, more) => {
      const { sent } = await runDrift(
        stateOf(removal(more as unknown as Partial<ResourceState>)),
        ['--revert', '--yes'],
        { DeliveryStreamName: 'drifted' }
      );
      expect(logLines.join('\n')).not.toContain(REASON);
      expect(sent).toHaveLength(1);
    });

    it.each([
      ['sdk', { provisionedBy: 'sdk' }],
      ['an absent (SDK)', { provisionedBy: undefined }],
    ] as const)('is refused on the %s route when its SDK list names the removal', async (_route, more) => {
      const { sent, stdout } = await runDrift(
        stateOf(removal({ ...more, sdkRemovalShownKeys: [KIND] } as Partial<ResourceState>)),
        ['--revert', '--yes'],
        { DeliveryStreamName: 'drifted' }
      );
      expect(sent).toEqual([]);
      expect(stdout).toContain(`refused to revert ${KIND}: ${REASON}`);
    });

  });

  it('a resource refused for a mark and for a sent value names each, counted as unapplied', async () => {
    const { sent, stdout } = await runDrift(
      stateOf({
        properties: { DeliveryStreamName: 'renamed', [KIND]: SENT },
        observedProperties: { DeliveryStreamName: 'drifted', [KIND]: STALE },
        unsettledProperties: ['DeliveryStreamName'],
      }),
      ['--revert', '--yes'],
      { DeliveryStreamName: 'drifted', [KIND]: SENT }
    );
    expect(sent).toEqual([]);
    expect(stdout).toContain(
      `refused to revert DeliveryStreamName, ${KIND}: DeliveryStreamName: the last deploy sent a value AWS was not seen taking`
    );
    expect(stdout).toContain(`(go-to-k/cdkd#8610). ${KIND}: ${REASON}`);
    const log = logLines.join('\n');
    expect(log).toContain('1 unapplied-write refused');
    expect(log).not.toContain("holding the last deploy's value refused");
  });

  it('another resource of the stack still reverts', async () => {
    const state = stateOf({});
    state.resources['Other'] = {
      ...state.resources['Drifted']!,
      physicalId: 'other',
      properties: { DeliveryStreamName: 'other', [KIND]: STALE },
      observedProperties: { DeliveryStreamName: 'other', [KIND]: STALE },
    };
    const { stdout, sent } = await runDrift(state, ['--revert', '--yes'], {
      DeliveryStreamName: 'drifted',
      [KIND]: SENT,
    });
    expect(stdout).toContain(`TestStack/Drifted (${TYPE}): refused to revert ${KIND}: ${REASON}`);
    expect(stdout).not.toContain('TestStack/Other (');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.[KIND]).toBe(STALE);
  });
  describe("a sent value only the provider's pair canonicalizer folds", () => {
    const SPELLED = 'kinesis-source';
    const fold = (fails: boolean) => ({
      canonicalizeDriftPair: vi.fn(
        async (_t: string, baseline: Record<string, unknown>, aws: Record<string, unknown>) => {
          if (baseline[KIND] !== SENT || aws[KIND] !== SPELLED) return { baseline, aws };
          if (fails) throw new Error('read failed');
          return { baseline, aws: { ...aws, [KIND]: SENT } };
        }
      ),
    });

    it('is refused', async () => {
      const { sent, stdout } = await runDrift(
        stateOf({}),
        ['--revert', '--yes'],
        { DeliveryStreamName: 'drifted', [KIND]: SPELLED },
        fold(false)
      );
      expect(sent).toEqual([]);
      expect(stdout).toContain(`refused to revert ${KIND}: ${REASON}`);
    });

    it('reverts as before when the canonicalizer fails', async () => {
      const { sent } = await runDrift(
        stateOf({}),
        ['--revert', '--yes'],
        { DeliveryStreamName: 'drifted', [KIND]: SPELLED },
        fold(true)
      );
      expect(logLines.join('\n')).not.toContain(REASON);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.[KIND]).toBe(STALE);
    });
  });

  describe('an ELBv2 attribute list, compared per attribute', () => {
    const LB = 'AWS::ElasticLoadBalancingV2::LoadBalancer';
    const ATTRS = 'LoadBalancerAttributes';
    const attrs = (idle: string, protection: string): Array<{ Key: string; Value: string }> => [
      { Key: 'idle_timeout.timeout_seconds', Value: idle },
      { Key: 'deletion_protection.enabled', Value: protection },
    ];
    const lb = (): Partial<ResourceState> => ({
      resourceType: LB,
      properties: { Name: 'drifted', [ATTRS]: [{ Key: 'idle_timeout.timeout_seconds', Value: '120' }] },
      observedProperties: { Name: 'drifted', [ATTRS]: attrs('60', 'false') },
    });

    it('refuses the list when AWS holds a declared attribute at the sent value', async () => {
      const { sent, stdout } = await runDrift(stateOf(lb()), ['--revert', '--yes'], {
        Name: 'drifted',
        [ATTRS]: attrs('120', 'false'),
      });
      expect(sent).toEqual([]);
      expect(stdout).toContain(`refused to revert ${ATTRS}: ${REASON}`);
    });

    it.each([
      ['an undeclared attribute AWS changed', '60', attrs('60', 'true')],
      ['a declared attribute AWS holds at a third value', '120', attrs('300', 'false')],
    ])('reverts %s', async (_what, declared, live) => {
      const record = lb();
      record.properties = {
        Name: 'drifted',
        [ATTRS]: [{ Key: 'idle_timeout.timeout_seconds', Value: declared }],
      };
      const { sent } = await runDrift(stateOf(record), ['--revert', '--yes'], {
        Name: 'drifted',
        [ATTRS]: live,
      });
      expect(logLines.join('\n')).not.toContain(REASON);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.[ATTRS]).toEqual(attrs('60', 'false'));
    });
  });
  describe('a key whose read right after the deploy did not show the sent value', () => {
    const UNSHOWN = 'AWS may have applied the deploy late and a revert would undo it.';
    const spelled = 'kinesis-source';

    it('is refused and marked unsettled, so the next deploy sends it again', async () => {
      const state = stateOf({ sentUnshownKeys: [KIND] });
      const { sent, stdout, saved } = await runDrift(state, ['--revert', '--yes'], {
        DeliveryStreamName: 'drifted',
        [KIND]: spelled,
      });
      expect(sent).toEqual([]);
      expect(stdout).toContain(`refused to revert ${KIND}: the read right after the last deploy did not show what it left there`);
      expect(stdout).toContain(UNSHOWN);
      expect(stdout).toContain(
        "The revert's state write marks it unsettled, so 'cdkd deploy' sends the template's value again"
      );
      for (const line of stdout.split('\n').filter((l) => l.includes('refused to revert'))) {
        expect(line).not.toContain(spelled);
        expect(line).not.toContain(STALE);
      }
      const record = saved?.resources['Drifted'];
      expect(record?.unsettledProperties).toEqual([KIND]);
      expect(record?.unsettledReplacedKeys).toBeUndefined();
      expect(record?.sentUnshownKeys).toEqual([KIND]);
      expect(record?.observedProperties?.[KIND]).toBe(STALE);
      expect(logLines.join('\n')).toContain('which refused properties the next deploy sends again on 1 resource(s)');
    });

    it('--dry-run names the refusal and the --revert that marks it, and writes nothing', async () => {
      const { sent, stdout, saved } = await runDrift(
        stateOf({ sentUnshownKeys: [KIND] }),
        ['--revert', '--dry-run'],
        { DeliveryStreamName: 'drifted', [KIND]: spelled }
      );
      expect(sent).toEqual([]);
      expect(saved).toBeUndefined();
      expect(stdout).toContain(UNSHOWN);
      expect(stdout).toContain("Run 'cdkd drift --revert' without --dry-run to mark it");
    });

    it('an aborted prompt writes nothing', async () => {
      const isTTY = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
      try {
        const { sent, saved } = await runDrift(stateOf({ sentUnshownKeys: [KIND] }), ['--revert'], {
          DeliveryStreamName: 'drifted',
          [KIND]: spelled,
        });
        expect(sent).toEqual([]);
        expect(saved).toBeUndefined();
      } finally {
        Object.defineProperty(process.stdin, 'isTTY', { value: isTTY, configurable: true });
      }
    });

    it('a failed save leaves the record as it was', async () => {
      mockSaveState.mockRejectedValueOnce(new Error('s3 down'));
      const state = stateOf({ sentUnshownKeys: [KIND] });
      const { sent } = await runDrift(state, ['--revert', '--yes'], {
        DeliveryStreamName: 'drifted',
        [KIND]: spelled,
      });
      expect(sent).toEqual([]);
      expect(state.resources['Drifted']?.unsettledProperties).toBeUndefined();
      expect(state.resources['Drifted']?.sentUnshownKeys).toEqual([KIND]);
    });

    it('reverts the other key and marks the refused one in the same write', async () => {
      const { sent, saved } = await runDrift(
        stateOf({
          properties: { DeliveryStreamName: 'drifted', [KIND]: SENT, [ENC]: { KeyType: 'AWS_OWNED_CMK' } },
          observedProperties: { DeliveryStreamName: 'drifted', [KIND]: STALE, [ENC]: { KeyType: 'AWS_OWNED_CMK' } },
          sentUnshownKeys: [KIND],
        }),
        ['--revert', '--yes'],
        { DeliveryStreamName: 'drifted', [KIND]: spelled, [ENC]: { KeyType: 'CUSTOMER_MANAGED_CMK' } }
      );
      expect(sent).toHaveLength(1);
      expect(sent[0]?.[ENC]).toEqual({ KeyType: 'AWS_OWNED_CMK' });
      expect(saved?.resources['Drifted']?.unsettledProperties).toEqual([KIND]);
      expect(saved?.resources['Drifted']?.sentUnshownKeys).toEqual([KIND]);
    });

    it('a key AWS also holds at the sent value is refused as unshown and marked', async () => {
      const { sent, stdout, saved } = await runDrift(
        stateOf({ sentUnshownKeys: [KIND] }),
        ['--revert', '--yes'],
        { DeliveryStreamName: 'drifted', [KIND]: SENT }
      );
      expect(sent).toEqual([]);
      expect(stdout).toContain(`refused to revert ${KIND}: the read right after the last deploy`);
      expect(stdout).not.toContain(REASON);
      expect(saved?.resources['Drifted']?.unsettledProperties).toEqual([KIND]);
    });

    it('names each group and speaks of several keys in the plural', async () => {
      const { stdout, saved } = await runDrift(
        stateOf({
          properties: { DeliveryStreamName: 'renamed', [KIND]: SENT, [ENC]: { KeyType: 'AWS_OWNED_CMK' } },
          observedProperties: { DeliveryStreamName: 'drifted', [KIND]: STALE, [ENC]: { KeyType: 'CUSTOMER_MANAGED_CMK' } },
          sentUnshownKeys: [KIND, ENC],
          unsettledProperties: ['DeliveryStreamName'],
        }),
        ['--revert', '--yes'],
        { DeliveryStreamName: 'drifted', [KIND]: spelled, [ENC]: { KeyType: 'OTHER' } }
      );
      expect(stdout).toContain(`${ENC}, ${KIND}: the read right after the last deploy did not show what it left there`);
      expect(stdout).toContain("The revert's state write marks them unsettled");
      expect(stdout).toContain('DeliveryStreamName: the last deploy sent a value AWS was not seen taking');
      expect(saved?.resources['Drifted']?.unsettledProperties).toEqual(['DeliveryStreamName', ENC, KIND].sort());
    });

    it('a failed save names the marks it could not record', async () => {
      mockSaveState.mockRejectedValueOnce(new Error('s3 down'));
      await runDrift(stateOf({ sentUnshownKeys: [KIND] }), ['--revert', '--yes'], {
        DeliveryStreamName: 'drifted',
        [KIND]: spelled,
      });
      expect(logLines.join('\n')).toContain('could not record which refused properties the next deploy sends again');
    });

    it('a key the list names that did not drift is neither refused nor marked', async () => {
      const { sent, saved } = await runDrift(
        stateOf({ sentUnshownKeys: ['DeliveryStreamName'] }),
        ['--revert', '--yes'],
        { DeliveryStreamName: 'drifted', [KIND]: 'OutOfBand' }
      );
      expect(sent).toHaveLength(1);
      expect(sent[0]?.[KIND]).toBe(STALE);
      expect(saved?.resources['Drifted']?.unsettledProperties ?? []).toEqual([]);
    });

    it('a record without the list (an older binary) reverts as before', async () => {
      const { sent } = await runDrift(stateOf({}), ['--revert', '--yes'], {
        DeliveryStreamName: 'drifted',
        [KIND]: spelled,
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.[KIND]).toBe(STALE);
    });

    it('--accept of the key clears it; an accept of another key keeps it', async () => {
      const accepted = await runDrift(
        stateOf({ sentUnshownKeys: [KIND] }),
        ['--accept', '--yes'],
        { DeliveryStreamName: 'drifted', [KIND]: spelled }
      );
      expect(accepted.saved?.resources['Drifted']?.observedProperties?.[KIND]).toBe(spelled);
      expect(accepted.saved?.resources['Drifted']?.sentUnshownKeys).toBeUndefined();

      mockSaveState.mockClear();
      const other = await runDrift(
        stateOf({ sentUnshownKeys: [ENC], unsettledProperties: [ENC] }),
        ['--accept', '--yes'],
        { DeliveryStreamName: 'drifted', [KIND]: spelled }
      );
      expect(other.saved?.resources['Drifted']?.sentUnshownKeys).toEqual([ENC]);
    });

    it.each([
      ['Cloud Control', { provisionedBy: 'cc-api', ccRemovalShownKeys: [KIND, 'Other'] }, 'ccRemovalShownKeys'],
      ['SDK', { provisionedBy: 'sdk', sdkRemovalShownKeys: [KIND, 'Other'] }, 'sdkRemovalShownKeys'],
    ] as const)('--accept of a removed key drops it from the %s removal list', async (_route, more, field) => {
      const { saved } = await runDrift(
        stateOf({
          properties: { DeliveryStreamName: 'drifted' },
          observedProperties: { DeliveryStreamName: 'drifted', [KIND]: STALE },
          ...(more as unknown as Partial<ResourceState>),
        }),
        ['--accept', '--yes'],
        { DeliveryStreamName: 'drifted', [KIND]: 'OutOfBand' }
      );
      expect(saved?.resources['Drifted']?.observedProperties?.[KIND]).toBe('OutOfBand');
      expect(saved?.resources['Drifted']?.[field]).toEqual(['Other']);
    });
  });

  describe('withoutAcceptedNotes', () => {
    const change = (path: string): PropertyDrift => ({ path, stateValue: 'a', awsValue: 'b' }) as PropertyDrift;

    it('keeps the notes of a key with a change the accept left out', () => {
      const kept = change(`${ENC}.KeyARN`);
      const taken = change(`${ENC}.KeyType`);
      const other = change(KIND);
      const record = {
        sentUnshownKeys: [ENC, KIND],
        sdkRemovalShownKeys: [ENC, KIND],
      } as unknown as ResourceState;
      withoutAcceptedNotes(record, [kept, taken, other], [taken, other]);
      expect(record.sentUnshownKeys).toEqual([ENC]);
      expect(record.sdkRemovalShownKeys).toEqual([ENC]);
    });
  });
});
