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
const shows = (value: unknown, secret: string): boolean =>
  (typeof value === 'string' ? value : (JSON.stringify(value) ?? '')).includes(secret);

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
    // `Declared`, the place the template names, still holds the secret.
    const isShown = isKnown || shape.route === REPEATING;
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
    /** No name, member or place tells which item holds the secret. */
    const isOpen = (list: string, kind: string, name: string): boolean =>
      kind !== 'reference' &&
      !['named', 'tags'].includes(list) &&
      (name.startsWith('one added') ||
        name === 'the secret one duplicated' ||
        (list === 'texts' && ['the public one edited', 'both edited'].includes(name)));
    const rows = Object.keys(LISTS).flatMap((list) =>
      ['NoEcho parameter', 'piece', 'base64', 'reference'].flatMap((kind) =>
        [true, false].flatMap((capture) => Object.keys(EDITS).map((name) => [list, kind, capture, name] as const))
      )
    );
    it.each(rows)('%s, %s, snapshot %s, %s: takes no public text for the secret', async (...row) => {
      const [listName, kindName, capture, name] = row;
      const list = LISTS[listName]!;
      const { value, secret } = KINDS[kindName]!;
      const h = await movedReadbackHarness(PLAIN_ROUTE);
      await h.deploy({ Own: { Origins: list.items(value), Comment: 'as-is' } }, { capture, extra: EXTRA });
      const state = h.states.get(STACK)!;
      edit(h, (live) => {
        live['Own'].Origins = EDITS[name]!(live['Own'].Origins, list);
        live['Own'].Comment = 'comment by hand';
      });
      const { output, exit } = await verdictOf(h, state);
      expect({ exit, isShown: output.includes('comment by hand'), leaks: shows(output, secret) }).toEqual({
        exit: 1,
        isShown: true,
        leaks: false,
      });
      const saves: [string, StackState][] = [];
      await drift(h, state, ['--accept', '--yes']);
      saves.push(['accept', mockSaveState.mock.calls.at(-1)![2]]);
      for (const saver of SAVERS) saves.push([saver, await savedBy(saver, h, state)]);
      const own = saves.map(([saver, saved]) => {
        const { observedProperties } = saved.resources['R']!;
        return [saver, (observedProperties!['Own'] as Bag)['Comment'], shows(observedProperties, secret)];
      });
      // Such a property is left as recorded: a mask would hide the later edits of a public item.
      // The snapshot of a text list masks each item already, so an edit in it changes nothing.
      const isSame = capture && listName === 'texts' && name.endsWith('edited');
      const isKept = isOpen(listName, kindName, name) && !isSame;
      expect(own).toEqual(
        saves.map(([saver]) => {
          const isRead = !isKept || (saver === 'accept' && capture);
          return [saver, isRead ? 'comment by hand' : capture ? 'as-is' : expect.toBeOneOf(['as-is', undefined]), false];
        })
      );
      for (const [saver, saved] of saves) {
        // Against a snapshot an accept declines the list that holds the secret.
        const { exit: after } = await verdictOf(h, saved);
        if (isKept) expect(after, saver).toBe(1);
        else if (saver !== 'accept' || !capture) expect(after, saver).not.toBe(1);
        // cdkd cannot certify where a list without names puts the value of a reference.
        if (kindName === 'reference' && name !== 'none' && !['accept', 'import, rebuilt'].includes(saver)) expect(after, saver).toBe(2);
      }
    });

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
    const maskedAll = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(maskedAll);
      if (typeof value === 'string') return '***';
      if (value === null || typeof value !== 'object') return value;
      return Object.fromEntries(
        Object.entries(value).map(([key, own]) => [key, ['Id', 'Key'].includes(key) ? own : maskedAll(own)])
      );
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
      'the secret one duplicated': ([one, two]) => [
        one,
        two,
        typeof two === 'string' ? two : { ...two, ...(two.Key && { Key: 'copy' }), ...(two.Id && { Id: 'copy' }) },
      ],
    };
    /** Each is a public text of the list, or the one beside it. */
    const LATER = { comment: 'as-is', public: 'public', added: 'put by hand' };
    const again = Object.keys(AGAIN).flatMap((list) =>
      ['NoEcho parameter', 'piece', 'base64', 'reference'].flatMap((kind) =>
        ['none', 'own', 'masks public texts'].flatMap((snapshot) =>
          Object.keys(FIRST).map((name) => [list, kind, snapshot, name] as const)
        )
      )
    );
    it.each(again)('%s, %s, snapshot %s, %s: a second edit after a save is reported', async (...row) => {
      const [listName, kindName, snapshot, name] = row;
      const list = AGAIN[listName]!;
      const { value, secret } = KINDS[kindName]!;
      const h = await movedReadbackHarness(listName === 'filled' ? FILLING : PLAIN_ROUTE);
      const own = { Origins: list.items(value), Comment: 'as-is' };
      await h.deploy({ Own: own }, { capture: snapshot !== 'none', extra: EXTRA });
      const state = h.states.get(STACK)!;
      if (snapshot === 'masks public texts') {
        const { observedProperties } = state.resources['R']!;
        const held = observedProperties!['Own'] as Bag;
        held['Origins'] = maskedAll(held['Origins']);
      }
      const save = async (saver: string, from: StackState): Promise<StackState> => {
        if (saver !== 'accept') return savedBy(saver as (typeof SAVERS)[number], h, from);
        await drift(h, from, ['--accept', '--yes']);
        return mockSaveState.mock.calls.at(-1)?.[2] ?? from;
      };
      const deployed = structuredClone(h.live);
      const rounds: Bag = {};
      for (const saver of ['accept', ...SAVERS]) {
        h.live = structuredClone(deployed);
        edit(h, (live) => void (live['Own'].Origins = FIRST[name]!(live['Own'].Origins, list)));
        const first = await save(saver, state);
        const { exit: unchanged } = await verdictOf(h, first);
        const edited = structuredClone(h.live);
        for (const [later, text] of Object.entries(LATER)) {
          if (!JSON.stringify(edited).includes(`"${text}"`)) continue;
          h.live = JSON.parse(JSON.stringify(edited).replace(`"${text}"`, '"second by hand"'));
          const { exit, output } = await verdictOf(h, first);
          const second = await save(saver, first);
          rounds[`${saver}, ${later}`] = {
            unchanged,
            exit,
            isShown: output.includes('second by hand'),
            after: (await verdictOf(h, second)).exit,
            leaks:
              shows(output, secret) ||
              [first, second].some((saved) => shows(saved.resources['R']!.observedProperties, secret)),
          };
        }
      }
      const isCopied = name === 'the secret one duplicated';
      for (const [round, { unchanged, exit, after, leaks }] of Object.entries(rounds)) {
        const [saver, later] = round.split(', ').slice(-2);
        expect(leaks, round).toBe(false);
        if (later === 'comment') expect(exit, round).toBe(1);
        if (round.startsWith('accept')) continue;
        if (isOpen(listName, kindName, name)) {
          // A snapshot that masks every text of the list reports none of them.
          if (listName !== 'texts' || snapshot === 'none') expect([unchanged, exit], round).toEqual([1, 1]);
          continue;
        }
        expect(exit, `${saver} ${round}`).not.toBe(0);
        if (isCopied) continue;
        expect(unchanged, round).not.toBe(1);
        if (later === 'comment') expect(after, round).not.toBe(1);
      }
    });

    const steps = (
      [
        ['unnamed', 'one added last'],
        ['unnamed', 'the secret one duplicated'],
        ['texts', 'the public one edited'],
      ] as const
    ).flatMap(([list, name]) =>
      ['accept', ...SAVERS].flatMap((saver) =>
        [true, false].filter((capture) => !capture || (saver !== 'accept' && list !== 'texts')).map((capture) => [list, name, saver, capture] as const)
      )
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
        expect(log.lines.filter((line) => /accepted drift on|was recorded/.test(line))).toEqual([]);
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

    const plain = Object.keys(AGAIN).flatMap((list) =>
      [true, false].flatMap((capture) => Object.keys(FIRST).map((name) => [list, capture, name] as const))
    );
    it.each(plain)('%s, snapshot %s, %s: saves no value that only its recorded place tells', async (...row) => {
      const [listName, capture, name] = row;
      const list = AGAIN[listName]!;
      const { value, secret } = KINDS['NoEcho parameter']!;
      const h = await movedReadbackHarness(listName === 'filled' ? FILLING : PLAIN_ROUTE);
      await h.deploy({ Own: { Origins: list.items(value), Comment: 'as-is' } }, { capture, extra: EXTRA });
      const state = h.states.get(STACK)!;
      const own = state.resources['R']!;
      expect(own.noEchoLeaves).toHaveLength(1);
      // An old record holds the value itself there.
      own.properties = JSON.parse(JSON.stringify(own.properties).replace('***', secret));
      edit(h, (live) => {
        live['Own'].Origins = FIRST[name]!(live['Own'].Origins, list);
        live['Own'].Comment = 'comment by hand';
      });
      const { output } = await verdictOf(h, state);
      // Without a snapshot the report prints the side of state, which holds the value.
      if (capture) expect(shows(output, secret)).toBe(false);
      await drift(h, state, ['--accept', '--yes']);
      const saves = [mockSaveState.mock.calls.at(-1)?.[2] ?? state];
      for (const saver of SAVERS) saves.push(await savedBy(saver, h, state));
      expect(saves.map(({ resources }) => shows(resources['R']!.observedProperties, secret))).toEqual(
        saves.map(() => false)
      );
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
        expect(JSON.stringify(observedProperties), saver).toContain('openid');
        expect(shows(observedProperties, secret), saver).toBe(false);
      }
    });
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
