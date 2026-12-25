import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const log = vi.hoisted(() => ({ lines: [] as string[] }));
const VALUES = vi.hoisted(
  () =>
    ({ long: 'alphaalpha-alphaone', pin: 'q7Z', digits: '907531', digitpiece: 'user-907531', shortpiece: 'someuser-w6V', breaker: 'q","leak":"tail9999' }) as Record<string, string>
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
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: mockRegistryGetProvider,
    getProviderFor: mockRegistryGetProviderFor,
    shouldSkipResource: mockRegistryShouldSkip,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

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
  movedReadbackHarness,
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
  piece: { value: piece(ref('long')), secret: 'alphaone' },
  base64: {
    value: { 'Fn::Base64': ref('long') },
    secret: Buffer.from('alphaalpha-alphaone').toString('base64'),
  },
  reference: { value: ref('long'), secret: 'alphaalpha-alphaone' },
  'short reference': { value: ref('pin'), secret: 'q7Z' },
};
const EXTRA = {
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
    mockRegistryShouldSkip.mockImplementation((type) => type === 'AWS::SSM::Parameter');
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
      provider: input.resourceType === PLAIN_ROUTE.type ? h.provider : {},
      provisionedBy: 'cc-api',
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

  const ROWS = Object.entries(SHAPES).flatMap(([shapeName, shape]) =>
    Object.entries(KINDS)
      // A short value AWS repeats is not looked for.
      .filter(([kind]) => shape.route !== REPEATING || !kind.startsWith('short'))
      .map(([kindName, kind]) => [shapeName, kindName, shape, kind] as const)
  );

  it.each(ROWS)('%s, %s: is neither printed nor saved', async (...row) => {
    const [, , shape, kind] = row;
    const leaks: string[] = [];
    for (const capture of shape.route === REPEATING ? [true] : [true, false]) {
      const h = await movedReadbackHarness(shape.route);
      await h.deploy(shape.declare(kind.value), { capture, extra: EXTRA });
      const state = h.states.get(STACK)!;
      expect(shows(state, kind.secret)).toBe(false);
      const live = structuredClone(h.live);
      for (const [name, move] of Object.entries(MOVES)) {
        for (const mode of MODES) {
          h.live = structuredClone(live);
          move(shape, h.live.model!, kind.secret);
          if (JSON.stringify(h.live) === JSON.stringify(live)) continue;
          const output = await drift(h, state, mode);
          const at = `capture ${capture}: ${name} ${mode[0] ?? 'plain'}`;
          if (shows(output, kind.secret)) leaks.push(`${at}: output`);
          if (log.lines.some((line) => shows(line, kind.secret))) leaks.push(`${at}: log`);
          if (mockSaveState.mock.calls.some((call) => shows(call, kind.secret))) {
            leaks.push(`${at}: state`);
          }
        }
      }
    }
    expect(leaks).toEqual([]);
  });

  it.each(ROWS)('%s, %s: an edit beside it is still shown', async (...row) => {
    const [, , shape, kind] = row;
    const h = await movedReadbackHarness(shape.route);
    await h.deploy(shape.declare(kind.value), { extra: EXTRA });
    const state = h.states.get(STACK)!;
    expect(await verdictOf(h, state)).toMatchObject({ exit: 0, isDrifted: false });
    const live = structuredClone(h.live);
    const { model } = h.live;
    if (shape !== SHAPES['map in a list']) {
      shape.block(model!)['ADDED'] = 'put by hand';
      const { output, exit } = await verdictOf(h, state);
      expect({ exit, isShown: output.includes('put by hand') && output.includes('ADDED') }).toEqual({
        exit: 1,
        isShown: true,
      });
    }
    h.live = structuredClone(live);
    if (shows(h.live, 'as-is')) {
      h.live.model = JSON.parse(JSON.stringify(h.live.model).replace('as-is', 'changed'));
      const { output, exit } = await verdictOf(h, state);
      expect({ exit, isShown: output.includes('changed') }).toEqual({ exit: 1, isShown: true });
    }
  });
});
