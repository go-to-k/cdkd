import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#7025 step 6: this file's fake AWS keeps answering the drifted
// read after an update, so the post-revert re-read is stubbed out here; it is
// covered by `tests/unit/cli/drift-revert-verify-7025.test.ts`.
vi.mock('../../../src/cli/commands/drift/revert-verify.js', () => ({
  verifyRevertedStack: vi.fn(async () => ({ notApplied: 0, unverified: 0 })),
}));
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';

/**
 * go-to-k/cdkd#4043 (schema v11): a record's `noEchoLeaves` names the positions
 * a `NoEcho` template parameter served, which state holds only as `***`
 * whatever the value's type. `cdkd drift` reports a mask-only difference at
 * such a position as `notCompared: noEchoParameter` by PATH, never as drift,
 * and never prints either side; the exit code is unaffected.
 */

const warnSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());
const errorSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: infoSpy,
    warn: warnSpy,
    error: errorSpy,
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));


const mockSecretsManagerSend = vi.hoisted(() => vi.fn());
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
  getAwsClients: () => ({
    secretsManager: { send: mockSecretsManagerSend },
    ssm: { send: vi.fn() },
  }),
}));

const mockGetState =
  vi.fn<(stackName: string, region: string) => Promise<{ state: StackState; etag: string } | null>>();
const mockListStacks = vi.fn<() => Promise<Array<{ stackName: string; region?: string }>>>();
const mockSaveState =
  vi.fn<(stackName: string, region: string, state: StackState, options?: unknown) => Promise<string>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: mockListStacks,
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: mockSaveState,
  })),
}));

vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const mockRegistryGetProvider = vi.fn<(resourceType: string) => unknown>();
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: mockRegistryGetProvider,
    getProviderFor: (input: { resourceType: string }) => ({
      provider: mockRegistryGetProvider(input.resourceType),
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

import {
  createDriftCommand,
  maskMarkedNoEchoBaseline,
} from '../../../src/cli/commands/drift.js';

async function runDrift(args: string[]): Promise<{ output: string; error: unknown }> {
  const output: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    output.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stdout.write;
  let error: unknown;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(args, { from: 'user' });
  } catch (e) {
    error = e;
  } finally {
    process.stdout.write = original;
  }
  return { output: output.join(''), error };
}


const SSM_TYPE = 'AWS::SSM::Parameter';
const LIVE_SECRET = 'cdkd-noecho-v11-live-7741';

function param(overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: '/app/token',
    resourceType: SSM_TYPE,
    properties: { Name: '/app/token', Type: 'String', Value: SECRET_MASK },
    observedProperties: { Name: '/app/token', Type: 'String', Value: SECRET_MASK },
    noEchoLeaves: [['Value']],
    ...overrides,
  };
}

