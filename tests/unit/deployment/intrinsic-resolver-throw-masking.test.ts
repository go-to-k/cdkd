import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResolverContext } from '../../../src/deployment/intrinsic-function-resolver.js';

const SECRET_ID = 'cdkd-throw-mask-probe';

const PASSWORD = 'Zk7pQw2mVx';

/** Must exceed the 64-char truncation and fail `isClientSafeRegion`. */
const LONG_PASSWORD = 'zk7pqw2mvxabcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz012345ab';

/** Region-shaped on purpose: passes `isClientSafeRegion` to reach the throws past that gate. */
const REGION_PASSWORD = 'ap-southeast-9zz';

/** Carries `"` and `\`, which `JSON.stringify` escapes, so a mask applied after encoding misses it. */
const QUOTED_PASSWORD = 'pa"ss\\word12';

/** The invisible splits the needle; the value must still exceed 64 chars once stripped. */
const SPLIT_PASSWORD = `zk7pqw2mvx\u200eabcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz012345ab`;
const SPLIT_PASSWORD_STRIPPED = SPLIT_PASSWORD.replace('\u200e', '');

const UNRECORDED = 'plain-unrecorded-marker';

const logSpies = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: logSpies.debug,
    info: logSpies.info,
    warn: logSpies.warn,
    error: logSpies.error,
    child: () => fns,
  };
  return { getLogger: () => fns };
});

const ec2Behaviour = vi.hoisted(() => ({ mode: 'ok' as 'ok' | 'empty' | 'throw' }));
const vpcBehaviour = vi.hoisted(() => ({ ipv6Block: undefined as string | undefined }));
const ssmBehaviour = vi.hoisted(() => ({ value: undefined as string | undefined }));
const secretIdsSent = vi.hoisted(() => [] as string[]);

/** The CloudFormation fallback builds its own client, which the `aws-clients` mock does not reach. */
const cfnBehaviour = vi.hoisted(() => ({ mode: 'empty' as 'empty' | 'throw' }));
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: vi.fn(
        async (command: {
          constructor: { name: string };
          input?: { StackName?: string };
        }) => {
          if (cfnBehaviour.mode === 'throw') {
            const denied = new Error(
              `User: arn:aws:iam::123456789012:user/cdkd is not authorized to perform: ` +
                `cloudformation:DescribeStacks on resource: ${command.input?.StackName ?? 'exports'}`
            );
            denied.name = 'AccessDeniedException';
            throw denied;
          }
          if (command.constructor.name === 'ListExportsCommand') return { Exports: [] };
          if (command.constructor.name === 'DescribeStacksCommand') return { Stacks: [] };
          throw new Error(`unexpected CloudFormation command: ${command.constructor.name}`);
        }
      ),
      destroy: vi.fn(),
    })),
  };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    ec2: {
      send: vi.fn(async (command: {
        constructor: { name: string };
        input: { Filters?: Array<{ Values?: string[] }> };
      }) => {
        if (command.constructor.name === 'DescribeVpcsCommand') {
          if (vpcBehaviour.ipv6Block === undefined) {
            throw new Error('unexpected DescribeVpcs: set vpcBehaviour.ipv6Block first');
          }
          return {
            Vpcs: [
              {
                Ipv6CidrBlockAssociationSet: [
                  {
                    Ipv6CidrBlock: vpcBehaviour.ipv6Block,
                    Ipv6CidrBlockState: { State: 'associated' },
                  },
                ],
              },
            ],
          };
        }
        const region = command.input.Filters?.[0]?.Values?.[0] ?? '?';
        if (ec2Behaviour.mode === 'throw') {
          throw new Error(`The region '${region}' is not subscribed on this account`);
        }
        if (ec2Behaviour.mode === 'empty') return { AvailabilityZones: [] };
        return { AvailabilityZones: [{ ZoneName: `${region}a` }] };
      }),
    },
    ssm: {
      send: vi.fn(async () =>
        ssmBehaviour.value === undefined
          ? { Parameter: {} }
          : { Parameter: { Value: ssmBehaviour.value, Type: 'String' } }
      ),
    },
    secretsManager: {
      send: vi.fn(async (command: { input?: { SecretId?: string } }) => {
        const id = command.input?.SecretId;
        secretIdsSent.push(String(id));
        if (id === SECRET_ID) {
          return {
            SecretString: JSON.stringify({
              password: PASSWORD,
              longpw: LONG_PASSWORD,
              regionpw: REGION_PASSWORD,
              quotepw: QUOTED_PASSWORD,
              splitpw: SPLIT_PASSWORD,
            }),
          };
        }
        // A binary-only secret is what reaches the "does not contain a SecretString value" throw.
        if (id === PASSWORD) return { SecretBinary: new Uint8Array([1, 2, 3]) };
        if (id === `${PASSWORD}-notjson` || id === `${UNRECORDED}-notjson`) {
          return { SecretString: 'not-json-at-all' };
        }
        const notFound = new Error("Secrets Manager can't find the specified secret.");
        notFound.name = 'ResourceNotFoundException';
        throw notFound;
      }),
    },
  }),
}));

const { IntrinsicFunctionResolver, resetAccountInfoCache } = await import(
  '../../../src/deployment/intrinsic-function-resolver.js'
);
const { resolveDynamicReferences } = await import(
  '../../../src/deployment/intrinsic-resolver/dynamic-refs.js'
);
const { redactSecretsForState } = await import(
  '../../../src/deployment/secret-redaction/redact-state.js'
);
const { maskValueLeaves } = await import(
  '../../../src/deployment/intrinsic-resolver/masking-display.js'
);

type Resolver = InstanceType<typeof IntrinsicFunctionResolver>;

const ref = (jsonKey: string): string =>
  `{{resolve:secretsmanager:${SECRET_ID}:SecretString:${jsonKey}}}`;

/** Build fresh per call: `resolveSub` resolves the variable map in place. */
const assembled = (jsonKey: string): unknown => ({
  'Fn::Sub': ['${Pw}', { Pw: ref(jsonKey) }],
});

const literal = (value: string): unknown => value;

interface Harness {
  resolver: Resolver;
  secrets: Map<string, string>;
  context: {
    template: CloudFormationTemplate;
    resources: Record<string, never>;
    stackName: string;
    recordedSecretValues: Map<string, string>;
    stateBackend?: S3StateBackend;
  };
}

function makeHarness(
  template: CloudFormationTemplate = { Resources: {} },
  stateBackend?: S3StateBackend
): Harness {
  const secrets = new Map<string, string>();
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  return {
    resolver,
    secrets,
    context: {
      template,
      resources: {},
      stackName: 'Consumer',
      recordedSecretValues: secrets,
      ...(stateBackend && { stateBackend }),
    },
  };
}

