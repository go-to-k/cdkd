/**
 * go-to-k/cdkd#5380: `cdkd drift` shows the properties a failed deploy left
 * unsettled (`ResourceState.unsettledProperties`) in both renderings, and a
 * successful `--accept` / `--revert` of the resource clears them, since the
 * record then describes what AWS holds.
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
const mockLoadJournal = vi.fn(async (): Promise<unknown> => null);
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    loadRollbackJournal: mockLoadJournal,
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
  update: (context?: UpdateContext) => Promise<unknown> = async () => ({ physicalId: 'drifted', attributes: {} }),
  inTransition?: (
    names: ReadonlySet<string>,
    recordedProperties?: Record<string, unknown>
  ) => Promise<ReadonlySet<string>>,
  revertLands = true,
  overrides: Record<string, unknown> = {}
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
    physicalId === 'drifted' && !(reverted && revertLands)
      ? { DeliveryStreamName: 'drifted', DeliveryStreamType: 'KinesisStreamAsSource' }
      : { DeliveryStreamName: physicalId, DeliveryStreamType: 'DirectPut' };
  mockGetProvider.mockImplementation(() => ({
    readCurrentState: read,
    readUnsettled: async (physicalId: string, ...rest: unknown[]) => {
      const items = rest[5] as ReadonlyMap<string, ReadonlySet<string>> | undefined;
      attempted.push(Object.fromEntries([...(items ?? [])].map(([k, v]) => [k, [...v]])));
      return read(physicalId);
    },
    update: vi.fn(async (...sent: unknown[]) => {
      updates++;
      const result = await update(sent[5] as UpdateContext | undefined);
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
    ...overrides,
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

describe('cdkd drift and unsettled properties (go-to-k/cdkd#5380)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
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

  it('the human report lists each unsettled resource with its property names', async () => {
    const { stdout } = await runDrift(stateWith({ settled: { unsettledProperties: [ENC] } }), []);
    expect(stdout).toContain(
      'a failed deploy, or an update AWS did not apply, left properties unsettled on 1 resource'
    );
    expect(stdout).toMatch(new RegExp(`! Settled \\(${TYPE.replace(/[.:]/g, '\\$&')}\\): ${ENC}`));
  });

  it('an unsettled key AWS does not hold as recorded is drift, though the baseline matches (go-to-k/cdkd#8610)', async () => {
    const recorded = { DeliveryStreamName: 'settled', DeliveryStreamType: 'KinesisStreamAsSource' };
    const unsettled = { properties: recorded, unsettledProperties: ['DeliveryStreamType'] };
    const { stdout } = await runDrift(stateWith({ settled: unsettled }), ['--json']);
    const payload = JSON.parse(stdout) as Array<{ drifted: Array<{ logicalId: string; changes: Array<{ path: string }> }> }>;
    expect(payload[0]!.drifted).toEqual([
      expect.objectContaining({ logicalId: 'Drifted' }),
      expect.objectContaining({
        logicalId: 'Settled',
        changes: [expect.objectContaining({ path: 'DeliveryStreamType' })],
      }),
    ]);
    expect(exitSpy).toHaveBeenCalledWith(1);
    // The same record without the mark: the baseline (AWS's read) matches.
    const plain = await runDrift(stateWith({ settled: { properties: recorded } }), ['--json']);
    const plainPayload = JSON.parse(plain.stdout) as Array<{ drifted: Array<{ logicalId: string }> }>;
    expect(plainPayload[0]!.drifted.map((d) => d.logicalId)).toEqual(['Drifted']);
  });

  it('--revert refuses an unapplied-write key, sends nothing for it, keeps the mark, exits non-zero (go-to-k/cdkd#8610)', async () => {
    logLines.length = 0;
    const recorded = { DeliveryStreamName: 'settled', DeliveryStreamType: 'KinesisStreamAsSource' };
    const { saved, updates, stdout } = await runDrift(
      stateWith({ settled: { properties: recorded, unsettledProperties: ['DeliveryStreamType'] } }),
      ['--revert', '--yes']
    );
    // Only Drifted's revert reached update(); Settled sent nothing.
    expect(updates).toBe(1);
    const refusal = 'TestStack/Settled (AWS::KinesisFirehose::DeliveryStream): refused to revert DeliveryStreamType';
    expect(logLines.some((l) => l.startsWith('error ') && l.includes(refusal))).toBe(true);
    expect(logLines.join('\n')).toContain("'cdkd drift --accept' records what AWS holds");
    // The plan names it before the confirmation too.
    expect(stdout).toContain(refusal);
    // Either nothing was written for Settled, or the write kept the mark exactly.
    if (saved !== undefined) {
      expect(saved.resources['Settled']?.unsettledProperties).toEqual(['DeliveryStreamType']);
    }
    expect(logLines.some((l) => l.includes('unapplied-write refused'))).toBe(true);
    expect(exitSpy.mock.calls.some((call: unknown[]) => call[0] !== 0)).toBe(true);
  });

  it('--revert reverts the resource\'s other keys and still keeps the refused key\'s mark (go-to-k/cdkd#8610)', async () => {
    logLines.length = 0;
    // Drifted: DeliveryStreamType drifted in the observed comparison; its name
    // was recorded renamed, which AWS never took (marked).
    const { saved, updates } = await runDrift(
      stateWith({
        drifted: {
          properties: { DeliveryStreamName: 'renamed', DeliveryStreamType: 'DirectPut' },
          observedProperties: { DeliveryStreamName: 'drifted', DeliveryStreamType: 'DirectPut' },
          // ENC: a failed deploy's mark the revert settles, so the record is rewritten.
          unsettledProperties: ['DeliveryStreamName', ENC],
        },
      }),
      ['--revert', '--yes'],
      undefined,
      // The refused key reads as still changing: it must not refuse the whole revert.
      async (names) => new Set([...names].filter((n) => n === 'DeliveryStreamName'))
    );
    expect(updates).toBe(1);
    expect(logLines.join('\n')).toContain('refused to revert DeliveryStreamName');
    expect(logLines.join('\n')).toContain('cdkd still tries to revert its other drifted properties.');
    expect(saved).toBeDefined();
    expect(saved?.resources['Drifted']?.unsettledProperties).toEqual([
      'DeliveryStreamName',
    ]);
  });

  it('the human report has no unsettled block when no record carries one', async () => {
    const { stdout } = await runDrift(stateWith({}), []);
    expect(stdout).not.toContain('unsettled');
  });

  it('--json carries an unsettled array, omitted when empty', async () => {
    const withField = await runDrift(stateWith({ settled: { unsettledProperties: [ENC] } }), ['--json']);
    const payload = JSON.parse(withField.stdout) as Array<Record<string, unknown>>;
    expect(payload[0]?.['unsettled']).toEqual([{ logicalId: 'Settled', type: TYPE, properties: [ENC] }]);
    const without = await runDrift(stateWith({}), ['--json']);
    expect((JSON.parse(without.stdout) as Array<Record<string, unknown>>)[0]).not.toHaveProperty('unsettled');
  });

  it('--accept clears the accepted resource and leaves an unaccepted one', async () => {
    const { saved } = await runDrift(
      stateWith({ drifted: { unsettledProperties: [ENC] }, settled: { unsettledProperties: ['Tags'] } }),
      ['--accept', '--yes']
    );
    expect(saved).toBeDefined();
    expect(saved?.resources['Drifted']).not.toHaveProperty('unsettledProperties');
    expect(saved?.resources['Drifted']?.observedProperties?.['DeliveryStreamType']).toBe(
      'KinesisStreamAsSource'
    );
    expect(saved?.resources['Settled']?.unsettledProperties).toEqual(['Tags']);
  });

  it('a successful --revert clears the reverted resource', async () => {
    const { saved } = await runDrift(stateWith({ drifted: { unsettledProperties: [ENC] } }), [
      '--revert',
      '--yes',
    ]);
    expect(saved).toBeDefined();
    expect(saved?.resources['Drifted']).not.toHaveProperty('unsettledProperties');
  });

  it.each([
    ['ResourceArns', ['ResourceArns']],
    ['Name', undefined],
  ])("--revert of a RAM share keeps the mark only on a list AWS never reads back: %s", async (key, kept) => {
    const share = { resourceType: 'AWS::RAM::ResourceShare', unsettledProperties: [key, 'DeliveryStreamType'] };
    const { saved, updates } = await runDrift(stateWith({ drifted: share }), ['--revert', '--yes']);
    expect(updates).toBe(1);
    expect(saved?.resources['Drifted']?.unsettledProperties).toEqual(kept);
  });

  it('--revert clears only the reverted resource; one it did not revert keeps the field', async () => {
    const { saved } = await runDrift(
      stateWith({ drifted: { unsettledProperties: [ENC] }, settled: { unsettledProperties: ['Tags'] } }),
      ['--revert', '--yes']
    );
    expect(saved?.resources['Drifted']).not.toHaveProperty('unsettledProperties');
    expect(saved?.resources['Settled']?.unsettledProperties).toEqual(['Tags']);
  });

  it('a --revert whose state write fails says the settling was not recorded', async () => {
    logLines.length = 0;
    mockSaveState.mockRejectedValueOnce(new Error('AccessDenied on PutObject'));
    await runDrift(
      stateWith({ drifted: { unsettledProperties: [ENC] } }),
      ['--revert', '--yes'],
      async () => ({ physicalId: 'drifted', attributes: {}, leftUnsettled: ['Tags'] })
    );
    const warned = logLines.filter((l) => l.startsWith('warn ') && l.includes('could not record'));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("that a failed deploy's unsettled properties are settled");
    expect(warned[0]).toContain('which properties the revert left for the next deploy');
  });

  it.each([['--accept', ['--accept', '--yes']]])('%s keeps a key the provider reports still in transition, and clears one it does not', async (_l, flags) => {
    const kept = await runDrift(
      stateWith({ drifted: { unsettledProperties: [ENC, 'Tags'] } }),
      flags,
      undefined,
      async (names) => new Set([...names].filter((n) => n === ENC))
    );
    expect(kept.saved?.resources['Drifted']?.unsettledProperties).toEqual([ENC]);
    mockSaveState.mockClear();
    const cleared = await runDrift(
      stateWith({ drifted: { unsettledProperties: [ENC] } }),
      flags,
      undefined,
      async () => new Set()
    );
    expect(cleared.saved?.resources['Drifted']).not.toHaveProperty('unsettledProperties');
  });

  it('the transition hook is handed the record\'s properties (go-to-k/cdkd#5487: a parent id it needs)', async () => {
    let seen: Record<string, unknown> | undefined;
    await runDrift(
      stateWith({ drifted: { unsettledProperties: [ENC] } }),
      ['--accept', '--yes'],
      undefined,
      async (_names, recorded) => {
        seen = recorded;
        return new Set();
      }
    );
    expect(seen?.['DeliveryStreamName']).toBe('drifted');
  });

  it('a transition hook that throws keeps every name', async () => {
    const { saved } = await runDrift(
      stateWith({ drifted: { unsettledProperties: [ENC] } }),
      ['--accept', '--yes'],
      undefined,
      async () => {
        throw new Error('throttled');
      }
    );
    expect(saved?.resources['Drifted']?.unsettledProperties).toEqual([ENC]);
  });

  it('--revert refuses a resource with a name AWS is still changing (go-to-k/cdkd#5487), and writes nothing', async () => {
    const { saved, updates } = await runDrift(
      stateWith({ drifted: { unsettledProperties: [ENC] } }),
      ['--revert', '--yes'],
      undefined,
      async (names) => names
    );
    expect(updates).toBe(0);
    expect(saved).toBeUndefined();
  });

  it('--revert of a resource with no name in transition reverts and clears it', async () => {
    const { saved, updates } = await runDrift(
      stateWith({ drifted: { unsettledProperties: [ENC] } }),
      ['--revert', '--yes'],
      undefined,
      async () => new Set()
    );
    expect(updates).toBe(1);
    expect(saved?.resources['Drifted']).not.toHaveProperty('unsettledProperties');
  });

  it('--revert settles an unsettled name only on proof (go-to-k/cdkd#5487)', async () => {
    const landed = await runDrift(
      stateWith({ drifted: { unsettledProperties: ['DeliveryStreamType'] } }),
      ['--revert', '--yes']
    );
    expect(landed.saved?.resources['Drifted']).not.toHaveProperty('unsettledProperties');
    mockSaveState.mockClear();
    // The call succeeds but AWS still shows the drifted value: kept, nothing to write.
    const unproven = await runDrift(
      stateWith({ drifted: { unsettledProperties: ['DeliveryStreamType'] } }),
      ['--revert', '--yes'],
      undefined,
      undefined,
      false
    );
    expect(unproven.updates).toBe(1);
    expect(unproven.saved).toBeUndefined();
  });

  describe('a member the read hides, which only a failed update sent (go-to-k/cdkd#9327)', () => {
    const unsettled = {
      drifted: {
        properties: { DeliveryStreamName: 'drifted', DeliveryStreamType: 'DirectPut', [ENC]: { K: 1 } },
        observedProperties: { DeliveryStreamName: 'drifted', DeliveryStreamType: 'DirectPut', [ENC]: { K: 1 } },
        unsettledProperties: [ENC],
      },
    };
    const run = async (hides: boolean, held = 'sent', record: object = unsettled) => {
      const previous: unknown[] = [];
      const update = vi.fn(async (...sent: unknown[]) => {
        previous.push((sent[4] as Record<string, unknown>)[ENC]);
        return { physicalId: 'drifted', attributes: {} };
      });
      const result = await runDrift(stateWith(record), ['--revert', '--yes'], undefined, undefined, true, {
        readCurrentState: async (physicalId: string) => ({
          DeliveryStreamName: physicalId,
          DeliveryStreamType: physicalId === 'drifted' && previous.length === 0 ? 'Other' : 'DirectPut',
          ...(physicalId === 'drifted' && { [ENC]: { K: 1 } }),
        }),
        readUnsettled: async (...args: unknown[]) => {
          const declared = (args[4] as Record<string, Record<string, unknown>>)[ENC]!;
          return { [ENC]: { K: 1, ...('Hidden' in declared && previous.length === 0 && { Hidden: held }) } };
        },
        ...(hides && { unsettledReadHides: (path: string) => path === `${ENC}.Hidden` }),
        update,
      });
      return { ...result, previous };
    };
    const journal = {
      segments: [
        {
          operations: [],
          failedOperations: [
            {
              logicalId: 'Drifted',
              changeType: 'UPDATE',
              resourceType: TYPE,
              physicalId: 'drifted',
              previousState: {
                physicalId: 'drifted',
                resourceType: TYPE,
                properties: unsettled.drifted.properties,
              },
              ownUpdateMarked: true,
              attemptedProperties: { DeliveryStreamName: 'drifted', [ENC]: { K: 2, Hidden: 'sent' } },
            },
          ],
        },
      ],
    };

    it('--revert takes it back', async () => {
      mockLoadJournal.mockResolvedValue(journal);
      const { previous, saved } = await run(true);
      expect(previous).toEqual([{ K: 1, Hidden: 'sent' }]);
      expect(saved?.resources['Drifted']?.unsettledProperties).toBeUndefined();
    });

    it('--revert leaves one AWS holds at another value, and says so', async () => {
      mockLoadJournal.mockResolvedValue(journal);
      logLines.length = 0;
      expect((await run(true, 'theirs')).previous).toEqual([{ K: 1 }]);
      expect(logLines.join('\n')).toContain(`${ENC}.Hidden`);
    });

    it('--revert reads no journal for a resource with nothing unsettled', async () => {
      mockLoadJournal.mockClear();
      const { unsettledProperties: _none, ...drifted } = unsettled.drifted;
      expect((await run(true, 'sent', { drifted })).previous).toHaveLength(1);
      expect(mockLoadJournal).not.toHaveBeenCalled();
    });

    it('--revert reads no journal for a provider that hides nothing', async () => {
      mockLoadJournal.mockClear();
      expect((await run(false)).previous).toEqual([{ K: 1 }]);
      expect(mockLoadJournal).not.toHaveBeenCalled();
    });

    it('--revert reverts nothing and keeps the mark when the journal cannot be read', async () => {
      mockLoadJournal.mockRejectedValueOnce(new Error('no journal access'));
      const { previous, saved } = await run(true);
      expect(previous).toEqual([]);
      expect(saved).toBeUndefined();
      expect(logLines.join('\n')).toContain('no journal access');
      expect(logLines.join('\n')).toContain('nothing was sent: the rollback journal could not be read');
    });
  });

  it('a failed --revert writes nothing, so the record keeps the field', async () => {
    const { saved, updates } = await runDrift(
      stateWith({ drifted: { unsettledProperties: [ENC] } }),
      ['--revert', '--yes'],
      async () => {
        throw new Error('AccessDenied');
      }
    );
    expect(updates).toBeGreaterThan(0);
    expect(saved).toBeUndefined();
  });

  it('--revert keeps the names its own update left unsettled', async () => {
    logLines.length = 0;
    const { saved } = await runDrift(stateWith({}), ['--revert', '--yes'], async () => ({
      physicalId: 'drifted',
      attributes: {},
      leftUnsettled: [ENC],
    }));
    expect(saved?.resources['Drifted']?.unsettledProperties).toEqual([ENC]);
    expect(saved?.resources['Settled']?.unsettledProperties).toBeUndefined();
    expect(logLines.join('\n')).toContain('left for the next deploy to send again on 1 resource');
    expect(logLines.join('\n')).not.toContain('properties are settled');
  });

  const OWED = { [`${ENC}.ScalableTargets.us-west-2.Write`]: ['gone-index'] };
  it.each([
    ['--accept', ['--accept', '--yes']],
    ['--revert', ['--revert', '--yes']],
  ])('%s keeps what only the next update can finish', async (_l, flags) => {
    const { saved } = await runDrift(
      stateWith({ drifted: { unsettledProperties: [ENC, 'Tags'], unsettledItems: OWED } }),
      flags,
      undefined,
      async () => new Set()
    );
    expect(saved?.resources['Drifted']?.unsettledProperties).toEqual([ENC]);
    expect(saved?.resources['Drifted']?.unsettledItems).toEqual(OWED);
  });

  it('--revert saves a new item under a name that was unsettled already', async () => {
    const { saved } = await runDrift(
      stateWith({ drifted: { unsettledProperties: [ENC], unsettledItems: OWED } }),
      ['--revert', '--yes'],
      async () => ({
        physicalId: 'drifted',
        attributes: {},
        leftUnsettled: [ENC],
        leftUnsettledItems: { [`${ENC}.ScalableTargets.us-east-1.Write`]: ['gone-index'] },
      })
    );
    expect(Object.keys(saved?.resources['Drifted']?.unsettledItems ?? {})).toHaveLength(2);
  });

  it('--revert that fails keeps what AWS refused before the failure', async () => {
    const { saved } = await runDrift(stateWith({}), ['--revert', '--yes'], async (context) => {
      context?.markAttempted?.('Tags', ['added']);
      for (const [path, items] of Object.entries(OWED)) context?.markAttempted?.(path, items);
      throw new Error('AccessDenied');
    });
    expect(saved?.resources['Drifted']?.unsettledProperties).toEqual([ENC]);
    expect(saved?.resources['Drifted']?.unsettledItems).toEqual(OWED);
  });

  it('--revert keeps what the next update needs to finish such a name', async () => {
    const path = `${ENC}.Targets.us-west-2`;
    const { saved } = await runDrift(stateWith({}), ['--revert', '--yes'], async () => ({
      physicalId: 'drifted',
      attributes: {},
      leftUnsettled: [ENC],
      leftUnsettledItems: { [path]: ['gone-index'] },
    }));
    expect(saved?.resources['Drifted']?.unsettledItems).toEqual({ [path]: ['gone-index'] });
  });

  it('--revert that settles one name and leaves another says both', async () => {
    logLines.length = 0;
    const { saved } = await runDrift(
      stateWith({ drifted: { unsettledProperties: ['DeliveryStreamType'] } }),
      ['--revert', '--yes'],
      async () => ({ physicalId: 'drifted', attributes: {}, leftUnsettled: [ENC] })
    );
    expect(saved?.resources['Drifted']?.unsettledProperties).toEqual([ENC]);
    expect(logLines.join('\n')).toContain('properties are settled on 1 resource');
    expect(logLines.join('\n')).toContain('left for the next deploy to send again on 1 resource');
  });

  it('a successful --revert of a resource with nothing unsettled writes no state', async () => {
    const { saved, updates } = await runDrift(stateWith({}), ['--revert', '--yes']);
    expect(updates).toBe(1);
    expect(saved).toBeUndefined();
  });

  // go-to-k/cdkd#5498: a name drift keeps unsettled keeps its attempted items;
  // a name it settles drops them.
  it('--revert keeps the items of a refused key it keeps marked (go-to-k/cdkd#8921)', async () => {
    const { saved } = await runDrift(
      stateWith({
        drifted: {
          properties: { DeliveryStreamName: 'renamed', DeliveryStreamType: 'DirectPut' },
          observedProperties: { DeliveryStreamName: 'drifted', DeliveryStreamType: 'DirectPut' },
          unsettledProperties: ['DeliveryStreamName', ENC],
          unsettledItems: { 'DeliveryStreamName.heldBefore': ['a'], [ENC]: ['y'] },
        },
      }),
      ['--revert', '--yes'],
      undefined,
      async (names) => new Set([...names].filter((n) => n === 'DeliveryStreamName'))
    );
    expect(saved?.resources['Drifted']?.unsettledProperties).toEqual(['DeliveryStreamName']);
    expect(saved?.resources['Drifted']?.unsettledItems).toEqual({
      'DeliveryStreamName.heldBefore': ['a'],
    });
  });

  it('--revert converges without a Classic ELB held-before mark: it restores the baseline (go-to-k/cdkd#8921)', async () => {
    const { attempted } = await runDrift(
      stateWith({
        drifted: {
          unsettledProperties: ['DeliveryStreamType', 'Policies'],
          unsettledItems: { 'Policies.heldBefore': ['a'], DeliveryStreamType: ['x'] },
        },
      }),
      ['--revert', '--yes']
    );
    // The convergence read before the update and the proof after it.
    expect(attempted.length).toBeGreaterThanOrEqual(2);
    for (const items of attempted) expect(items).toEqual({ DeliveryStreamType: ['x'] });
  });

  it('--revert keeps the held-before evidence of a key its proof leaves unsettled (go-to-k/cdkd#8921)', async () => {
    let calls = 0;
    const { saved } = await runDrift(
      stateWith({
        drifted: {
          unsettledProperties: ['DeliveryStreamType', 'Policies'],
          unsettledItems: { 'Policies.heldBefore': ['a'], DeliveryStreamType: ['x'] },
        },
      }),
      ['--revert', '--yes'],
      undefined,
      // Policies settles for the revert, then reads as still changing in its proof.
      async (names) =>
        ++calls > 1 ? new Set([...names].filter((n) => n === 'Policies')) : new Set<string>()
    );
    expect(saved?.resources['Drifted']?.unsettledItems?.['Policies.heldBefore']).toEqual(['a']);
  });

  it('--revert with two names, one unproven: the kept name keeps its items, the settled one\'s go', async () => {
    const { saved, attempted } = await runDrift(
      stateWith({
        drifted: {
          unsettledProperties: ['DeliveryStreamType', ENC],
          unsettledItems: { DeliveryStreamType: ['x'], [ENC]: ['y'] },
        },
      }),
      ['--revert', '--yes'],
      undefined,
      undefined,
      false
    );
    // Both the convergence read before the update and the proof after it see
    // the record's attempted items.
    expect(attempted.length).toBeGreaterThanOrEqual(2);
    for (const items of attempted) {
      expect(items).toEqual({ DeliveryStreamType: ['x'], [ENC]: ['y'] });
    }
    expect(saved?.resources['Drifted']?.unsettledProperties).toEqual(['DeliveryStreamType']);
    expect(saved?.resources['Drifted']?.unsettledItems).toEqual({ DeliveryStreamType: ['x'] });
  });

  it('--accept with two names, one still in transition: the kept name keeps its items', async () => {
    const { saved } = await runDrift(
      stateWith({
        drifted: {
          unsettledProperties: [ENC, 'Tags'],
          unsettledItems: { [ENC]: ['y'], Tags: ['k'] },
        },
      }),
      ['--accept', '--yes'],
      undefined,
      async () => new Set([ENC])
    );
    expect(saved?.resources['Drifted']?.unsettledProperties).toEqual([ENC]);
    expect(saved?.resources['Drifted']?.unsettledItems).toEqual({ [ENC]: ['y'] });
  });

  it('a --revert that settles every name drops every item', async () => {
    const { saved } = await runDrift(
      stateWith({ drifted: { unsettledProperties: [ENC], unsettledItems: { [ENC]: ['y'] } } }),
      ['--revert', '--yes']
    );
    expect(saved?.resources['Drifted']).not.toHaveProperty('unsettledItems');
  });

  it('--revert still removes a member someone added by hand, and settles over a kept one (go-to-k/cdkd#9794)', async () => {
    const bag = (Mode: string, more: Record<string, unknown> = {}, item: Record<string, unknown> = {}) => ({
      Config: { Mode, List: [{ Id: '1', ...item }], ...more },
    });
    let live = bag('b', { ByHand: 'x' }, { Kept: 'k' });
    const previous: unknown[] = [];
    const { saved } = await runDrift(
      stateWith({
        drifted: {
          properties: bag('a'),
          observedProperties: bag('a'),
          unsettledProperties: ['Config'],
        },
      }),
      ['--revert', '--yes'],
      undefined,
      undefined,
      true,
      {
        readUnsettled: undefined,
        readCurrentState: async (id: string) =>
          id === 'drifted' ? structuredClone(live) : { DeliveryStreamName: id, DeliveryStreamType: 'DirectPut' },
        update: async (...sent: unknown[]) => {
          previous.push(sent[4]);
          live = bag('a', {}, { Kept: 'k' });
          return {
            physicalId: 'drifted',
            wasReplaced: false,
            keptMembers: [{ path: ['Config', 'List', 0, 'Kept'], value: 'k' }],
          };
        },
      }
    );
    expect(previous).toHaveLength(1);
    expect(previous[0]).toMatchObject({ Config: { ByHand: 'x' } });
    expect(saved?.resources['Drifted']).toBeDefined();
    expect(saved?.resources['Drifted']?.unsettledProperties).toBeUndefined();
  });

  it.each([
    ['a failed update set', true, ['Auth']],
    ['no failed update set', false, undefined],
  ])('--revert over a kept value %s (go-to-k/cdkd#9794)', async (_name, isFailed, left) => {
    const type = 'AWS::RDS::DBProxy';
    const auth = (IAMAuth: string, more: Record<string, unknown> = {}) => ({
      Auth: [{ SecretArn: 's', IAMAuth, ...more }],
    });
    const properties = auth('DISABLED');
    let live = auth('REQUIRED', { Description: 'd' });
    mockLoadJournal.mockResolvedValue({
      segments: [
        {
          operations: [],
          failedOperations: [
            {
              logicalId: 'Drifted',
              changeType: 'UPDATE',
              resourceType: type,
              physicalId: 'drifted',
              previousState: { physicalId: 'drifted', resourceType: type, properties },
              ownUpdateMarked: true,
              attemptedProperties: isFailed ? live : auth('REQUIRED'),
            },
          ],
        },
      ],
    });
    const drifted = { resourceType: type, properties, observedProperties: properties, unsettledProperties: ['Auth'] };
    const { saved } = await runDrift(stateWith({ drifted }), ['--revert', '--yes'], undefined, undefined, true, {
      readUnsettled: undefined,
      readCurrentState: async (id: string) =>
        id === 'drifted' ? structuredClone(live) : { DeliveryStreamName: id, DeliveryStreamType: 'DirectPut' },
      update: async () => {
        live = auth('DISABLED', { Description: 'd' });
        return { physicalId: 'drifted', wasReplaced: false, keptMembers: [{ path: ['Auth', 0, 'Description'] }] };
      },
    });
    mockLoadJournal.mockResolvedValue(null);
    // A revert that settles nothing saves nothing: the mark and the journal stay.
    expect(saved === undefined).toBe(isFailed);
    expect((saved ?? stateWith({ drifted })).resources['Drifted']?.unsettledProperties).toEqual(left);
  });

  it('--revert of a kept position reads no journal on the Cloud Control route (go-to-k/cdkd#9794)', async () => {
    mockLoadJournal.mockClear();
    const type = 'AWS::RDS::DBProxy';
    const properties = { Auth: [{ SecretArn: 's', IAMAuth: 'DISABLED' }] };
    const drifted = {
      resourceType: type,
      provisionedBy: 'cc-api' as const,
      properties,
      observedProperties: properties,
      unsettledProperties: ['Auth'],
    };
    const { updates } = await runDrift(stateWith({ drifted }), ['--revert', '--yes'], undefined, undefined, true, {
      readUnsettled: undefined,
      readCurrentState: async (id: string) =>
        id === 'drifted'
          ? { Auth: [{ SecretArn: 's', IAMAuth: 'REQUIRED' }] }
          : { DeliveryStreamName: id, DeliveryStreamType: 'DirectPut' },
    });
    expect(updates).toBe(1);
    expect(mockLoadJournal).not.toHaveBeenCalled();
  });

  it('--revert of a kept position sends nothing when the journal cannot be read (go-to-k/cdkd#9794)', async () => {
    mockLoadJournal.mockRejectedValueOnce(new Error('no journal access'));
    const properties = { Auth: [{ SecretArn: 's', IAMAuth: 'DISABLED' }] };
    const drifted = {
      resourceType: 'AWS::RDS::DBProxy',
      properties,
      observedProperties: properties,
      unsettledProperties: ['Auth'],
    };
    const { updates, saved } = await runDrift(stateWith({ drifted }), ['--revert', '--yes'], undefined, undefined, true, {
      readUnsettled: undefined,
      readCurrentState: async (id: string) =>
        id === 'drifted'
          ? { Auth: [{ SecretArn: 's', IAMAuth: 'REQUIRED' }] }
          : { DeliveryStreamName: id, DeliveryStreamType: 'DirectPut' },
    });
    expect(updates).toBe(0);
    expect(saved).toBeUndefined();
  });
});
