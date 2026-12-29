import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const log = vi.hoisted(() => ({ lines: [] as string[] }));
const VALUES = vi.hoisted(
  () =>
    ({ long: 'alphaalpha-alphaone', pin: 'q7Z', digits: '907531', digitpiece: 'user-907531', shortpiece: 'someuser-w6V', breaker: 'q","leak":"tail9999', number: '739', flag: 'true', numberpiece: 'user-739', flagpiece: 'user-true' }) as Record<string, string>
);

vi.mock('../../../src/utils/logger.js', () => {
  const write = (...args: unknown[]): void => void log.lines.push(args.map(String).join(' '));
  const fns = {
    setLevel: vi.fn(),
    getLevel: () => 'debug',
    debug: write,
    info: write,
    warn: write,
    error: write,
    child: () => fns,
  };
  return { getLogger: () => fns, reserveStdoutForPayload: vi.fn() };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ s3: {}, iam: { send: vi.fn() }, destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async (command: { input: { SecretId: string } }) => ({
        SecretString: VALUES[command.input.SecretId],
        ARN: `arn:${command.input.SecretId}`,
        VersionId: '00000000-0000-4000-8000-000000000001',
      }),
    },
  }),
}));

const mockGetState =
  vi.fn<
    (
      stackName: string,
      region: string
    ) => Promise<{ state: StackState; etag: string; migrationPending?: boolean } | null>
  >();
const mockListStacks = vi.fn<() => Promise<Array<{ stackName: string; region?: string }>>>();
const mockVerifyBucketExists = vi.fn<() => Promise<void>>();
const mockSaveState =
  vi.fn<
    (
      stackName: string,
      region: string,
      state: StackState,
      options?: { expectedEtag?: string; migrateLegacy?: boolean }
    ) => Promise<string>
  >();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    loadRollbackJournal: async () => null,
    listStacks: mockListStacks,
    verifyBucketExists: mockVerifyBucketExists,
    saveState: mockSaveState,
  })),
}));

const mockAcquireLock = vi.fn<() => Promise<boolean>>();
const mockReleaseLock = vi.fn<() => Promise<void>>();
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: mockAcquireLock,
    releaseLock: mockReleaseLock,
  })),
}));

const mockRegistryGetProvider = vi.fn<(resourceType: string) => unknown>();
const mockRegistryShouldSkip = vi.fn<(resourceType: string) => boolean>(() => false);
const mockRegistryGetProviderFor = vi.fn<(input: { resourceType: string }) => unknown>((input) => ({
    provider: mockRegistryGetProvider(input.resourceType),
    provisionedBy: 'sdk',
  }));
vi.mock('../../../src/provisioning/provider-registry.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ProviderRegistry: vi.fn(() => ({
    getProvider: mockRegistryGetProvider,
    getProviderFor: mockRegistryGetProviderFor,
    shouldSkipResource: mockRegistryShouldSkip,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { neverReadPathsOf } from '../../../src/provisioning/never-read-paths.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { ObservedBaselineRefusals } from '../../../src/cli/commands/import/types.js';
import { captureObservedForImportedResources } from '../../../src/cli/commands/import/observed-capture.js';
import { refreshObservedForStack } from '../../../src/cli/commands/state/refresh-observed-stack.js';
import { getLogger } from '../../../src/utils/logger.js';
import { createDriftCommand } from '../../../src/cli/commands/drift.js';

import { clearRecordedSecretExpressions } from '../../../src/deployment/secret-redaction/mask-only.js';
function captureStdout(): { output: string[]; restore: () => void } {
  const output: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    output.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stdout.write;
  return {
    output,
    restore: () => {
      process.stdout.write = original;
    },
  };
}

async function runDrift(args: string[]): Promise<{ output: string; error: unknown }> {
  const cap = captureStdout();
  let error: unknown;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(args, { from: 'user' });
  } catch (e) {
    error = e;
  } finally {
    cap.restore();
  }
  return { output: cap.output.join(''), error };
}


import {
  CUSTOM_SECRET,
  movedReadbackHarness,
  ROUTES,
  STACK,
  type MovedHarness,
  type Route,
} from '../deployment/_moved-readback-harness.js';

type Bag = Record<string, any>;

/** A service that reads back what it was sent. */
const PLAIN_ROUTE: Route = {
  type: 'AWS::Bedrock::Prompt',
  provisionedBy: 'cc-api',
  render: (sent) => sent,
};
/** One that repeats the value inside a property the template does not declare. */
const REPEATING: Route = {
  ...PLAIN_ROUTE,
  render: (sent) => ({ ...sent, Repeated: { Own: { TOKEN: sent['Declared'], PLAIN: 'as-is' } } }),
};

const ref = (name: string): string => `{{resolve:secretsmanager:${name}}}`;
const piece = (value: unknown): unknown => ({ 'Fn::Select': [1, { 'Fn::Split': ['-', value] }] });
const KINDS: Record<string, { value: unknown; secret: string }> = {
  'NoEcho parameter': { value: { Ref: 'Pw' }, secret: 'noechopw-4242' },
  'short NoEcho parameter': { value: { Ref: 'Pin' }, secret: 'k9X' },
  'digits of a NoEcho parameter': { value: { Ref: 'Pd' }, secret: '80514' },
  'piece of a NoEcho parameter': { value: piece({ Ref: 'Pw' }), secret: '4242' },
  'NoEcho data of a custom resource': {
    value: { 'Fn::GetAtt': ['Made', 'Secret'] },
    secret: CUSTOM_SECRET,
  },
  piece: { value: piece(ref('long')), secret: 'alphaone' },
  base64: {
    value: { 'Fn::Base64': ref('long') },
    secret: Buffer.from('alphaalpha-alphaone').toString('base64'),
  },
  reference: { value: ref('long'), secret: 'alphaalpha-alphaone' },
  'short reference': { value: ref('pin'), secret: 'q7Z' },
};
const EXTRA = {
  Resources: { Made: { Type: 'Custom::Made', Properties: { ServiceToken: 'arn:f' } } },
  Parameters: {
    Pw: { Type: 'String', NoEcho: true, Default: 'noechopw-4242' },
    Pin: { Type: 'String', NoEcho: true, Default: 'k9X' },
    Pd: { Type: 'String', NoEcho: true, Default: '80514' },
  },
};

interface Shape {
  readonly route: Route;
  readonly declare: (value: unknown) => Bag;
  /** The object in AWS that holds the value, and the one an edit may add a member to. */
  readonly block: (live: Bag) => Bag;
  /** Takes the value from its place. */
  readonly take: (live: Bag) => string;
}
const mapped = (declare: (value: unknown) => Bag, block: (live: Bag) => Bag, route = PLAIN_ROUTE): Shape => ({
  route,
  declare,
  block,
  take: (live) => {
    const { TOKEN } = block(live);
    delete block(live)['TOKEN'];
    return TOKEN as string;
  },
});
const SHAPES: Record<string, Shape> = {
  map: mapped(
    (value) => ({ Environment: { Variables: { TOKEN: value, PLAIN: 'as-is' } } }),
    (live) => live['Environment'].Variables
  ),
  'map of texts around the value': mapped(
    (value) => ({ Own: { TOKEN: { 'Fn::Join': ['', ['x-', value, '-y']] }, PLAIN: 'as-is' } }),
    (live) => live['Own']
  ),
  'map in a list': mapped(
    (value) => ({ Own: { Items: [{ TOKEN: value }, { Name: 'b' }], PLAIN: 'as-is' } }),
    (live) => live['Own'].Items[0]
  ),
  list: {
    route: PLAIN_ROUTE,
    declare: (value) => ({ Own: { Items: [value, 'b'], PLAIN: 'as-is' } }),
    block: (live) => live['Own'],
    take: (live) => live['Own'].Items.shift() as string,
  },
  'document declared as an object': mapped(
    (value) => ({ Content: { schemaVersion: '2.2', parameters: { TOKEN: value, PLAIN: 'as-is' } } }),
    (live) => live['Content'].parameters,
    ROUTES.document
  ),
  'property AWS repeats it in': mapped(
    (value) => ({ Declared: value }),
    (live) => live['Repeated'].Own,
    REPEATING
  ),
};

type Edit = (shape: Shape, live: Bag, secret: string) => void;
const MOVES: Record<string, Edit> = {
  renamed: ({ block, take }, live) => {
    block(live)['NEW'] = take(live);
  },
  'renamed with a text around it': ({ block, take }, live) => {
    block(live)['NEW'] = `w ${take(live)} w`;
  },
  'moved into a key name': ({ block, take }, live) => {
    block(live)[`k-${take(live)}`] = 'as-is';
  },
  'moved into an object': ({ block, take }, live) => {
    block(live)['NEW'] = { Deep: [{ Deeper: take(live) }] };
  },
  'moved into a list of texts': ({ block, take }, live) => {
    block(live)['NEW'] = ['as-is', take(live)];
  },
  copied: ({ block, take }, live) => {
    const held = structuredClone(live);
    block(live)['NEW'] = take(held);
  },
  'copied into another property': ({ take }, live) => {
    live['Description'] = `is ${take(structuredClone(live))}`;
  },
  'copied into a key name': ({ block, take }, live) => {
    block(live)[`k-${take(structuredClone(live))}`] = 'as-is';
  },
  'swapped with a public text': ({ block, take }, live) => {
    const own = block(live);
    if (own['TOKEN'] === undefined || own['PLAIN'] === undefined) return;
    [own['TOKEN'], own['PLAIN']] = [own['PLAIN'], own['TOKEN']];
  },
  'moved over a public text': ({ block, take }, live) => {
    block(live)['PLAIN'] = take(live);
  },
};
/** Edits what the service holds, which for a document is a text. */
function edit(h: MovedHarness, change: (live: Bag) => void): void {
  if (h.live.model) return change(h.live.model);
  const live = { Content: JSON.parse(h.live.definition!) as Bag };
  change(live);
  h.live.definition = JSON.stringify(live.Content);
}
/** A public edit, made after a command saved the record, in the property that held the secret. */
function later(live: Bag): void {
  const [key] = Object.keys(live).filter((own) => ['Environment', 'Own', 'Content', 'Repeated'].includes(own));
  const block = live[key!];
  (block.Variables ?? block.parameters ?? block.Own ?? block)['LATER'] = 'put by hand later';
}
/** An edit cdkd cannot tell from another: the secret still stands at its place. */
const isUnseen = (move: string, kind: string): boolean =>
  kind.startsWith('short') && ['copied into another property', 'copied into a key name'].includes(move);
/** The resources beside the one under test. */
const BESIDE_TYPES = new Set(['AWS::SSM::Parameter', 'Custom::Made']);
const MODES = [[], ['--json'], ['--revert', '--yes'], ['--accept', '--yes']];
/** A time may spell the digits of a secret by chance. */
const withoutTimes = (key: string, value: unknown): unknown =>
  key === 'lastModified' || key === 'timestamp' ? undefined : value;
const shows = (value: unknown, secret: string): boolean =>
  (typeof value === 'string' ? value : (JSON.stringify(value, withoutTimes) ?? '')).includes(secret);