/**
 * The sentinel must not be an `Error`, or a resolve that succeeds would pass
 * `toBeInstanceOf(Error)`.
 */
const RESOLVED_INSTEAD = Symbol('resolved instead of throwing');

async function messageOf(h: Harness, value: unknown): Promise<string> {
  const thrown = await h.resolver.resolve(h.context ? value : value, h.context as never).then(
    (resolved) => ({ [RESOLVED_INSTEAD]: JSON.stringify(resolved) }) as const,
    (reason: unknown) => reason
  );
  if (typeof thrown === 'object' && thrown !== null && RESOLVED_INSTEAD in thrown) {
    throw new Error(
      `the site must actually throw, or the case is vacuous — it RESOLVED to ` +
        `${(thrown as Record<symbol, string>)[RESOLVED_INSTEAD]}`
    );
  }
  expect(thrown, 'the rejection must be an Error to have a message').toBeInstanceOf(Error);
  return (thrown as Error).message;
}

/**
 * Template-route assembly is refused before lookup; the public `resolveDynamicReferences` is
 * exempt and still looks up.
 */
async function persistedMessageOf(h: Harness, token: string): Promise<string> {
  expect(
    await h.resolver.resolve(assembled('password'), h.context as never),
    'the needle must be recorded first'
  ).toBe(PASSWORD);
  const thrown = await resolveDynamicReferences(h.resolver,token, h.context as never).then(
    (resolved) => ({ [RESOLVED_INSTEAD]: resolved }) as const,
    (reason: unknown) => reason
  );
  if (typeof thrown === 'object' && thrown !== null && RESOLVED_INSTEAD in thrown) {
    throw new Error(
      `the site must actually throw, or the case is vacuous — it RESOLVED to ` +
        `${(thrown as Record<symbol, string>)[RESOLVED_INSTEAD]}`
    );
  }
  expect(thrown, 'the rejection must be an Error to have a message').toBeInstanceOf(Error);
  return (thrown as Error).message;
}

function loggedText(): string {
  return [logSpies.debug, logSpies.info, logSpies.warn, logSpies.error]
    .flatMap((spy) => spy.mock.calls.map((c) => String(c[0])))
    .join('\n');
}

function emptyBackend(): S3StateBackend {
  return {
    listStacks: vi.fn(async () => []),
    getState: vi.fn(async () => null),
  } as unknown as S3StateBackend;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetAccountInfoCache();
  ec2Behaviour.mode = 'ok';
  vpcBehaviour.ipv6Block = undefined;
  ssmBehaviour.value = undefined;
  cfnBehaviour.mode = 'empty';
  secretIdsSent.length = 0;
});

describe('#2827 — dynamic-reference throws mask the RAW value they interpolate', () => {
  it('the JSON-KEY position is masked, and the diagnosis around it survives', async () => {
    const h = makeHarness();
    const message = await persistedMessageOf(
      h,
      `{{resolve:secretsmanager:${SECRET_ID}:SecretString:${PASSWORD}}}`
    );

    expect(message).not.toContain(PASSWORD);
    expect(message).toContain("key '***' not found");
    expect(message).toContain(`not found in secret '${SECRET_ID}'`);
    expect(secretIdsSent, 'the variable, then the persisted token: the throw follows a lookup').toEqual(
      [SECRET_ID, SECRET_ID]
    );
  });

  it('the SECRET-ID position is a different throw, masked there too', async () => {
    const h = makeHarness();
    const message = await persistedMessageOf(
      h,
      `{{resolve:secretsmanager:${PASSWORD}:SecretString:password}}`
    );

    expect(message).not.toContain(PASSWORD);
    expect(message).toContain("secret '***' does not contain a SecretString value");
    expect(secretIdsSent).toEqual([SECRET_ID, PASSWORD]);
  });

  it('the not-valid-JSON throw masks BOTH of its interpolations', async () => {
    const h = makeHarness();
    const message = await persistedMessageOf(
      h,
      `{{resolve:secretsmanager:${PASSWORD}-notjson:SecretString:${PASSWORD}}}`
    );

    expect(message).not.toContain(PASSWORD);
    expect(message, 'each interpolation masked, the literal beside the id kept').toContain(
      "secret '***-notjson' is not valid JSON but JSON_KEY '***' was specified"
    );
    expect(secretIdsSent).toEqual([SECRET_ID, `${PASSWORD}-notjson`]);
  });

  it('CONTROL: an UNRECORDED id and key are reported verbatim', async () => {
    const h = makeHarness();
    const message = await messageOf(
      h,
      `{{resolve:secretsmanager:${UNRECORDED}-notjson:SecretString:${UNRECORDED}}}`
    );

    expect(message).toContain(`secret '${UNRECORDED}-notjson' is not valid JSON`);
    expect(message).toContain(`JSON_KEY '${UNRECORDED}'`);
    expect(message).not.toContain('***');
  });

  it('the SSM parameter-name throw is masked', async () => {
    const h = makeHarness();
    const message = await messageOf(h, {
      'Fn::Sub': ['{{resolve:ssm:${Pw}}}', { Pw: ref('password') }],
    });

    expect(message).not.toContain(PASSWORD);
    expect(message).toContain("SSM parameter '***' not found or has no value");
  });

  it('CONTROL: an UNRECORDED SSM parameter name is reported verbatim', async () => {
    const h = makeHarness();
    const message = await messageOf(h, `{{resolve:ssm:${UNRECORDED}}}`);

    expect(message).toContain(`SSM parameter '${UNRECORDED}' not found or has no value`);
    expect(message).not.toContain('***');
  });
});

