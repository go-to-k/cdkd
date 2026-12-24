import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import { provenDefinitionHashOf } from '../../../src/deployment/secret-redaction/rendered-definition.js';

/**
 * go-to-k/cdkd#9077, the comparison side: drift reports an edit beside a secret-derived value in a
 * list element, and names what it did not compare. Mocks as in
 * `drift-derived-secret-mask-7844.test.ts`.
 */

const errorSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());
// The retry logger's channel: `withRetry` echoes the failing AWS error here on
// every attempt, and the payload it describes carries resolved secrets.
const debugSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  // Issue #2230: `drift.ts` calls this on the `--json` path to claim stdout for
  // the payload. Absent from the mock it is `undefined`, the call throws before
  // `writeJsonReport`, and every `--json` case in the file parses an EMPTY
  // string -- which is how a missing mock export reads as a broken payload.
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: debugSpy,
    info: infoSpy,
    warn: warnSpy,
    error: errorSpy,
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  }),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

const SECRET_EXPR = '{{resolve:secretsmanager:cdkd-test-secret:SecretString:password::}}';
const SECRET_PLAINTEXT = 'cdkd-known-pw-123';
// A SECOND reference, to a different secret, so a test can tell "positioned
// against the right bag" from "positioned against a bag that happens to agree".
const OTHER_EXPR = '{{resolve:secretsmanager:cdkd-other-secret:SecretString:password::}}';
const OTHER_PLAINTEXT = 'cdkd-other-pw-777';
// Issue #1901's half: a PLAIN `ssm:` reference is a secret only when the
// parameter turns out to be a `SecureString`, so the drift paths have to
// inherit the resolver's TYPE-based verdict rather than any spelling rule.
const SECURE_EXPR = '{{resolve:ssm:/cdkd/test/secure}}';
const SECURE_PLAINTEXT = 'cdkd-known-secure-value-456';
// ...and its discriminator: an ssm reference of the SAME spelling whose
// parameter is a plain `String` is public config, must stay RESOLVED, and must
// never mark its path secret-bearing.
const PUBLIC_SSM_EXPR = '{{resolve:ssm:/cdkd/test/public}}';
// A spelling cdkd resolves for NOBODY: the resolver's unsupported-service arm
// warns and returns the literal, and `cdkd deploy` does the same, so AWS holds
// this string verbatim. Since issue #2482 no CloudFormation service is in that
// position (`ssm-secure` was, and resolves like `ssm` now), so the survivor is
// text that merely looks like a reference — and NOT a secret.
const UNSUPPORTED_EXPR = '{{resolve:notaservice:/cdkd/test/unsupported}}';
// What AWS holds at a look-alike position: ordinary data, never masked.
const LIVE_AT_UNSUPPORTED = 'cdkd-live-at-lookalike-000';
// Issue #2482: the CloudFormation `ssm-secure` spelling, resolved through the
// same `GetParameter` as SECURE_EXPR — the mock answers `SecureString` for this
// name, so both spellings decrypt to SECURE_PLAINTEXT.
const SSM_SECURE_EXPR = '{{resolve:ssm-secure:/cdkd/test/secure}}';
const ROTATED_SECURE_PLAINTEXT = 'cdkd-rotated-secure-value-999';
const PUBLIC_SSM_VALUE = 'cdkd-known-ssm-value';

// The drift command constructs its own `AwsClients` (s3 + iam), while the
// resolver reaches for the ambient one (secretsManager / ssm). Both come from
// this module, so one mock has to answer for both.
// Routed by SecretId so a fixture can hold TWO references resolving to
// different values — the shape a position source has to keep apart.
const mockSecretsManagerSend = vi.hoisted(() =>
  vi.fn(async (command: { input?: { SecretId?: string } }) =>
    command?.input?.SecretId === 'cdkd-other-secret'
      ? { SecretString: JSON.stringify({ password: 'cdkd-other-pw-777' }) }
      : { SecretString: JSON.stringify({ password: 'cdkd-known-pw-123' }) }
  )
);
const mockSsmSend = vi.hoisted(() =>
  vi.fn(async (command: { input?: { Name?: string } }) =>
    command?.input?.Name === '/cdkd/test/public'
      ? { Parameter: { Value: 'cdkd-known-ssm-value', Type: 'String' } }
      : { Parameter: { Value: 'cdkd-known-secure-value-456', Type: 'SecureString' } }
  )
);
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
    ssm: { send: mockSsmSend },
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

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({
    readCurrentState: vi.fn(async () => undefined),
  })),
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';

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