function makeState(resources: Record<string, ResourceState>): { state: StackState; etag: string } {
  return {
    state: {
      version: 11,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources,
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

interface DriftJson {
  drifted: Array<{ logicalId: string; changes: Array<{ path: string; awsValue: unknown }> }>;
  clean: Array<{ logicalId: string }>;
  notCompared: Array<{ logicalId: string; cause: string; referencesUnresolved: boolean }>;
}

describe('cdkd drift — a NoEcho parameter position (schema v11, go-to-k/cdkd#4043)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockGetState.mockReset();
    mockListStacks.mockReset().mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockSaveState.mockReset().mockResolvedValue('"etag-2"');
    mockRegistryGetProvider.mockReset();
    mockSecretsManagerSend.mockReset();
    warnSpy.mockReset();
    infoSpy.mockReset();
    errorSpy.mockReset();
    resetAccountInfoCache();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  function readsBack(live: Record<string, unknown>): void {
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => live });
  }

  it.each([
    ['a string', LIVE_SECRET],
    ['a number', 7741],
    ['a boolean', true],
  ])('buckets %s live value at a marked coordinate, exit code unchanged', async (_label, live) => {
    mockGetState.mockResolvedValueOnce(makeState({ Token: param() }));
    readsBack({ Name: '/app/token', Type: 'String', Value: live });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain(LIVE_SECRET);
    const payload = JSON.parse(output) as DriftJson[];
    expect(payload[0]!.drifted).toEqual([]);
    expect(payload[0]!.notCompared).toEqual([
      { logicalId: 'Token', type: SSM_TYPE, cause: 'noEchoParameter', referencesUnresolved: true },
    ]);
    // Exit 0: not drift, and not a clearable incomplete comparison.
    expect(exitSpy).not.toHaveBeenCalledWith(1);
    expect(exitSpy).not.toHaveBeenCalledWith(2);
  });

  // A wholly masked list may hold neutral leaves: `maskWholeValue` keeps a
  // `null` and an empty container as they are.
  it('buckets a wholly masked list holding null and empty leaves when the live value changed shape', async () => {
    const masked = [{ Key: SECRET_MASK, Value: null, N: SECRET_MASK, Extra: [] }];
    mockGetState.mockResolvedValueOnce(
      makeState({
        Token: param({
          properties: { Name: '/app/token', Tags: masked },
          observedProperties: { Name: '/app/token', Tags: masked },
          noEchoLeaves: [['Tags']],
        }),
      })
    );
    readsBack({ Name: '/app/token', Tags: 7741 });

    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as DriftJson[];
    expect(payload[0]!.drifted).toEqual([]);
    expect(payload[0]!.notCompared).toEqual([
      expect.objectContaining({ logicalId: 'Token', cause: 'noEchoParameter' }),
    ]);
  });

  it('still compares a marked element that holds no mask at all', async () => {
    mockGetState.mockResolvedValueOnce(
      makeState({
        Token: param({
          properties: { Name: '/app/token', Tags: [{ K: SECRET_MASK, V: 'plain' }, [null]] },
          observedProperties: {
            Name: '/app/token',
            Tags: [{ K: SECRET_MASK, V: 'plain' }, [null]],
          },
          noEchoLeaves: [['Tags']],
        }),
      })
    );
    readsBack({ Name: '/app/token', Tags: [{ K: 'k', V: 'plain' }, 7741] });

    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as DriftJson[];
    expect(payload[0]!.drifted).toEqual([expect.objectContaining({ logicalId: 'Token' })]);
  });

  it('buckets a list live value at a marked coordinate', async () => {
    mockGetState.mockResolvedValueOnce(
      makeState({
        Token: param({
          properties: { Name: '/app/token', Type: 'StringList', Value: [SECRET_MASK, SECRET_MASK] },
          observedProperties: {
            Name: '/app/token',
            Type: 'StringList',
            Value: [SECRET_MASK, SECRET_MASK],
          },
        }),
      })
    );
    readsBack({ Name: '/app/token', Type: 'StringList', Value: [LIVE_SECRET, 42] });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain(LIVE_SECRET);
    const payload = JSON.parse(output) as DriftJson[];
    expect(payload[0]!.drifted).toEqual([]);
    expect(payload[0]!.notCompared).toEqual([
      expect.objectContaining({ logicalId: 'Token', cause: 'noEchoParameter' }),
    ]);
    expect(exitSpy).not.toHaveBeenCalledWith(1);
  });

  it('accepts a wholly masked list that holds a marked coordinate, whatever its unmarked leaves (review LOW-5)', async () => {
    // The save could not pair the readback list by identity, so it masked the
    // whole list; drift compares by index and must not report the unmarked
    // number beside the marked one as drift forever.
    mockGetState.mockResolvedValueOnce(
      makeState({
        Token: param({
          properties: {
            Name: '/app/token',
            Type: 'String',
            Rules: [
              { From: 80, Secret: 'open' },
              { From: 443, Secret: SECRET_MASK },
            ],
          },
          observedProperties: {
            Name: '/app/token',
            Type: 'String',
            Rules: [
              { From: SECRET_MASK, Secret: SECRET_MASK },
              { From: SECRET_MASK, Secret: SECRET_MASK },
            ],
          },
          noEchoLeaves: [['Rules', 1, 'Secret']],
        }),
      })
    );
    readsBack({
      Name: '/app/token',
      Type: 'String',
      Rules: [
        { From: 443, Secret: LIVE_SECRET },
        { From: 80, Secret: 'open' },
      ],
    });
    const { output } = await runDrift(['TestStack', '--json']);
    expect(output).not.toContain(LIVE_SECRET);
    const payload = JSON.parse(output) as DriftJson[];
    expect(payload[0]!.drifted).toEqual([]);
    expect(payload[0]!.notCompared).toEqual([
      expect.objectContaining({ logicalId: 'Token', cause: 'noEchoParameter' }),
    ]);
    expect(exitSpy).not.toHaveBeenCalledWith(1);
  });

  it('--revert names the NoEcho parameter as THE cause when the refused position is marked (review LOW-6)', async () => {
    const update = vi.fn();
    mockGetState.mockResolvedValueOnce(
      makeState({ Token: param({ properties: { Name: '/app/token', Type: 'String', Value: SECRET_MASK, Description: 'from-template' }, observedProperties: { Name: '/app/token', Type: 'String', Value: SECRET_MASK, Description: 'from-template' } }) })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Name: '/app/token', Type: 'String', Description: 'edited' }),
      update,
    });
    await runDrift(['TestStack', '--revert', '--yes']);
    expect(update).not.toHaveBeenCalled();
    const errored = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toContain('refused to revert Value');
    expect(errored).toContain('a NoEcho template parameter feeds it');
    expect(errored).not.toContain('Four causes');
  });

  it('--revert words the refusal truthfully when a marked and an unmarked masked path are refused together', async () => {
    const update = vi.fn();
    const bag = {
      Name: '/app/token',
      Type: 'String',
      Value: SECRET_MASK,
      AllowedPattern: SECRET_MASK,
      Description: 'from-template',
    };
    mockGetState.mockResolvedValueOnce(
      makeState({ Token: param({ properties: bag, observedProperties: bag }) })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Name: '/app/token', Type: 'String', Description: 'edited' }),
      update,
    });
    await runDrift(['TestStack', '--revert', '--yes']);
    expect(update).not.toHaveBeenCalled();
    const errored = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toContain('Where a NoEcho template parameter feeds a path (Value)');
    expect(errored).toContain('For the other paths, four causes');
    // go-to-k/cdkd#4986: two overlapping secret values mask the leaf whole.
    expect(errored).toContain('two secret values that overlap inside the value');
    expect(errored).not.toContain('Four causes');
  });

  it('--revert keeps a declared NoEcho attribute masked when the update echoes a number (review LOW-7)', async () => {
    const update = vi.fn(async () => ({
      physicalId: '/app/token',
      attributes: { Value: 5432, Arn: 'arn:aws:ssm:us-east-1:1:parameter/app/token' },
    }));
    mockGetState.mockResolvedValue(
      makeState({
        Token: {
          physicalId: '/app/token',
          resourceType: SSM_TYPE,
          properties: { Name: '/app/token', Type: 'String', Description: 'from-template' },
          observedProperties: { Name: '/app/token', Type: 'String', Description: 'from-template' },
          attributes: { Value: SECRET_MASK, Arn: 'arn:aws:ssm:us-east-1:1:parameter/app/token' },
          noEchoAttributeNames: ['Value'],
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Name: '/app/token', Type: 'String', Description: 'edited' }),
      update,
    });
    await runDrift(['TestStack', '--revert', '--yes']);
    expect(update).toHaveBeenCalledTimes(1);
    // The re-recorded attributes equal the record (`***` kept), so nothing is
    // re-saved for them; any save that happens holds the mask, never 5432.
    expect(JSON.stringify(mockSaveState.mock.calls)).not.toContain('5432');
    for (const call of mockSaveState.mock.calls) {
      expect((call[2] as StackState).resources['Token']!.attributes?.['Value']).toBe(SECRET_MASK);
    }
  });

  // go-to-k/cdkd#4043 Phase C: the --accept and --revert baseline writers mask
  // every marked coordinate of what they save. Accepting ANOTHER path re-saves
  // a clone of the baseline, which may still hold the value in the clear at a
  // marked coordinate; the value arm cannot see one of 3 characters or a
  // number.
  it.each([
    ['a 3-character value', 'q7z'],
    ['a number', 7741],
  ])('--accept of another path never re-persists %s a stored baseline still holds at a marked coordinate', async (_label, stored) => {
    // A baseline that still holds the value in the clear at a marked
    // coordinate (written before the mask reached it, or by hand): the
    // accept clones it, and the value arm cannot see a short or numeric value.
    mockGetState.mockResolvedValue(
      makeState({
        Token: param({
          properties: { Name: '/app/token', Value: SECRET_MASK, Description: 'a' },
          observedProperties: { Name: '/app/token', Value: stored, Description: 'a' },
        }),
      })
    );
    readsBack({ Name: '/app/token', Value: stored, Description: 'edited' });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = (mockSaveState.mock.calls[0]![2] as StackState).resources['Token']!;
    expect(saved.observedProperties).toEqual({
      Name: '/app/token',
      Value: SECRET_MASK,
      Description: 'edited',
    });
  });

  it('--accept into a record with NO observed baseline masks the baseline it captures at the marked coordinate', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Token: {
          physicalId: '/app/token',
          resourceType: SSM_TYPE,
          properties: { Name: '/app/token', Value: 'q7z', Description: 'a' },
          noEchoLeaves: [['Value']],
        },
      })
    );
    readsBack({ Name: '/app/token', Value: 'q7z', Description: 'edited' });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = (mockSaveState.mock.calls[0]![2] as StackState).resources['Token']!;
    // go-to-k/cdkd#6125: the baseline is captured from the readback and
    // written to `observedProperties`; `properties` is not rewritten.
    expect(saved.observedProperties).toEqual({ Name: '/app/token', Value: SECRET_MASK, Description: 'edited' });
    expect(saved.properties).toEqual({ Name: '/app/token', Value: 'q7z', Description: 'a' });
  });

  it('--accept of another path masks a marked plain-string list in the captured baseline WHOLE, as a readback capture does', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Token: {
          physicalId: '/app/token',
          resourceType: SSM_TYPE,
          properties: { Name: '/app/token', L: ['a', 'q7z'], Description: 'a' },
          noEchoLeaves: [['L', 1]],
        },
      })
    );
    readsBack({ Name: '/app/token', L: ['a', 'q7z'], Description: 'edited' });

    await runDrift(['TestStack', '--accept', '--yes']);

    const saved = (mockSaveState.mock.calls[0]![2] as StackState).resources['Token']!;
    // go-to-k/cdkd#6125: the baseline is the readback, so the readback arm
    // pairs a list by its identity field; plain strings have none, so the
    // whole list is masked (over-masking, the fail-closed direction). The
    // trade, shared with `cdkd state refresh-observed`: a later edit to the
    // PUBLIC element compares equal modulo the mask, so it is not reported.
    expect(saved.observedProperties!['L']).toEqual([SECRET_MASK, SECRET_MASK]);
    expect(saved.properties['L']).toEqual(['a', 'q7z']);
  });

  // Review B1 (#4763): a v11 list holding `***` at a marked element is never
  // accepted as a whole (its old side carries the mask), so the replaced-list
  // pairing cannot reach it and mask it whole; the record keeps it as it was.
  it('--accept of a v11 list holding the mask at a marked element is refused, and the list is saved as it was', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Token: {
          physicalId: '/app/token',
          resourceType: SSM_TYPE,
          properties: { Name: '/app/token', L: ['a', SECRET_MASK] },
          noEchoLeaves: [['L', 1]],
        },
      })
    );
    readsBack({ Name: '/app/token', L: ['b', 'secret-live-value'] });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("not accepting 'L'"))).toBe(true);
    for (const call of mockSaveState.mock.calls) {
      const saved = (call[2] as StackState).resources['Token']!;
      expect(saved.properties['L']).toEqual(['a', SECRET_MASK]);
      // go-to-k/cdkd#6125: the baseline captured for this record masks the
      // marked list as a readback capture does (whole: no identity field).
      expect(saved.observedProperties!['L']).toEqual([SECRET_MASK, SECRET_MASK]);
    }
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockSaveState.mock.calls)).not.toContain('secret-live-value');
  });

  it('--accept of a list AWS returned reordered masks the marked element by its identity, not its old index', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Token: {
          physicalId: '/app/token',
          resourceType: SSM_TYPE,
          properties: {
            Name: '/app/token',
            Tags: [
              { Key: 's', Value: 'q7z' },
              { Key: 'a', Value: 'x' },
            ],
          },
          noEchoLeaves: [['Tags', 0, 'Value']],
        },
      })
    );
    readsBack({
      Name: '/app/token',
      Tags: [
        { Key: 'a', Value: 'y' },
        { Key: 's', Value: 'q7z' },
      ],
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = (mockSaveState.mock.calls[0]![2] as StackState).resources['Token']!;
    expect(saved.observedProperties!['Tags']).toEqual([
      { Key: 'a', Value: 'y' },
      { Key: 's', Value: SECRET_MASK },
    ]);
    expect(JSON.stringify(saved.observedProperties)).not.toContain('q7z');
  });

  it('--revert never re-records a value the stored baseline or the provider echo holds at a marked coordinate', async () => {
    const update = vi.fn(async () => ({
      physicalId: '/app/token',
      // What the provider applied: the live value kept at the marked leaf,
      // and the reverted Description, normalized.
      effectiveProperties: { Name: '/app/token', Value: 'q7z', Description: 'From-Template' },
    }));
    mockGetState.mockResolvedValue(
      makeState({
        Token: param({
          properties: { Name: '/app/token', Value: SECRET_MASK, Description: 'from-template' },
          // Still holds the value in the clear at the marked leaf.
          observedProperties: { Name: '/app/token', Value: 'q7z', Description: 'from-template' },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Name: '/app/token', Value: 'q7z', Description: 'edited' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(update.mock.calls)).not.toContain(`"${SECRET_MASK}"`);
    expect(mockSaveState).toHaveBeenCalled();
    for (const call of mockSaveState.mock.calls) {
      const saved = (call[2] as StackState).resources['Token']!;
      expect(saved.observedProperties?.['Value']).toBe(SECRET_MASK);
    }
  });

  it('names the position, never a value, in the human report', async () => {
    mockGetState.mockResolvedValueOnce(makeState({ Token: param() }));
    readsBack({ Name: '/app/token', Type: 'String', Value: LIVE_SECRET });

    const { output } = await runDrift(['TestStack']);

    const everything = [output, ...warnSpy.mock.calls.map((c) => String(c[0]))].join('\n');
    expect(everything).not.toContain(LIVE_SECRET);
    expect(output).toContain('NoEcho parameter');
    expect(output).toContain('at Value');
    expect(output).not.toContain('~ Token');
  });

  it('keeps real drift beside the marked position, which alone is bucketed', async () => {
    mockGetState.mockResolvedValueOnce(makeState({ Token: param() }));
    readsBack({ Name: '/app/token', Type: 'SecureString', Value: LIVE_SECRET });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain(LIVE_SECRET);
    const payload = JSON.parse(output) as DriftJson[];
    expect(payload[0]!.drifted[0]!.changes.map((c) => c.path)).toEqual(['Type']);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('an UNMARKED mask, as an older cdkd wrote it, is not compared', async () => {
    mockGetState.mockResolvedValueOnce(makeState({ Token: param({ noEchoLeaves: undefined }) }));
    readsBack({ Name: '/app/token', Type: 'String', Value: LIVE_SECRET });

    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as DriftJson[];
    expect(payload[0]!.drifted).toEqual([]);
    expect(payload[0]!.notCompared).toEqual([
      expect.objectContaining({ logicalId: 'Token', cause: 'derivedSecret' }),
    ]);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  // The record an OLDER binary wrote for a leaf that EMBEDS a NoEcho
  // custom-resource attribute (`Fn::Join` around the `Fn::GetAtt`,
  // go-to-k/cdkd#2453): masked whole by the value arm's containment rule, with
  // NO `noEchoLeaves` coordinate. Until a deploy re-saves it (which positions
  // it, go-to-k/cdkd#7189) it keeps the #2274 disposition above: drifted at
  // `Value` alone, both sides masked, and `--revert` re-sends the live value.
  describe('a leaf EMBEDDING a NoEcho custom-resource value (unmarked)', () => {
    const LIVE_EMBEDDED = `postgres://integ-user:${LIVE_SECRET}@db.example.invalid/app`;
    const embedded = (): ResourceState =>
      param({
        physicalId: '/app/url',
        properties: { Name: '/app/url', Type: 'String', Value: SECRET_MASK },
        observedProperties: { Name: '/app/url', Type: 'String', Value: SECRET_MASK },
        noEchoLeaves: undefined,
      });

    it('is not compared, and prints no value', async () => {
      mockGetState.mockResolvedValueOnce(makeState({ Url: embedded() }));
      readsBack({ Name: '/app/url', Type: 'String', Value: LIVE_EMBEDDED });

      const { output } = await runDrift(['TestStack', '--json']);

      expect(output).not.toContain(LIVE_SECRET);
      const payload = JSON.parse(output) as DriftJson[];
      expect(payload[0]!.drifted).toEqual([]);
      expect(payload[0]!.notCompared).toEqual([
        expect.objectContaining({ logicalId: 'Url', cause: 'derivedSecret' }),
      ]);
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('--revert of another property re-sends the live value, never the mask', async () => {
      const update = vi.fn().mockResolvedValue({ physicalId: '/app/url' });
      mockGetState.mockResolvedValueOnce(makeState({ Url: embedded() }));
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ Name: '/app/url', Type: 'SecureString', Value: LIVE_EMBEDDED }),
        update,
      });

      await runDrift(['TestStack', '--revert', '--yes']);

      expect(update).toHaveBeenCalledTimes(1);
      const sent = update.mock.calls[0]![3] as Record<string, unknown>;
      expect(sent['Type']).toBe('String');
      expect(sent['Value']).toBe(LIVE_EMBEDDED);
      expect(JSON.stringify(sent)).not.toContain(SECRET_MASK);
      // Whatever the revert saves keeps the token out of state.
      const written = mockSaveState.mock.calls.map((c) => JSON.stringify(c[2])).join('');
      expect(written).not.toContain(LIVE_SECRET);
      expect(exitSpy).not.toHaveBeenCalledWith(1);
      expect(exitSpy).not.toHaveBeenCalledWith(2);
    });
  });

  // go-to-k/cdkd#7189: the record THIS binary writes for that leaf names its
  // coordinate, so drift reports it as not compared, as a bare GetAtt's.
  describe('a leaf EMBEDDING a NoEcho custom-resource value (marked)', () => {
    const LIVE_EMBEDDED = `postgres://integ-user:${LIVE_SECRET}@db.example.invalid/app`;
    const embedded = (): ResourceState =>
      param({
        physicalId: '/app/url',
        properties: { Name: '/app/url', Type: 'String', Value: SECRET_MASK, Description: 'd' },
        observedProperties: {
          Name: '/app/url',
          Type: 'String',
          Value: SECRET_MASK,
          Description: 'd',
        },
        noEchoLeaves: [['Value']],
      });

    it('reports Value as not compared (noEchoParameter), exit 0', async () => {
      mockGetState.mockResolvedValueOnce(makeState({ Url: embedded() }));
      readsBack({ Name: '/app/url', Type: 'String', Value: LIVE_EMBEDDED, Description: 'd' });

      const { output } = await runDrift(['TestStack', '--json']);

      expect(output).not.toContain(LIVE_SECRET);
      const payload = JSON.parse(output) as DriftJson[];
      expect(payload[0]!.drifted).toEqual([]);
      expect(payload[0]!.notCompared).toEqual([
        expect.objectContaining({ logicalId: 'Url', cause: 'noEchoParameter' }),
      ]);
      expect(exitSpy).not.toHaveBeenCalledWith(1);
    });

    it('names the cause for a custom-resource attribute too, never a value, in the human report', async () => {
      mockGetState.mockResolvedValueOnce(makeState({ Url: embedded() }));
      readsBack({ Name: '/app/url', Type: 'String', Value: LIVE_EMBEDDED, Description: 'd' });

      const { output } = await runDrift(['TestStack']);

      const everything = [output, ...warnSpy.mock.calls.map((c) => String(c[0]))].join('\n');
      expect(everything).not.toContain(LIVE_SECRET);
      expect(output).toContain("a custom resource's attribute declared NoEcho");
      expect(output).toContain('at Value');
    });

    it('--revert of another drifted key sends the live value at Value, never the mask', async () => {
      const update = vi.fn().mockResolvedValue({ physicalId: '/app/url' });
      mockGetState.mockResolvedValueOnce(makeState({ Url: embedded() }));
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({
          Name: '/app/url',
          Type: 'String',
          Value: LIVE_EMBEDDED,
          Description: 'edited',
        }),
        update,
      });

      await runDrift(['TestStack', '--revert', '--yes']);

      expect(update).toHaveBeenCalledTimes(1);
      const sent = update.mock.calls[0]![3] as Record<string, unknown>;
      expect(sent['Description']).toBe('d');
      expect(sent['Value']).toBe(LIVE_EMBEDDED);
      expect(JSON.stringify(sent)).not.toContain(SECRET_MASK);
      const written = mockSaveState.mock.calls.map((c) => JSON.stringify(c[2])).join('');
      expect(written).not.toContain(LIVE_SECRET);
      expect(exitSpy).not.toHaveBeenCalledWith(2);
    });
  });

  it('does not bucket a marked position when the live side is ABSENT', async () => {
    mockGetState.mockResolvedValueOnce(makeState({ Token: param() }));
    readsBack({ Name: '/app/token', Type: 'String' });

    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as DriftJson[];
    expect(payload[0]!.notCompared).toEqual([]);
    // A property AWS no longer reports is real drift (a removal), reported with
    // the masked baseline only.
    expect(payload[0]!.drifted).toEqual([
      expect.objectContaining({
        logicalId: 'Token',
        changes: [{ path: 'Value', stateValue: '***' }],
      }),
    ]);
  });
});

describe('maskMarkedNoEchoBaseline (go-to-k/cdkd#4043 Phase C, review of #4763)', () => {
  const record = (properties: Record<string, unknown>, noEchoLeaves?: (string | number)[][]): ResourceState => ({
    physicalId: 'p',
    resourceType: SSM_TYPE,
    properties,
    ...(noEchoLeaves !== undefined && { noEchoLeaves }),
  });

  it('n1: an observed baseline is also masked at every *** leaf of properties, named or not (a pre-v11 record)', () => {
    const out = maskMarkedNoEchoBaseline(
      { Value: 'q7z', Other: 'zz9', Description: 'a' },
      record({ Value: SECRET_MASK, Other: SECRET_MASK, Description: 'a' }),
      true
    );
    expect(out).toEqual({ Value: SECRET_MASK, Other: SECRET_MASK, Description: 'a' });
  });

  it('N3: a replaced list is masked WHOLE where nothing pairs', () => {
    const out = maskMarkedNoEchoBaseline(
      { L: ['live-a', 'live-b'] },
      record({ L: ['secretA', 'x'] }, [['L', 0]]),
      false
    );
    expect(out).toEqual({ L: [SECRET_MASK, SECRET_MASK] });
  });

  it('N3: an unreplaced list is masked by index', () => {
    const out = maskMarkedNoEchoBaseline(
      { L: ['secretA', 'x'] },
      record({ L: ['secretA', 'x'] }, [['L', 0]]),
      false
    );
    expect(out).toEqual({ L: [SECRET_MASK, 'x'] });
  });

  it('N1: two marked elements of one list do not read as a replaced list (no public element masked)', () => {
    const out = maskMarkedNoEchoBaseline(
      { L: [SECRET_MASK, 'ab', 'x'] },
      record({ L: ['secretA', 'ab', 'x'] }, [
        ['L', 0],
        ['L', 1],
      ]),
      false
    );
    expect(out).toEqual({ L: [SECRET_MASK, SECRET_MASK, 'x'] });
  });
});