describe('#2827 — cross-stack throws mask the resolved names they interpolate', () => {
  it("Fn::ImportValue's not-found throw masks the export name", async () => {
    const h = makeHarness({ Resources: {} }, emptyBackend());
    const message = await messageOf(h, { 'Fn::ImportValue': assembled('password') });

    expect(message).not.toContain(PASSWORD);
    expect(message).toContain("export '***' not found in any stack");
    expect(message).toContain('Make sure the exporting stack has been deployed');
  });

  it('CONTROL: an UNRECORDED export name is reported verbatim', async () => {
    const h = makeHarness({ Resources: {} }, emptyBackend());
    const message = await messageOf(h, { 'Fn::ImportValue': literal(UNRECORDED) });

    expect(message).toContain(`export '${UNRECORDED}' not found in any stack`);
    expect(message).not.toContain('***');
  });

  it("Fn::GetStackOutput's stack-not-found throw masks the stack name", async () => {
    const h = makeHarness({ Resources: {} }, emptyBackend());
    const message = await messageOf(h, {
      'Fn::GetStackOutput': { StackName: assembled('password'), OutputName: 'Anything' },
    });

    expect(message).not.toContain(PASSWORD);
    expect(message).toContain('stack "***" not found in region');
    expect(message, 'the remedy sentence is not a needle and must survive').toContain(
      'Make sure the producer stack'
    );
  });

  it("Fn::GetStackOutput's output-not-found throw masks stack AND output name", async () => {
    const backend = {
      listStacks: vi.fn(async () => [{ stackName: PASSWORD, region: 'us-east-1' }]),
      getState: vi.fn(async (stackName: string) =>
        stackName === PASSWORD
          ? {
              state: {
                version: 9,
                stackName,
                region: 'us-east-1',
                resources: {},
                outputs: { PublicOne: 'v' },
                lastModified: 1,
              },
              etag: 'e',
            }
          : null
      ),
    } as unknown as S3StateBackend;
    const h = makeHarness({ Resources: {} }, backend);
    const message = await messageOf(h, {
      'Fn::GetStackOutput': {
        StackName: assembled('password'),
        OutputName: assembled('password'),
      },
    });

    expect(message).not.toContain(PASSWORD);
    expect(message).toContain("output \"***\" not found in stack \"***\"");
    expect(message).toContain('PublicOne');
  });

  it("Fn::GetStackOutput's REGION is masked past the gate, in every throw that names it", async () => {
    const h = makeHarness({ Resources: {} }, emptyBackend());
    const message = await messageOf(h, {
      'Fn::GetStackOutput': {
        StackName: 'Producer',
        OutputName: 'Anything',
        Region: assembled('regionpw'),
      },
    });

    expect(message, 'the region cleared the gate, so this is the not-found throw').toContain(
      'not found in region'
    );
    expect(message).not.toContain(REGION_PASSWORD);
    expect(message).toContain("not found in region \"***\"");
    expect(message).toContain('stack Producer ');
  });

  it('...and in the Resolving / DescribeStacks lines that name it too', async () => {
    cfnBehaviour.mode = 'throw';
    const h = makeHarness({ Resources: {} }, emptyBackend());
    await messageOf(h, {
      'Fn::GetStackOutput': {
        StackName: 'Producer',
        OutputName: 'Anything',
        Region: assembled('regionpw'),
      },
    });

    const text = loggedText();
    expect(text, 'the resolving line must be present, or this is vacuous').toContain(
      'Resolving Fn::GetStackOutput:'
    );
    expect(text).not.toContain(REGION_PASSWORD);
    expect(text).toContain('Region=***');
  });

  it("Fn::GetStackOutput's own-stack refusal masks the stack name it echoes", async () => {
    const h = makeHarness({ Resources: {} }, emptyBackend());
    h.context.stackName = PASSWORD;
    const message = await messageOf(h, {
      'Fn::GetStackOutput': { StackName: assembled('password'), OutputName: 'Anything' },
    });

    expect(message).not.toContain(PASSWORD);
    expect(message).toContain("cannot reference own stack \"***\"");
  });
});

describe('#2827 — the warn sites mask the CAUGHT message, not only the identifier', () => {
  function warnedText(): string {
    return logSpies.warn.mock.calls.map((c) => String(c[0])).join('\n');
  }

  it('the exports-index lookup failure masks the export NAME — its caught-message half is unreachable', async () => {
    // The fake must not name the export: real lookup errors name only the index key or version.
    const h = makeHarness({ Resources: {} }, emptyBackend());
    (h.context as { exportIndex?: unknown }).exportIndex = {
      lookup: vi.fn(async () => {
        throw new Error(
          'Exports index at cdkd/_index/us-east-1/exports.json could not be parsed'
        );
      }),
    };
    await messageOf(h, { 'Fn::ImportValue': assembled('password') });

    const warned = warnedText();
    expect(warned, 'the warn must have fired, or this is vacuous').toContain(
      'Exports index lookup failed'
    );
    expect(warned).not.toContain(PASSWORD);
    expect(warned, 'the real AWS wording survives — not a blanket mask').toContain(
      'could not be parsed'
    );
    expect(warned, 'the export name is masked').toContain("failed for '***'");
  });

  it('the state-scan failure masks BOTH the stack name and the error text', async () => {
    const backend = {
      listStacks: vi.fn(async () => [{ stackName: PASSWORD, region: 'us-east-1' }]),
      getState: vi.fn(async (stackName: string) => {
        throw new Error(`AccessDenied reading cdkd/${stackName}/us-east-1/state.json`);
      }),
    } as unknown as S3StateBackend;
    const h = makeHarness({ Resources: {} }, backend);
    await h.resolver.resolve(assembled('password'), h.context as never);
    await messageOf(h, { 'Fn::ImportValue': 'SomeExport' });

    const warned = warnedText();
    expect(warned, 'the warn must have fired').toContain('Failed to read state for stack');
    expect(warned).not.toContain(PASSWORD);
    expect(warned).toContain('AccessDenied reading');
    expect(warned).toContain('***');
  });

  it('the ListExports fallback failure masks the export NAME — its caught-message half is unreachable', async () => {
    cfnBehaviour.mode = 'throw';
    const h = makeHarness({ Resources: {} }, emptyBackend());
    await messageOf(h, { 'Fn::ImportValue': assembled('password') });

    const warned = warnedText();
    expect(warned, 'the warn must have fired').toContain('ListExports fallback failed');
    expect(warned).not.toContain(PASSWORD);
    expect(warned, 'the AWS wording survives — not a blanket mask').toContain(
      'is not authorized to perform'
    );
    expect(warned, 'the export name is masked').toContain("for export '***'");
  });

  it('the DescribeStacks fallback failure masks the caught message and the region', async () => {
    cfnBehaviour.mode = 'throw';
    const h = makeHarness({ Resources: {} }, emptyBackend());
    await messageOf(h, {
      'Fn::GetStackOutput': { StackName: assembled('password'), OutputName: 'Anything' },
    });

    const warned = warnedText();
    expect(warned, 'the warn must have fired').toContain('DescribeStacks fallback failed');
    expect(warned).not.toContain(PASSWORD);
    expect(warned).toContain('is not authorized to perform');
    expect(warned).toContain('***');
  });

  it('CONTROL: with nothing recorded, all four print verbatim', async () => {
    cfnBehaviour.mode = 'throw';
    const h = makeHarness({ Resources: {} }, emptyBackend());
    await messageOf(h, { 'Fn::ImportValue': literal(UNRECORDED) });

    const warned = warnedText();
    expect(warned).toContain('ListExports fallback failed');
    expect(warned).toContain(UNRECORDED);
    expect(warned).not.toContain('***');
  });
});

