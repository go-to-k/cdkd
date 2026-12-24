import { readFileSync } from 'node:fs';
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
  'value that ends its text': { value: ref('breaker'), secret: 'tail9999', rotates: 'breaker' },
  'NoEcho value that ends its text': { value: { Ref: 'Pb' }, secret: 'tail8888' },
  'piece of a NoEcho parameter': { value: piece({ Ref: 'Pw' }), secret: '4242' },
};
const EXTRA = {
  Parameters: {
    Pw: { Type: 'String', NoEcho: true, Default: 'noechopw-4242' },
    Pin: { Type: 'String', NoEcho: true, Default: 'k9X' },
    Pb: { Type: 'String', NoEcho: true, Default: 'q","leak":"tail8888' },
    Pe: { Type: 'String', NoEcho: true, Default: '' },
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
const s3Filled = (route: Route): Shape => ({
  route,
  declare: (value) => ({
    DefinitionS3Location: { Bucket: 'b', Key: 'k' },
    DefinitionSubstitutions: { T: value },
  }),
});
const SHAPES: Record<string, Shape> = {
  'state machine, S3 body and substitutions': s3Filled(ROUTES.sfn),
  'flow, S3 body and substitutions': s3Filled(ROUTES.flow),
  'state machine on Cloud Control, S3 body and substitutions': s3Filled(ROUTES.sfnCc),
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
  let timer: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    // A revert waits seconds before it reads again.
    const { setTimeout: later } = globalThis;
    timer = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((run: () => void, ms = 0) => later(run, ms >= 1000 ? 0 : ms)) as never);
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

  it('covers every type that takes a definition as text', () => {
    const { types } = JSON.parse(
      readFileSync('tests/fixtures/cfn-registry-top-level-properties.json', 'utf8')
    ) as { types: Record<string, string[][]> };
    const takesText = Object.entries(types)
      .filter(([, paths]) =>
        paths.some(([key]) => key === 'DefinitionString' || key === 'DefinitionSubstitutions')
      )
      .map(([type]) => type);
    expect(takesText).toContain('AWS::StepFunctions::StateMachine');
    for (const type of takesText) {
      const own = Object.values(SHAPES).filter(({ route }) => route.type === type);
      const keys = own.flatMap(({ declare }) => Object.keys(declare('v')));
      const declarable = types[type]!.map(([key]) => key!).filter((key) => key.startsWith('Definition'));
      expect([...new Set(keys)].sort(), type).toEqual(declarable.sort());
    }
  });

  interface Verdict {
    output: string;
    exit: number;
    isDrifted: boolean;
    cause: string | undefined;
  }
  const verdictOf = async (h: MovedHarness, route: Route, state: StackState): Promise<Verdict> => {
    exitSpy.mockClear();
    const output = await drift(h, route, state, ['--json']);
    const parsed = JSON.parse(output) as Bag;
    const report = (Array.isArray(parsed) ? parsed[0] : parsed) as Bag;
    const own = (list: Bag[] | undefined): Bag | undefined =>
      list?.find(({ logicalId }) => logicalId === 'R');
    return {
      output,
      exit: (exitSpy.mock.calls[0]?.[0] as number | undefined) ?? 0,
      isDrifted: own(report['drifted']) !== undefined,
      cause: own(report['notCompared'])?.['cause'] as string | undefined,
    };
  };

  it.each(ROWS)('%s, %s: an edit is shown, or named as not compared', async (...row) => {
    const [, , shape, kind] = row;
    const h = await movedReadbackHarness(shape.route);
    await h.deploy(shape.declare(kind.value), { extra: EXTRA });
    await h.deploy(shape.declare(kind.value), { extra: EXTRA, other: 'two' });
    const live = structuredClone(h.live);
    for (const name of ['text beside the secret edited in AWS', 'public text edited in AWS']) {
      h.live = structuredClone(live);
      EDITS[name]!(h, kind.secret);
      if (JSON.stringify(h.live) === JSON.stringify(live)) continue;
      const { isDrifted, cause } = await verdictOf(h, shape.route, h.states.get(STACK)!);
      expect(isDrifted || cause !== undefined, name).toBe(true);
    }
  });

  const isTextOnCloudControl = (shape: Shape): boolean => shape.route === ROUTES.sfnCc;
  const PUBLIC_IS_APART = ROWS.filter(
    ([, kindName, shape, kind]) =>
      shape.route !== ROUTES.echo &&
      !isTextOnCloudControl(shape) &&
      // The rest of such a value stands anywhere.
      (!kindName.endsWith('ends its text') || shape === SHAPES['state machine, object']) &&
      // The deploy masks a body joined over a derived value whole.
      (typeof shape.declare(kind.value)['DefinitionString'] !== 'object' ||
        JSON.stringify(kind.value).includes('"Ref"'))
  );
  it.each(PUBLIC_IS_APART)(
    '%s, %s: an edit of the public text is still shown',
    async (...row) => {
      const [, , shape, kind] = row;
      const h = await movedReadbackHarness(shape.route);
      await h.deploy(shape.declare(kind.value), { extra: EXTRA });
      // The second save resolves nothing for `R`.
      await h.deploy(shape.declare(kind.value), { extra: EXTRA, other: 'two' });
      EDITS['public text edited in AWS']!(h, kind.secret);
      const { output, isDrifted } = await verdictOf(h, shape.route, h.states.get(STACK)!);
      expect(isDrifted).toBe(true);
      // Nothing in the record tells which text of an S3 body is public.
      if (shape !== SHAPES['state machine, S3 body and substitutions']) {
        expect(output).toContain('changed');
      }
    }
  );

  // The other two hold it at a place of the template, as any property does.
  const RENDERED = Object.entries(SHAPES).filter(
    ([name, { route }]) =>
      route !== ROUTES.echo &&
      name !== 'state machine, object' &&
      name !== 'state machine on Cloud Control, text'
  );
  it.each(RENDERED)(
    '%s: an empty NoEcho value hides nothing',
    async (...row) => {
      const [, shape] = row;
      const h = await movedReadbackHarness(shape.route);
      const properties = shape.declare({ Ref: 'Pe' });
      await h.deploy(properties, { extra: EXTRA });
      await h.deploy(properties, { extra: EXTRA, other: 'two' });
      const live = structuredClone(h.live);
      const state = h.states.get(STACK)!;
      expect(await verdictOf(h, shape.route, state)).toMatchObject({ exit: 0, isDrifted: false });
      for (const name of ['text beside the secret edited in AWS', 'public text edited in AWS']) {
        h.live = structuredClone(live);
        EDITS[name]!(h, '');
        expect((await verdictOf(h, shape.route, state)).isDrifted, name).toBe(true);
      }
    }
  );

  describe('a snapshot an earlier version masked in part', () => {
    const TWO = {
      'Fn::Join': [
        '',
        ['{"long":"', { Ref: 'Pw' }, '","short":"n ', { Ref: 'Pin' }, '","plain":"as-is"}'],
      ],
    };
    const LITERAL = {
      'Fn::Join': ['', ['{"note":"*** n ***","short":"', { Ref: 'Pin' }, '","plain":"as-is"}']],
    };
    it.each([
      ['beside a longer secret', TWO, { long: '***', short: 'n k9X', plain: 'as-is' }],
      ['beside a public ***', LITERAL, { note: '*** n ***', short: 'k9X', plain: 'as-is' }],
    ])('%s: drift hides the short one and names the definition', async (_name, body, old) => {
      const shape: Shape = { route: ROUTES.sfn, declare: () => ({ DefinitionString: body }) };
      const h = await movedReadbackHarness(shape.route);
      await h.deploy(shape.declare(undefined), { extra: EXTRA });
      const state = h.states.get(STACK)!;
      const record = state.resources['R']!;
      const proven = record.observedProperties!['Definition'] as Bag;
      expect(proven).toMatchObject({ short: '***', plain: 'as-is' });
      expect(record.provenDefinitionHash).toMatch(/^[0-9a-f]{64}$/);

      for (const hash of [undefined, record.provenDefinitionHash]) {
        record.observedProperties = { ...record.observedProperties, Definition: old };
        if (hash === undefined) delete record.provenDefinitionHash;
        else record.provenDefinitionHash = hash;
        const leaks = await leaksOfDrift(h, shape, KINDS['short NoEcho parameter']!, state);
        expect(leaks.filter((leak) => !leak.endsWith('state'))).toEqual([]);
        EDITS['public text edited in AWS']!(h, '');
        expect(await verdictOf(h, shape.route, state)).toMatchObject({
          exit: 2,
          cause: 'uncertifiedBaseline',
        });
      }
    });
  });

  it('keeps showing edits after an accept', async () => {
    const h = await movedReadbackHarness(ROUTES.sfn);
    const edited = (change: (body: Bag) => void) => (): void => {
      const body = JSON.parse(h.live.definition!) as Bag;
      change(body);
      h.live.definition = JSON.stringify(body);
    };
    const accept = async (state: StackState): Promise<StackState> => {
      await drift(h, ROUTES.sfn, state, ['--accept', '--yes']);
      return structuredClone(mockSaveState.mock.calls[0]![2]);
    };
    const start = edited((body) => (body['StartAt'] = 'B'));

    // The member that held the secret is removed, with no snapshot before it.
    await h.deploy(text(ROUTES.sfn).declare(ref('long')), { capture: false, extra: EXTRA });
    edited((body) => delete body['States']['A']['Result']['token'])();
    const removed = await accept(h.states.get(STACK)!);
    expect(removed.resources['R']!.observedProperties!['Definition']).toMatchObject({ StartAt: 'A' });
    start();
    expect((await verdictOf(h, ROUTES.sfn, removed)).output).toContain('StartAt');
  });

  it('sends the declared value back on a revert, and never the mask', async () => {
    const h = await movedReadbackHarness(ROUTES.sfn);
    const start = async (value: unknown): Promise<unknown[]> => {
      await h.deploy(textFilled(ROUTES.sfn).declare(value), { extra: EXTRA });
      EDITS['public text edited in AWS']!(h, '');
      h.sent.length = 0;
      await drift(h, ROUTES.sfn, h.states.get(STACK)!, ['--revert', '--yes']);
      return h.sent.map((input) => (input as Bag)['definition']);
    };
    exitSpy.mockClear();
    expect(await start(ref('pin'))).toEqual([asl('x-q7Z-y')]);
    expect(exitSpy.mock.calls).toEqual([]);
    for (const value of [piece(ref('long')), { Ref: 'Pin' }]) {
      expect(JSON.stringify(await start(value))).not.toContain('***');
    }
  });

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
      expect((await verdictOf(h, shape.route, state)).isDrifted).toBe(false);

      await h.deploy(shape.declare(kind.value), { extra: EXTRA, other: 'two' });
      expect(shows(h.states.get(STACK), kind.secret)).toBe(false);
    }
  );
});