const PIECE = 'pieceonevalue9077';
const M = SECRET_MASK;
type Bag = Record<string, unknown>;

function makeState(record: Partial<ResourceState> & { resourceType: string }): {
  state: StackState;
  etag: string;
} {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: { R: { physicalId: 'r', properties: {}, ...record } as ResourceState },
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

const target = (Arn: string, Input: string): Bag => ({ Id: 't', Arn, Input });
const RULE = {
  resourceType: 'AWS::Events::Rule',
  properties: { Name: 'r', Targets: [target('arn:q', M)] },
  observedProperties: { Name: 'r', Targets: [target('arn:q', M)] },
};
const LEAF = [['Targets', 0, 'Input']];

describe('cdkd drift beside a secret-derived value in a list element (#9077)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockListStacks.mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockVerifyBucketExists.mockResolvedValue(undefined);
    mockSaveState.mockResolvedValue('"etag-2"');
    mockAcquireLock.mockResolvedValue(true);
    mockReleaseLock.mockResolvedValue(undefined);
    mockRegistryShouldSkip.mockReturnValue(false);
    resetAccountInfoCache();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  const update = vi.fn();
  async function drift(
    record: Partial<ResourceState> & { resourceType: string },
    live: Bag,
    ...flags: string[]
  ): Promise<{ text: string; code: number }> {
    mockGetState.mockResolvedValue(makeState(record));
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => live, update });
    const { output } = await runDrift(['TestStack', ...flags]);
    const logs = [errorSpy, warnSpy, infoSpy, debugSpy].flatMap((spy) =>
      spy.mock.calls.map((call) => call.map(String).join(' '))
    );
    const text = [output, ...logs].join('\n');
    expect(text).not.toContain(PIECE);
    expect(JSON.stringify(mockSaveState.mock.calls)).not.toContain(PIECE);
    return { text, code: (exitSpy.mock.calls[0]?.[0] as number | undefined) ?? 0 };
  }

  const KINDS: Array<[string, Partial<ResourceState>]> = [
    ['a derived secret', { derivedSecretLeaves: LEAF } as Partial<ResourceState>],
    ['a NoEcho parameter', { noEchoLeaves: LEAF } as Partial<ResourceState>],
  ];

  describe.each(KINDS)('%s', (_label, marks) => {
    it('is clean while AWS holds what was sent, and names only that value', async () => {
      const { text, code } = await drift(
        { ...RULE, ...marks },
        { Name: 'r', Targets: [target('arn:q', PIECE)] }
      );
      expect(code).toBe(0);
      expect(text).toContain('at Targets[0].Input,');
    });

    it('reports an edit to the member beside it', async () => {
      const live = { Name: 'r', Targets: [target('arn:other', PIECE)] };
      const { text, code } = await drift({ ...RULE, ...marks }, live);
      expect(code).toBe(1);
      expect(text).toMatch(/[-+] Targets/);
    });

    it('names a list an older cdkd masked whole, or whole elements of one', async () => {
      const live = { Name: 'r', Targets: [target('arn:other', PIECE)] };
      const masked = { Id: M, Arn: M, Input: M };
      const whole = { Name: 'r', Targets: [masked] };
      const { text, code } = await drift({ ...RULE, observedProperties: whole, ...marks }, live);
      expect(code).toBe(0);
      expect(text).toContain('at Targets,');
    });

    it('sends no mask on --revert, and stores no piece on --accept', async () => {
      const live = { Name: 'r', Targets: [target('arn:other', PIECE)] };
      expect((await drift({ ...RULE, ...marks }, live, '--revert', '--yes')).code).toBe(2);
      expect(update).not.toHaveBeenCalled();
      exitSpy.mockClear();
      expect((await drift({ ...RULE, ...marks }, live, '--accept', '--yes')).code).toBe(0);
      for (const [, , saved] of mockSaveState.mock.calls as Array<[string, string, StackState]>) {
        expect(saved.resources['R']!.observedProperties).toEqual(RULE.observedProperties);
      }
    });

    it('is clean for an unordered list whose masked values sort against the rest', async () => {
      const rule = (CidrIp: string, port: number): Bag => ({
        CidrIp,
        FromPort: port,
        IpProtocol: 'tcp',
        ToPort: port,
      });
      const recorded = { SecurityGroupIngress: [rule(M, 22), rule(M, 443), rule(M, 80)] };
      const record = {
        resourceType: 'AWS::EC2::SecurityGroup',
        properties: recorded,
        observedProperties: recorded,
        ...marks,
        ...Object.fromEntries(
          Object.keys(marks).map((key) => [key, [['SecurityGroupIngress', 0, 'CidrIp']]])
        ),
      };
      const live = [rule('9.9.9.9/32', 22), rule('5.5.5.5/32', 443), rule('1.1.1.1/32', 80)];
      expect((await drift(record, { SecurityGroupIngress: live })).code).toBe(0);
      const edited = [live[0], live[1], rule('1.1.1.1/32', 8080)];
      expect((await drift(record, { SecurityGroupIngress: edited })).code).toBe(1);
    });
  });

  const MACHINE = 'AWS::StepFunctions::StateMachine';
  const definition = (host: string, state = 'S'): Bag => ({ StartAt: state, States: { S: { Result: host } } });
  it.each<[string, Bag, Partial<ResourceState>]>([
    ['a piece in DefinitionString', { DefinitionString: M }, { derivedSecretLeaves: [['DefinitionString']] }],
    ['a NoEcho value in DefinitionString', { DefinitionString: M }, { noEchoLeaves: [['DefinitionString']] }],
    [
      'a piece in a substitution',
      { DefinitionString: '{"StartAt":"S"}', DefinitionSubstitutions: { h: M } },
      { derivedSecretLeaves: [['DefinitionSubstitutions', 'h']] },
    ],
  ] as never)('a state machine with %s is not incomplete on every run', async (_l, properties, marks) => {
    const record = {
      resourceType: MACHINE,
      properties,
      observedProperties: { Definition: M },
      ...marks,
    };
    const { text, code } = await drift(record, { Definition: definition(PIECE) });
    expect(code).toBe(0);
    expect(text).toContain('Definition');
    expect(text).not.toContain('could not pair');
  });

  it('a state machine reports ARNs of its definition in another order', async () => {
    const arn = (name: string): string => `arn:aws:sns:us-east-1:123456789012:${name}`;
    const observedProperties = { Definition: { Result: [M, arn('b')] } };
    const record = {
      resourceType: MACHINE,
      properties: { DefinitionString: M },
      observedProperties,
      provenDefinitionHash: provenDefinitionHashOf(observedProperties),
      noEchoLeaves: [['DefinitionString']],
    } as never;
    expect((await drift(record, { Definition: { Result: [arn('z'), arn('b')] } })).code).toBe(0);
    exitSpy.mockClear();
    expect((await drift(record, { Definition: { Result: [arn('b'), arn('z')] } })).code).toBe(1);
  });

  it.each<[string, Bag]>([
    ['DefinitionString', { DefinitionString: `{"a":"${SECRET_EXPR}"}` }],
    ['Definition', { Definition: { a: SECRET_EXPR } }],
  ])('a state machine that also holds a plain reference in %s stays incomplete', async (_l, own) => {
    const record = {
      resourceType: MACHINE,
      properties: { ...own, DefinitionSubstitutions: { h: M } },
      observedProperties: { Definition: { a: M, b: M } },
      derivedSecretLeaves: [['DefinitionSubstitutions', 'h']],
    } as never;
    expect((await drift(record, { Definition: { a: SECRET_PLAINTEXT, b: PIECE } })).code).toBe(2);
  });

  it('a state machine names the masked part of its definition, and reports the rest', async () => {
    const observedProperties = { Definition: definition(M) };
    const unproven = {
      resourceType: MACHINE,
      properties: { DefinitionString: M },
      observedProperties,
      derivedSecretLeaves: [['DefinitionString']],
    };
    const record = {
      ...unproven,
      provenDefinitionHash: provenDefinitionHashOf(observedProperties),
    } as never;
    const clean = await drift(record, { Definition: definition(PIECE) });
    expect(clean.code).toBe(0);
    expect(clean.text).toContain('at DefinitionString, Definition.States,');
    exitSpy.mockClear();
    expect((await drift(record, { Definition: definition(PIECE, 'T') })).code).toBe(1);
    exitSpy.mockClear();
    // An earlier version may have left a short secret beside the mask.
    const hidden = await drift(unproven as never, { Definition: definition(PIECE, 'T') });
    expect(hidden.code).toBe(2);
    expect(hidden.text).toContain('could not pair');
  });

  it('a state machine whose mask stands for a plain reference stays incomplete', async () => {
    const record = {
      resourceType: MACHINE,
      properties: { DefinitionString: `{"a":"${SECRET_EXPR}"}` },
      observedProperties: { Definition: M },
    };
    const { code } = await drift(record, { Definition: definition(SECRET_PLAINTEXT) });
    expect(code).toBe(2);
  });
});