describe('a secret that left its key in AWS', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let timer: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    // A revert waits seconds before it reads again.
    const { setTimeout: later } = globalThis;
    timer = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((run: () => void, ms = 0) => later(run, ms >= 1000 && ms <= 60_000 ? 0 : ms)) as never);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    mockRegistryShouldSkip.mockImplementation((type) => type !== undefined && BESIDE_TYPES.has(type));
    mockVerifyBucketExists.mockResolvedValue(undefined);
    mockAcquireLock.mockResolvedValue(true);
    mockReleaseLock.mockResolvedValue(undefined);
    mockSaveState.mockResolvedValue('e');
  });
  afterEach(() => {
    exitSpy.mockRestore();
    timer.mockRestore();
  });

  const drift = async (h: MovedHarness, state: StackState, mode: string[]): Promise<string> => {
    clearRecordedSecretExpressions();
    log.lines.length = 0;
    mockSaveState.mockClear();
    exitSpy.mockClear();
    mockListStacks.mockResolvedValue([{ stackName: STACK, region: 'us-east-1' }]);
    mockGetState.mockResolvedValue({ state: structuredClone(state), etag: 'e' });
    mockRegistryGetProvider.mockReturnValue(h.provider);
    mockRegistryGetProviderFor.mockImplementation((input: { resourceType: string }) => ({
      provider: BESIDE_TYPES.has(input.resourceType) ? {} : h.provider,
      provisionedBy: input.resourceType === ROUTES.document.type ? 'sdk' : 'cc-api',
    }));
    return (await runDrift(['s', ...mode])).output;
  };
  const verdictOf = async (
    h: MovedHarness,
    state: StackState
  ): Promise<{ output: string; exit: number; isDrifted: boolean }> => {
    const output = await drift(h, state, ['--json']);
    const parsed = JSON.parse(output) as Bag;
    const report = (Array.isArray(parsed) ? parsed[0] : parsed) as Bag;
    return {
      output,
      exit: (exitSpy.mock.calls[0]?.[0] as number | undefined) ?? 0,
      isDrifted: (report['drifted'] as Bag[] | undefined)?.some(({ logicalId }) => logicalId === 'R') ?? false,
    };
  };

  /** The record after `cdkd state refresh-observed`, or after an import that keeps or rebuilds it. */
  const SAVERS = ['refresh-observed', 'import, kept', 'import, rebuilt'] as const;
  const savedBy = async (
    saver: (typeof SAVERS)[number],
    h: MovedHarness,
    state: StackState
  ): Promise<StackState> => {
    clearRecordedSecretExpressions();
    log.lines.length = 0;
    const next = structuredClone(state);
    const registry = {
      shouldSkipResource: () => false,
      getProviderFor: ({ resourceType }: { resourceType: string }) => ({
        provider: BESIDE_TYPES.has(resourceType) ? {} : h.provider,
        provisionedBy: 'cc-api',
      }),
    };
    const logger = getLogger();
    if (saver === 'refresh-observed') {
      let saved = next;
      await refreshObservedForStack(
        STACK,
        'us-east-1',
        {
          getState: async () => ({ state: next, etag: 'e' }),
          loadRollbackJournal: async () => null,
          saveState: async (_stack: string, _region: string, own: StackState) => {
            saved = own;
            return 'e';
          },
        } as never,
        {
          acquireLock: async () => true,
          releaseLock: async () => undefined,
          getLockInfo: async () => null,
        } as never,
        registry as never,
        { dryRun: false, logger }
      );
      return saved;
    }
    await captureObservedForImportedResources(
      next,
      registry as never,
      logger,
      new ObservedBaselineRefusals(new Set()),
      new Set(saver === 'import, rebuilt' ? ['R'] : []),
      'reconcile-with-aws',
      structuredClone(state)
    );
    return next;
  };

  const ROWS = Object.entries(SHAPES).flatMap(([shapeName, shape]) =>
    Object.entries(KINDS)
      // A short value AWS repeats is not looked for.
      .filter(([kind]) => shape.route !== REPEATING || !kind.startsWith('short'))
      .map(([kindName, kind]) => [shapeName, kindName, shape, kind] as const)
  );

  it('shows the Region and the stack name, though a NoEcho value is the same text', async () => {
    const h = await movedReadbackHarness(PLAIN_ROUTE);
    const extra = {
      Parameters: {
        Where: { Type: 'String', NoEcho: true, Default: 'us-east-1' },
        Which: { Type: 'String', NoEcho: true, Default: STACK },
      },
    };
    await h.deploy({ Own: { A: { Ref: 'Where' }, B: { Ref: 'Which' } } }, { extra });
    h.live.model!['Description'] = 'us-east-1';
    h.live.model!['Own'].C = STACK;
    const { output } = await verdictOf(h, h.states.get(STACK)!);
    const report = JSON.parse(output) as Bag | Bag[];
    const { drifted } = (Array.isArray(report) ? report[0] : report) as Bag;
    const { changes } = (drifted as Bag[]).find(({ logicalId }) => logicalId === 'R')!;
    expect(
      Object.fromEntries((changes as Bag[]).map(({ path, awsValue }) => [path, awsValue]))
    ).toEqual({ Description: 'us-east-1', 'Own.C': STACK });
  });

  it.each(ROWS)('%s, %s: is neither printed nor saved', async (...row) => {
    const [, kindName, shape, kind] = row;
    const leaks: string[] = [];
    for (const capture of shape.route === REPEATING ? [true] : [true, false]) {
      const h = await movedReadbackHarness(shape.route);
      await h.deploy(shape.declare(kind.value), { capture, extra: EXTRA });
      const state = h.states.get(STACK)!;
      expect(shows(state, kind.secret)).toBe(false);
      const live = structuredClone(h.live);
      for (const [name, move] of Object.entries(MOVES)) {
        if (isUnseen(name, kindName)) continue;
        for (const mode of MODES) {
          h.live = structuredClone(live);
          edit(h, (live) => move(shape, live, kind.secret));
          if (JSON.stringify(h.live) === JSON.stringify(live)) continue;
          const output = await drift(h, state, mode);
          const at = `capture ${capture}: ${name} ${mode[0] ?? 'plain'}`;
          if (shows(output, kind.secret)) leaks.push(`${at}: output`);
          if (capture && mode.length === 0 && /^(renamed|moved)/.test(name)) {
            expect(exitSpy.mock.calls[0]?.[0], at).toBe(1);
          }
          if (log.lines.some((line) => shows(line, kind.secret))) leaks.push(`${at}: log`);
          if (mockSaveState.mock.calls.some((call) => shows(call[2].resources, kind.secret))) {
            leaks.push(`${at}: state`);
          }
        }
      }
    }
    expect(leaks).toEqual([]);
  });

  it.each(ROWS)('%s, %s: no command that reads AWS again saves it', async (...row) => {
    const [, kindName, shape, kind] = row;
    const wrong: string[] = [];
    const moves: Record<string, Edit> = { unchanged: () => undefined, ...MOVES };
    for (const capture of shape.route === REPEATING ? [true] : [true, false]) {
      const h = await movedReadbackHarness(shape.route);
      await h.deploy(shape.declare(kind.value), { capture, extra: EXTRA });
      const state = h.states.get(STACK)!;
      const live = structuredClone(h.live);
      for (const [name, move] of Object.entries(moves)) {
        if (isUnseen(name, kindName)) continue;
        for (const saver of SAVERS) {
          h.live = structuredClone(live);
          edit(h, (own) => move(shape, own, kind.secret));
          const saved = await savedBy(saver, h, state);
          const at = `capture ${capture}: ${name}, ${saver}`;
          if (shows(saved.resources['R'], kind.secret)) wrong.push(`${at}: state`);
          if (log.lines.some((line) => shows(line, kind.secret))) wrong.push(`${at}: log`);
          if (name === 'unchanged') {
            const { exit, isDrifted } = await verdictOf(h, saved);
            if (exit === 1 || isDrifted) wrong.push(`${at}: drift`);
            continue;
          }
          edit(h, (own) => void later(own));
          const { exit, isDrifted, output } = await verdictOf(h, saved);
          if (exit !== 1 || !isDrifted) wrong.push(`${at}: a later edit is silent`);
          if (shows(output, kind.secret)) wrong.push(`${at}: output after a later edit`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it('shows an edit beside a value AWS never returns', async () => {
    const h = await movedReadbackHarness({
      type: 'AWS::AppStream::DirectoryConfig',
      provisionedBy: 'cc-api',
      render: ({ ServiceAccountCredentials, ...sent }) => ({
        ...sent,
        ServiceAccountCredentials: { AccountName: (ServiceAccountCredentials as Bag)['AccountName'] },
      }),
    });
    const credentials = { AccountName: 'as-is', AccountPassword: { Ref: 'Pw' } };
    await h.deploy({ ServiceAccountCredentials: credentials }, { capture: false, extra: EXTRA });
    const state = h.states.get(STACK)!;
    edit(h, (live) => void (live['ServiceAccountCredentials'].AccountName = 'put by hand'));
    expect((await verdictOf(h, state)).output).toContain('put by hand');
    const saved = await savedBy('refresh-observed', h, state);
    expect(saved.resources['R']!.observedProperties).toMatchObject({
      ServiceAccountCredentials: { AccountName: 'put by hand' },
    });
  });

  describe('beside a value AWS never returns', async () => {
    const { ProviderRegistry } = await vi.importActual<
      typeof import('../../../src/provisioning/provider-registry.js')
    >('../../../src/provisioning/provider-registry.js');
    const { loadProviderClasses, registerAllProviders } = await vi.importActual<
      typeof import('../../../src/provisioning/register-providers.js')
    >('../../../src/provisioning/register-providers.js');
    const registry = new ProviderRegistry();
    registerAllProviders(registry, await loadProviderClasses());
    const providerOf = (type: string): Bag =>
      registry.getProviderType(type) === 'sdk'
        ? (registry.getProvider(type) as unknown as Bag)
        : new CloudControlProvider();
    const BESIDE = 'PublicOne';
    const nested = ([segment, ...rest]: string[], held: Bag): any =>
      segment === undefined
        ? held
        : segment === '*'
          ? [nested(rest, held)]
          : { [segment]: nested(rest, held) };
    const declaring = (path: string[]): Bag =>
      nested(path.slice(0, -1), { [path.at(-1)!]: '***', [BESIDE]: 'as-is' }) as Bag;
    /** The members under a property: beside a top-level one there is nothing to hide. */
    const membersOf = (type: string): string[] => {
      const provider = providerOf(type) as never;
      const named = neverReadPathsOf(provider, type, {})
        .filter((path) => path.length > 1 && path.at(-1) !== '*')
        .map((path) => path.join('.'));
      // Some are unread only while the template leaves them out.
      return [...new Set(named)].filter((member) =>
        neverReadPathsOf(provider, type, declaring(member.split('.'))).some(
          (path) => path.join('.') === member
        )
      );
    };
    const types = [...new Set([...registry.getRegisteredTypes(), ...WRITE_ONLY_PATHS_SNAPSHOT.keys()])]
      .filter((type) => membersOf(type).length > 0)
      .sort();

    it('covers the providers and the schemas', () => {
      expect(types).toEqual(
        expect.arrayContaining([
          'AWS::FSx::FileSystem',
          'AWS::ElasticLoadBalancingV2::Listener',
          'AWS::ElasticLoadBalancingV2::ListenerRule',
          'AWS::AppStream::DirectoryConfig',
        ])
      );
    });

    it.each(types)('%s: an edit is shown, and shown again after each command that saves', async (type) => {
      const wrong: string[] = [];
      const own = providerOf(type);
      for (const member of membersOf(type)) {
        const path = member.split('.');
        const parent = path.slice(0, -1);
        const properties = declaring(path);
        const h = {
          live: { model: {} as Bag },
          provider: {
            readCurrentState: async () => structuredClone(h.live.model),
            ...(own['getDriftUnknownPaths'] && {
              getDriftUnknownPaths: (...args: unknown[]) => own['getDriftUnknownPaths'](...args),
            }),
          },
        };
        const holds = (text: string): void => {
          h.live.model = nested(parent, { [BESIDE]: text, FilledByAws: 'default' }) as Bag;
        };
        const state = {
          version: 19,
          stackName: STACK,
          region: 'us-east-1',
          resources: { R: { physicalId: 'id-1', resourceType: type, properties, attributes: {}, dependencies: [] } },
          outputs: {},
          lastModified: 0,
        } as unknown as StackState;
        const shown = async (at: string, from: StackState): Promise<void> => {
          const { output, exit } = await verdictOf(h as never, from);
          // A list that holds a masked member is drift of the whole list, and withheld as one.
          const isShown = path.includes('*') || output.includes('put by hand');
          if (exit !== 1 || !isShown) wrong.push(`${member}: ${at}: exit ${exit}`);
        };
        holds('put by hand');
        await shown('drift', state);
        await drift(h as never, state, ['--accept', '--yes']);
        const accepted = mockSaveState.mock.calls.at(-1)?.[2] ?? state;
        holds('as-is');
        const saves: [string, StackState][] = [['accept', accepted]];
        for (const saver of SAVERS) saves.push([saver, await savedBy(saver, h as never, state)]);
        for (const [saver, saved] of saves) {
          const { observedProperties } = saved.resources['R']!;
          const text = JSON.stringify(observedProperties);
          if (!text?.includes(BESIDE) || !text.includes('FilledByAws')) wrong.push(`${member}: ${saver} saved ${text}`);
          holds(saver === 'accept' ? 'then put by hand' : 'put by hand');
          await shown(saver, saved);
          holds('as-is');
        }
      }
      expect(wrong).toEqual([]);
    });
  });

  it('leaves a definition to the pass that places its secrets', async () => {
    const { value, secret } = KINDS['reference']!;
    const h = await movedReadbackHarness(ROUTES.sfn);
    const body = '{"StartAt":"A","States":{"A":{"Type":"Pass","Result":{"token":"@","plain":"as-is"},"End":true}}}';
    const [before, after] = body.split('@');
    await h.deploy({ DefinitionString: { 'Fn::Join': ['', [before, value, after]] } }, { extra: EXTRA });
    h.live.definition = h.live.definition!.replace('as-is', secret);
    const saved = await savedBy('refresh-observed', h, h.states.get(STACK)!);
    expect(shows(saved, secret)).toBe(false);
    // Recorded there, the loss would read as permanent.
    expect(saved.resources['R']!.observedMaskedLeaves).toBeUndefined();
  });

  it.each(
    ROWS.filter(([shape]) => shape !== 'map in a list').flatMap((row) =>
      row[2].route === REPEATING ? [[true, ...row] as const] : [true, false].map((own) => [own, ...row] as const)
    )
  )('snapshot %s, %s, %s: a new public text beside its empty place', async (capture, ...row) => {
    const [, kindName, shape, kind] = row;
    const h = await movedReadbackHarness(shape.route);
    await h.deploy(shape.declare(kind.value), { capture, extra: EXTRA });
    const state = h.states.get(STACK)!;
    edit(h, (live) => {
      shape.take(live);
      shape.block(live)['FOO'] = 'public-bar';
    });
    // The value of a reference is known, so another text is none.
    const isKnown = kindName.includes('reference');
    const isShown = isKnown;
    const before = await verdictOf(h, state);
    expect(before.exit).toBe(1);
    if (capture) expect(before.output.includes('public-bar')).toBe(isShown);
    await drift(h, state, ['--accept', '--yes']);
    const accepted = (mockSaveState.mock.calls.at(-1)?.[2] ?? state).resources['R']!;
    const top = Object.keys(shape.declare(''))[0]!;
    const { observedProperties } = accepted;
    if (!isShown && observedProperties !== undefined) {
      // Kept as the record had it, the masked member included.
      const { observedProperties: snapshot = {}, properties = {} } = state.resources['R']!;
      const recorded = structuredClone(snapshot[top] ?? properties[top]) as Bag;
      // In a list without names, each item that may be the secret is masked.
      if (shape === SHAPES['list']) recorded['Items'] = ['***', expect.stringMatching(/^(b|\*{3})$/)];
      expect(observedProperties[top]).toEqual(recorded);
    }
  });

  it.each([true, false])('snapshot %s: accepts what it can name beside a value that moved', async (capture) => {
    const h = await movedReadbackHarness(PLAIN_ROUTE);
    const own = { TOKEN: { Ref: 'Pw' }, ONE: 'as-is', TWO: 'other' };
    await h.deploy({ Own: own }, { capture, extra: EXTRA });
    edit(h, (live) => {
      live['Own'] = { NEW: live['Own'].TOKEN, ONE: 'other', TWO: 'other' };
    });
    await drift(h, h.states.get(STACK)!, ['--accept', '--yes']);
    expect(mockSaveState.mock.calls.at(-1)![2].resources['R']!.observedProperties).toMatchObject({
      Own: { TOKEN: '***', ONE: 'other', TWO: 'other' },
    });
  });

  it('starts a snapshot from a property AWS repeats the value in', async () => {
    const h = await movedReadbackHarness(REPEATING);
    await h.deploy({ Declared: { Ref: 'Pw' }, Other: 'as-is' }, { capture: false, extra: EXTRA });
    edit(h, (live) => void (live['Other'] = 'put by hand'));
    await drift(h, h.states.get(STACK)!, ['--accept', '--yes']);
    const saved = mockSaveState.mock.calls.at(-1)![2];
    expect(saved.resources['R']!.observedProperties).toMatchObject({
      Other: 'put by hand',
      Repeated: { Own: { TOKEN: '***', PLAIN: 'as-is' } },
    });
    expect(await verdictOf(h, saved)).toMatchObject({ exit: 0, isDrifted: false });
  });

  it('leaves the start of a snapshot of a definition to the pass that places its secrets', async () => {
    const h = await movedReadbackHarness(ROUTES.sfnCc);
    const [before, after] =
      '{"StartAt":"A","States":{"A":{"Type":"Pass","Result":{"token":"@","plain":"as-is"},"End":true}}}'.split('@');
    const DefinitionString = { 'Fn::Join': ['', [before, { Ref: 'Pw' }, after]] };
    await h.deploy({ DefinitionString, Other: 'as-is' }, { capture: false, extra: EXTRA });
    edit(h, (live) => {
      live['DefinitionString'] = live['DefinitionString'].replace('"token"', '"renamed"');
      live['Other'] = 'put by hand';
    });
    await drift(h, h.states.get(STACK)!, ['--accept', '--yes']);
    const { observedProperties } = mockSaveState.mock.calls.at(-1)![2].resources['R']!;
    expect(observedProperties).toMatchObject({ Other: 'put by hand', DefinitionString: '***' });
    expect(shows(observedProperties, 'noechopw-4242')).toBe(false);
  });

  const COMMON = ['739', 'true'].flatMap((secret) => {
    const name = secret === 'true' ? 'flag' : 'number';
    return Object.entries({
      reference: ref(name),
      'NoEcho parameter': { Ref: 'Common' },
      piece: piece(ref(`${name}piece`)),
    }).flatMap(([kind, value]) =>
      ['map', 'map of texts around the value', 'map in a list', 'list'].flatMap((shape) =>
        [true, false].map((capture) => [secret, kind, shape, capture, value] as const)
      )
    );
  });
  it.each(COMMON)('%s as a %s, %s, snapshot %s: is withheld once it left its place', async (...row) => {
    const [secret, , shapeName, capture, value] = row;
    const shape = SHAPES[shapeName]!;
    const h = await movedReadbackHarness(PLAIN_ROUTE);
    const extra = { Parameters: { Common: { Type: 'String', NoEcho: true, Default: secret } } };
    await h.deploy(shape.declare(value), { capture, extra });
    const state = h.states.get(STACK)!;
    const live = structuredClone(h.live);
    const wrong: string[] = [];
    const moves = Object.keys(MOVES).filter((name) => /^(renamed|moved into)/.test(name));
    expect(moves).toHaveLength(5);
    for (const name of moves) {
      h.live = structuredClone(live);
      edit(h, (own) => MOVES[name]!(shape, own, secret));
      const { output, exit } = await verdictOf(h, state);
      const report = JSON.parse(output) as Bag | Bag[];
      const { drifted = [] } = (Array.isArray(report) ? report[0] : report) as Bag;
      const own = (drifted as Bag[]).find(({ logicalId }) => logicalId === 'R');
      if (exit !== 1 || own === undefined) wrong.push(`${name}: exit ${exit}`);
      if (shows(own?.['changes'], secret)) wrong.push(`${name}: output`);
      await drift(h, state, ['--accept', '--yes']);
      const saves = [mockSaveState.mock.calls.at(-1)?.[2] ?? state];
      for (const saver of SAVERS) saves.push(await savedBy(saver, h, state));
      if (saves.some(({ resources }) => shows(resources['R']!.observedProperties, secret))) {
        wrong.push(`${name}: state`);
      }
    }
    expect(wrong).toEqual([]);
  });

  describe('in a list whose items share the place of the secret', () => {
    const H = (value: unknown): Bag => ({ Headers: [{ HeaderValue: value }], Timeout: 5 });
    const LISTS: Record<string, { items: (secret: unknown) => unknown[]; added: unknown; touch: (item: any, text: string) => unknown }> = {
      named: {
        items: (secret) => [{ Id: 'web', ...H('public') }, { Id: 'api', ...H(secret) }],
        added: { Id: 'new', ...H('put by hand') },
        touch: (item) => ({ ...item, Timeout: 6 }),
      },
      unnamed: {
        items: (secret) => [H('public'), H(secret)],
        added: H('put by hand'),
        touch: (item) => ({ ...item, Timeout: 6 }),
      },
      texts: {
        items: (secret) => ['public', secret],
        added: 'put by hand',
        touch: (_item, text) => text,
      },
    };
    type Change = (items: any[], list: (typeof LISTS)[string]) => unknown[];
    const EDITS: Record<string, Change> = {
      none: (items) => items,
      'the public one edited': ([one, two], { touch }) => [touch(one, 'put by hand'), two],
      'both edited': ([one, two], { touch }) => [touch(one, 'put by hand'), touch(two, two)],
      reordered: ([one, two]) => [two, one],
      'one added first': (items, { added }) => [added, ...items],
      'one added last': (items, { added }) => [...items, added],
      'the public one removed': ([, two]) => [two],
    };
    const AGAIN: typeof LISTS = {
      ...LISTS,
      tags: {
        items: (secret) => [{ Key: 'web', Value: 'public' }, { Key: 'api', Value: secret }],
        added: { Key: 'new', Value: 'put by hand' },
        touch: (item) => ({ ...item, Value: 'put by hand' }),
      },
      filled: {
        items: (secret) => [
          { Type: 'oidc', Config: { Own: 'public' } },
          { Type: 'oidc', Config: { Own: secret } },
        ],
        added: { Type: 'oidc', Config: { Own: 'put by hand' } },
        touch: (item) => ({ ...item, Order: 7 }),
      },
    };
    /** AWS adds public members to each item, the one with the secret included. */
    const FILLING: Route = {
      ...PLAIN_ROUTE,
      render: ({ Own, ...rest }) => ({
        ...rest,
        Own: {
          ...Own,
          Origins: Own.Origins.map(({ Type, Config }: Bag) => ({
            Type,
            Order: 1,
            Config: { ...Config, Scope: 'openid' },
          })),
        },
      }),
    };
    const FIRST: Record<string, Change> = {
      ...EDITS,
      'the public one edited': ([one, two], { touch }) => [touch(one, 'put by hand'), two],
      'both edited': ([one, two], list) => [
        list.touch(one, 'put by hand'),
        list === AGAIN['tags'] ? two : list.touch(two, two),
      ],
      'the secret one renamed': ([one, two]) => [
        one,
        typeof two === 'string' ? two : { ...two, [two.Key ? 'Key' : 'Id']: 'renamed' },
      ],
      'the secret one removed': ([one]) => [one],
      'the secret one duplicated': ([one, two]) => [
        one,
        two,
        typeof two === 'string' ? two : { ...two, ...(two.Key && { Key: 'copy' }), ...(two.Id && { Id: 'copy' }) },
      ],
    };
    interface Hand { text: string; isPublic: boolean }
    /** One edit by hand. `slots` counts the texts put where the secret stood, which nothing can tell from it. */
    type Edits = (items: any[], secret: string, pick: (count: number) => number, text: string) => Hand | undefined;
    const isText = (item: unknown): item is string => typeof item === 'string';
    const HAND: Record<string, Edits> = {
      'edit a value': (items, secret, pick, text) => {
        const at = pick(items.length);
        const held = isText(items[at]) ? items[at] : items[at].Value;
        if (isText(items[at])) items[at] = text;
        else items[at].Value = text;
        const isPublic = !ALL_SECRETS.has(held) && !HAND_SLOTS.has(held);
        if (!isPublic) HAND_SLOTS.add(text);
        return { text, isPublic };
      },
      'edit a number': (items, _secret, pick) => {
        const at = pick(items.length);
        if (!isText(items[at])) items[at].Timeout = 6 + pick(90);
        return undefined;
      },
      'edit another member': (items, _secret, pick, text) => {
        const at = pick(items.length);
        if (isText(items[at])) return undefined;
        items[at].Comment = text;
        return { text, isPublic: true };
      },
      'rename an item': (items, _secret, pick, text) => {
        const at = pick(items.length);
        const name = isText(items[at]) ? undefined : ['Id', 'Key', 'HeaderName'].find((own) => own in items[at]);
        if (name === undefined) return undefined;
        items[at][name] = text;
        return { text, isPublic: true };
      },
      'add an item': (items, _secret, pick, text) => {
        const [one] = items;
        const name = isText(one) ? undefined : ['Id', 'Key', 'HeaderName'].find((own) => own in one);
        const added = isText(one) ? text : { ...(name && { [name]: `n-${text}` }), Value: text, Timeout: 5 };
        items.splice(pick(items.length + 1), 0, added);
        return { text, isPublic: true };
      },
      'copy an item': (items, secret, pick, text) => {
        const at = pick(items.length);
        const copy = structuredClone(items[at]);
        const name = isText(copy) ? undefined : ['Id', 'Key', 'HeaderName'].find((own) => own in copy);
        if (name) copy[name] = text;
        items.splice(pick(items.length + 1), 0, copy);
        return undefined;
      },
      'remove an item': (items, _secret, pick) => {
        if (items.length > 1) items.splice(pick(items.length), 1);
        return undefined;
      },
      reorder: (items, _secret, pick) => {
        items.push(...items.splice(0, pick(items.length)));
        return undefined;
      },
      'swap two values': (items, _secret, pick) => {
        const [a, b] = [pick(items.length), pick(items.length)];
        if (isText(items[a])) [items[a], items[b]] = [items[b], items[a]];
        else [items[a].Value, items[b].Value] = [items[b].Value, items[a].Value];
        return undefined;
      },
      'move the secret and put a new text at its place': (items, secret, pick, text) => {
        const at = items.findIndex((item) => (isText(item) ? item : item.Value) === secret);
        if (at < 0) return undefined;
        const moved = pick(2) === 0 || secret.length < 4 ? secret : `w-${secret}-w`;
        if (isText(items[at])) {
          items[at] = text;
          items.splice(pick(items.length + 1), 0, moved);
        } else {
          items[at].Value = text;
          const other = items[pick(items.length)];
          const to = pick(3);
          if (to === 0) other.Comment = moved;
          else if (to === 1) other[`k-${moved}`] = 5;
          else if (other !== items[at]) other.Value = moved;
        }
        HAND_SLOTS.add(text);
        return undefined;
      },
    };
    const HAND_SLOTS = new Set<string>();
    const ALL_SECRETS = new Set(Object.values(KINDS).map(({ secret }) => secret));
    const kinds = ['NoEcho parameter', 'short NoEcho parameter', 'digits of a NoEcho parameter', 'piece of a NoEcho parameter', 'piece', 'base64', 'reference', 'short reference'];
    /** The list to edit, with a second secret last where `other` is given. */
    const listItems = (name: string, publics: number, at: number, value: unknown, other?: unknown): unknown[] => {
      const values = Array.from({ length: publics + 1 }, (_, i) => (i === at % (publics + 1) ? value : `public${i}`));
      if (other !== undefined) values.push(other);
      const member = name === 'nested' ? 'HeaderName' : name;
      const items = values.map((own, i) =>
        name === 'texts' ? own : { ...(name !== 'unnamed' && { [member]: `item${i}` }), Value: own, Timeout: 5 }
      );
      if (name !== 'nested') return items;
      return [{ Id: 'one', Headers: items }, { Id: 'two', Headers: [{ HeaderName: 'beside', Value: 'open', Timeout: 5 }] }];
    };
    const editedList = (bag: Bag | undefined): any[] => {
      const items: any[] = (bag?.['Own'] as Bag | undefined)?.['Origins'] ?? [];
      return items[0]?.Headers ?? items;
    };
    /** AWS adds a text to each item. */
    const ADDING: Route = {
      ...PLAIN_ROUTE,
      render: ({ Own, ...rest }) => ({
        ...rest,
        Own: { ...Own, Origins: Own.Origins.map((item: unknown) => (isText(item) ? item : { ...(item as Bag), Added: 'by-aws' })) },
      }),
    };
    const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 9228);
    const RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 400);
    const deployed = new Map<string, { h: MovedHarness; state: StackState; live: MovedHarness['live'] }>();
    const deployList = async (list: string, kind: string, publics: number, at: number, snapshot: string, isTwo: boolean, isAdding: boolean) => {
      const id = JSON.stringify([list, kind, publics, at, snapshot, isTwo, isAdding]);
      let own = deployed.get(id);
      if (own === undefined) {
        const h = await movedReadbackHarness(isAdding ? ADDING : PLAIN_ROUTE);
        const { value, secret } = KINDS[kind]!;
        const second = KINDS['short NoEcho parameter']!;
        await h.deploy(
          { Own: { Origins: listItems(list, publics, at, value, isTwo ? second.value : undefined), Comment: 'as-is' } },
          { capture: snapshot !== 'none', extra: EXTRA }
        );
        const state = h.states.get(STACK)!;
        const record = state.resources['R']!;
        if (snapshot === 'in clear') {
          (record.observedProperties!['Own'] as Bag)['Origins'] = structuredClone((h.live.model!['Own'] as Bag)['Origins']);
          expect(shows(record.observedProperties, secret)).toBe(true);
          delete record.observedMaskedLeaves;
        }
        // An earlier version masked the declared index of a list that AWS returned in another order.
        if (snapshot === 'in clear at another index') {
          const clear = structuredClone((h.live.model!['Own'] as Bag)['Origins']);
          const items = clear[0]?.Headers ?? clear;
          items.push(...items.splice(0, 1));
          const declared = editedList(record.properties);
          const { length } = declared;
          for (let i = 0; i < length; i++) {
            const own = isText(declared[i]) ? declared[i] : declared[i].Value;
            if (own !== '***') continue;
            if (isText(items[i])) items[i] = '***';
            else items[i].Value = '***';
          }
          (record.observedProperties!['Own'] as Bag)['Origins'] = clear;
          delete record.observedMaskedLeaves;
        }
        deployed.set(id, (own = { h, state, live: structuredClone(h.live) }));
      }
      own.h.live = structuredClone(own.live);
      return own;
    };
    it.each(['Id', 'Key', 'HeaderName', 'unnamed', 'texts', 'nested'])('%s: an unchanged list is saved, and is no drift after it', async (list) => {
      for (const kind of kinds) for (const snapshot of ['own', 'none', 'in clear']) for (const isAdding of [true, false]) {
        const { h, state } = await deployList(list, kind, 2, 1, snapshot, true, isAdding);
        for (const saver of SAVERS) {
          const saved = await savedBy(saver, h, state);
          const name = [kind, snapshot, isAdding, saver].join(', ');
          expect(log.lines.filter((line) => line.includes('left as recorded')), name).toEqual([]);
          expect((await verdictOf(h, saved)).exit, name).not.toBe(1);
        }
      }
    });

    it('shows and saves no secret after random edits, and leaves no later public one unreported', async () => {
      const pickOf = (seed: number): ((count: number) => number) => {
        let own = (seed % 2147483646) + 1;
        return (count) => (own = (own * 48271) % 2147483647) % count;
      };
      const edits = fc.array(fc.constantFrom(...Object.keys(HAND)), { minLength: 1, maxLength: 3 });
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom('Id', 'Key', 'HeaderName', 'unnamed', 'texts', 'nested'),
          fc.constantFrom(...kinds),
          fc.integer({ min: 0, max: 2 }),
          fc.integer({ min: 0, max: 2 }),
          fc.constantFrom('own', 'none', 'in clear', 'in clear at another index'),
          fc.constantFrom('accept', ...SAVERS),
          edits,
          edits,
          fc.boolean(),
          fc.boolean(),
          fc.nat(),
          async (list, kind, publics, at, snapshot, saver, first, second, isTwo, isAdding, seed) => {
            const { secret } = KINDS[kind]!;
            const { h, state } = await deployList(list, kind, publics, at, snapshot, isTwo, isAdding);
            const secrets = [secret, ...(isTwo ? [KINDS['short NoEcho parameter']!.secret] : [])];
            const leaks = (value: unknown, exempt: string[] = []): boolean =>
              secrets.some((own) => !exempt.includes(own) && shows(value, own));
            // Before the first snapshot, a secret moved to a member without one is saved as on main.
            const moved = new Set<string>();
            // Only that record, and what drift prints from it, may show the secret.
            const movedIn = (from: StackState): string[] =>
              [...moved].filter((own) => shows(from.resources['R']!.observedProperties, own));
            const pick = pickOf(seed);
            HAND_SLOTS.clear();
            let count = 0;
            const byHand = (names: string[]): Hand[] => {
              const items = editedList(h.live.model);
              return names.flatMap((name) => HAND[name]!(items, secrets[pick(secrets.length)]!, pick, `hand${++count}`) ?? []);
            };
            const noteMoves = (from: StackState): void => {
              if (from.resources['R']!.observedProperties !== undefined) return;
              const items = editedList(h.live.model).filter((item) => !isText(item));
              for (const own of secrets) if (items.some((item) => shows(item.Comment, own))) moved.add(own);
            };
            const check = async (from: StackState): Promise<number> => {
              const { output, exit } = await verdictOf(h, from);
              expect(leaks([output, log.lines], movedIn(from))).toBe(false);
              return exit;
            };
            const save = async (from: StackState): Promise<[StackState, boolean]> => {
              noteMoves(from);
              let saved: StackState;
              if (saver === 'accept') {
                await drift(h, from, ['--accept', '--yes']);
                saved = mockSaveState.mock.calls.at(-1)?.[2] ?? from;
              } else saved = await savedBy(saver as (typeof SAVERS)[number], h, from);
              // An accept that changes nothing writes nothing.
              const written = saved === from ? undefined : saved.resources['R'];
              expect(leaks(log.lines, movedIn(from))).toBe(false);
              expect(leaks(written, [...moved])).toBe(false);
              return [saved, log.lines.some((line) => /Own (left as recorded|saved with)|not accepting 'Own/.test(line))];
            };
            byHand(first);
            await check(state);
            const [saved, isReported] = await save(state);
            const said = [...log.lines];
            await check(saved);
            const before = structuredClone(h.live);
            const texts = byHand(second);
            const now = JSON.stringify(h.live);
            const exit = await check(saved);
            const isSilent = exit === 0 && texts.some(({ text, isPublic }) => isPublic && now.includes(`"${text}"`));
            // Only the text at the place of the secret differs, or the snapshot masks each text.
            const own = saved.resources['R']!;
            const stored = JSON.stringify(editedList(own.observedProperties ?? own.properties));
            // Drift masks the secret that a snapshot holds in clear, except the value of a reference that stands alone.
            const masked = kind.endsWith('reference') && !isTwo ? [] : secrets;
            const held: any[] = JSON.parse(masked.reduce((text, one) => text.replaceAll(JSON.stringify(one), '"***"'), stored));
            const valueOf = (item: unknown): unknown => (isText(item) ? item : (item as Bag)['Value']);
            const known = new Set(held.map(valueOf));
            const isReference = (value: unknown): boolean => String(value).includes('{{resolve');
            const reference = held.map(valueOf).find(isReference);
            const besides = new Set(held.flatMap((item) => (isText(item) ? [] : Object.keys(item).filter((own) => own !== 'Value' && item[own] === '***'))));
            const hidden = editedList(h.live.model).map((live) => {
              const item = isText(live) ? live : Object.fromEntries(Object.entries(live).map(([own, value]) => [own, besides.has(own) ? '***' : value]));
              if (known.has(valueOf(item))) return item;
              const own = valueOf(item) === secret && reference !== undefined ? reference : '***';
              return isText(item) ? own : { ...item, Value: own };
            });
            const sortedKeys = (items: unknown[]): string[] =>
              items.map((item) => JSON.stringify(item, isText(item) ? undefined : Object.keys(item as Bag).sort()));
            const masksAt = (from: any, live: any): unknown =>
              valueOf(from) !== '***' ? live : isText(live) ? '***' : { ...live, Value: '***' };
            const sorted = (items: unknown[]): string[] =>
              items.map((item) => JSON.stringify(item, isText(item) ? undefined : Object.keys(item as Bag).sort())).sort();
            const masks = held.filter((item) => valueOf(item) === '***').length;
            const isSame =
              (masks <= secrets.length || masks === held.map(valueOf).filter((value) => !isReference(value)).length) && JSON.stringify(sorted(hidden)) === JSON.stringify(sorted(held));
            // Or only texts at the places of the masks differ, which drift does not compare.
            const current = editedList(h.live.model);
            const isAtPlaces =
              current.length === held.length &&
              JSON.stringify(sortedKeys(current.map((live, i) => masksAt(held[i], live)))) === JSON.stringify(sortedKeys(held));
            if (isSilent && !isReported && !isSame && !isAtPlaces) {
              throw new Error(`silent: ${JSON.stringify([said, state.resources['R'], saved.resources['R']!.observedProperties, before.model, h.live.model])}`);
            }
            const [again] = await save(saved);
            await check(again);
          }
        ),
        { seed: SEED, numRuns: RUNS }
      );
    }, 36_000_000);

    /** A list with a secret, an edit of a text beside it, and an item that AWS adds. */
    interface Beside {
      readonly items: (secret: unknown) => any[];
      readonly edited: (items: any[], text: string) => void;
      readonly added?: any;
    }
    const valueEdited = (items: any[], text: string): void => {
      const own = items.find((item) => ['web', 'STAGE', 'a'].includes(item.Key ?? item.Name ?? item.Id));
      own.Value = text;
    };
    const addedEdited = (items: any[], text: string): void => void (items.at(-1).Value = text);
    const BESIDE: Record<string, Beside> = {
      'tags, the declared one': { items: (own) => [{ Key: 'web', Value: 'public' }, { Key: 'api', Value: own }], edited: valueEdited },
      'tags, one AWS added': {
        items: (own) => [{ Key: 'web', Value: 'public' }, { Key: 'api', Value: own }],
        edited: addedEdited,
        added: { Key: 'auto', Value: 'by-policy' },
      },
      'environment, the declared one': { items: (own) => [{ Name: 'TOKEN', Value: own }, { Name: 'STAGE', Value: 'dev' }], edited: valueEdited },
      'items by Id, the declared one': { items: (own) => [{ Id: 'a', Value: 'public' }, { Id: 'b', Value: own }], edited: valueEdited },
      'texts, the declared one': {
        items: (own) => ['public', own],
        edited: (items, text) => void (items[0] = text),
      },
      'principal of a policy': {
        items: (own) => [{ Sid: 'one', Principal: { AWS: '111122223333' }, Condition: { StringLike: { 'aws:Referer': own } } }],
        edited: ([one], text) => void (one.Principal.AWS = text),
      },
      'domain of an origin': {
        items: (own) => [{ Id: 'o1', DomainName: 'A.example.com', OriginCustomHeaders: [{ HeaderName: 'X-Auth', HeaderValue: own }] }],
        edited: ([one], text) => void (one.DomainName = text),
      },
    };
    const RECORDS = ['snapshot', 'read back in clear', 'none'];
    const besideRows = Object.keys(BESIDE).flatMap((name) =>
      Object.keys(KINDS).flatMap((kind) => RECORDS.map((record) => [name, kind, record] as const))
    );
    it.each(besideRows)('%s, %s, %s: each edit is reported now, after a save and after the next one, and shows no secret', async (name, kind, recorded) => {
      const { items, edited, added } = BESIDE[name]!;
      const { value, secret } = KINDS[kind]!;
      // Nothing tells the item AWS added from the secret one renamed, unless a snapshot masks the secret (a documented limit).
      if (added !== undefined && recorded !== 'snapshot') return;
      // A deploy masks an item AWS added beside a part or an encoding of a secret.
      if (added !== undefined && ['piece', 'base64'].includes(kind)) return;
      const h = await movedReadbackHarness({
        ...PLAIN_ROUTE,
        render: ({ Own, ...rest }) => ({ ...rest, Own: { ...Own, Origins: [...Own.Origins, ...(added ? [structuredClone(added)] : [])] } }),
      });
      await h.deploy({ Own: { Origins: items(value), Comment: 'as-is' } }, { capture: recorded !== 'none', extra: EXTRA });
      const state = h.states.get(STACK)!;
      const record = state.resources['R']!;
      if (recorded === 'read back in clear') {
        (record.observedProperties!['Own'] as Bag)['Origins'] = structuredClone(h.live.model!['Own'].Origins);
        delete record.observedMaskedLeaves;
      }
      const before = structuredClone(h.live);
      const stored = (from: StackState): any[] => (from.resources['R']!.observedProperties?.['Own'] as Bag | undefined)?.['Origins'] ?? [];
      const isMasked = (from: StackState): boolean =>
        /^(texts|items by Id)/.test(name) && stored(from).length > 1 && stored(from).every((own) => (isText(own) ? own : own.Value) === '***');
      const expectReported = async (from: StackState, text: string, what: string): Promise<void> => {
        edit(h, (live) => edited(live['Own'].Origins, text));
        const { output, exit } = await verdictOf(h, from);
        expect(shows([output, log.lines], secret), what).toBe(false);
        // A list that a snapshot masks whole reports no text (a documented limit).
        // The place of a reference that no command resolved gives exit code 2.
        if (!isMasked(from)) expect(kind.includes('reference') ? [1, 2] : [1], what).toContain(exit);
      };
      await expectReported(state, 'edit one', 'now');
      for (const saver of ['accept', ...SAVERS] as const) {
        const save = async (from: StackState): Promise<StackState> => {
          if (saver !== 'accept') return savedBy(saver, h, from);
          await drift(h, from, ['--accept', '--yes']);
          return mockSaveState.mock.calls.at(-1)?.[2] ?? from;
        };
        for (const isFirstEdited of [false, true]) {
          h.live = structuredClone(before);
          if (isFirstEdited) edit(h, (live) => edited(live['Own'].Origins, 'edit one'));
          let own = state;
          for (const text of ['edit two', 'edit three']) {
            const previous = own;
            own = await save(previous);
            // An accept that finds no difference writes nothing.
            expect(shows([log.lines, own !== previous && stored(own)], secret), `${saver}, ${text}`).toBe(false);
            await expectReported(own, text, `${saver}, ${text}`);
          }
        }
      }
    });

    it.each([
      ['the value of the reference as a key', 'reference', (own: string) => own],
      ['the text around a short value', 'short reference', (own: string) => `x-${own}-y`],
    ] as const)('withholds %s of a new map, where a function in a list holds the reference', async (_name, kind, keyOf) => {
      const { value, secret } = KINDS[kind]!;
      const joined = { 'Fn::Join': ['', ['x-', value, '-y']] };
      for (const others of [[], [KINDS['NoEcho parameter']!.value]]) {
        const h = await movedReadbackHarness(PLAIN_ROUTE);
        await h.deploy({ Own: { Origins: ['public', joined, ...others], Comment: 'as-is' } }, { extra: EXTRA });
        const state = h.states.get(STACK)!;
        edit(h, (live) => void (live['Own'].Labels = { [keyOf(secret)]: 'x' }));
        const { output, exit } = await verdictOf(h, state);
        expect([exit, shows(output, secret)]).toEqual([1, false]);
        const accepted = await drift(h, state, ['--accept', '--yes']);
        const written = mockSaveState.mock.calls.at(-1)?.[2]?.resources['R'];
        expect(shows([accepted, log.lines, written], secret)).toBe(false);
      }
    });

    it.each(['reference', 'NoEcho parameter', 'piece', 'base64'])('%s: compares an item AWS added with an old snapshot in clear, and withholds its texts', async (kind) => {
      const added = { Key: 'auto', Value: 'by-policy' };
      const h = await movedReadbackHarness({
        ...PLAIN_ROUTE,
        render: ({ Own, ...rest }) => ({ ...rest, Own: { ...Own, Origins: [...Own.Origins, structuredClone(added)] } }),
      });
      const items = [{ Key: 'web', Value: 'public' }, { Key: 'api', Value: KINDS[kind]!.value }];
      await h.deploy({ Own: { Origins: items, Comment: 'as-is' } }, { extra: EXTRA });
      const state = h.states.get(STACK)!;
      const record = state.resources['R']!;
      (record.observedProperties!['Own'] as Bag)['Origins'] = structuredClone(h.live.model!['Own'].Origins);
      delete record.observedMaskedLeaves;
      expect((await verdictOf(h, state)).exit).not.toBe(1);
      const before = structuredClone(h.live);
      // The item can be the one of the secret under another name, so neither text is shown.
      const edits: Record<string, (items: any[]) => void> = {
        'its value edited': (own) => void (own[2].Value = 'by-hand'),
        'its item removed': (own) => void own.splice(2, 1),
        'another item edited': (own) => void (own[0].Value = 'edited'),
        'moved out of the list': (own) => void own.splice(2, 1),
        'the secret moved out of the list': (own) => void own.splice(1, 1),
      };
      for (const [what, change] of Object.entries(edits)) {
        // Drift knows the value of a reference, so it knows that this text is another one.
        if (kind === 'reference' && what === 'moved out of the list') continue;
        h.live = structuredClone(before);
        edit(h, (live) => {
          change(live['Own'].Origins);
          if (what === 'moved out of the list') live['Own'].Note = 'by-policy';
          if (what === 'the secret moved out of the list') live['Own'].Note = KINDS[kind]!.secret;
        });
        const { output, exit } = await verdictOf(h, state);
        expect([exit, shows(output, KINDS[kind]!.secret), output.includes('by-policy')], what).toEqual([1, false, false]);
      }
    });

    it('shows no text of a list whose secret only a recorded place names', async () => {
      const { value, secret } = KINDS['NoEcho parameter']!;
      const h = await movedReadbackHarness(PLAIN_ROUTE);
      await h.deploy({ Own: { Origins: [{ Key: 'web', Value: 'public' }, { Key: 'api', Value: value }] } }, { extra: EXTRA });
      const state = h.states.get(STACK)!;
      const record = state.resources['R']!;
      record.properties = structuredClone(h.live.model!);
      record.observedProperties = structuredClone(h.live.model!);
      expect(record.noEchoLeaves).toEqual([['Own', 'Origins', 1, 'Value']]);
      edit(h, (live) => void (live['Own'].Origins[0].Value = 'by-hand'));
      const { output, exit } = await verdictOf(h, state);
      expect([exit, shows(output, secret)]).toEqual([1, false]);
    });

    it('keeps the text of an item AWS added in a property left as recorded, where the snapshot masks the secret', async () => {
      const h = await movedReadbackHarness({
        ...PLAIN_ROUTE,
        render: ({ Own, ...rest }) => ({ ...rest, Own: { ...Own, Origins: [...Own.Origins, { Key: 'auto', Value: 'by-policy' }] } }),
      });
      const items = [{ Key: 'web', Value: 'public' }, { Key: 'api', Value: KINDS['NoEcho parameter']!.value }];
      await h.deploy({ Own: { Origins: items } }, { extra: EXTRA });
      const state = h.states.get(STACK)!;
      const { observedProperties } = state.resources['R']!;
      expect(JSON.stringify(observedProperties)).toContain('by-policy');
      edit(h, (live) => void live['Own'].Origins.splice(1, 1));
      for (const saver of SAVERS.filter((own) => own !== 'import, rebuilt')) {
        const saved = await savedBy(saver, h, state);
        expect(log.lines.filter((line) => line.includes('Own left as recorded')), saver).toHaveLength(1);
        expect(saved.resources['R']!.observedProperties, saver).toEqual(observedProperties);
      }
    });

    it('keeps a value of three digits masked at a new member, also at the next save', async () => {
      const extra = { ...EXTRA, Parameters: { ...EXTRA.Parameters, Common: { Type: 'String', NoEcho: true, Default: '739' } } };
      const h = await movedReadbackHarness(PLAIN_ROUTE);
      const items = [{ Id: 'a', Value: 'public' }, { Id: 'b', Value: { Ref: 'Common' } }];
      await h.deploy({ Own: { Origins: items, Comment: 'as-is' } }, { capture: false, extra });
      edit(h, (live) => void Object.assign(live['Own'].Origins[1], { Value: 'rotated-by-hand', Deep: { Text: '739' } }));
      const edited = structuredClone(h.live);
      for (const saver of SAVERS) {
        h.live = structuredClone(edited);
        let own = h.states.get(STACK)!;
        for (const text of ['one', 'two']) {
          own = await savedBy(saver, h, own);
          expect(JSON.stringify(own.resources['R']!.observedProperties), `${saver}, ${text}`).not.toContain('739');
          edit(h, (live) => void (live['Own'].Comment = text));
        }
      }
    });

    it('saves a declared text that AWS spells anew in a list whose items it cannot pair, and reports a later edit', async () => {
      const h = await movedReadbackHarness({
        ...PLAIN_ROUTE,
        render: ({ Own, ...rest }) => ({ ...rest, Own: { ...Own, Origins: Own.Origins.map((own: any) => ({ ...own, DomainName: `${own.DomainName.toLowerCase()}.`, Headers: [{ ...own.Headers[0], HeaderValue: 'b.example.com' }, own.Headers[1]], Path: '/by-aws' })) } }),
      });
      const headers = [{ HeaderName: 'X-Host', HeaderValue: 'B.Example.com' }, { HeaderName: 'X-Auth', HeaderValue: KINDS['NoEcho parameter']!.value }];
      const items = [{ Id: 'o1', DomainName: 'A.Example.com', Headers: headers }];
      await h.deploy({ Own: { Origins: items } }, { capture: false, extra: EXTRA });
      const before = structuredClone(h.live);
      for (const saver of SAVERS) {
        h.live = structuredClone(before);
        const saved = await savedBy(saver, h, h.states.get(STACK)!);
        const [own] = (saved.resources['R']!.observedProperties!['Own'] as Bag)['Origins'] as any[];
        expect([own.DomainName, own.Headers[0].HeaderValue, own.Path], saver).toEqual(['a.example.com.', 'b.example.com', '***']);
        expect((await verdictOf(h, saved)).exit, saver).toBe(0);
        edit(h, (live) => void (live['Own'].Origins[0].DomainName = 'evil.example.com'));
        expect((await verdictOf(h, saved)).exit, `${saver}, edited`).toBe(1);
      }
    });

    it.each(['Id', 'HeaderName', 'unnamed'].flatMap((list) => Object.keys(KINDS).map((kind) => [list, kind] as const)))(
      '%s, %s: a value moved to a new member before the first snapshot stays masked, also at the next save',
      async (list, kind) => {
        const { secret } = KINDS[kind]!;
        const { h, state } = await deployList(list, kind, 1, 1, 'none', false, false);
        const before = structuredClone(h.live);
        // An import without a record keeps a part or an encoding as main does.
        for (const saver of ['accept', 'refresh-observed', 'import, kept'] as const) {
          // These two resolve no reference, so they save its value (a documented limit).
          if (saver !== 'accept' && kind.includes('reference')) continue;
          h.live = structuredClone(before);
          const items = editedList(h.live.model);
          Object.assign(items[1], { Extra: items[1].Value, Value: 'rotated-by-hand' });
          let own = state;
          for (const text of ['one', 'two']) {
            edit(h, (live) => void (live['Own'].Comment = text));
            if (saver === 'accept') {
              await drift(h, own, ['--accept', '--yes']);
              own = mockSaveState.mock.calls.at(-1)?.[2] ?? own;
            } else own = await savedBy(saver, h, own);
            expect(shows([log.lines, own.resources['R']!.observedProperties], secret), `${saver}, ${text}`).toBe(false);
          }
        }
      }
    );

    /** Lists as AWS returns them: members the template lacks stand in each item. */
    const FILLED: Record<string, { items: (secret: unknown) => unknown[]; fill: (item: any) => unknown; publicOf: (items: any[]) => Bag; member: string }> = {
      'containers of a task': {
        items: (secret) => [
          { Name: 'web', Image: 'nginx', Environment: [{ Name: 'MODE', Value: 'as-is' }, { Name: 'TOKEN', Value: secret }] },
          { Name: 'side', Image: 'envoy', User: 'root' },
        ],
        fill: (item) => ({
          User: 'by-aws',
          ...item,
          Environment: item.Environment ?? [],
          Cpu: 0,
          MemoryReservation: 65536,
          Essential: true,
          MountPoints: [],
          VolumesFrom: [],
          LogConfiguration: { LogDriver: 'json-file', Options: {} },
        }),
        publicOf: ([one]) => one,
        member: 'Image',
      },
      'actions of a listener': {
        items: (secret) => [
          { Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: { ClientId: 'app', ClientSecret: secret, Issuer: 'https://i' } },
          { Type: 'forward', Order: 2, TargetGroupArn: 'arn:tg' },
        ],
        fill: (item) =>
          item.AuthenticateOidcConfig
            ? { ...item, AuthenticateOidcConfig: { ...item.AuthenticateOidcConfig, Scope: 'openid', SessionCookieName: 'AWSELBAuthSessionCookie', SessionTimeout: 604800 } }
            : { ...item, ForwardConfig: { TargetGroups: [{ TargetGroupArn: 'arn:tg', Weight: 1 }] } },
        publicOf: ([one]) => one.AuthenticateOidcConfig,
        member: 'Issuer',
      },
      'origins of a distribution': {
        items: (secret) => [
          { Id: 'o1', DomainName: 'a.example.com', OriginCustomHeaders: [{ HeaderName: 'X-Env', HeaderValue: 'prod' }, { HeaderName: 'X-Auth', HeaderValue: secret }] },
        ],
        fill: (item) => ({ ...item, OriginPath: '/by-aws', ConnectionAttempts: 3, ConnectionTimeout: 10, OriginShield: { Enabled: false }, S3OriginConfig: { OriginAccessIdentity: 'by-aws' } }),
        publicOf: ([one]) => one,
        member: 'DomainName',
      },
    };
    const FILLED_KINDS = ['NoEcho parameter', 'digits of a NoEcho parameter', 'piece', 'base64'];
    const deployFilled = async (name: string, kind: string): Promise<MovedHarness> => {
      const { items, fill } = FILLED[name]!;
      const h = await movedReadbackHarness({
        ...PLAIN_ROUTE,
        render: ({ Own, ...rest }) => ({ ...rest, Own: { ...Own, Origins: Own.Origins.map(fill) } }),
      });
      await h.deploy({ Own: { Origins: items(KINDS[kind]!.value), Comment: 'as-is' } }, { capture: false, extra: EXTRA });
      return h;
    };
    const filledRows = Object.keys(FILLED).flatMap((name) => FILLED_KINDS.map((kind) => [name, kind] as const));
    it.each(filledRows)('%s, %s: a first snapshot of what AWS filled is no drift, and shows a later edit', async (name, kind) => {
      const { publicOf, member } = FILLED[name]!;
      const { secret } = KINDS[kind]!;
      const h = await deployFilled(name, kind);
      const before = structuredClone(h.live);
      for (const saver of SAVERS) {
        h.live = structuredClone(before);
        const saved = await savedBy(saver, h, h.states.get(STACK)!);
        expect(log.lines.filter((line) => line.includes('left as recorded')), saver).toEqual([]);
        const { observedProperties } = saved.resources['R']!;
        expect(shows([log.lines, observedProperties], secret), saver).toBe(false);
        // What AWS added is there too where the items have a name to pair them by, so that drift compares it.
        const text = JSON.stringify(observedProperties);
        const isPaired = name === 'containers of a task' || (saver === 'import, rebuilt' && ['piece', 'base64'].includes(kind));
        expect(/by-aws|AWSELBAuthSessionCookie/.test(text), saver).toBe(isPaired);
        expect(log.lines.filter((line) => line.includes('Own saved with')), saver).toHaveLength(isPaired ? 0 : 1);
        expect(publicOf((observedProperties!['Own'] as Bag)['Origins'])[member], saver).toBe(publicOf(h.live.model!['Own'].Origins)[member]);
        expect((await verdictOf(h, saved)).exit, saver).toBe(0);
        edit(h, (live) => void (publicOf(live['Own'].Origins)[member] = 'put by hand'));
        const { output, exit } = await verdictOf(h, saved);
        expect([exit, shows(output, secret)], saver).toEqual([1, false]);
        if (!isPaired) continue;
        h.live = structuredClone(before);
        edit(h, (live) => {
          live['Own'].Origins = JSON.parse(JSON.stringify(live['Own'].Origins).replace(/by-aws|AWSELBAuthSessionCookie/, 'put by hand'));
        });
        const later = await verdictOf(h, saved);
        expect([later.exit, shows(later.output, secret)], `${saver}, a text AWS added`).toEqual([1, false]);
      }
    });

    it.each(filledRows)('%s, %s: an accept that starts a snapshot of what AWS filled saves it', async (name, kind) => {
      const h = await deployFilled(name, kind);
      edit(h, (live) => void (live['Own'].Comment = 'comment by hand'));
      const output = await drift(h, h.states.get(STACK)!, ['--accept', '--yes']);
      expect(log.lines.filter((line) => line.includes('left as recorded'))).toEqual([]);
      const saved = mockSaveState.mock.calls.at(-1)![2];
      expect(shows([output, log.lines, saved.resources['R']], KINDS[kind]!.secret)).toBe(false);
      expect((saved.resources['R']!.observedProperties!['Own'] as Bag)['Comment']).toBe('comment by hand');
      expect((await verdictOf(h, saved)).exit).toBe(0);
    });

    it.each(filledRows)('%s, %s: an edit by hand before the first snapshot shows and saves no secret', async (name, kind) => {
      const { publicOf, member } = FILLED[name]!;
      const { secret } = KINDS[kind]!;
      const h = await deployFilled(name, kind);
      const before = structuredClone(h.live);
      const replaced = (items: any[]): any[] => JSON.parse(JSON.stringify(items).replace(JSON.stringify(secret), JSON.stringify(publicOf(items)[member])));
      const byHand: Record<string, { change: (items: any[]) => void; result: 'kept' | 'masked' | 'clear' }> = {
        'an item added': { change: (items) => void items.push({ ...structuredClone(items.at(-1)), Name: 'added-by-hand', Id: 'added-by-hand' }), result: name === 'origins of a distribution' ? 'masked' : 'clear' },
        'a declared text changed': { change: (items) => void (publicOf(items)[member] = 'put by hand'), result: 'clear' },
        'the secret moved to a new member': { change: (items) => void Object.assign(items[0], replaced(items)[0], { Added: secret }), result: 'kept' },
        'the secret in a key name': { change: (items) => void (publicOf(items)[`k-${secret}`] = 5), result: 'kept' },
        'the item of the secret removed': { change: (items) => void items.splice(0, 1), result: 'kept' },
      };
      for (const [what, { change, result }] of Object.entries(byHand)) {
        h.live = structuredClone(before);
        edit(h, (live) => change(live['Own'].Origins));
        for (const saver of SAVERS) {
          const saved = await savedBy(saver, h, h.states.get(STACK)!);
          const notes = log.lines.filter((line) => /Own (left as recorded|saved with)/.test(line));
          // The note stands exactly where a text other than the secret is masked.
          const masks = JSON.stringify(saved.resources['R']!.observedProperties).match(/"\*\*\*"/g)?.length ?? 0;
          const isMasked = result !== 'kept' && masks > 1;
          expect(result === 'masked' && !isMasked, `${what}, ${saver}`).toBe(false);
          expect(notes, `${what}, ${saver}`).toHaveLength(result === 'kept' || isMasked ? 1 : 0);
          expect(notes.join(), `${what}, ${saver}`).toContain(result === 'kept' ? 'left as recorded' : isMasked ? 'saved with' : '');
          expect(shows([log.lines, saved.resources['R']], secret), `${what}, ${saver}`).toBe(false);
          expect((await verdictOf(h, saved)).exit, `${what}, ${saver}`).toBe(result === 'kept' ? 1 : 0);
        }
      }
    });

    /** Lists in which AWS spells a declared public text anew, or adds an item or a key itself. */
    const RESPELLED: Record<string, { items: (secret: unknown) => any[]; read: (items: any[]) => any[]; later: (items: any[]) => void }> = {
      'principal of a statement': {
        items: (secret) => [{ Sid: 'one', Effect: 'Allow', Principal: { AWS: '111122223333' }, Action: 's3:GetObject', Condition: { StringLike: { 'aws:Referer': secret } } }],
        read: ([one]) => [{ ...one, Principal: { AWS: 'arn:aws:iam::111122223333:root' } }],
        later: ([one]) => void (one.Action = 's3:PutObject'),
      },
      'header of a rule in lower case': {
        items: (secret) => [
          { Name: 'one', Statement: { ByteMatchStatement: { SearchString: secret, FieldToMatch: { SingleHeader: { Name: 'X-Origin' } } } } },
          { Name: 'two', Statement: { GeoMatchStatement: { CountryCodes: ['JP'] } } },
        ],
        read: ([one, two]) => {
          const own = structuredClone(one);
          own.Statement.ByteMatchStatement.FieldToMatch.SingleHeader.Name = 'x-origin';
          return [own, two];
        },
        later: ([, two]) => void (two.Name = 'three'),
      },
      'hosts beside a header value, in one member': {
        items: (secret) => [
          { Field: 'host-header', Values: ['Www.Example.com', 'b.example.com'] },
          { Field: 'http-header', Values: [secret] },
        ],
        read: ([one, two]) => [{ ...one, Values: one.Values.map((own: string) => own.toLowerCase()) }, two],
        later: ([one]) => void (one.Field = 'path-pattern'),
      },
      'records with a trailing dot': {
        items: (secret) => [{ Name: 'www.example.com', ResourceRecords: [secret] }, { Name: 'b.example.com.', ResourceRecords: ['1.2.3.4'] }],
        read: ([one, two]) => [{ ...one, Name: 'www.example.com.' }, two],
        later: ([, two]) => void (two.Name = 'c.example.com.'),
      },
      'an item AWS adds': {
        items: (secret) => [{ Name: 'one', Value: 'as-is' }, { Name: 'token', Value: secret }],
        read: (items) => [{ Name: 'added-by-aws', Value: 'a text' }, ...items],
        later: (items) => void (items.at(-2).Value = 'put by hand'),
      },
      'keys of the options of a log': {
        items: (secret) => [{ Name: 'web', LogConfiguration: { LogDriver: 'splunk', Options: { 'splunk-token': secret, 'splunk-url': 'https://s' } } }],
        read: ([one]) => {
          const own = structuredClone(one);
          Object.assign(own.LogConfiguration.Options, { mode: 'non-blocking', 'max-buffer-size': '10m' });
          return [{ ...own, S3Config: { URI: 's3://b', TTL: 86400 } }];
        },
        later: ([one]) => void (one.LogConfiguration.Options['splunk-url'] = 'https://t'),
      },
      'members in camel case': {
        items: (secret) => [{ clientId: 'app', clientSecret: secret }],
        read: ([one]) => [{ ...one, sessionName: 'by-aws', timeout: 86400 }],
        later: ([one]) => void (one.clientId = 'other'),
      },
    };
    const respelledRows = Object.keys(RESPELLED).flatMap((name) => FILLED_KINDS.map((kind) => [name, kind] as const));
    it.each(respelledRows)('%s, %s: a first snapshot is no drift, though AWS spells the list anew', async (name, kind) => {
      const { items, read, later: edited } = RESPELLED[name]!;
      const { value, secret } = KINDS[kind]!;
      const h = await movedReadbackHarness({
        ...PLAIN_ROUTE,
        render: ({ Own, ...rest }) => ({ ...rest, Own: { ...Own, Origins: read(Own.Origins) } }),
      });
      await h.deploy({ Own: { Origins: items(value), Comment: 'as-is' } }, { capture: false, extra: EXTRA });
      const before = structuredClone(h.live);
      const check = async (what: string, saved: StackState): Promise<void> => {
        expect(log.lines.filter((line) => line.includes('left as recorded')), what).toEqual([]);
        expect(shows([log.lines, saved.resources['R']], secret), what).toBe(false);
        expect((await verdictOf(h, saved)).exit, what).toBe(0);
        // The next re-read finds the snapshot, and still nothing to report.
        const again = await savedBy('refresh-observed', h, saved);
        expect(log.lines.filter((line) => line.includes('left as recorded')), `${what}, again`).toEqual([]);
        expect((await verdictOf(h, again)).exit, `${what}, again`).toBe(0);
        edit(h, (live) => edited(live['Own'].Origins));
        const { output, exit } = await verdictOf(h, saved);
        expect([exit, shows(output, secret)], `${what}, a later edit`).toEqual([1, false]);
      };
      for (const saver of SAVERS) {
        h.live = structuredClone(before);
        await check(saver, await savedBy(saver, h, h.states.get(STACK)!));
      }
      h.live = structuredClone(before);
      edit(h, (live) => void (live['Own'].Comment = 'comment by hand'));
      const output = await drift(h, h.states.get(STACK)!, ['--accept', '--yes']);
      expect(shows(output, secret)).toBe(false);
      await check('accept', mockSaveState.mock.calls.at(-1)![2]);
    });

    const ROTATIONS: Record<string, (items: any[], secret: string) => void> = {
      'the item renamed, a new one under its name': (items, secret) => {
        items[1].HeaderName = 'item1-old';
        items.push({ HeaderName: 'item1', Value: 'rotated-by-hand', Timeout: 5 });
        expect(items[1].Value).toBe(secret);
      },
      'moved to a public item': (items, secret) => {
        items[0].Value = secret;
        items[1].Value = 'rotated-by-hand';
      },
      'moved to a new member': (items, secret) => {
        items[0].Comment = secret;
        items[1].Value = 'rotated-by-hand';
      },
      'moved into a key name': (items, secret) => {
        items[0][`k-${secret}`] = 5;
        items[1].Value = 'rotated-by-hand';
      },
      'its number and a public text edited': (items) => {
        items[1].Timeout = 6;
        items[0].Value = 'put by hand';
      },
    };
    const rotations = Object.keys(ROTATIONS).flatMap((name) =>
      ['HeaderName', 'Id', 'Key', 'unnamed'].flatMap((list) =>
        ['own', 'none', 'in clear'].map((snapshot) => [name, list, snapshot] as const)
      )
    );
    it.each(rotations)('%s, %s, snapshot %s: neither shows nor saves the secret', async (name, list, snapshot) => {
      for (const kind of ['NoEcho parameter', 'piece', 'base64']) {
        const { secret } = KINDS[kind]!;
        const { h, state } = await deployList(list, kind, 1, 1, snapshot, false, false);
        ROTATIONS[name]!(editedList(h.live.model), secret);
        const edited = structuredClone(h.live);
        // The place of the secret holds another text, so the first snapshot saves the list as main does.
        const isSwapped = snapshot === 'none' && name === 'moved to a new member';
        // A list whose snapshot masks every item reports no text there.
        const isMasked = editedList(state.resources['R']!.observedProperties).filter((item) => item.Value === '***').length > 1;
        for (const mode of MODES) {
          h.live = structuredClone(edited);
          const output = await drift(h, state, mode);
          const written = mockSaveState.mock.calls.at(-1)?.[2]?.resources['R'];
          expect(shows([output, log.lines, !isSwapped && written], secret), `${kind} ${mode.join(' ')}`).toBe(false);
        }
        h.live = edited;
        for (const saver of SAVERS) {
          const saved = await savedBy(saver, h, state);
          if (isSwapped) {
            expect(shows(log.lines, secret), `${kind} ${saver}`).toBe(false);
            continue;
          }
          expect(shows([log.lines, saved.resources['R']], secret), `${kind} ${saver}`).toBe(false);
          // A first snapshot masks a new item, and so does one that masks every item already.
          const isFilled =
            (snapshot === 'none' && name === 'the item renamed, a new one under its name') ||
            (isMasked && ['moved to a public item', 'its number and a public text edited'].includes(name));
          expect(log.lines.filter((line) => line.includes(isFilled ? 'Own saved with' : 'Own left as recorded')), `${kind} ${saver}`).toHaveLength(1);
          const { exit } = await verdictOf(h, saved);
          if (isFilled) expect(exit, `${kind} ${saver}`).toBe(0);
          else if (!isMasked) expect(exit, `${kind} ${saver}`).toBe(1);
        }
      }
    });

    const lists = ['HeaderName', 'Id', 'Key', 'unnamed', 'texts', 'nested'];
    it.each(lists.flatMap((list) => kinds.map((kind) => [list, kind] as const)))(
      '%s, %s: no command saves again a value that an old snapshot holds at another index',
      async (list, kind) => {
        const { secret } = KINDS[kind]!;
        const { h, state } = await deployList(list, kind, 1, 1, 'in clear at another index', false, false);
        const before = structuredClone(h.live);
        const hands: Record<string, (items: any[]) => void> = {
          unchanged: () => undefined,
          'another order': (items) => void items.reverse(),
          'an item added': (items) => void items.push(isText(items[0]) ? 'by hand' : { ...items[0], Value: 'by hand' }),
        };
        for (const [what, change] of Object.entries(hands)) {
          h.live = structuredClone(before);
          change(editedList(h.live.model));
          for (const saver of SAVERS) {
            const saved = await savedBy(saver, h, state);
            expect(shows([log.lines, saved.resources['R']], secret), `${what}, ${saver}`).toBe(false);
          }
          edit(h, (live) => void (live['Description'] = 'put by hand'));
          for (const mode of [[], ['--json'], ['--accept', '--yes']]) {
            const output = await drift(h, state, mode);
            const written = mode[0] === '--accept' ? mockSaveState.mock.calls.at(-1)?.[2]?.resources['R'] : undefined;
            expect(shows([output, log.lines, written], secret), `${what}, ${mode.join(' ')}`).toBe(false);
          }
        }
      }
    );

    it('misses an edit of a public item where the snapshot masks every item, and says so when it reads AWS again', async () => {
      const { h, state } = await deployList('unnamed', 'NoEcho parameter', 1, 1, 'own', false, false);
      const masked = structuredClone(state);
      for (const item of editedList(masked.resources['R']!.observedProperties)) item.Value = '***';
      editedList(h.live.model)[0].Value = 'put by hand';
      expect((await verdictOf(h, masked)).exit).not.toBe(1);
      for (const saver of SAVERS) {
        await savedBy(saver, h, masked);
        expect(log.lines.filter((line) => line.includes('Own saved with')), saver).toHaveLength(1);
      }
    });

    const steps = (
      [
        ['unnamed', 'one added last', true],
        ['unnamed', 'the secret one duplicated', true],
        ['unnamed', 'the secret one removed', false],
        ['texts', 'the secret one removed', false],
      ] as const
    ).flatMap(([list, name, capture]) =>
      // Against a snapshot an accept names each change it declines.
      (capture ? SAVERS : (['accept', ...SAVERS] as const)).map((saver) => [list, name, saver, capture] as const)
    );
    it.each(steps)('%s, %s, %s, snapshot %s: names the steps that end the report', async (...row) => {
      const [listName, name, saver, capture] = row;
      const list = AGAIN[listName]!;
      const { value } = KINDS['NoEcho parameter']!;
      const h = await movedReadbackHarness(PLAIN_ROUTE);
      const declared = { Origins: list.items(value), Comment: 'as-is' };
      await h.deploy({ Own: declared }, { capture, extra: EXTRA });
      const before = structuredClone(h.live);
      edit(h, (live) => void (live['Own'].Origins = FIRST[name]!(live['Own'].Origins, list)));
      let saved = h.states.get(STACK)!;
      if (saver === 'accept') {
        saved.resources['R']!.ccRemovalShownKeys = ['Own'];
        await drift(h, saved, ['--accept', '--yes']);
        expect(log.lines.filter((line) => /accepted drift on|' was recorded/.test(line))).toEqual([]);
        saved = mockSaveState.mock.calls.at(-1)![2];
        expect(saved.resources['R']!.ccRemovalShownKeys).toEqual(['Own']);
      } else saved = await savedBy(saver as (typeof SAVERS)[number], h, saved);
      const notes = log.lines.filter((line) => line.includes('Own left as recorded'));
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain('until you undo the change in AWS, or deploy a template that declares it');
      expect((await verdictOf(h, saved)).exit).toBe(1);
      const edited = structuredClone(h.live);

      h.live = before;
      expect((await verdictOf(h, saved)).exit, 'undone in AWS').toBe(0);

      h.live = edited;
      h.states.set(STACK, structuredClone(saved));
      await h.deploy({ Own: { ...declared, Origins: FIRST[name]!(list.items(value), list) } }, { extra: EXTRA });
      expect((await verdictOf(h, h.states.get(STACK)!)).exit, 'declared and deployed').toBe(0);
    });

    it('counts no accepted change of a property it left as recorded', async () => {
      const list = AGAIN['unnamed']!;
      const h = await movedReadbackHarness(PLAIN_ROUTE);
      await h.deploy({ Own: { Origins: list.items(KINDS['NoEcho parameter']!.value), Comment: 'as-is' } }, { capture: false, extra: EXTRA });
      edit(h, (live) => {
        live['Own'].Origins = FIRST['the secret one removed']!(live['Own'].Origins, list);
        live['Own'].Comment = 'public';
      });
      const state = h.states.get(STACK)!;
      state.resources['R']!.ccRemovalShownKeys = ['Own'];
      await drift(h, state, ['--accept', '--yes']);
      expect(log.lines.filter((line) => line.includes('Own left as recorded'))).toHaveLength(1);
      expect(log.lines.filter((line) => line.includes('0 resource(s) accepted'))).toHaveLength(1);
      expect(mockSaveState.mock.calls.at(-1)![2].resources['R'].ccRemovalShownKeys).toEqual(['Own']);
    });

    it('names the property, and keeps its notes, where only a public text took the place of a secret', async () => {
      const h = await movedReadbackHarness(PLAIN_ROUTE);
      const origins = [{ Value: KINDS['NoEcho parameter']!.value }, { Value: 'public' }];
      await h.deploy({ Own: { Origins: origins, Comment: 'as-is' } }, { capture: false, extra: EXTRA });
      // Drift reports no change of the list, as a mask is not compared.
      edit(h, (live) => {
        live['Own'].Origins[0].Value = 'public';
        live['Own'].Comment = 'public';
      });
      const state = h.states.get(STACK)!;
      state.resources['R']!.ccRemovalShownKeys = ['Own'];
      const output = await drift(h, state, ['--accept', '--yes']);
      expect(output).toContain('Own.Comment');
      expect(output).not.toContain('Own.Origins:');
      expect(log.lines.filter((line) => line.includes('Own left as recorded'))).toHaveLength(1);
      const saved = mockSaveState.mock.calls.at(-1)![2].resources['R'];
      expect([(saved!.observedProperties!['Own'] as Bag)['Comment'], saved!.ccRemovalShownKeys]).toEqual(['as-is', ['Own']]);
    });

    it.each(['the public one edited', 'none'])('says nothing after an accept that saved each property: %s', async (name) => {
      const list = AGAIN['unnamed']!;
      const h = await movedReadbackHarness(PLAIN_ROUTE);
      await h.deploy({ Own: { Origins: list.items(KINDS['NoEcho parameter']!.value), Comment: 'as-is' } }, { capture: false, extra: EXTRA });
      edit(h, (live) => {
        live['Own'].Origins = FIRST[name]!(live['Own'].Origins, list);
        live['Own'].Comment = 'comment by hand';
      });
      await drift(h, h.states.get(STACK)!, ['--accept', '--yes']);
      expect(log.lines.filter((line) => line.includes('left as recorded'))).toEqual([]);
      expect(log.lines.filter((line) => line.includes('accepted drift on 1'))).toHaveLength(1);
    });

    it.each(['NoEcho parameter', 'piece'])('%s: reports each edit of a list saved after an edit of a public item', async (kindName) => {
      const { value, secret } = KINDS[kindName]!;
      const h = await movedReadbackHarness(PLAIN_ROUTE);
      await h.deploy({ Own: { Origins: LISTS['named']!.items(value), Comment: 'as-is' } }, { extra: EXTRA });
      edit(h, (live) => void (live['Own'].Origins[0].Timeout = 9));
      let state = await savedBy('refresh-observed', h, h.states.get(STACK)!);
      expect((await verdictOf(h, state)).exit).toBe(0);
      edit(h, (live) => void (live['Own'].Comment = 'put by hand'));
      const { output, exit } = await verdictOf(h, state);
      expect([exit, output.includes('put by hand'), shows(output, secret)]).toEqual([1, true, false]);
      await drift(h, state, ['--accept', '--yes']);
      expect((await verdictOf(h, mockSaveState.mock.calls.at(-1)![2])).exit).toBe(0);
      state = await savedBy('refresh-observed', h, state);
      expect((await verdictOf(h, state)).exit).toBe(0);
    });

    it.each(['NoEcho parameter', 'piece', 'base64'])('%s: an import takes no member AWS added for the secret', async (kindName) => {
      const { value, secret } = KINDS[kindName]!;
      const h = await movedReadbackHarness(FILLING);
      const { items } = AGAIN['filled']!;
      await h.deploy({ Own: { Origins: items(value).slice(1), Comment: 'as-is' } }, { extra: EXTRA });
      let state = h.states.get(STACK)!;
      for (const saver of [...SAVERS, ...SAVERS]) {
        state = await savedBy(saver, h, state);
        expect((await verdictOf(h, state)).exit, saver).toBe(0);
        const { observedProperties } = state.resources['R']!;
        expect(shows(observedProperties, secret), saver).toBe(false);
      }
    });
  });

  it.each(Object.keys(KINDS))('%s: shows no value that an old snapshot holds in clear', async (kindName) => {
    const { value, secret } = KINDS[kindName]!;
    const h = await movedReadbackHarness(PLAIN_ROUTE);
    await h.deploy({ Own: { TOKEN: value, PLAIN: 'as-is' }, Description: 'd' }, { extra: EXTRA });
    const state = h.states.get(STACK)!;
    const { observedProperties } = state.resources['R']!;
    observedProperties!['Own'] = { TOKEN: secret, COPY: secret, PLAIN: 'as-is' };
    observedProperties!['Description'] = secret;
    expect((await verdictOf(h, state)).exit).toBe(1);
    for (const change of [
      (live: Bag) => void (live['Own'].PLAIN = 'put by hand'),
      (live: Bag) => void (live['Own'].TOKEN = 'rotated-by-hand'),
      (live: Bag) => void delete live['Own'].TOKEN,
    ]) {
      edit(h, change);
      for (const mode of MODES.filter((own) => !own.includes('--revert'))) {
        const output = await drift(h, state, mode);
        const written = mockSaveState.mock.calls.at(-1)?.[2]?.resources['R'];
        expect(shows([output, log.lines, written], secret), `${mode.join(' ')} ${JSON.stringify(h.live.model)}`).toBe(false);
      }
    }
  });

  it('compares the value of a reference that an old snapshot holds in clear', async () => {
    const { value, secret } = KINDS['reference']!;
    const h = await movedReadbackHarness(PLAIN_ROUTE);
    await h.deploy({ Own: { TOKEN: value, PLAIN: 'as-is' } }, { extra: EXTRA });
    const state = h.states.get(STACK)!;
    (state.resources['R']!.observedProperties!['Own'] as Bag)['TOKEN'] = secret;
    expect((await verdictOf(h, state)).exit).toBe(0);
    edit(h, (live) => void (live['Own'].TOKEN = 'rotated-by-hand'));
    const { output, exit } = await verdictOf(h, state);
    expect({ exit, leaks: shows(output, secret) }).toEqual({ exit: 1, leaks: false });
  });

  describe('a public text beside a reference that left its place', () => {
    const DOCUMENT = '{"user":"document-user","password":"pass-w0rd-5566"}';
    const VERSIONS = { one: '00000000-0000-4000-8000-000000000001', two: '00000000-0000-4000-8000-000000000002' };
    beforeEach(() => void (VALUES['document'] = DOCUMENT));
    const OWN: Record<string, { value: unknown; secret: string; parts?: string[] }> = {
      reference: { value: ref('long'), secret: 'alphaalpha-alphaone', parts: ['alphaone'] },
      'short reference': { value: ref('pin'), secret: 'q7Z' },
      'reference in a text': { value: { 'Fn::Join': ['', ['x-', ref('long'), '-y']] }, secret: 'alphaalpha-alphaone' },
      'short reference in a text': { value: { 'Fn::Join': ['', ['x-', ref('pin'), '-y']] }, secret: 'q7Z' },
      'a whole document': { value: ref('document'), secret: DOCUMENT, parts: ['pass-w0rd-5566'] },
    };
    const PLACES: Record<string, { declare: (value: unknown) => Bag; block: (own: Bag) => Bag; key: string; add: (own: Bag, text: unknown) => void }> = {
      map: { declare: (TOKEN) => ({ TOKEN, PLAIN: 'as-is' }), block: (own) => own, key: 'TOKEN', add: (own, text) => void (own['NEW'] = text) },
      structure: {
        declare: (Password) => ({ Login: { Password, Host: 'as-is' } }),
        block: (own) => own['Login'],
        key: 'Password',
        add: (own, text) => void (own['Login'].Comment = text),
      },
      'a list, a new item': {
        declare: (Value) => ({ Items: [{ Name: 'a', Value }, { Name: 'b', Value: 'as-is' }] }),
        block: (own) => own['Items'][0],
        key: 'Value',
        add: (own, text) => void own['Items'].push({ Name: 'c', Value: text }),
      },
      'a list, a new member': {
        declare: (Value) => ({ Items: [{ Id: 'a', Value }, { Id: 'b', Value: 'as-is' }] }),
        block: (own) => own['Items'][0],
        key: 'Value',
        add: (own, text) => void (own['Items'][1].Extra = text),
      },
    };
    const LEFT: Record<string, (block: Bag, key: string) => void> = {
      removed: (block, key) => void delete block[key],
      changed: (block, key) => void (block[key] = 'set-by-hand'),
      'at its place': () => undefined,
    };
    const rows = Object.keys(PLACES).flatMap((place) =>
      Object.keys(OWN).flatMap((kind) => Object.keys(LEFT).map((left) => [place, kind, left] as const))
    );
    const setUp = async (place: string, kind: string, left: string, capture = true) => {
      const { declare, block, key, add } = PLACES[place]!;
      const h = await movedReadbackHarness(PLAIN_ROUTE);
      await h.deploy({ Own: declare(OWN[kind]!.value), Note: 'as-is' }, { capture, extra: EXTRA });
      const state = h.states.get(STACK)!;
      edit(h, (live) => LEFT[left]!(block(live['Own']), key));
      return { h, state, put: (text: unknown) => edit(h, (live) => add(live['Own'], text)) };
    };
    /** A member of a secret document in other texts. */
    const encoded = (part: string): string[] => {
      const inBase64 = ['', ':', 'u:'].map((before) => Buffer.from(`${before}${part}`).toString('base64'));
      return [`db://u:${part}@h`, ...inBase64, `Basic ${Buffer.from(`user:${part}`).toString('base64')}`, `https://h/?p=${encodeURIComponent(part)}&x=1`];
    };
    const acceptedFrom = async (h: MovedHarness, state: StackState): Promise<StackState> => {
      await drift(h, state, ['--accept', '--yes']);
      return mockSaveState.mock.calls.at(-1)?.[2] ?? state;
    };
    const isRemovedInMap = (place: string, left: string): boolean => left !== 'at its place' && !place.startsWith('a list');

    it.each(rows)('%s, %s, %s: is shown, and accepted where accept takes the change', async (place, kind, left) => {
      const { h, state, put } = await setUp(place, kind, left);
      put('cdkd-absent-probe');
      const { output, exit } = await verdictOf(h, state);
      // Drift prints a list that holds a secret as one masked change.
      expect([exit, output.includes('cdkd-absent-probe'), shows(output, OWN[kind]!.secret)]).toEqual([1, !place.startsWith('a list'), false]);
      const saved = await acceptedFrom(h, state);
      const own = JSON.stringify(saved.resources['R']!.observedProperties);
      expect(shows([own, log.lines], OWN[kind]!.secret)).toBe(false);
      if (isRemovedInMap(place, left)) {
        expect(own).toContain('cdkd-absent-probe');
        expect(own).toContain('{{resolve:secretsmanager:');
        expect(log.lines.join('\n')).not.toContain('left as recorded');
      }
      // The rest of the drift is still reported.
      if (left !== 'at its place') expect((await verdictOf(h, saved)).exit).toBe(1);
    });

    it.each(rows)('%s, %s, %s: the value, a part or an encoding of it is not accepted', async (place, kind, left) => {
      const { secret, parts = [] } = OWN[kind]!;
      // A value under 4 characters is not looked for in a longer text while something stands at its place.
      const isShort = kind.startsWith('short');
      const isAnywhere = left !== 'at its place' || place.startsWith('a list');
      const texts = isShort ? [secret, ...(isAnywhere ? [`w ${secret} w`] : []), Buffer.from(secret).toString('base64')] : [secret, `w ${secret} w`, Buffer.from(secret).toString('base64'), Buffer.from(`u:${secret}`).toString('base64'), encodeURIComponent(secret)];
      for (const text of [...texts, ...(isAnywhere ? parts.flatMap((part) => [part, ...(kind === 'a whole document' ? encoded(part) : [])]) : [])]) {
        const { h, state, put } = await setUp(place, kind, left);
        put(text);
        const { output } = await verdictOf(h, state);
        expect(shows(output, JSON.stringify(text).slice(1, -1)), `print ${text}`).toBe(false);
        const saved = await acceptedFrom(h, state);
        expect(shows([saved.resources['R'], log.lines], JSON.stringify(text).slice(1, -1)), `save ${text}`).toBe(false);
      }
    });

    it.each(['removed', 'changed'])('%s: accepts no key name that holds a member of a secret document, and no encoding of one with odd characters', async (left) => {
      const odd = 'p@ss w/rd+"q"&é';
      VALUES['document'] = JSON.stringify({ user: 'document-user', deep: [{ password: odd }], on: 'true' });
      const names = ['document-user', 'k-document-user', Buffer.from('document-user').toString('base64')];
      const texts = [odd, `w ${odd} w`, ...encoded(odd), JSON.stringify({ a: odd }), Buffer.from(`??>${odd}`).toString('base64url')];
      for (const own of [...names.map((name) => ({ [name]: 'x' })), ...texts]) {
        const { h, state, put } = await setUp('map', 'a whole document', left);
        put(own);
        const needle = JSON.stringify(typeof own === 'string' ? own : Object.keys(own)[0]).slice(1, -1);
        const { output } = await verdictOf(h, state);
        expect(shows(output, needle), `print ${needle}`).toBe(false);
        const saved = await acceptedFrom(h, state);
        expect(shows([saved.resources['R'], log.lines], needle), `save ${needle}`).toBe(false);
      }
      const { h, state, put } = await setUp('map', 'a whole document', left);
      put('is true');
      expect(shows((await acceptedFrom(h, state)).resources['R'], 'is true')).toBe(true);
    });

    // Where another text took the place, nothing tells that it is not the older value.
    it.each(rows.filter(([, kind, left]) => kind !== 'a whole document' && left !== 'changed'))('%s, %s, %s: after a rotation the old value is neither shown nor accepted', async (place, kind, left) => {
      const { secret } = OWN[kind]!;
      const { h, state, put } = await setUp(place, kind, left);
      const entries = Object.values(state.resources['R']!.referenceProvenance!);
      expect(entries).toEqual([{ region: 'us-east-1', versions: [VERSIONS.one] }]);
      entries[0]!.versions = [VERSIONS.two];
      const name = kind.startsWith('short') ? 'pin' : 'long';
      const before = VALUES[name]!;
      VALUES[name] = 'rotated-value-9';
      try {
        put(secret);
        const { output, exit } = await verdictOf(h, state);
        expect([exit, shows(output, secret)]).toEqual([1, false]);
        const saved = await acceptedFrom(h, state);
        expect(shows([saved.resources['R'], log.lines], secret)).toBe(false);
      } finally {
        VALUES[name] = before;
      }
    });

    it.each(Object.keys(PLACES).flatMap((place) => [true, false].map((capture) => [place, capture] as const)))(
      '%s, snapshot %s: a stack that already has the rotated value is no drift, and its other changes are accepted',
      async (place, capture) => {
        const { h, state } = await setUp(place, 'reference', 'at its place', capture);
        const before = VALUES['long']!;
        Object.values(state.resources['R']!.referenceProvenance!)[0]!.versions = [VERSIONS.two];
        VALUES['long'] = 'rotated-value-9';
        try {
          h.live = JSON.parse(JSON.stringify(h.live).replaceAll(before, 'rotated-value-9'));
          expect((await verdictOf(h, state)).exit).toBe(0);
          edit(h, (live) => void (live['Note'] = 'put by hand'));
          const saved = await acceptedFrom(h, state);
          expect(log.lines.join('\n')).not.toContain('left as recorded');
          expect(saved.resources['R']!.observedProperties!['Note']).toBe('put by hand');
          expect(shows(saved.resources['R'], 'rotated-value-9')).toBe(false);
          expect((await verdictOf(h, saved)).exit).toBe(0);
        } finally {
          VALUES['long'] = before;
        }
      }
    );

    it('accepts nothing new where the record names no version of the secret', async () => {
      const { h, state, put } = await setUp('map', 'reference', 'removed');
      delete state.resources['R']!.referenceProvenance;
      put('an-older-value');
      const saved = await acceptedFrom(h, state);
      expect(shows(saved.resources['R'], 'an-older-value')).toBe(false);
      expect(log.lines.join('\n')).toContain('Own left as recorded');
    });

    it('starts a snapshot with the public text', async () => {
      const { h, state, put } = await setUp('map', 'reference', 'removed', false);
      put('cdkd-absent-probe');
      const saved = await acceptedFrom(h, state);
      expect(saved.resources['R']!.observedProperties!['Own']).toMatchObject({ NEW: 'cdkd-absent-probe' });
    });

    it('accepts no key name in a list that holds a short value, though the value stands at its place', async () => {
      const h = await movedReadbackHarness(PLAIN_ROUTE);
      await h.deploy({ Own: { Origins: [{ Id: 'a', Value: ref('pin') }] } }, { capture: false, extra: EXTRA });
      const state = h.states.get(STACK)!;
      edit(h, (live) => void live['Own'].Origins.unshift({ Id: 'b', Value: 'by-hand', 'k-q7Z': 5 }));
      const saved = await acceptedFrom(h, state);
      expect(shows([saved.resources['R'], log.lines], 'q7Z')).toBe(false);
    });

    it.each(SAVERS)('%s: leaves the property as recorded, as it resolves no reference', async (saver) => {
      const { h, state, put } = await setUp('map', 'reference', 'removed');
      put('cdkd-absent-probe');
      const saved = await savedBy(saver, h, state);
      expect(shows(saved.resources['R'], 'cdkd-absent-probe')).toBe(false);
      expect(log.lines.join('\n')).toContain('Own left as recorded');
    });

    it('accepts nothing new beside a NoEcho value that left too', async () => {
      const h = await movedReadbackHarness(PLAIN_ROUTE);
      await h.deploy({ Own: { TOKEN: ref('long'), PW: { Ref: 'Pw' } } }, { extra: EXTRA });
      const state = h.states.get(STACK)!;
      edit(h, (live) => void (live['Own'] = { NEW: 'cdkd-absent-probe' }));
      const saved = await acceptedFrom(h, state);
      expect(shows(saved.resources['R'], 'cdkd-absent-probe')).toBe(false);
    });
  });

  it.each(['gone', 'null', 'changed'])('a recorded place beside a declared one that is %s: a rename is neither shown nor saved', async (declared) => {
    for (const kind of ['NoEcho parameter', 'piece', 'base64']) {
      const { value, secret } = KINDS[kind]!;
      const h = await movedReadbackHarness(REPEATING);
      await h.deploy({ Declared: value }, { extra: EXTRA });
      const state = h.states.get(STACK)!;
      expect(shows(h.live, secret)).toBe(true);
      edit(h, (live) => {
        const { TOKEN, ...rest } = live['Repeated'].Own;
        live['Repeated'].Own = { ...rest, NEW: TOKEN };
        if (declared === 'gone') delete live['Declared'];
        else live['Declared'] = declared === 'null' ? null : 'rotated-by-hand';
      });
      const edited = structuredClone(h.live);
      for (const mode of MODES) {
        h.live = structuredClone(edited);
        const output = await drift(h, state, mode);
        const written = mockSaveState.mock.calls.at(-1)?.[2]?.resources['R'];
        expect(shows([output, log.lines, written], secret), `${kind} ${mode.join(' ')}`).toBe(false);
      }
      h.live = edited;
      for (const saver of SAVERS) {
        const saved = await savedBy(saver, h, state);
        expect(shows([log.lines, saved.resources['R']], secret), `${kind} ${saver}`).toBe(false);
        expect((await verdictOf(h, saved)).exit, `${kind} ${saver}`).toBe(1);
      }
    }
  });

  it.each([true, false])('snapshot %s: withholds a renamed value that an old record holds itself', async (capture) => {
    const { value, secret } = KINDS['NoEcho parameter']!;
    const h = await movedReadbackHarness(PLAIN_ROUTE);
    await h.deploy({ Own: { TOKEN: value, PLAIN: 'as-is' } }, { capture, extra: EXTRA });
    const state = h.states.get(STACK)!;
    const own = state.resources['R']!;
    own.properties = JSON.parse(JSON.stringify(own.properties).replace('***', 'before-a-rotation'));
    edit(h, (live) => void (live['Own'] = { NEW: live['Own'].TOKEN, PLAIN: 'as-is' }));
    const { output, exit } = await verdictOf(h, state);
    expect({ exit, leaks: shows(output, secret) }).toEqual({ exit: 1, leaks: false });
  });

  it.each([true, false])('snapshot %s: says that a command left a property as recorded', async (capture) => {
    const h = await movedReadbackHarness(PLAIN_ROUTE);
    await h.deploy({ Own: { TOKEN: { Ref: 'Pw' } } }, { capture, extra: EXTRA });
    edit(h, (live) => void (live['Own'] = { NEW: live['Own'].TOKEN }));
    for (const saver of SAVERS) {
      await savedBy(saver, h, h.states.get(STACK)!);
      expect(log.lines.filter((line) => line.includes('Own left as recorded')), saver).toHaveLength(1);
    }
    await drift(h, h.states.get(STACK)!, ['--accept', '--yes']);
    // Against a snapshot an accept names each change it declines.
    const said = capture ? "not accepting 'Own.TOKEN'" : 'Own left as recorded';
    expect(log.lines.filter((line) => line.includes(said)), 'accept').toHaveLength(1);
    const saved = mockSaveState.mock.calls.at(-1)![2];
    expect((await verdictOf(h, saved)).exit).toBe(1);
    const edited = structuredClone(h.live);
    edit(h, (live) => void (live['Own'] = { TOKEN: live['Own'].NEW }));
    expect((await verdictOf(h, saved)).exit, 'undone in AWS').toBe(0);
    h.live = edited;
    h.states.set(STACK, structuredClone(saved));
    await h.deploy({ Own: { NEW: { Ref: 'Pw' } } }, { extra: EXTRA });
    expect((await verdictOf(h, h.states.get(STACK)!)).exit, 'declared and deployed').toBe(0);
  });

  it.each(ROWS)('%s, %s: an edit beside it is still shown', async (...row) => {
    const [, , shape, kind] = row;
    const h = await movedReadbackHarness(shape.route);
    await h.deploy(shape.declare(kind.value), { extra: EXTRA });
    const state = h.states.get(STACK)!;
    expect(await verdictOf(h, state)).toMatchObject({ exit: 0, isDrifted: false });
    const live = structuredClone(h.live);
    if (shape !== SHAPES['map in a list']) {
      edit(h, (own) => void (shape.block(own)['ADDED'] = 'put by hand'));
      const { output, exit } = await verdictOf(h, state);
      expect({ exit, isShown: output.includes('put by hand') && output.includes('ADDED') }).toEqual({
        exit: 1,
        isShown: true,
      });
    }
    h.live = structuredClone(live);
    if (shows(h.live, 'as-is')) {
      h.live = JSON.parse(JSON.stringify(h.live).replace('as-is', 'changed'));
      const { output, exit } = await verdictOf(h, state);
      expect({ exit, isShown: output.includes('changed') }).toEqual({ exit: 1, isShown: true });
    }
  });
});