describe('#2827 — Fn::FindInMap masks all three of its resolved keys', () => {
  const MAPPINGS = { RealMap: { RealTop: { RealSecond: 'v' } } };

  it('the mapping name is masked', async () => {
    const h = makeHarness({ Resources: {}, Mappings: MAPPINGS });
    const message = await messageOf(h, {
      'Fn::FindInMap': [assembled('password'), 'RealTop', 'RealSecond'],
    });

    expect(message).not.toContain(PASSWORD);
    expect(message).toContain("mapping '***' not found in Mappings section");
  });

  it('the top-level key is masked, and the mapping name beside it survives', async () => {
    const h = makeHarness({ Resources: {}, Mappings: MAPPINGS });
    const message = await messageOf(h, {
      'Fn::FindInMap': ['RealMap', assembled('password'), 'RealSecond'],
    });

    expect(message).not.toContain(PASSWORD);
    expect(message).toContain("top-level key '***'");
    expect(message).toContain("not found in mapping 'RealMap'");
  });

  it('the second-level key is masked', async () => {
    const h = makeHarness({ Resources: {}, Mappings: MAPPINGS });
    const message = await messageOf(h, {
      'Fn::FindInMap': ['RealMap', 'RealTop', assembled('password')],
    });

    expect(message).not.toContain(PASSWORD);
    expect(message).toContain("second-level key '***'");
    expect(message).toContain("'RealMap' under top-level key 'RealTop'");
  });

  it('CONTROL: UNRECORDED keys are reported verbatim', async () => {
    const h = makeHarness({ Resources: {}, Mappings: MAPPINGS });
    const message = await messageOf(h, {
      'Fn::FindInMap': ['RealMap', 'RealTop', literal(UNRECORDED)],
    });

    expect(message).toContain(`second-level key '${UNRECORDED}'`);
    expect(message).not.toContain('***');
  });
});

describe('#2827 — the two TRUNCATING region gates mask BEFORE they truncate', () => {
  it('Fn::GetAZs: an 80-character needle does not print its first 64 characters', async () => {
    const h = makeHarness();
    const message = await messageOf(h, { 'Fn::GetAZs': assembled('longpw') });

    expect(message).not.toContain(LONG_PASSWORD);
    expect(message, 'and no PREFIX of it either — truncation is the whole hazard').not.toContain(
      LONG_PASSWORD.slice(0, 64)
    );
    expect(message).toContain("Fn::GetAZs: the value '***' is not a valid AWS region name");
  });

  it('Fn::GetStackOutput: the same, at its own region gate', async () => {
    const h = makeHarness({ Resources: {} }, emptyBackend());
    const message = await messageOf(h, {
      'Fn::GetStackOutput': {
        StackName: 'Producer',
        OutputName: 'Anything',
        Region: assembled('longpw'),
      },
    });

    expect(message).not.toContain(LONG_PASSWORD);
    expect(message).not.toContain(LONG_PASSWORD.slice(0, 64));
    expect(message).toContain("Fn::GetStackOutput: \"***\" is not a valid AWS region name");
  });

  it('a needle carrying an invisible is masked BEFORE the strip destroys it', async () => {
    const h = makeHarness();
    const message = await messageOf(h, { 'Fn::GetAZs': assembled('splitpw') });

    expect(message, 'the split form must not print').not.toContain(SPLIT_PASSWORD);
    expect(
      message,
      'and neither must the STRIPPED form — that is the one the old order reconstituted'
    ).not.toContain(SPLIT_PASSWORD_STRIPPED);
    expect(
      message,
      'nor a 64-char prefix of it, since this site truncates'
    ).not.toContain(SPLIT_PASSWORD_STRIPPED.slice(0, 64));
    expect(message).toContain("Fn::GetAZs: the value '***' is not a valid AWS region name");
  });

  it('CONTROL: an UNRECORDED bad region is still shown, truncated as before', async () => {
    const h = makeHarness();
    const badRegion = `${UNRECORDED}-${'x'.repeat(80)}`;
    const message = await messageOf(h, { 'Fn::GetAZs': literal(badRegion) });

    expect(message).toContain(UNRECORDED);
    expect(message).not.toContain('***');
    expect(message, 'the 64-character truncation is unchanged for a non-needle').toContain(
      badRegion.slice(0, 64)
    );
    expect(message).not.toContain(badRegion);
  });
});

describe('#2827 — the Fn::GetAZs throws BEYOND the region gate', () => {
  it('a describe failure masks the region AND the AWS message that echoes it', async () => {
    ec2Behaviour.mode = 'throw';
    const h = makeHarness();
    const message = await messageOf(h, { 'Fn::GetAZs': assembled('regionpw') });

    expect(message).not.toContain(REGION_PASSWORD);
    expect(message).toContain('failed to describe availability zones');
    expect(message, 'the AWS wording survives — not a blanket mask').toContain(
      'is not subscribed on this account'
    );
    expect(message).toContain('***');
  });

  it('an empty AZ list masks the region it names', async () => {
    ec2Behaviour.mode = 'empty';
    const h = makeHarness();
    const message = await messageOf(h, { 'Fn::GetAZs': assembled('regionpw') });

    expect(message).not.toContain(REGION_PASSWORD);
    expect(message).toContain("no availability zones returned for region '***'");
    expect(message).toContain('opt-in regions must be enabled before use');
  });

  it('CONTROL: an UNRECORDED region-shaped value survives both throws', async () => {
    ec2Behaviour.mode = 'empty';
    const h = makeHarness();
    const message = await messageOf(h, { 'Fn::GetAZs': literal('ap-southeast-9zz') });

    expect(message).toContain("no availability zones returned for region 'ap-southeast-9zz'");
    expect(message).not.toContain('***');
  });
});

