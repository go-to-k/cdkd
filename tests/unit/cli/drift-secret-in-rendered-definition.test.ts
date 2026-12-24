import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const log = vi.hoisted(() => ({ lines: [] as string[] }));
const VALUES = vi.hoisted(
  () =>
    ({ long: 'alphaalpha-alphaone', pin: 'q7Z', digits: '907531', digitpiece: 'user-907531', shortpiece: 'someuser-w6V' }) as Record<string, string>
);

vi.mock('../../../src/utils/logger.js', () => {
  const write = (...args: unknown[]): void => void log.lines.push(args.map(String).join(' '));
  const fns = {
    setLevel: vi.fn(),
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



import type { ResourceProvider } from '../../../src/types/resource.js';
import {
  movedReadbackHarness,
  ROUTES,
  STACK,
  type MovedHarness,
  type Route,
} from '../deployment/_moved-readback-harness.js';

type Bag = Record<string, any>;
const ref = (name: string): string => `{{resolve:secretsmanager:${name}}}`;
const piece = (value: unknown): unknown => ({ 'Fn::Select': [1, { 'Fn::Split': ['-', value] }] });

interface Kind {
  readonly value: unknown;
  /** The text AWS then holds, which nothing may show. */
  readonly secret: string;
  readonly rotates?: string;
}
const KINDS: Record<string, Kind> = {
  whole: { value: ref('long'), secret: 'alphaalpha-alphaone', rotates: 'long' },
  piece: { value: piece(ref('long')), secret: 'alphaone', rotates: 'long' },
  'joined piece': {
    value: { 'Fn::Join': ['', ['u:', piece(ref('long'))]] },
    secret: 'alphaone',
    rotates: 'long',
  },
  short: { value: ref('pin'), secret: 'q7Z', rotates: 'pin' },
  digits: { value: ref('digits'), secret: '907531', rotates: 'digits' },
  'digit piece': { value: piece(ref('digitpiece')), secret: '907531', rotates: 'digitpiece' },
  base64: {
    value: { 'Fn::Base64': ref('long') },
    secret: Buffer.from('alphaalpha-alphaone').toString('base64'),
    rotates: 'long',
  },
  'NoEcho parameter': { value: { Ref: 'Pw' }, secret: 'noechopw-4242' },
  'short NoEcho parameter': { value: { Ref: 'Pin' }, secret: 'k9X' },
  'short piece': { value: piece(ref('shortpiece')), secret: 'w6V', rotates: 'shortpiece' },
  'short piece of a NoEcho parameter': { value: piece({ Ref: 'Pp' }), secret: 'j5U' },
  'piece of a NoEcho parameter': { value: piece({ Ref: 'Pw' }), secret: '4242' },
};
const EXTRA = {
  Parameters: {
    Pw: { Type: 'String', NoEcho: true, Default: 'noechopw-4242' },
    Pin: { Type: 'String', NoEcho: true, Default: 'k9X' },
    Pp: { Type: 'String', NoEcho: true, Default: 'someuser-j5U' },
  },
};

const asl = (token: string, more: Bag = {}): string =>
  JSON.stringify({
    StartAt: 'A',
    States: { A: { Type: 'Pass', Result: { token, plain: 'as-is', ...more }, End: true } },
  });
const BODY = asl('x-${T}-y');
const joined = (value: unknown, body = asl('x-@-y')): unknown => ({
  'Fn::Join': ['', body.split('@').flatMap((part, i) => (i === 0 ? [part] : [value, part]))],
});
/** The CDK folds a join of texts into one, so a whole reference stands inside a literal. */
const folded = (value: unknown): unknown =>
  typeof value === 'string' ? asl(`x-${value}-y`) : joined(value);

interface Shape {
  readonly route: Route;
  readonly declare: (value: unknown) => Bag;
}
const text = (route: Route): Shape => ({
  route,
  declare: (value) => ({ DefinitionString: folded(value) }),
});
const join = (route: Route): Shape => ({
  route,
  declare: (value) => ({ DefinitionString: joined(value) }),
});
const textFilled = (route: Route): Shape => ({
  route,
  declare: (value) => ({ DefinitionString: BODY, DefinitionSubstitutions: { T: value } }),
});
const objectFilled = (route: Route): Shape => ({
  route,
  declare: (value) => ({ Definition: JSON.parse(BODY), DefinitionSubstitutions: { T: value } }),
});
const SHAPES: Record<string, Shape> = {
  'state machine, text': text(ROUTES.sfn),
  'state machine, Fn::Join': join(ROUTES.sfn),
  'state machine, Fn::Join with a list': {
    route: ROUTES.sfn,
    declare: (value) => ({
      DefinitionString: joined(value, asl('x-@-y', { listed: [{ token: 'z-@' }, 'b'] })),
    }),
  },
  'state machine, text and substitutions': textFilled(ROUTES.sfn),
  'state machine, object and substitutions': objectFilled(ROUTES.sfn),
  'state machine, object': {
    route: ROUTES.sfn,
    declare: (value) => ({
      Definition: JSON.parse(asl('@'), (_key, item) =>
        item === '@' ? { 'Fn::Join': ['', ['x-', value, '-y']] } : item
      ),
    }),
  },
  'flow, text': text(ROUTES.flow),
  'flow, Fn::Join': join(ROUTES.flow),
  'flow, text and substitutions': textFilled(ROUTES.flow),
  'flow, object and substitutions': objectFilled(ROUTES.flow),
  'state machine on Cloud Control, text': text(ROUTES.sfnCc),
  'state machine on Cloud Control, text and substitutions': textFilled(ROUTES.sfnCc),
  'value repeated under other keys': {
    route: ROUTES.echo,
    declare: (value) => ({ Declared: value }),
  },
};

const MODES = [[], ['--json'], ['--revert', '--yes'], ['--accept', '--yes']];

const editLive = (h: MovedHarness, edit: (text: string) => string): void => {
  if (h.live.definition !== undefined) h.live.definition = edit(h.live.definition);
  if (h.live.model !== undefined) h.live.model = JSON.parse(edit(JSON.stringify(h.live.model)));
};
const EDITS: Record<string, (h: MovedHarness, secret: string) => void> = {
  none: () => undefined,
  'secret rotated': () => undefined,
  'secret replaced in AWS': (h, secret) => editLive(h, (t) => t.split(secret).join('edited')),
  'text beside the secret edited in AWS': (h) => editLive(h, (t) => t.split('x-').join('z-')),
  'public text edited in AWS': (h) => editLive(h, (t) => t.split('as-is').join('changed')),
};

const shows = (value: unknown, secret: string): boolean =>
  (typeof value === 'string' ? value : (JSON.stringify(value) ?? '')).includes(secret);

describe('a secret in a definition the service reads back rendered', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    mockVerifyBucketExists.mockResolvedValue(undefined);
    mockAcquireLock.mockResolvedValue(true);
    mockReleaseLock.mockResolvedValue(undefined);
    mockSaveState.mockResolvedValue('e');
  });
  afterEach(() => exitSpy.mockRestore());

  const drift = async (
    h: MovedHarness,
    route: Route,
    state: StackState,
    mode: string[]
  ): Promise<string> => {
    clearRecordedSecretExpressions();
    log.lines.length = 0;
    mockSaveState.mockClear();
    mockListStacks.mockResolvedValue([{ stackName: STACK, region: 'us-east-1' }]);
    mockGetState.mockResolvedValue({ state: structuredClone(state), etag: 'e' });
    mockRegistryGetProvider.mockReturnValue(h.provider);
    mockRegistryGetProviderFor.mockImplementation((input: { resourceType: string }) => ({
      provider: input.resourceType === route.type ? h.provider : {},
      provisionedBy: route.provisionedBy,
    }));
    return (await runDrift([STACK, ...mode])).output;
  };

  /** Every place that shows the secret, over every edit and every form of the command. */
  const leaksOfDrift = async (
    h: MovedHarness,
    { route }: Shape,
    kind: Kind,
    state: StackState
  ): Promise<string[]> => {
    const leaks: string[] = [];
    const live = structuredClone(h.live);
    for (const [name, edit] of Object.entries(EDITS)) {
      for (const mode of MODES) {
        h.live = structuredClone(live);
        edit(h, kind.secret);
        const values = { ...VALUES };
        if (name === 'secret rotated' && kind.rotates) VALUES[kind.rotates] = 'newvalue-newpiece';
        let output: string;
        try {
          output = await drift(h, route, state, mode);
        } finally {
          Object.assign(VALUES, values);
        }
        const at = `${name} ${mode[0] ?? 'plain'}`;
        if (shows(output, kind.secret)) leaks.push(`${at}: output`);
        if (log.lines.some((line) => shows(line, kind.secret))) leaks.push(`${at}: log`);
        if (mockSaveState.mock.calls.some((call) => shows(call, kind.secret))) {
          leaks.push(`${at}: state`);
        }
        if (mode[0] === '--json' && name === 'none') {
          expect(output, at).not.toContain('"stateValue"');
        }
      }
    }
    h.live = live;
    return leaks;
  };

  const ROWS = Object.entries(SHAPES).flatMap(([shapeName, shape]) =>
    Object.entries(KINDS)
      // A value of under four characters is searched for in a definition only.
      .filter(([kind]) => shape.route !== ROUTES.echo || !kind.startsWith('short'))
      .map(([kindName, kind]) => [shapeName, kindName, shape, kind] as const)
  );

  it.each(ROWS)('%s, %s: a deploy saves no secret and drift prints none', async (...row) => {
    const [, , shape, kind] = row;
    log.lines.length = 0;
    const h = await movedReadbackHarness(shape.route);
    await h.deploy(shape.declare(kind.value), { extra: EXTRA });
    expect(shows(h.live, kind.secret)).toBe(shape !== SHAPES['flow, object and substitutions']);
    // The second deploy journals the record of the first.
    await h.deploy(shape.declare(kind.value), { extra: { ...EXTRA, Description: 'd' }, other: 'two' });

    expect(log.lines.filter((line) => shows(line, kind.secret))).toEqual([]);
    expect(shows(h.states.get(STACK), kind.secret)).toBe(false);
    expect(shows(h.journal, kind.secret)).toBe(false);
    expect(h.states.get(STACK)!.resources['R']!.observedProperties).toBeDefined();
    expect(await leaksOfDrift(h, shape, kind, h.states.get(STACK)!)).toEqual([]);
  });

  // A body the template joins is masked whole, and one text on Cloud Control holds both.
  const PUBLIC_IS_APART = ROWS.filter(
    ([, , shape, kind]) =>
      (shape.route === ROUTES.sfn || shape.route === ROUTES.flow) &&
      typeof shape.declare(kind.value)['DefinitionString'] !== 'object'
  );
  it.each(PUBLIC_IS_APART)(
    '%s, %s: an edit of the public text is still shown',
    async (...row) => {
      const [, , shape, kind] = row;
      const h = await movedReadbackHarness(shape.route);
      await h.deploy(shape.declare(kind.value), { extra: EXTRA });
      EDITS['public text edited in AWS']!(h, kind.secret);
      const output = await drift(h, shape.route, h.states.get(STACK)!, ['--json']);
      expect(output).toContain('changed');
    }
  );

  it('finds a short value by its place in the template, not by its text', async () => {
    const h = await movedReadbackHarness(ROUTES.sfn);
    const body = JSON.stringify({ a: { token: 'x-@-y', plain: 'k9X', named: { k9X: 1 } } });
    await h.deploy({ DefinitionString: joined({ Ref: 'Pin' }, body) }, { extra: EXTRA });
    expect(h.states.get(STACK)!.resources['R']!.observedProperties!['Definition']).toEqual({
      a: { token: '***', plain: 'k9X', named: { k9X: 1 } },
    });
  });

  it('names no path of a flow whose object body reads back as written', async () => {
    const h = await movedReadbackHarness(ROUTES.flow);
    const aliases = (properties: Bag): string[] =>
      (h.provider as Required<ResourceProvider>).getDriftSecretPathAliases(
        ROUTES.flow.type,
        { ...properties, DefinitionSubstitutions: { T: '***' } },
        new Set(['DefinitionSubstitutions.T'])
      );
    expect(aliases({ Definition: { a: '${T}' } })).toEqual([]);
    expect(aliases({ DefinitionString: '{"a":"${T}"}' })).toEqual([
      'DefinitionString',
      'Definition.a',
    ]);
  });

  it.each(ROWS)('%s, %s: drift prints none without a snapshot', async (...row) => {
    const [, , shape, kind] = row;
    const h = await movedReadbackHarness(shape.route);
    await h.deploy(shape.declare(kind.value), { capture: false, extra: EXTRA });
    const state = h.states.get(STACK)!;
    expect(state.resources['R']!.observedProperties).toBeUndefined();
    const live = structuredClone(h.live);
    const leaks: string[] = [];
    for (const [name, edit] of Object.entries(EDITS)) {
      for (const mode of MODES) {
        h.live = structuredClone(live);
        edit(h, kind.secret);
        const values = { ...VALUES };
        if (name === 'secret rotated' && kind.rotates) VALUES[kind.rotates] = 'newvalue-newpiece';
        const output = await drift(h, shape.route, state, mode);
        Object.assign(VALUES, values);
        if (shows([output, log.lines, mockSaveState.mock.calls], kind.secret)) {
          leaks.push(`${name} ${mode[0] ?? 'plain'}`);
        }
      }
    }
    expect(leaks).toEqual([]);
  });

  // No earlier version saved the other two in the clear.
  const MOVED = ROWS.filter(
    ([name, , shape]) => shape.route !== ROUTES.echo && name !== 'state machine, object'
  );
  it.each(MOVED)(
    '%s, %s: a snapshot saved in the clear is not printed, and the next save masks it',
    async (...row) => {
      const [, , shape, kind] = row;
      const h = await movedReadbackHarness(shape.route);
      await h.deploy(shape.declare(kind.value), { extra: EXTRA });
      const state = h.states.get(STACK)!;
      const record = state.resources['R']!;
      record.observedProperties = {
        ...record.observedProperties,
        ...(h.live.model ?? { Definition: JSON.parse(h.live.definition!) }),
      };
      const leaks = await leaksOfDrift(h, shape, kind, state);
      expect(leaks.filter((leak) => !leak.endsWith('state'))).toEqual([]);

      await h.deploy(shape.declare(kind.value), { extra: EXTRA, other: 'two' });
      expect(shows(h.states.get(STACK), kind.secret)).toBe(false);
    }
  );
});
