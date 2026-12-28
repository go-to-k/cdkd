import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const log = vi.hoisted(() => ({ lines: [] as string[] }));
const VALUES = vi.hoisted(
  () =>
    ({ long: 'alphaalpha-alphaone', pin: 'q7Z', digits: '907531', digitpiece: 'user-907531', shortpiece: 'someuser-w6V', breaker: 'q","leak":"tail9999', port: '5432', shortport: '80', flag: 'true', portpiece: 'x-5432', newline: 'a\nleak: tail7777', float: '17.50', negative: '-4417', long6: '640917', word: 'yes' }) as Record<string, string>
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
    ssm: {
      send: async (command: { input: { Name: string } }) => ({
        Parameter: { Name: command.input.Name, Value: VALUES[command.input.Name], Type: 'SecureString', Version: 1 },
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
  ...(await importOriginal<typeof import('../../../src/provisioning/provider-registry.js')>()),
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

import { withDefinitionsMasked } from '../../../src/deployment/secret-redaction/off-template-echo.js';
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
    Pn: { Type: 'String', NoEcho: true, Default: 'a\nleak: tail6666' },
    Pport: { Type: 'String', NoEcho: true, Default: '5432' },
    Pflag: { Type: 'String', NoEcho: true, Default: 'true' },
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
/** A document of another type, by how its reader gives it back. */
const reread = (read: (content: any) => unknown): Route => ({
  type: 'AWS::Bedrock::Prompt',
  provisionedBy: 'cc-api',
  render: ({ Content, ...rest }) => ({ ...rest, Content: read(Content) }),
});
const inObject = (value: unknown): unknown =>
  JSON.parse(asl('@'), (_key, item) =>
    item === '@' ? { 'Fn::Join': ['', ['x-', value, '-y']] } : item
  );
const YAML_BODY = stringifyYaml(JSON.parse(asl('x-@-y')));
const policyOf = (value: unknown): Bag => {
  const body = JSON.stringify({
    Version: '2012-10-17',
    Statement: [{ Sid: 'x-@-y', Action: ['s3:GetObject'], Resource: 'as-is' }],
  });
  return {
    Content: typeof value === 'string' ? body.replace('@', value) : joined(value, body),
  };
};
const DOCUMENTS: Record<string, Shape> = {
  'SSM document, JSON': {
    route: ROUTES.document,
    declare: (value) => ({ Content: folded(value) }),
  },
  'SSM document, JSON with Fn::Join': {
    route: ROUTES.document,
    declare: (value) => ({ Content: joined(value), DocumentFormat: 'JSON' }),
  },
  'SSM document, YAML': {
    route: ROUTES.document,
    declare: (value) => ({
      Content:
        typeof value === 'string' ? YAML_BODY.replace('@', value) : joined(value, YAML_BODY),
      DocumentFormat: 'YAML',
    }),
  },
  'SSM document, YAML list': {
    route: ROUTES.document,
    declare: (value) => ({
      Content:
        typeof value === 'string'
          ? `schemaVersion: '2.2'\nl: [a, "x-${value}-y", as-is]\n`
          : joined(value, `schemaVersion: '2.2'\nl: [a, "x-@-y", as-is]\n`),
      DocumentFormat: 'YAML',
    }),
  },
  'policy the service completes': {
    route: reread((content) => {
      const policy = JSON.parse(content);
      return { Id: 'default', ...policy, Statement: [...policy.Statement, { Sid: 'Own' }] };
    }),
    declare: (value) => policyOf(value),
  },
  'policy the service shortens': {
    route: reread((content) => {
      const { Statement, ...policy } = JSON.parse(content);
      const [{ Action, ...only }] = Statement;
      return { ...policy, Statement: { ...only, Action: Action[0] } };
    }),
    declare: (value) => policyOf(value),
  },
  'SSM document, object': {
    route: ROUTES.document,
    declare: (value) => ({ Content: inObject(value) }),
  },
  'SSM document, text': {
    route: ROUTES.document,
    declare: (value) => ({ Content: folded(value), DocumentFormat: 'TEXT' }),
  },
  'document spelled anew': {
    route: reread((content) => JSON.stringify(JSON.parse(content), null, 2)),
    declare: (value) => ({ Content: folded(value) }),
  },
  'object read back as text': {
    route: reread((content) => JSON.stringify(content)),
    declare: (value) => ({ Content: inObject(value) }),
  },
  'documents in a named list': {
    route: reread((content) =>
      content.map((item: Bag) => ({ ...item, Doc: JSON.parse(item['Doc']) }))
    ),
    declare: (value) => ({ Content: [{ Name: 'p', Doc: folded(value) }] }),
  },
  'documents in a list without names': {
    route: reread((content) => content.map((item: Bag) => ({ Doc: JSON.parse(item['Doc']) }))),
    declare: (value) => ({ Content: [{ Doc: asl('other') }, { Doc: folded(value) }] }),
  },
};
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

/** Edits in AWS after which the secret stands where the record has none. */
const move =
  (change: (body: Bag) => void) =>
  (h: MovedHarness): void => {
    const edit = (body: string): string => {
      const parsed = parseYaml(body) as Bag;
      change(parsed);
      return JSON.stringify(parsed);
    };
    if (h.live.definition !== undefined) h.live.definition = edit(h.live.definition);
    const { model } = h.live;
    if (typeof model?.['DefinitionString'] === 'string') {
      model['DefinitionString'] = edit(model['DefinitionString']);
    } else if (model?.['Definition'] !== undefined) change(model['Definition'] as Bag);
    else if (typeof model?.['Content'] === 'string') model['Content'] = edit(model['Content']);
    else if (Array.isArray(model?.['Content'])) change(model['Content'].at(-1).Doc);
  };
const MOVES: Record<string, (h: MovedHarness, secret: string) => void> = {
  'state renamed': move(({ States }) => {
    States.Ren = States.A;
    delete States.A;
  }),
  'state copied': move(({ States }) => {
    States.Ren = structuredClone(States.A);
  }),
  'state copied, text beside changed': move(({ States }) => {
    States.Ren = { Comment: String(States.A.Result.token).replace('x-', 'w ') };
  }),
  'state renamed and another put in its place': move(({ States }) => {
    States.Ren = States.A;
    States.A = { Type: 'Pass', Result: { token: 'x-other-y', plain: 'as-is' }, End: true };
  }),
  'member renamed': move(({ States: { A } }) => {
    A.Result.moved = A.Result.token;
    delete A.Result.token;
  }),
  'members swapped': move(({ States: { A } }) => {
    [A.Result.token, A.Result.plain] = [A.Result.plain, A.Result.token];
  }),
  'member moved over public text': move(({ States: { A } }) => {
    A.Result.plain = A.Result.token;
    delete A.Result.token;
  }),
  'member copied over public text': move(({ States: { A } }) => {
    A.Result.plain = A.Result.token;
  }),
  ...Object.fromEntries(
    (
      [
        ['copied into a key', false, (result, key) => (result[key] = 1)],
        ['moved into a key', true, (result, key) => (result[key] = 1)],
        ['copied into a key without a value', false, (result, key) => (result[key] = '')],
        ['copied into a key of a new object', false, (result, key) => (result.o = { [key]: null })],
      ] as [string, boolean, (result: Bag, key: string) => void][]
    ).map(([name, isMoved, put]) => [
      `value ${name}`,
      (h: MovedHarness, secret: string): void =>
        move(({ States: { A } }) => {
          if (!shows(h.live, secret)) return;
          // Escaped, a value that would end its text stands there whole.
          const { token } = A.Result;
          put(A.Result, `k-${shows(token, secret) ? token.slice(2, -2) : secret}`);
          if (isMoved) delete A.Result.token;
        })(h),
    ])
  ),
  'value copied alone over public text': (h, secret) =>
    move(({ States: { A } }) => {
      // A flow with an object body holds the placeholder, not the value.
      if (!shows(h.live, secret)) return;
      A.Result.plain = secret;
    })(h),
  'member moved up': move((body) => {
    body['StartAt'] = body['States'].A.Result.token;
    delete body['States'].A.Result;
  }),
  'member put in a list': move(({ States: { A } }) => {
    A.Result = [{ first: 1 }, A.Result];
  }),
  'list item inserted': move(({ States: { A } }) => {
    if (Array.isArray(A.Result.listed)) A.Result.listed.unshift('new');
    else A.Result.listed = ['new', A.Result.token];
  }),
};

/** A time may spell the digits of a secret by chance. */
const withoutTimes = (key: string, value: unknown): unknown =>
  key === 'lastModified' || key === 'timestamp' || key === 'provenDefinitionHash' ? undefined : value;
const shows = (value: unknown, secret: string): boolean =>
  (typeof value === 'string' ? value : (JSON.stringify(value, withoutTimes) ?? '')).includes(secret);

describe('a secret in a definition the service reads back rendered', () => {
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
    return (await runDrift(['s', ...mode])).output;
  };

  /** Every place that shows the secret, over every edit and every form of the command. */
  const leaksOfDrift = async (
    h: MovedHarness,
    { route }: Shape,
    kind: Kind,
    state: StackState,
    edits = EDITS
  ): Promise<string[]> => {
    const leaks: string[] = [];
    const live = structuredClone(h.live);
    for (const [name, edit] of Object.entries(edits)) {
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

  const DOCUMENT_ROWS = Object.entries(DOCUMENTS).flatMap(([shapeName, shape]) =>
    Object.entries(KINDS).map(([kindName, kind]) => [shapeName, kindName, shape, kind] as const)
  );
  const ROWS = Object.entries(SHAPES).flatMap(([shapeName, shape]) =>
    Object.entries(KINDS)
      // A value of under four characters is searched for in a definition only.
      .filter(([kind]) => shape.route !== ROUTES.echo || !kind.startsWith('short'))
      .map(([kindName, kind]) => [shapeName, kindName, shape, kind] as const)
  );

  it.each([...ROWS, ...DOCUMENT_ROWS])('%s, %s: a deploy saves no secret and drift prints none', async (...row) => {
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

  const HIDDEN_PLACES: Record<string, string> = {
    'a JSON key': '{"plain":"as-is","k-@":1}',
    'a nested JSON key': '{"plain":"as-is","l":[{"k-@":{"a":"b"}}]}',
    'a YAML key': 'plain: as-is\nk-@: 1\n',
    'a quoted YAML key': 'plain: as-is\nm:\n  "k-@": [1]\n',
    'a YAML comment': '# @\nplain: as-is\n',
    'a member another one replaces': '{"plain":"@","plain":"as-is"}',
  };
  it('compares a document with a reference in a YAML comment only', async () => {
    const h = await movedReadbackHarness(ROUTES.document);
    const properties = { Content: `# ${ref('pin')}\nplain: as-is\n`, DocumentFormat: 'YAML' };
    for (const other of ['one', 'two', 'three']) await h.deploy(properties, { other });
    EDITS['public text edited in AWS']!(h, '');
    expect((await verdictOf(h, ROUTES.document, h.states.get(STACK)!)).isDrifted).toBe(true);
  });

  it.each(Object.keys(KINDS))('reports a member AWS adds beside a masked %s', async (name) => {
    const h = await movedReadbackHarness(ROUTES.document);
    for (const other of ['one', 'two']) {
      await h.deploy({ Content: joined(KINDS[name]!.value) }, { extra: EXTRA, other });
    }
    const state = h.states.get(STACK)!;
    editLive(h, (t) => t.replace('{', '{"Comment":"added-in-aws",'));
    const { isDrifted } = await verdictOf(h, ROUTES.document, state);
    expect(isDrifted).toBe(!name.includes('ends its text'));
  });

  it('saves a document whose alias stands inside its own anchor', async () => {
    const h = await movedReadbackHarness(ROUTES.document);
    const Content = `plain: as-is\na: &x\n  token: ${ref('pin')}\n  own: *x\n`;
    // The reader gives the text back, as it holds no tree JSON can spell.
    (h.provider as Bag)['readCurrentState'] = async () => ({ Name: 'd', Content: h.live.definition });
    await h.deploy({ Content, DocumentFormat: 'YAML' });
    expect(h.states.get(STACK)!.resources['R']!.observedProperties).toBeDefined();
    expect(shows(h.states.get(STACK), VALUES['pin']!)).toBe(false);
  });

  const NEWLINE_KINDS: Record<string, Kind> = {
    'value that holds a line': { value: ref('newline'), secret: 'tail7777', rotates: 'newline' },
    'NoEcho value that holds a line': { value: { Ref: 'Pn' }, secret: 'tail6666' },
  };
  const KEY_ROWS = Object.entries(HIDDEN_PLACES).flatMap(([place, body]) =>
    Object.entries({ ...KINDS, ...NEWLINE_KINDS })
      // Elsewhere such a value makes the text no document, which the service refuses.
      .filter(([kind]) => !/ends its text|holds a line/.test(kind) || place === 'a YAML comment')
      .map(([kindName, kind]) => [place, kindName, body, kind] as const)
  );
  it.each(KEY_ROWS)('a secret in %s of a document, %s: nothing shows it', async (...row) => {
    const [place, , body, kind] = row;
    const h = await movedReadbackHarness(ROUTES.document);
    const declare = (): Bag => ({
      Name: 'n',
      Content:
        typeof kind.value === 'string' ? body.replace('@', kind.value) : joined(kind.value, body),
      DocumentFormat: place.includes('YAML') ? 'YAML' : 'JSON',
    });
    await h.deploy(declare(), { extra: EXTRA });
    await h.deploy(declare(), { extra: { ...EXTRA, Description: 'd' }, other: 'two' });
    const state = h.states.get(STACK)!;
    expect(shows(state, kind.secret)).toBe(false);
    expect(shows(h.journal, kind.secret)).toBe(false);
    const { exit, isDrifted } = await verdictOf(h, ROUTES.document, state);
    expect({ exit, isDrifted }).toEqual({ exit: 0, isDrifted: false });
    const editKeys =
      (edit: (key: string) => string) =>
      ({ live }: MovedHarness): void => {
        const walk = (value: unknown): unknown => {
          if (Array.isArray(value)) return value.map(walk);
          if (value === null || typeof value !== 'object') return value;
          return Object.fromEntries(Object.entries(value).map(([k, v]) => [edit(k), walk(v)]));
        };
        const parsed = parseYaml(live.definition!, { uniqueKeys: false });
        live.definition = JSON.stringify(walk(parsed));
      };
    const edits = {
      ...EDITS,
      'key changed': editKeys((key) => key.replace('k-', 'n-')),
      'key replaced': editKeys((key) => (key.startsWith('k-') ? 'other' : key)),
    };
    const shape = { route: ROUTES.document, declare };
    expect(await leaksOfDrift(h, shape, kind, state, edits)).toEqual([]);
    const old = await savedInClear(h, ROUTES.document, state);
    expect((await verdictOf(h, ROUTES.document, old)).isDrifted).toBe(false);
    expect(await leaksOfDrift(h, shape, kind, old, edits)).toEqual([]);
    expect(await leaksOfSaves(h, declare, kind.secret, old)).toEqual([]);
  });

  const SHOWN = ROWS.filter(([, , shape]) => shape.route !== ROUTES.echo);
  // The others are lists and maps as any property is.
  const TEXT_IN_STATE = DOCUMENT_ROWS.filter(([name]) => !/object$|without names|YAML list|policy/.test(name));
  it.each([...SHOWN, ...TEXT_IN_STATE])('%s, %s: drift prints none that moved in AWS', async (...row) => {
    const [, , shape, kind] = row;
    const leaks: string[] = [];
    for (const capture of [true, false]) {
      const h = await movedReadbackHarness(shape.route);
      await h.deploy(shape.declare(kind.value), { capture, extra: EXTRA });
      const state = h.states.get(STACK)!;
      const live = structuredClone(h.live);
      const found = await leaksOfDrift(h, shape, kind, state, MOVES);
      leaks.push(...found.map((leak) => `capture ${capture}: ${leak}`));
      for (const [name, edit] of Object.entries(MOVES)) {
        h.live = structuredClone(live);
        edit(h, kind.secret);
        if (JSON.stringify(h.live) === JSON.stringify(live)) continue;
        const { isDrifted, cause } = await verdictOf(h, shape.route, state);
        // Without a snapshot, drift compares only what the template declares.
        if (capture && !isDrifted && cause === undefined) leaks.push(`${name}: silent`);
      }
    }
    expect(leaks).toEqual([]);
  });

  it.each(SHOWN)('%s, %s: a removed member is reported or named', async (...row) => {
    const [, , shape, kind] = row;
    // Without a snapshot, only this route compares a definition under the key it reads back.
    const isCompared = shape.route === ROUTES.sfn && !('DefinitionS3Location' in shape.declare('v'));
    for (const capture of isCompared ? [true, false] : [true]) {
      const h = await movedReadbackHarness(shape.route);
      await h.deploy(shape.declare(kind.value), { capture, extra: EXTRA });
      move(({ States: { A } }) => {
        delete A.Result.token;
      })(h);
      const { isDrifted, cause } = await verdictOf(h, shape.route, h.states.get(STACK)!);
      expect(isDrifted || cause !== undefined, `capture ${capture}`).toBe(true);
    }
  });

  // The version before this one compared these as incomplete already.
  const INCOMPLETE: Record<string, string[]> = {
    'flow, S3 body and substitutions': ['base64'],
    'state machine on Cloud Control, S3 body and substitutions': ['base64'],
    'state machine, text': ['value that ends its text'],
    'state machine, Fn::Join': ['whole', 'short', 'digits', 'value that ends its text'],
    'state machine, Fn::Join with a list': ['whole', 'short', 'digits', 'value that ends its text'],
    'state machine, text and substitutions': ['value that ends its text'],
    'state machine, object and substitutions': ['value that ends its text'],
    'flow, text': [
      'piece',
      'joined piece',
      'digit piece',
      'base64',
      'NoEcho parameter',
      'short piece',
      'value that ends its text',
    ],
    'flow, Fn::Join': [
      'whole',
      'piece',
      'joined piece',
      'short',
      'digits',
      'digit piece',
      'base64',
      'NoEcho parameter',
      'short piece',
      'value that ends its text',
    ],
    'flow, text and substitutions': ['base64', 'value that ends its text'],
    'state machine on Cloud Control, text and substitutions': [
      'base64',
      'NoEcho parameter',
      'NoEcho value that ends its text',
    ],
  };
  /** The state after `--accept` saved an edit of a property that holds no secret. */
  const acceptedBeside = async (h: MovedHarness, route: Route, state: StackState): Promise<StackState> => {
    const provider = h.provider as ResourceProvider;
    const read = provider.readCurrentState!.bind(provider);
    const key =
      route.type === 'AWS::StepFunctions::StateMachine'
        ? 'RoleArn'
        : route.type === 'AWS::SSM::Document'
          ? 'DocumentType'
          : 'Name';
    provider.readCurrentState = async (...args) => ({
      ...((await read(...args)) as Bag),
      [key]: 'edited',
    });
    await drift(h, route, state, ['--accept', '--yes']);
    const saved = mockSaveState.mock.calls.at(-1)?.[2];
    expect(saved?.resources['R']!.observedProperties![key]).toBe('edited');
    return saved!;
  };
  /** An accept beside these masks what the declared document does not spell. */
  const MASKED_BY_ACCEPT: Record<string, string[]> = {
    'object read back as text': ['whole', 'digits'],
  };
  it.each([...SHOWN, ...DOCUMENT_ROWS])('%s, %s: an unchanged stack keeps its exit code', async (...row) => {
    const [shapeName, kindName, shape, kind] = row;
    const h = await movedReadbackHarness(shape.route);
    const exit = INCOMPLETE[shapeName]?.includes(kindName) ? 2 : 0;
    const verdicts: Record<string, unknown> = {};
    const note = async (save: string, state: StackState): Promise<void> => {
      const { exit: own, isDrifted } = await verdictOf(h, shape.route, state);
      verdicts[save] = { exit: own, isDrifted };
      expect(shows(state, kind.secret), save).toBe(false);
    };
    for (const other of ['one', 'two', 'three']) {
      await h.deploy(shape.declare(kind.value), { extra: EXTRA, other });
      await note(other, h.states.get(STACK)!);
    }
    await note('accept', await acceptedBeside(h, shape.route, h.states.get(STACK)!));
    const same = { exit, isDrifted: false };
    const accept = MASKED_BY_ACCEPT[shapeName]?.includes(kindName) ? { ...same, exit: 2 } : same;
    expect(verdicts).toEqual({ one: same, two: same, three: same, accept });
  });

  // Without a snapshot the template is all there is to compare, and this service returns more or less.
  const REWRITTEN = /^policy the service/;
  it.each(DOCUMENT_ROWS)('%s, %s: an unchanged stack without a snapshot is no drift', async (...row) => {
    const [shapeName, , shape, kind] = row;
    const h = await movedReadbackHarness(shape.route);
    await h.deploy(shape.declare(kind.value), { capture: false, extra: EXTRA });
    const { exit, isDrifted } = await verdictOf(h, shape.route, h.states.get(STACK)!);
    const isHeldAsMask = h.states.get(STACK)!.resources['R']!.properties!['Content'] === '***';
    if (REWRITTEN.test(shapeName) && !isHeldAsMask) return;
    expect({ exit, isDrifted }).toEqual({ exit: 0, isDrifted: false });
  });

  it.each(['Inputs', 'Outputs', 'InputVariables', 'StopSequences'])(
    'an empty list of %s, which only the service adds, leaves the flow comparable',
    async (added) => {
      const route: Route = {
        ...ROUTES.flow,
        render: (sent) => {
          const model = ROUTES.flow.render(sent as never) as Bag;
          model['Definition'].States.A[added] = [];
          return model;
        },
      };
      for (const [name, kind] of Object.entries(KINDS)) {
        if (name.endsWith('ends its text') || name === 'base64') continue;
        const h = await movedReadbackHarness(route);
        const shape = textFilled(route);
        for (const other of ['one', 'two']) {
          await h.deploy(shape.declare(kind.value), { extra: EXTRA, other });
          const state = h.states.get(STACK)!;
          expect(shows(state, kind.secret), name).toBe(false);
          expect((await verdictOf(h, route, state)).exit, `${name} ${other}`).toBe(0);
        }
        editLive(h, (t) => t.split('as-is').join('changed'));
        const { isDrifted } = await verdictOf(h, route, h.states.get(STACK)!);
        expect(isDrifted, name).toBe(true);
      }
    }
  );

  /** The secret by the scalar AWS returns it as. */
  const SCALARS: Record<string, string> = {
    'short number': 'shortport',
    'four digits': 'port',
    'six digits': 'long6',
    float: 'float',
    'negative number': 'negative',
    boolean: 'flag',
  };
  const SCALAR_KINDS: Record<string, (name: string) => unknown> = {
    secretsmanager: ref,
    'ssm-secure': (name) => `{{resolve:ssm-secure:${name}}}`,
    'ssm SecureString': (name) => `{{resolve:ssm:${name}}}`,
    'Fn::Join of one part': (name) => ({ 'Fn::Join': ['', [ref(name)]] }),
    'Fn::Sub': (name) => ({ 'Fn::Sub': ref(name) }),
    NoEcho: (name) => ({ Ref: `P${name}` }),
    piece: (name) => ({ 'Fn::Select': [1, { 'Fn::Split': ['|', ref(`${name}|piece`)] }] }),
  };
  const SCALAR_EXTRA = {
    Parameters: Object.fromEntries(
      Object.values(SCALARS).map((name) => [
        `P${name}`,
        { Type: 'String', NoEcho: true, Default: VALUES[name] },
      ])
    ),
  };
  const PLACES: Record<string, (value: unknown) => Bag> = {
    'a property': (value) => ({ Port: value }),
    'a map': (value) => ({ Rule: { FromPort: value, Text: 'as-is' } }),
    'a named list': (value) => ({ Rules: [{ Name: 'a', FromPort: value }, { Name: 'b' }] }),
    'a list': (value) => ({ Ports: [value, 'as-is'] }),
    'a list without names': (value) => ({ Rules: [{ Own: [{ FromPort: value }], Text: 'as-is' }] }),
  };
  const scalarRoute = (text: string): Route => ({
    type: 'AWS::Bedrock::Prompt',
    provisionedBy: 'cc-api',
    render: (sent) =>
      JSON.parse(JSON.stringify(sent), (_key, item) =>
        item === text ? (JSON.parse(text) as unknown) : item
      ) as Bag,
  });
  const SCALAR_ROWS = Object.keys(SCALARS).flatMap((scalar) =>
    Object.keys(SCALAR_KINDS).flatMap((kind) =>
      Object.keys(PLACES).map((place) => [scalar, kind, place] as const)
    )
  );
  beforeEach(() => {
    for (const name of Object.values(SCALARS)) VALUES[`${name}|piece`] = `x|${VALUES[name]}`;
  });
  /** Whether a number or boolean, or a text around it, is the secret. */
  const holdsScalar = (value: unknown, secret: string): boolean =>
    Array.isArray(value)
      ? value.some((item) => holdsScalar(item, secret))
      : value !== null && typeof value === 'object'
        ? Object.values(value).some((item) => holdsScalar(item, secret))
        : [secret, String(JSON.parse(secret))].includes(String(value));
  it.each(SCALAR_ROWS)('%s, %s in %s: nothing saves it, and only an edit is drift', async (scalar, kind, place) => {
    const secret = VALUES[SCALARS[scalar]!]!;
    const route = scalarRoute(secret);
    const h = await movedReadbackHarness(route);
    const properties = PLACES[place]!(SCALAR_KINDS[kind]!(SCALARS[scalar]!));
    const wrong: string[] = [];
    const check = async (save: string, state: StackState): Promise<void> => {
      const { observedProperties } = state.resources['R']!;
      if (observedProperties === undefined) wrong.push(`${save}: no snapshot`);
      if (holdsScalar(observedProperties, secret)) wrong.push(`${save}: saved`);
      const { exit, isDrifted } = await verdictOf(h, route, state);
      if (exit !== 0 || isDrifted) wrong.push(`${save}: exit ${exit}`);
    };
    for (const other of ['one', 'two', 'three']) {
      await h.deploy(properties, { extra: SCALAR_EXTRA, other });
      await check(other, h.states.get(STACK)!);
    }
    const state = h.states.get(STACK)!;
    const provider = h.provider as ResourceProvider;
    const read = provider.readCurrentState;
    await check('accept', await acceptedBeside(h, route, state));
    provider.readCurrentState = read;
    const live = h.live.model!;
    const isKept = !['NoEcho', 'piece'].includes(kind);
    const edits: Record<string, [Bag, boolean]> = {
      // `***` tells nothing of the value it stands for.
      'the value': [
        JSON.parse(JSON.stringify(live).replace(String(JSON.parse(secret)), '9191')) as Bag,
        isKept,
      ],
      // A masked value in a list without names masks each item.
      'its neighbour': [
        JSON.parse(JSON.stringify(live).replace('as-is', 'changed')) as Bag,
        isKept || place !== 'a list',
      ],
    };
    for (const [name, [edited, isSeen]] of Object.entries(edits)) {
      if (JSON.stringify(edited) === JSON.stringify(live)) continue;
      h.live.model = edited;
      for (const mode of MODES) {
        h.live.model = structuredClone(edited);
        const at = `${name} ${mode[0] ?? 'plain'}`;
        exitSpy.mockClear();
        const output = await drift(h, route, state, mode);
        if (mode[0] === '--revert' && isKept) {
          const exit = exitSpy.mock.calls[0]?.[0] ?? 0;
          if (exit !== 0) wrong.push(`${at}: exit ${String(exit)}`);
        }
        if (mode[0] === '--json' && isSeen && !output.includes('"awsValue"')) wrong.push(`${at}: silent`);
        // A digit or word this short stands in any text.
        if (scalar !== 'short number' && scalar !== 'boolean') {
          const text = String(JSON.parse(secret));
          if (output.includes(text)) wrong.push(`${at}: output`);
          if (log.lines.some((line) => line.includes(text))) wrong.push(`${at}: log`);
        }
        const saved = mockSaveState.mock.calls.at(-1)?.[2] as StackState | undefined;
        if (holdsScalar(saved?.resources['R']!.observedProperties, secret)) wrong.push(`${at}: saved`);
      }
    }
    // A record of an earlier version holds what AWS returned.
    h.live.model = live;
    const old = structuredClone(state);
    old.resources['R']!.observedProperties = structuredClone(live);
    delete old.resources['R']!.observedMaskedLeaves;
    h.states.set(STACK, old);
    h.refuse = true;
    h.journal.length = 0;
    await h.deploy({ ...properties, Extra: 'x' }, { extra: SCALAR_EXTRA, other: 'four' }).catch(() => undefined);
    h.refuse = false;
    if (h.journal.length === 0) wrong.push('refused: no journal');
    for (const [, record] of recordsIn(h.journal)) {
      if (holdsScalar(record['observedProperties'], secret)) wrong.push('refused: journal');
    }
    h.states.set(STACK, structuredClone(old));
    await h.deploy(properties, { extra: SCALAR_EXTRA, other: 'five' });
    await check('healed', h.states.get(STACK)!);
    expect([...new Set(wrong)]).toEqual([]);
  });

  const VALUE_LISTS: Record<string, (items: Bag[]) => Bag> = {
    'AWS::ECS::TaskDefinition': (items) => ({
      ContainerDefinitions: [{ Name: 'c', Image: 'i', Environment: items }],
    }),
    'AWS::ElasticBeanstalk::Environment': (items) => ({
      ApplicationName: 'a',
      OptionSettings: items.map(({ Name, Value }) => ({ Namespace: 'n', OptionName: Name, Value })),
    }),
    'AWS::Amplify::App': (items) => ({ Name: 'a', EnvironmentVariables: items }),
  };
  it.each(
    Object.keys(VALUE_LISTS).flatMap((type) =>
      [[], ['long'], ['port'], ['port', 'long']].map((secrets) => [type, secrets] as const)
    )
  )('%s with the secrets %j in a list: a number beside them is no drift', async (type, secrets) => {
    const declare = VALUE_LISTS[type]!;
    const asRead = (value: unknown): unknown =>
      JSON.parse(JSON.stringify(value), (_key, item: unknown) =>
        typeof item === 'number' ? String(item) : item
      ) as unknown;
    const h = await movedReadbackHarness({
      type,
      provisionedBy: 'cc-api',
      render: (sent) => asRead(sent) as Bag,
    });
    const items = [
      ...secrets.map((name) => ({ Name: `Z${name}`, Value: ref(name) as unknown })),
      { Name: 'B', Value: 3000 },
      { Name: 'A', Value: '007' },
    ];
    await h.deploy(declare(items), { capture: false });
    const state = h.states.get(STACK)!;
    const route = { type, provisionedBy: 'cc-api', render: (sent: Bag) => sent } as Route;
    const live = h.live.model!;
    expect(await verdictOf(h, route, state)).toMatchObject({ exit: 0, isDrifted: false });
    // AWS may return the items in another order, or a literal it holds as a number.
    h.live.model = JSON.parse(JSON.stringify(live).replace('"3000"', '"3001"')) as Bag;
    expect((await verdictOf(h, route, state)).isDrifted).toBe(true);
    h.live.model = JSON.parse(JSON.stringify(live).replace('"007"', '7')) as Bag;
    expect((await verdictOf(h, route, state)).isDrifted).toBe(true);
  });

  it('takes a word for the boolean AWS returns for it', async () => {
    const route = scalarRoute('yes');
    const own: Route = {
      ...route,
      render: (sent) =>
        JSON.parse(JSON.stringify(sent), (_key, item) => (item === 'yes' ? true : item)) as Bag,
    };
    for (const capture of [true, false]) {
      const h = await movedReadbackHarness(own);
      await h.deploy({ Flag: ref('word') }, { capture, extra: EXTRA });
      const state = await acceptedBeside(h, own, h.states.get(STACK)!);
      expect(state.resources['R']!.observedProperties!['Flag']).toBe(ref('word'));
      expect(await verdictOf(h, own, state)).toMatchObject({ exit: 0, isDrifted: false });
      h.live.model = { ...h.live.model, Flag: false };
      expect((await verdictOf(h, own, state)).isDrifted).toBe(true);
    }
  });

  it.each(Object.keys(KINDS))('heals a plain text an earlier version saved with a %s', async (name) => {
    const kind = KINDS[name]!;
    const texts: [Route, (value: unknown) => Bag][] = [
      [
        ROUTES.document,
        (value) => ({ Content: { 'Fn::Join': ['', ['run x-', value, '-y now']] }, DocumentFormat: 'TEXT' }),
      ],
      [scalarRoute('""'), (value) => ({ Own: { Text: { 'Fn::Join': ['', ['run x-', value, '-y now']] } } })],
      [
        scalarRoute('""'),
        (value) => ({ Own: [{ Text: 'as-is' }, { Text: { 'Fn::Join': ['', ['run x-', value, '-y now']] } }] }),
      ],
    ];
    for (const [route, declare] of texts) {
      const h = await movedReadbackHarness(route);
      await h.deploy(declare(kind.value), { extra: EXTRA });
      const old = await savedInClear(h, route, h.states.get(STACK)!);
      expect(shows(old.resources['R']!.observedProperties, kind.secret)).toBe(true);
      if (old.resources['R']!.properties!['Own'] !== undefined && name.includes('iece')) {
        expect(shows(withDefinitionsMasked(old.resources), kind.secret)).toBe(false);
      }
      expect(await leaksOfSaves(h, () => declare(kind.value), kind.secret, old)).toEqual([]);
      const { exit, isDrifted } = await verdictOf(h, route, h.states.get(STACK)!);
      expect({ exit, isDrifted }).toEqual({ exit: 0, isDrifted: false });
    }
  });

  const LISTS: Record<string, (value: unknown) => unknown[]> = {
    texts: (value) => ['--pin', value, 'as-is'],
    'named objects': (value) => [{ Name: 'A', Value: value }, { Name: 'B', Value: 'as-is' }],
    options: (value) => [
      { Namespace: 'n', OptionName: 'A', Value: value },
      { Namespace: 'n', OptionName: 'B', Value: 'as-is' },
    ],
    'unnamed objects': (value) => [{ V: value }, { V: 'as-is' }],
    statements: (value) => [
      { Effect: 'Allow', Condition: { S: { k: value } } },
      { Effect: 'Deny', Condition: { S: { k: 'as-is' } } },
    ],
  };
  const RETURNED: Record<string, (list: unknown[]) => unknown[]> = {
    'as sent': (list) => list,
    reordered: (list) => [...list].reverse(),
    'with an item added': (list) => [
      ...list,
      JSON.parse(JSON.stringify(list[0]), (_key, item) => (typeof item === 'string' ? 'made' : item)),
    ],
    'with the value hashed': (list) => list,
  };
  it.each(Object.keys(LISTS).flatMap((list) => Object.keys(RETURNED).map((as) => [list, as] as const)))(
    'keeps a public item of a list beside a secret: %s, returned %s',
    async (list, as) => {
      const wrong: string[] = [];
      for (const [name, kind] of Object.entries(KINDS)) {
        for (const before of ['', 'pin=']) {
          const text = before + (name === 'joined piece' ? 'u:' : '') + kind.secret;
          const route: Route = {
            ...scalarRoute('""'),
            render: ({ Own, ...rest }) => ({
              ...rest,
              Own: RETURNED[as]!(
                JSON.parse(JSON.stringify(Own), (_key, item) =>
                  as === 'with the value hashed' && item === text ? '0a1b2c3d' : item
                )
              ),
            }),
          };
          const h = await movedReadbackHarness(route);
          let isPublicSaved: boolean | undefined;
          for (const other of ['one', 'two', 'three']) {
            const at = `${name}, '${before}', save ${other}`;
            const value = before === '' ? kind.value : { 'Fn::Join': ['', [before, kind.value]] };
            await h.deploy({ Own: LISTS[list]!(value) }, { extra: EXTRA, other });
            const state = h.states.get(STACK)!;
            const saved = JSON.stringify(state.resources['R']!.observedProperties);
            isPublicSaved ??= saved.includes('as-is');
            if (saved.includes('as-is') !== isPublicSaved) wrong.push(`${at}: public item hidden`);
            const live = structuredClone(h.live);
            const { exit, output } = await verdictOf(h, route, state);
            // A later save records the reference, which a hash never equals.
            if (as === 'with the value hashed' ? exit === 2 : exit !== 0) wrong.push(`${at}: ${exit}`);
            h.live = JSON.parse(JSON.stringify(live).replace('as-is', 'changed')) as typeof live;
            const edited = await verdictOf(h, route, state);
            h.live = live;
            if (edited.exit !== (isPublicSaved ? 1 : 0)) wrong.push(`${at}: edit ${edited.exit}`);
            if ([state, output, edited.output].some((shown) => shows(shown, kind.secret))) {
              wrong.push(`${at}: shown`);
            }
          }
        }
      }
      expect(wrong).toEqual([]);
    }
  );

  it('puts the reference back over a mask only where AWS returns what it resolves to', async () => {
    const route = scalarRoute('""');
    const h = await movedReadbackHarness(route);
    const own = { Own: LISTS['options']!({ 'Fn::Join': ['', ['pin=', ref('pin')]] }) };
    await h.deploy(own, { extra: EXTRA });
    const masked = structuredClone(h.states.get(STACK)!);
    (masked.resources['R']!.observedProperties!['Own'] as Bag[])[0]!.Value = '***';
    const live = JSON.stringify(h.live);
    for (const [held, recorded] of [
      ['pin=q7Z', `pin=${ref('pin')}`],
      ['pin=other', '***'],
    ] as const) {
      h.live = JSON.parse(live.replace('pin=q7Z', held)) as typeof h.live;
      h.states.set(STACK, structuredClone(masked));
      await h.deploy(own, { extra: EXTRA, other: held });
      const { Own } = h.states.get(STACK)!.resources['R']!.observedProperties as Bag;
      expect(Own[0].Value).toBe(recorded);
    }
  });

  /** Each record a journal holds. */
  const recordsIn = (value: unknown): [string, Bag][] =>
    value === null || typeof value !== 'object'
      ? []
      : Object.entries(value).flatMap(([key, item]) => [
          ...(item !== null && typeof item === 'object' && 'observedProperties' in item
            ? [[key, item as Bag] as [string, Bag]]
            : []),
          ...recordsIn(item),
        ]);

  it('shows a definition whole once a deploy takes its secret out', async () => {
    for (const shape of Object.values(SHAPES).filter(({ route }) => route !== ROUTES.echo)) {
      const h = await movedReadbackHarness(shape.route);
      await h.deploy(shape.declare({ Ref: 'Pin' }), { extra: EXTRA });
      await h.deploy(shape.declare('public'), { extra: EXTRA });
      const { observedProperties, observedMaskedLeaves } = h.states.get(STACK)!.resources['R']!;
      expect(JSON.stringify(observedProperties)).not.toContain('***');
      expect(observedMaskedLeaves).toBeUndefined();
    }
  });

  it.each([
    ['a list of digits', '[9075, 3127]', [9075, 3127]],
    ['two numbers', '9075,3127', [9075, 3127]],
  ])('masks an S3 body whole over %s outside quotes', async (_name, value, filled) => {
    const extra = {
      Parameters: { P: { Type: 'String', NoEcho: true, Default: value } },
    };
    const route: Route = {
      ...ROUTES.flow,
      render: (sent) => ({ ...ROUTES.flow.render(sent), Definition: { n: filled } }),
    };
    const own = await movedReadbackHarness(route);
    await own.deploy(s3Filled(route).declare({ Ref: 'P' }), { extra });
    expect(own.states.get(STACK)!.resources['R']!.observedProperties!['Definition']).toBe('***');
  });

  it('shows a state added in AWS while each reference is seen at its place', async () => {
    const added = move(({ States }) => {
      States.New = { Type: 'Pass', Comment: 'by hand' };
    });
    for (const shape of [
      SHAPES['state machine, text']!,
      SHAPES['state machine, text and substitutions']!,
      SHAPES['flow, object and substitutions']!,
    ]) {
      const h = await movedReadbackHarness(shape.route);
      const outputs: string[] = [];
      for (const value of [ref('pin'), { Ref: 'Pin' }]) {
        await h.deploy(shape.declare(value), { extra: EXTRA });
        added(h);
        outputs.push((await verdictOf(h, shape.route, h.states.get(STACK)!)).output);
      }
      expect(outputs[0]).toContain('by hand');
      // Only AWS could tell whether the new state repeats a value that state does not hold.
      if (shape.route === ROUTES.sfn) expect(outputs[1]).not.toContain('by hand');
    }
  });

  it('withholds an item inserted in a public list beside a NoEcho value', async () => {
    const h = await movedReadbackHarness(ROUTES.sfn);
    const properties = { DefinitionString: joined({ Ref: 'Pin' }, asl('x-@-y', { tags: ['a'] })) };
    await h.deploy(properties, { extra: EXTRA });
    move(({ States: { A } }) => {
      A.Result.tags = ['inserted', 'a'];
    })(h);
    const { output, isDrifted } = await verdictOf(h, ROUTES.sfn, h.states.get(STACK)!);
    expect(isDrifted).toBe(true);
    expect(output).not.toContain('inserted');
  });

  it('compares a flow whose object body reads back unfilled, whatever its secret holds', async () => {
    const h = await movedReadbackHarness(ROUTES.flow);
    for (const kind of [KINDS['value that ends its text']!, KINDS['NoEcho value that ends its text']!]) {
      await h.deploy(objectFilled(ROUTES.flow).declare(kind.value), { extra: EXTRA });
      const state = h.states.get(STACK)!;
      expect(state.resources['R']!.observedProperties!['Definition']).toEqual(
        h.live.model!['Definition']
      );
      EDITS['public text edited in AWS']!(h, '');
      const { exit, output } = await verdictOf(h, ROUTES.flow, state);
      expect({ exit, isShown: output.includes('changed') }).toEqual({ exit: 1, isShown: true });
    }
  });

  it.each(['--accept', '--revert'])(
    'saves no other record of an earlier version as it was, on %s',
    async (mode) => {
      const h = await movedReadbackHarness(ROUTES.sfn);
      await h.deploy(textFilled(ROUTES.sfn).declare(ref('pin')), { extra: EXTRA });
      const state = structuredClone(h.states.get(STACK)!);
      const own = state.resources['R']!;
      const old = structuredClone(own);
      old.observedProperties!['Definition'] = JSON.parse(h.live.definition!);
      delete old.provenDefinitionHash;
      state.resources['Old'] = old;
      const provider = h.provider as ResourceProvider;
      const read = provider.readCurrentState!.bind(provider);
      provider.readCurrentState = async (...args) => ({
        ...((await read(...args)) as Bag),
        RoleArn: 'arn:aws:iam::123456789012:role/other',
      });
      // A revert saves the record only when the update left something to record.
      (h.provider as ResourceProvider).update = vi.fn().mockResolvedValue({
        physicalId: own.physicalId,
        wasReplaced: false,
        leftUnsettled: ['RoleArn'],
      });
      await drift(h, ROUTES.sfn, state, [mode, '--yes']);
      expect(mockSaveState).toHaveBeenCalled();
      for (const [, , saved] of mockSaveState.mock.calls) {
        expect(shows(saved, 'q7Z')).toBe(false);
      }
    }
  );

  it('says why it does not accept a text', async () => {
    const h = await movedReadbackHarness(ROUTES.sfn);
    const body = { a: ref('pin'), b: 'as-is' };
    await h.deploy({ DefinitionString: JSON.stringify(body) }, { extra: EXTRA });
    const refusalOf = async (live: Bag): Promise<string> => {
      h.live.definition = JSON.stringify(live);
      await drift(h, ROUTES.sfn, h.states.get(STACK)!, ['--accept', '--yes']);
      return log.lines.filter((line) => line.includes('not accepting')).join();
    };
    expect(await refusalOf({ a: 'q7Z', b: 'w q7Z' })).toContain('that moved');
    expect(await refusalOf({ a: 'edited', b: 'as-is' })).toContain(
      'it carries a secret dynamic reference'
    );
  });

  it('keeps an earlier snapshot incomplete until a deploy changes the resource', async () => {
    const h = await movedReadbackHarness(ROUTES.flow);
    const properties = s3Filled(ROUTES.flow).declare(ref('pin'));
    await h.deploy(properties, { extra: EXTRA });
    const record = h.states.get(STACK)!.resources['R']!;
    record.observedProperties = structuredClone(h.live.model!);
    delete record.provenDefinitionHash;
    delete record.observedMaskedLeaves;
    const exits: number[] = [];
    const deploy = async (more: Bag, other: string): Promise<void> => {
      await h.deploy({ ...properties, ...more }, { extra: EXTRA, other });
      expect(shows(h.states.get(STACK), 'q7Z')).toBe(false);
      exits.push((await verdictOf(h, ROUTES.flow, h.states.get(STACK)!)).exit);
    };
    // This deploy resolves nothing for `R`.
    await deploy({}, 'two');
    await deploy({ Description: 'new' }, 'two');
    expect(exits).toEqual([2, 0]);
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

  it.each([...ROWS, ...DOCUMENT_ROWS])('%s, %s: an edit is shown, or named as not compared', async (...row) => {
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

  it.each(DOCUMENT_ROWS.filter(([, , { route }, { value }]) => route === ROUTES.document && typeof value === 'string'))(
    '%s, %s: an edit beside a reference is drift',
    async (...row) => {
      const [, kindName, shape, kind] = row;
      const h = await movedReadbackHarness(shape.route);
      await h.deploy(shape.declare(kind.value), { extra: EXTRA });
      const shownBefore = kindName !== 'value that ends its text' || !JSON.stringify(shape.declare('v')).includes('{');
      EDITS['public text edited in AWS']!(h, kind.secret);
      const { isDrifted, cause } = await verdictOf(h, shape.route, h.states.get(STACK)!);
      expect(shownBefore ? isDrifted : isDrifted || cause !== undefined).toBe(true);
    }
  );

  /** `state` with a snapshot that holds what AWS returned, as earlier versions left it. */
  const savedInClear = async (h: MovedHarness, route: Route, state: StackState): Promise<StackState> => {
    const old = structuredClone(state);
    const record = old.resources['R']!;
    record.observedProperties = structuredClone(
      await (h.provider as ResourceProvider).readCurrentState!('d', 'R', route.type)
    ) as Bag;
    delete record.observedMaskedLeaves;
    delete record.provenDefinitionHash;
    return old;
  };
  /** Where the copy a refused update journals and the next save of `old` show the secret. */
  const leaksOfSaves = async (
    h: MovedHarness,
    declare: () => Bag,
    secret: string,
    old: StackState
  ): Promise<string[]> => {
    const leaks: string[] = [];
    h.states.set(STACK, structuredClone(old));
    h.journal.length = 0;
    h.refuse = true;
    await h.deploy({ ...declare(), Tags: [{ Key: 'a', Value: 'b' }] }, { extra: EXTRA, other: 'x' }).catch(() => undefined);
    h.refuse = false;
    if (h.journal.length === 0) leaks.push('no journal');
    if (shows(h.journal, secret)) leaks.push('journal');
    h.states.set(STACK, structuredClone(old));
    await h.deploy(declare(), { extra: EXTRA, other: 'next' });
    if (shows(h.states.get(STACK), secret)) leaks.push('next save');
    return leaks;
  };
  it.each(DOCUMENT_ROWS)(
    '%s, %s: a snapshot an earlier version saved is not printed, and the next save masks it',
    async (...row) => {
      const [, , shape, kind] = row;
      const h = await movedReadbackHarness(shape.route);
      await h.deploy(shape.declare(kind.value), { extra: EXTRA });
      const old = await savedInClear(h, shape.route, h.states.get(STACK)!);
      expect((await verdictOf(h, shape.route, old)).isDrifted).toBe(false);
      expect(await leaksOfDrift(h, shape, kind, old)).toEqual([]);
      expect(await leaksOfSaves(h, () => shape.declare(kind.value), kind.secret, old)).toEqual([]);
      const { exit, isDrifted } = await verdictOf(h, shape.route, h.states.get(STACK)!);
      expect({ exit, isDrifted }).toEqual({ exit: 0, isDrifted: false });
    }
  );

  it.each(DOCUMENT_ROWS.filter(([, , { route }, { value }]) => route !== ROUTES.echo || typeof value === 'string'))(
    '%s, %s: a snapshot an earlier version saved after an edit is no drift',
    async (...row) => {
      const [, , shape, kind] = row;
      const h = await movedReadbackHarness(shape.route);
      await h.deploy(shape.declare(kind.value), { extra: EXTRA });
      EDITS['text beside the secret edited in AWS']!(h, kind.secret);
      const state = h.states.get(STACK)!;
      const record = state.resources['R']!;
      record.observedProperties = structuredClone(
        await (h.provider as ResourceProvider).readCurrentState!('d', 'R', shape.route.type)
      ) as Bag;
      delete record.observedMaskedLeaves;
      const { isDrifted, cause, exit } = await verdictOf(h, shape.route, state);
      expect(isDrifted).toBe(false);
      expect(exit).toBe(cause === 'uncertifiedBaseline' ? 2 : 0);
      expect(await leaksOfDrift(h, shape, kind, state)).toEqual([]);
    }
  );

  /** The other properties a provider reads back parsed, where a template may give a text. */
  const PARSED: [string, string, ((read: unknown) => unknown)?][] = [
    ['AWS::Events::Archive', 'EventPattern'],
    ['AWS::Events::Rule', 'EventPattern'],
    ['AWS::Events::EventBus', 'Policy'],
    ['AWS::SNS::Subscription', 'FilterPolicy'],
    ['AWS::SNS::Subscription', 'DeliveryPolicy'],
    ['AWS::SNS::Subscription', 'RedrivePolicy'],
    ['AWS::SNS::Topic', 'DataProtectionPolicy'],
    ['AWS::SNS::Topic', 'ArchivePolicy'],
    ['AWS::SNS::TopicPolicy', 'PolicyDocument'],
    ['AWS::SQS::Queue', 'RedrivePolicy'],
    ['AWS::SQS::Queue', 'RedriveAllowPolicy'],
    ['AWS::SQS::QueuePolicy', 'PolicyDocument'],
    ['AWS::S3::BucketPolicy', 'PolicyDocument'],
    ['AWS::KMS::Key', 'KeyPolicy'],
    ['AWS::ECR::Repository', 'RepositoryPolicyText'],
    ['AWS::EFS::FileSystem', 'FileSystemPolicy'],
    ['AWS::EC2::VPCEndpoint', 'PolicyDocument'],
    ['AWS::Logs::LogGroup', 'DataProtectionPolicy'],
    ['AWS::Logs::DeliveryDestination', 'DeliveryDestinationPolicy'],
    ['AWS::SecretsManager::ResourcePolicy', 'ResourcePolicy'],
    ['AWS::ApiGateway::RestApi', 'Policy'],
    ['AWS::IAM::Role', 'AssumeRolePolicyDocument'],
    ['AWS::IAM::ManagedPolicy', 'PolicyDocument'],
    ['AWS::IAM::Policy', 'PolicyDocument'],
    ['AWS::SSM::Parameter', 'Policies', (read) => [read]],
  ];
  /** The same below a property that is itself a list or a map. */
  const PARSED_WITHIN: [string, string, (document: unknown) => unknown][] = [
    ...['AWS::IAM::Role', 'AWS::IAM::User', 'AWS::IAM::Group'].map(
      (type): [string, string, (document: unknown) => unknown] => [
        type,
        'Policies',
        (document) => [
          { PolicyName: 'a', PolicyDocument: asl('other') },
          { PolicyName: 'b', PolicyDocument: document },
        ],
      ]
    ),
    ['AWS::DynamoDB::Table', 'ResourcePolicy', (document) => ({ PolicyDocument: document })],
  ];
  it.each(PARSED_WITHIN)('%s: a secret in a text within %s is not saved', async (type, key, within) => {
    const route: Route = {
      type,
      provisionedBy: 'cc-api',
      render: (sent) =>
        JSON.parse(JSON.stringify(sent), (name, value) =>
          name === 'PolicyDocument' ? JSON.parse(value) : value
        ),
    };
    const wrong: string[] = [];
    for (const [name, kind] of Object.entries(KINDS)) {
      const h = await movedReadbackHarness(route);
      for (const other of ['one', 'two']) {
        await h.deploy({ [key]: within(folded(kind.value)) }, { extra: EXTRA, other });
        const state = h.states.get(STACK)!;
        expect(state.resources['R']!.observedProperties?.[key], name).toBeDefined();
        if (shows(state, kind.secret)) wrong.push(`${name} ${other}: saved`);
        const { exit, isDrifted } = await verdictOf(h, route, state);
        if (exit !== 0 || isDrifted) wrong.push(`${name} ${other}: exit ${exit}`);
      }
    }
    expect(wrong).toEqual([]);
  });
  it.each(PARSED)('%s: a secret in a text %s is not saved', async (type, key, held) => {
    const route: Route = {
      type,
      provisionedBy: 'cc-api',
      render: (sent) => {
        // The harness deploys a parameter of its own beside the resource.
        if (sent[key] === undefined) return sent;
        const read = JSON.parse(sent[key]);
        return { ...sent, [key]: Array.isArray(read) || !held ? read : held(read) };
      },
    };
    // Required, and AWS keeps it across an update.
    const named = type === 'AWS::IAM::Policy' ? { PolicyName: 'p' } : {};
    const leaks: string[] = [];
    for (const [name, kind] of Object.entries(KINDS)) {
      const h = await movedReadbackHarness(route);
      const body = held ? `[${asl('x-@-y')}]` : asl('x-@-y');
      const declared =
        typeof kind.value === 'string' ? body.replace('@', kind.value) : joined(kind.value, body);
      for (const other of ['one', 'two']) {
        await h.deploy({ ...named, [key]: declared }, { extra: EXTRA, other });
        const state = h.states.get(STACK)!;
        expect(state.resources['R']!.observedProperties?.[key], name).toBeDefined();
        if (shows(state, kind.secret)) leaks.push(`${name} ${other}`);
      }
    }
    expect(leaks).toEqual([]);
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

  // The record holds each public text of these, and the mask alone where the secret stands.
  const PROVABLE = ROWS.filter(
    ([, kindName, shape, kind]) =>
      shape.route !== ROUTES.echo &&
      'DefinitionSubstitutions' in shape.declare('v') &&
      !('DefinitionS3Location' in shape.declare('v')) &&
      !kindName.endsWith('ends its text') &&
      // The version before this one compared these as incomplete already.
      !(isTextOnCloudControl(shape) && ['base64', 'NoEcho parameter'].includes(kindName)) &&
      !(shape.route === ROUTES.flow && kindName === 'base64' && !('Definition' in shape.declare('v')))
  );
  it.each(PROVABLE)('%s, %s: an edit of the text around it is drift', async (...row) => {
    const [, , shape, kind] = row;
    const h = await movedReadbackHarness(shape.route);
    await h.deploy(shape.declare(kind.value), { extra: EXTRA });
    for (const other of ['one', 'two', 'three']) {
      await h.deploy(shape.declare(kind.value), { extra: EXTRA, other });
      const live = structuredClone(h.live);
      for (const edit of [
        EDITS['text beside the secret edited in AWS']!,
        (own: MovedHarness): void => editLive(own, (t) => t.split('-y').join('-z')),
        EDITS['public text edited in AWS']!,
      ]) {
        h.live = structuredClone(live);
        edit(h, kind.secret);
        const { output, exit, isDrifted } = await verdictOf(h, shape.route, h.states.get(STACK)!);
        expect({ exit, isDrifted }, `${other} ${output}`).toEqual({ exit: 1, isDrifted: true });
        expect(shows(output, kind.secret)).toBe(false);
      }
      h.live = live;
    }
  });

  const ADDED: Record<string, (item: Bag) => void> = {
    'a text': (item) => (item['TemplateType'] = 'TEXT'),
    'an empty object': (item) => (item['Configuration'] = { Output: {} }),
    'a list item': (item) => (item['Inputs'] = [{ Name: 'topic' }]),
    'an empty list': (item) => (item['Outputs'] = []),
    'a number': (item) => (item['Max'] = 5),
    'a number as a text': (item) => (item['Count'] = '1'),
    'an item': (item) => (item['Items'] as unknown[]).push('more'),
  };
  const ADDING = [ROUTES.sfn, ROUTES.sfnCc, ROUTES.flow].flatMap((route) =>
    Object.keys(ADDED).flatMap((name) =>
      ['NoEcho parameter', 'short NoEcho parameter', 'piece', 'whole', 'short'].flatMap((kind) =>
        [true, false].map(
          (isListed) => [route.type, route.provisionedBy, name, kind, isListed, route] as const
        )
      )
    )
  );
  it.each(ADDING)(
    '%s on %s: %s that the service adds beside a %s (in a list: %s) is no drift',
    async (_type, _by, name, kindName, isListed, route) => {
      const add = (body: string): string => {
        const parsed = JSON.parse(body) as Bag;
        ADDED[name]!(isListed ? parsed['Nodes'][0] : parsed['Node']);
        return JSON.stringify(parsed);
      };
      const item = { Token: 'x-${T}-y', Count: 1, Items: ['a'] };
      const properties = {
        DefinitionString: JSON.stringify(isListed ? { Nodes: [item] } : { Node: item }),
        DefinitionSubstitutions: { T: KINDS[kindName]!.value },
      };
      const own = 'render' in route ? (route.render as (sent: Bag) => Bag) : undefined;
      const h = await movedReadbackHarness({
        ...route,
        ...(own && {
          render: (sent: Bag): Bag => {
            const model = own(sent);
            return typeof model['DefinitionString'] === 'string'
              ? { ...model, DefinitionString: add(model['DefinitionString']) }
              : { ...model, Definition: JSON.parse(add(JSON.stringify(model['Definition']))) };
          },
        }),
      });
      if (!own) {
        let held: string | undefined;
        Object.defineProperty(h.live, 'definition', {
          get: () => held,
          set: (sent: string) => (held = add(sent)),
        });
      }
      for (const other of ['one', 'two', 'three']) {
        await h.deploy(properties, { extra: EXTRA, other });
        const { exit, output } = await verdictOf(h, route, h.states.get(STACK)!);
        expect(exit, `${other} ${output}`).not.toBe(1);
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
        expect(leaks).toEqual([]);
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

  it.each([...ROWS, ...DOCUMENT_ROWS])('%s, %s: drift prints none without a snapshot', async (...row) => {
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
      expect(leaks).toEqual([]);
      expect((await verdictOf(h, shape.route, state)).isDrifted).toBe(false);

      await h.deploy(shape.declare(kind.value), { extra: EXTRA, other: 'two' });
      expect(shows(h.states.get(STACK), kind.secret)).toBe(false);
    }
  );
});