describe('#2827 review — the SUCCESS-path log lines beside every masked throw', () => {
  function loggedLines(): string[] {
    return loggedText().split('\n');
  }

  it('CONTROL: Fn::FindInMap logs its three resolved keys and mapped value verbatim', async () => {
    const h = makeHarness({
      Resources: {},
      Mappings: { RealMap: { RealTop: { RealSecond: 'plain-mapped-value' } } },
    });
    const recorded = await h.resolver.resolve(assembled('password'), h.context as never);
    expect(recorded, 'the needle must be recorded first').toBe(PASSWORD);
    await h.resolver.resolve(
      { 'Fn::FindInMap': ['RealMap', 'RealTop', 'RealSecond'] },
      h.context as never
    );

    const lines = loggedLines().filter((l) => l.includes('Resolved Fn::FindInMap:'));
    expect(lines, 'the resolver must have logged it, or this is vacuous').toHaveLength(1);
    expect(lines[0], 'the non-needle keys survive — not a blanket mask').toContain(
      'RealMap.RealTop.RealSecond'
    );
    expect(lines[0]).toContain('plain-mapped-value');
  });

  it('...and masks a key that IS a needle', async () => {
    const h = makeHarness({
      Resources: {},
      Mappings: { RealMap: { [PASSWORD]: { RealSecond: 'plain-mapped-value' } } },
    });
    await h.resolver.resolve(
      { 'Fn::FindInMap': ['RealMap', assembled('password'), 'RealSecond'] },
      h.context as never
    );

    const lines = loggedLines().filter((l) => l.includes('Resolved Fn::FindInMap:'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(PASSWORD);
    expect(lines[0]).toContain('RealMap.***.RealSecond');
  });

  it('Fn::GetAZs logs the resolved region masked, on the success path and on the cache hit', async () => {
    const h = makeHarness();
    await h.resolver.resolve({ 'Fn::GetAZs': assembled('regionpw') }, h.context as never);
    // The second resolve takes the cache arm, which logs on its own line.
    await h.resolver.resolve({ 'Fn::GetAZs': assembled('regionpw') }, h.context as never);

    const lines = loggedLines().filter((l) => l.includes('Resolved Fn::GetAZs'));
    expect(lines.length, 'both the fresh and the cached line must be present').toBeGreaterThanOrEqual(2);
    expect(lines.some((l) => l.includes('from cache'))).toBe(true);
    for (const line of lines) expect(line).not.toContain(REGION_PASSWORD);
    for (const line of lines) expect(line).toContain('***');
  });

  it('Fn::Cidr logs its resolved ipBlock masked, on the path that RESOLVES', async () => {
    // A non-CIDR `ipBlock` does not throw: `resolveCidr` coerces it and returns.
    const h = makeHarness();
    const resolved = await h.resolver.resolve(
      { 'Fn::Cidr': [assembled('password'), 2, 8] },
      h.context as never
    );
    expect(resolved, 'the premise: this input RESOLVES rather than throwing').toEqual([
      '0.0.0.0/24',
      '0.0.1.0/24',
    ]);

    const lines = loggedLines().filter((l) => l.includes('Resolving Fn::Cidr:'));
    expect(lines, 'the line must be present, or the negative below is free').toHaveLength(1);
    expect(lines[0]).not.toContain(PASSWORD);
    expect(lines[0]).toContain('ipBlock="***"');
  });

  it("Fn::Cidr's ipBlock TYPE refusal masks the value it echoes", async () => {
    const h = makeHarness();
    const message = await messageOf(h, {
      'Fn::Cidr': [{ 'Fn::Split': [',', assembled('quotepw')] }, 2, 8],
    });

    expect(message).toContain('ipBlock must be a string');
    expect(message).not.toContain(QUOTED_PASSWORD);
    expect(
      message,
      'nor its JSON-ENCODED form — the leaf is masked BEFORE the encoding'
    ).not.toContain(JSON.stringify(QUOTED_PASSWORD).slice(1, -1));
    expect(message).toContain('***');
  });

  it('Fn::GetAtt logs a resolved ATTRIBUTE NAME masked', async () => {
    const h = makeHarness({
      Resources: { Target: { Type: 'AWS::SQS::Queue', Properties: {} } },
    });
    h.context.resources = {
      Target: {
        physicalId: 'q-phys',
        resourceType: 'AWS::SQS::Queue',
        attributes: { [PASSWORD]: 'plain-attribute-value' },
      },
    } as never;
    await h.resolver.resolve({ 'Fn::GetAtt': ['Target', assembled('password')] }, h.context as never);

    const lines = loggedLines().filter((l) => l.includes('Fn::GetAtt'));
    expect(lines.length, 'the resolver must have logged it').toBeGreaterThanOrEqual(1);
    for (const line of lines) expect(line).not.toContain(PASSWORD);
    expect(lines.some((l) => l.includes('***'))).toBe(true);
  });

  it('the secretsmanager echo masks the VERSION fields too, not only id and key', async () => {
    const h = makeHarness();
    expect(
      await h.resolver.resolve(assembled('password'), h.context as never),
      'the needle must be recorded first'
    ).toBe(PASSWORD);
    const resolved = await resolveDynamicReferences(h.resolver,
      `{{resolve:secretsmanager:${SECRET_ID}:SecretString:password:${PASSWORD}}}`,
      h.context as never
    );
    expect(resolved, 'the premise: the persisted token is looked up and RESOLVES').toBe(PASSWORD);
    expect(secretIdsSent).toEqual([SECRET_ID, SECRET_ID]);

    // Exclude the variable's own echo, whose version stage defaults to `AWSCURRENT`.
    const prefix = `Resolving dynamic reference: secretsmanager:${SECRET_ID}:SecretString:password:`;
    const echoes = loggedLines().filter(
      (l) => l.includes(prefix) && !l.includes(`${prefix}AWSCURRENT:`)
    );
    expect(echoes, 'the echo must be in the log, or this is vacuous').toHaveLength(1);
    expect(echoes[0]).not.toContain(PASSWORD);
    expect(echoes[0], 'the VERSION STAGE is masked in place').toContain(
      `secretsmanager:${SECRET_ID}:SecretString:password:***:`
    );
  });

  it("CONTROL: with nothing recorded, every one of those lines prints in full", async () => {
    const h = makeHarness({
      Resources: {},
      Mappings: { RealMap: { RealTop: { RealSecond: UNRECORDED } } },
    });
    await h.resolver.resolve(
      { 'Fn::FindInMap': ['RealMap', 'RealTop', 'RealSecond'] },
      h.context as never
    );
    await h.resolver.resolve({ 'Fn::GetAZs': literal('ap-southeast-9zz') }, h.context as never);

    const text = loggedText();
    expect(text).toContain('RealMap.RealTop.RealSecond');
    expect(text).toContain(UNRECORDED);
    expect(text).toContain('ap-southeast-9zz');
    expect(text, 'nothing was recorded, so nothing may be masked').not.toContain('***');
  });
});

describe("#2827 review — the throws the first sweeps missed, and BL1's ~40-site default arm", () => {
  it('go-to-k/cdkd#8706: the refusal of a name outside the schema masks the attribute name', async () => {
    const h = makeHarness({
      Resources: { Target: { Type: 'AWS::SQS::Queue', Properties: {} } },
    });
    h.context.resources = {
      Target: { physicalId: 'q-phys', resourceType: 'AWS::SQS::Queue' },
    } as never;
    const error = await h.resolver
      .resolve({ 'Fn::GetAtt': ['Target', assembled('password')] }, h.context as never)
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );
    expect(error?.message).toMatch(/schema declares no property \*\*\*/);
    expect(error?.message).not.toContain(PASSWORD);
  });

  it('guardedPhysicalIdFallback masks the attribute name in its DEFAULT-VERBOSITY warn', async () => {
    // Needs a type with no committed schema: a schema'd type refuses the attribute name instead.
    const h = makeHarness({
      Resources: { Target: { Type: 'AWS::Example::Widget', Properties: {} } },
    });
    h.context.resources = {
      Target: { physicalId: 'q-phys', resourceType: 'AWS::Example::Widget' },
    } as never;
    const resolved = await h.resolver.resolve(
      { 'Fn::GetAtt': ['Target', assembled('password')] },
      h.context as never
    );
    expect(resolved, 'the premise: this falls back to the physical id').toBe('q-phys');

    const warned = logSpies.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned, 'the warn must have fired, or this is vacuous').toContain('Unknown attribute');
    expect(warned).not.toContain(PASSWORD);
    expect(warned).toContain('Unknown attribute ***');
  });

  it('...and in the --strict-getatt refusal, along with the physical id', async () => {
    const h = makeHarness({
      Resources: { Target: { Type: 'AWS::SQS::Queue', Properties: {} } },
    });
    h.context.resources = {
      Target: { physicalId: PASSWORD, resourceType: 'AWS::SQS::Queue' },
    } as never;
    const strict = new IntrinsicFunctionResolver('us-east-1', { strictGetAtt: true });
    await strict.resolve(assembled('password'), h.context as never);
    const thrown = await strict
      .resolve({ 'Fn::GetAtt': ['Target', 'SomeUnenrichedAttr'] }, h.context as never)
      .then(
        () => undefined,
        (r: unknown) => r
      );

    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).toContain('--strict-getatt');
    expect(message, 'the PHYSICAL ID is masked too — it is a needle here').not.toContain(PASSWORD);
    expect(message).toContain('***');
  });
});

describe('#2827 review — guardedPhysicalIdFallback arm 1, the shape refusal', () => {
  it('masks both operands in the *Arn/*Url shape refusal', async () => {
    const h = makeHarness({
      Resources: { Target: { Type: 'AWS::SQS::Queue', Properties: {} } },
    });
    h.context.resources = {
      Target: { physicalId: PASSWORD, resourceType: 'AWS::SQS::Queue' },
    } as never;
    await h.resolver.resolve(assembled('password'), h.context as never);

    const message = await messageOf(h, { 'Fn::GetAtt': ['Target', 'SomeArn'] });
    expect(message, 'the premise: this is the shape-refusal arm').toContain('is not an ARN');
    expect(message, 'the physical id is a needle here and must not print').not.toContain(PASSWORD);
    expect(message).toContain('***');
  });
});

/**
 * Call directly: `resolveValue` rebuilds structures, so no caller can pass shared or cyclic
 * references through.
 */
function maskValueLeavesDirectly(h: Harness, value: unknown): unknown {
  expect(typeof maskValueLeaves, 'the premise: the walk is reachable under this name').toBe(
    'function'
  );
  return maskValueLeaves(h.resolver, value, h.context as unknown as ResolverContext);
}

describe('#2827 review — maskValueLeaves, directly', () => {
  function splitRender(h: Harness): string {
    const line = loggedText()
      .split('\n')
      .filter((l) => l.includes('Resolved Fn::Split:'));
    expect(line, 'the line must be present').toHaveLength(1);
    return line[0] ?? '';
  }

  // Use the `Fn::Cidr` type refusal: `Fn::Split` yields `string[]`, which never reaches the object
  // branch.
  async function cidrRefusal(h: Harness, ipBlock: unknown): Promise<string> {
    return await messageOf(h, { 'Fn::Cidr': [ipBlock, 2, 8] });
  }

  it('masks a needle in KEY position', async () => {
    const h = makeHarness();
    const recorded = await h.resolver.resolve(assembled('password'), h.context as never);
    expect(recorded, 'the premise: the needle is recorded on this bag').toBe(PASSWORD);

    const message = await cidrRefusal(h, { [PASSWORD]: 'inner' });
    expect(message).toContain('ipBlock must be a string');
    expect(message, 'the KEY is masked, not only values').not.toContain(PASSWORD);
    expect(message).toContain('"***"');
    expect(message, 'the non-secret value survives').toContain('inner');
  });

  it('renders a repeated NON-cyclic sub-object twice, not as null', async () => {
    const h = makeHarness();
    const recorded = await h.resolver.resolve(assembled('password'), h.context as never);
    expect(recorded, 'the premise: the needle is recorded on this bag').toBe(PASSWORD);

    const shared = { k: PASSWORD };
    const masked = maskValueLeavesDirectly(h, { a: shared, b: shared }) as Record<string, unknown>;

    expect(JSON.stringify(masked)).toBe('{"a":{"k":"***"},"b":{"k":"***"}}');
    expect(masked['b'], 'one shared input, one shared replacement').toBe(masked['a']);
  });

  it('terminates on a CYCLE, closing it on the replacement', async () => {
    const h = makeHarness();
    const recorded = await h.resolver.resolve(assembled('password'), h.context as never);
    expect(recorded, 'the premise: the needle is recorded on this bag').toBe(PASSWORD);

    const cyclic: Record<string, unknown> = { k: PASSWORD };
    cyclic['self'] = cyclic;
    const masked = maskValueLeavesDirectly(h, cyclic) as Record<string, unknown>;

    expect(masked['k'], 'the leaves are still masked on the way down').toBe('***');
    expect(masked['self'], 'the cycle closes on the REPLACEMENT, not on the input').toBe(masked);
  });

  it('memoizes inside an ARRAY too — a repeat and a self-reference', async () => {
    const h = makeHarness();
    const shared = { k: 'v' };
    const cyclic: unknown[] = [shared, shared];
    cyclic.push(cyclic);

    const masked = maskValueLeavesDirectly(h, cyclic) as unknown[];

    expect(masked, 'a fresh array, not the input').not.toBe(cyclic);
    expect(masked[1], 'the repeat takes the memo').toBe(masked[0]);
    expect(masked[2], 'the self-reference closes on the replacement').toBe(masked);
  });

  it('keeps an own `__proto__` key instead of writing through the prototype', async () => {
    const h = makeHarness();
    const withProto = JSON.parse('{"__proto__": {"k":"v"}, "sibling": "s"}') as Record<
      string,
      unknown
    >;
    expect(
      Object.hasOwn(withProto, '__proto__'),
      'the premise: JSON.parse makes it an OWN key'
    ).toBe(true);

    const message = await cidrRefusal(h, withProto);
    expect(message, 'the field survives the walk').toContain('__proto__');
    expect(message).toContain('"k":"v"');
    expect(message, 'and its sibling is unaffected').toContain('"sibling":"s"');
  });

  it('leaves a value with nothing recorded byte-identical', async () => {
    const h = makeHarness();
    await h.resolver.resolve({ 'Fn::Split': [',', 'a,b,c'] }, h.context as never);
    expect(splitRender(h)).toBe('Resolved Fn::Split: split by "," resolved to ["a","b","c"]');
  });
});

/**
 * Where an outer mask covers the JSON, only an escaped needle (`QUOTED_PASSWORD`) detects a
 * missing leaf mask.
 */
describe('#2827 review round 4 — the leaf-mask call sites nothing fenced', () => {
  function requireEncodingHidesIt(secret: string): void {
    expect(
      JSON.stringify(secret),
      'the premise: `JSON.stringify` rewrites this plaintext, so no literal needle matches the encoded form and only a LEAF mask can have masked it'
    ).not.toContain(secret);
  }

  const escapedForm = (secret: string): string => JSON.stringify(secret).slice(1, -1);

  function lineContaining(needle: string): string {
    const lines = loggedText()
      .split('\n')
      .filter((l) => l.includes(needle));
    expect(lines, `exactly one \`${needle}\` line, or the case is vacuous`).toHaveLength(1);
    return lines[0] ?? '';
  }

  it('Fn::Select masks the ELEMENT it picked — the only mask on that line', async () => {
    const h = makeHarness();
    const picked = await h.resolver.resolve(
      { 'Fn::Select': [1, ['public-a', assembled('password')]] },
      h.context as never
    );
    expect(picked, 'the premise: the picked element IS the plaintext').toBe(PASSWORD);

    const line = lineContaining('Resolved Fn::Select:');
    expect(line).toContain('index 1');
    expect(line, 'nothing else masks this line').not.toContain(PASSWORD);
    expect(line).toContain('***');
  });

  it('CONTROL: Fn::Select prints an UNRECORDED element verbatim, with a LIVE needle bag', async () => {
    // The bag must be non-empty, or this control passes with no needles to match.
    const h = makeHarness();
    const recorded = await h.resolver.resolve(assembled('password'), h.context as never);
    expect(recorded, 'the premise: a needle IS recorded, so declining is a decision').toBe(
      PASSWORD
    );

    await h.resolver.resolve({ 'Fn::Select': [0, [UNRECORDED, 'other']] }, h.context as never);

    const line = lineContaining('Resolved Fn::Select:');
    expect(line).toContain(UNRECORDED);
    expect(line, 'the mask is a needle set, not a blanket').not.toContain('***');
  });

  it('Fn::FindInMap masks the MAPPED VALUE, before the encoding', async () => {
    const h = makeHarness({
      Resources: {},
      Mappings: { RealMap: { RealTop: { RealSecond: QUOTED_PASSWORD } } },
    });
    const recorded = await h.resolver.resolve(assembled('quotepw'), h.context as never);
    expect(recorded, 'the premise: the quoted needle is recorded').toBe(QUOTED_PASSWORD);
    requireEncodingHidesIt(QUOTED_PASSWORD);

    await h.resolver.resolve(
      { 'Fn::FindInMap': ['RealMap', 'RealTop', 'RealSecond'] },
      h.context as never
    );

    const line = lineContaining('Resolved Fn::FindInMap:');
    expect(line, 'the keys are a CONTROL — not a blanket mask').toContain(
      'RealMap.RealTop.RealSecond'
    );
    expect(line, 'the escaped form must not survive either').not.toContain(
      escapedForm(QUOTED_PASSWORD)
    );
    expect(line).toContain('"***"');
  });

  it("the VPC Ipv6CidrBlocks line masks each block before the encoding", async () => {
    const h = makeHarness({
      Resources: { Vpc: { Type: 'AWS::EC2::VPC', Properties: {} } },
    });
    h.context.resources = {
      Vpc: { physicalId: 'vpc-0123456789abcdef0', resourceType: 'AWS::EC2::VPC' },
    } as never;
    const recorded = await h.resolver.resolve(assembled('quotepw'), h.context as never);
    expect(recorded, 'the premise: the quoted needle is recorded').toBe(QUOTED_PASSWORD);
    requireEncodingHidesIt(QUOTED_PASSWORD);
    vpcBehaviour.ipv6Block = QUOTED_PASSWORD;

    const blocks = await h.resolver.resolve(
      { 'Fn::GetAtt': ['Vpc', 'Ipv6CidrBlocks'] },
      h.context as never
    );
    expect(blocks, 'the premise: the walk really ran over this value').toEqual([QUOTED_PASSWORD]);

    const line = lineContaining('Resolved VPC Ipv6CidrBlocks');
    expect(line, 'the VPC id is a CONTROL, not a needle').toContain('vpc-0123456789abcdef0');
    expect(line, 'the escaped form is what the outer mask cannot see').not.toContain(
      escapedForm(QUOTED_PASSWORD)
    );
    expect(line).toContain('"***"');
  });

  it('Fn::Equals masks its SECOND operand, not only its first', async () => {
    const h = makeHarness();
    const equal = await h.resolver.resolve(
      { 'Fn::Equals': ['public-left', assembled('password')] },
      h.context as never
    );
    expect(equal, 'the premise: the two operands really differ').toBe(false);

    const line = lineContaining('Resolved Fn::Equals:');
    expect(line, 'the LEFT operand is a CONTROL').toContain('public-left');
    expect(line, 'nothing else masks this line').not.toContain(PASSWORD);
    expect(line).toContain('"***"');
  });

  it('the Fn::Cidr ipBlock DEBUG line masks before the encoding', async () => {
    const h = makeHarness();
    const recorded = await h.resolver.resolve(assembled('quotepw'), h.context as never);
    expect(recorded, 'the premise: the quoted needle is recorded').toBe(QUOTED_PASSWORD);
    requireEncodingHidesIt(QUOTED_PASSWORD);

    await h.resolver.resolve(
      { 'Fn::Cidr': [assembled('quotepw'), 1, 8] },
      h.context as never
    );

    const line = lineContaining('Resolving Fn::Cidr: ipBlock=');
    expect(line, 'the structural operands are a CONTROL').toContain('count=1, cidrBits=8');
    expect(line, 'the escaped form is what the outer mask cannot see').not.toContain(
      escapedForm(QUOTED_PASSWORD)
    );
    expect(line).toContain('"***"');
  });

  it('the placeholder-ARN refusal masks the recorded value it quotes', async () => {
    const placeholder = 'arn:aws:appsync:*:*:apis/abc/datasources/Ds';
    const h = makeHarness({
      Resources: { Ds: { Type: 'AWS::AppSync::DataSource', Properties: {} } },
    });
    h.context.resources = {
      Ds: {
        physicalId: 'ds-1',
        resourceType: 'AWS::AppSync::DataSource',
        attributes: { DataSourceArn: placeholder },
      },
    } as never;
    h.secrets.set(placeholder, `{{resolve:secretsmanager:${SECRET_ID}:SecretString:arn}}`);

    const message = await messageOf(h, { 'Fn::GetAtt': ['Ds', 'DataSourceArn'] });
    expect(message, 'the premise: this is the placeholder refusal').toContain('is a placeholder');
    expect(message, 'the diagnosis around it survives').toContain('AWS::AppSync::DataSource');
    expect(message).not.toContain(placeholder);
    expect(message).toContain('***');
  });

  it('CONTROL: the Fn::Cidr result line masks a recorded subnet — by one of two mutually redundant masks', async () => {
    const h = makeHarness();
    const secret = '10.0.1.0/24';
    h.secrets.set(secret, `{{resolve:secretsmanager:${SECRET_ID}:SecretString:cidr}}`);

    await h.resolver.resolve({ 'Fn::Cidr': ['10.0.0.0/16', 4, 8] }, h.context as never);

    const line = lineContaining('Fn::Cidr result:');
    expect(line, 'the premise: the computed range really contains it').not.toContain(secret);
    expect(line, 'the siblings are a CONTROL').toContain('10.0.0.0/24');
    expect(line).toContain('***');
  });
});

describe('#2827 review — the throws the first sweeps missed', () => {
  it("the nested-stack Outputs refusal masks the resolved attribute name", async () => {
    const h = makeHarness({
      Resources: { Child: { Type: 'AWS::CloudFormation::Stack', Properties: {} } },
    });
    h.context.resources = {
      Child: {
        physicalId: 'child-phys',
        resourceType: 'AWS::CloudFormation::Stack',
        attributes: { 'Outputs.Real': 'v' },
      },
    } as never;
    const message = await messageOf(h, {
      'Fn::GetAtt': [
        'Child',
        { 'Fn::Sub': ['Outputs.${Pw}', { Pw: ref('password') }] },
      ],
    });

    expect(message).not.toContain(PASSWORD);
    expect(message).toContain('declares no output named');
    expect(message, 'the available-output list is a CONTROL').toContain('Real');
    expect(message).toContain('***');
  });
});

describe('#2759 — a value TRANSFORMED during resolution gets a derived needle', () => {
  it('Fn::Base64 registers its OUTPUT, so state.json holds no decodable secret', async () => {
    const h = makeHarness();
    const encoded = await h.resolver.resolve({ 'Fn::Base64': assembled('password') }, h.context as never);

    expect(typeof encoded).toBe('string');
    expect(Buffer.from(encoded as string, 'base64').toString()).toBe(PASSWORD);
    expect(encoded as string).not.toContain(PASSWORD);

    const persisted = redactSecretsForState({ UserData: encoded }, h.secrets) as {
      UserData: string;
    };
    expect(persisted.UserData).not.toBe(encoded);
    expect(Buffer.from(persisted.UserData, 'base64').toString()).not.toBe(PASSWORD);
    expect(persisted.UserData).toBe('***');
  });

  it('...and the debug line no longer masks the input and prints the output', async () => {
    const h = makeHarness();
    const encoded = (await h.resolver.resolve(
      { 'Fn::Base64': assembled('password') },
      h.context as never
    )) as string;

    const text = loggedText();
    const base64Lines = text.split('\n').filter((l) => l.includes('Resolved Fn::Base64:'));
    expect(base64Lines, 'the resolver must have logged the line, or this is vacuous').toHaveLength(1);
    expect(base64Lines[0]).not.toContain(encoded);
    expect(base64Lines[0]).not.toContain(PASSWORD);
    expect(base64Lines[0]).toBe('Resolved Fn::Base64: *** resolved to ***');
  });

  it('an ASSEMBLED input counts too: base64 of a string that CONTAINS a secret', async () => {
    const h = makeHarness();
    const encoded = (await h.resolver.resolve(
      { 'Fn::Base64': { 'Fn::Sub': ['#!/bin/bash\nPW=${Pw}\n', { Pw: ref('password') }] } },
      h.context as never
    )) as string;

    expect(Buffer.from(encoded, 'base64').toString()).toContain(PASSWORD);
    const persisted = redactSecretsForState({ UserData: encoded }, h.secrets) as {
      UserData: string;
    };
    expect(Buffer.from(persisted.UserData, 'base64').toString()).not.toContain(PASSWORD);
  });

  it('CONTROL: base64 of a value nothing recorded is persisted as itself', async () => {
    const h = makeHarness();
    const encoded = (await h.resolver.resolve(
      { 'Fn::Base64': literal('#!/bin/bash\necho hello\n') },
      h.context as never
    )) as string;

    const persisted = redactSecretsForState({ UserData: encoded }, h.secrets) as {
      UserData: string;
    };
    expect(persisted.UserData).toBe(encoded);
    expect(persisted.UserData).not.toBe('***');
  });

  it('a JSON-ESCAPED echo is masked, because the LEAVES are masked before encoding', async () => {
    const h = makeHarness({
      Resources: { Target: { Type: 'AWS::SQS::Queue', Properties: {} } },
    });
    const message = await messageOf(h, {
      'Fn::GetAtt': ['Target', { 'Fn::Split': [',', assembled('quotepw')] }],
    });

    expect(message).not.toContain(QUOTED_PASSWORD);
    expect(message, 'nor its JSON-ENCODED form, which is the shape that used to print').not.toContain(
      JSON.stringify(QUOTED_PASSWORD).slice(1, -1)
    );
    expect(message).toContain('must resolve to a string');
    expect(message).toContain('***');
  });

  it('CONTROL: an UNRECORDED array in the same position is rendered verbatim', async () => {
    const h = makeHarness({
      Resources: { Target: { Type: 'AWS::SQS::Queue', Properties: {} } },
    });
    const message = await messageOf(h, {
      'Fn::GetAtt': ['Target', { 'Fn::Split': [',', literal(`${UNRECORDED},second`)] }],
    });

    expect(message).toContain(UNRECORDED);
    expect(message).toContain('second');
    expect(message).not.toContain('***');
  });

  it('the Fn::Split debug line keeps its JSON rendering while masking the leaf', async () => {
    const h = makeHarness();
    await h.resolver.resolve({ 'Fn::Split': [',', assembled('quotepw')] }, h.context as never);

    const splitLines = loggedText()
      .split('\n')
      .filter((l) => l.includes('Resolved Fn::Split:'));
    expect(splitLines).toHaveLength(1);
    expect(splitLines[0]).not.toContain(QUOTED_PASSWORD);
    expect(splitLines[0]).toContain('["***"]');
  });
});
