import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8427 / #8428: an SDK-routed `AWS::ElasticLoadBalancingV2::Listener`
// with an `authenticate-oidc` default action. Its `ClientSecret` is write-only
// (`DefaultActions.*.AuthenticateOidcConfig.ClientSecret`) and DescribeListeners
// never returns it. Real `cdkd drift`, real ELBv2 provider, mocked ELBv2 client.

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]) => {
    logged.lines.push(args.map(String).join(' '));
  };
  const logger = {
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: log,
    info: log,
    warn: log,
    error: log,
  };
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
const SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:oidc-AbCdEf';
const sm = vi.hoisted(() => ({
  send: async (cmd: { input?: { SecretId?: string } }) => {
    // A secret that is gone: the revert cannot resolve a reference to it.
    if (cmd.input?.SecretId?.includes('gone')) {
      throw Object.assign(new Error("Secrets Manager can't find the specified secret."), {
        name: 'ResourceNotFoundException',
      });
    }
    return {
      SecretString: JSON.stringify({ cs: 'resolved-oidc-secret' }),
      VersionId: 'v1',
      ARN: 'arn:aws:secretsmanager:us-east-1:000000000000:secret:oidc-AbCdEf',
    };
  },
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: vi.fn() };
    },
    get secretsManager() {
      return sm;
    },
    clientsForRegion: () => ({ secretsManager: sm }),
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({ secretsManager: sm, clientsForRegion: () => ({ secretsManager: sm }) }),
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const saved = vi.fn(async (..._args: unknown[]) => '"etag-2"');
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: (...args: unknown[]) => saved(...args),
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const registry = vi.hoisted(() => ({ provider: undefined as unknown }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => registry.provider,
    getProviderFor: () => ({ provider: registry.provider, provisionedBy: 'sdk' }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({ readCurrentState: vi.fn(async () => undefined) })),
}));
// The type's write-only paths: the committed snapshot, no DescribeType.
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});

const live = vi.hoisted(() => ({ port: 443, actions: undefined as unknown[] | undefined }));
const elbv2Send = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-elastic-load-balancing-v2', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-elastic-load-balancing-v2')>()),
  ElasticLoadBalancingV2Client: function ElasticLoadBalancingV2Client() {
    return { send: elbv2Send, config: { region: async () => 'us-east-1' } };
  },
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { clearWriteOnlyDriftPathsCache } from '../../../src/cli/commands/drift/baseline-keys.js';
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';
import { setAwsEndpointOverrideSource } from '../../../src/utils/aws-client-defaults.js';

const ARN = 'arn:aws:elasticloadbalancing:us-east-1:000000000000:listener/app/lb/0123456789abcdef/fedcba9876543210';
const LB = 'arn:aws:elasticloadbalancing:us-east-1:000000000000:loadbalancer/app/lb/0123456789abcdef';
const OIDC = {
  Issuer: 'https://idp.example.com',
  AuthorizationEndpoint: 'https://idp.example.com/auth',
  TokenEndpoint: 'https://idp.example.com/token',
  UserInfoEndpoint: 'https://idp.example.com/userinfo',
  ClientId: 'cdkd',
  OnUnauthenticatedRequest: 'authenticate',
  Scope: 'openid',
  SessionCookieName: 'AWSELBAuthSessionCookie',
};
/** What DescribeListeners returns: AWS defaults filled, never the secret. */
const readActions = () => [
  {
    Type: 'authenticate-oidc',
    Order: 1,
    AuthenticateOidcConfig: { ...OIDC, SessionTimeout: 604800 },
  },
  { Type: 'fixed-response', Order: 2, FixedResponseConfig: { StatusCode: '200', ContentType: 'text/plain' } },
];
/**
 * The template's actions, the secret declared. CDK synthesizes `SessionTimeout`
 * as a string, which the revert's list match reads as the read's number.
 */
const templateActions = (secret: string, sessionTimeout: string | number) => [
  {
    Type: 'authenticate-oidc',
    Order: 1,
    AuthenticateOidcConfig: { ...OIDC, SessionTimeout: sessionTimeout, ClientSecret: secret },
  },
  { Type: 'fixed-response', Order: 2, FixedResponseConfig: { StatusCode: '200', ContentType: 'text/plain' } },
];
const templateProps = (secret: string, sessionTimeout: string | number = '604800') => ({
  LoadBalancerArn: LB,
  Port: 443,
  Protocol: 'HTTP',
  DefaultActions: templateActions(secret, sessionTimeout),
});
const observed = () => ({
  LoadBalancerArn: LB,
  Port: 443,
  Protocol: 'HTTP',
  Certificates: [],
  DefaultActions: readActions(),
  AlpnPolicy: [],
  MutualAuthentication: {},
  ListenerAttributes: [],
  Tags: [],
});
const stack = (record: Partial<ResourceState>): { state: StackState; etag: string } => ({
  state: {
    version: 3,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: {
      L: { physicalId: ARN, resourceType: 'AWS::ElasticLoadBalancingV2::Listener', ...record } as ResourceState,
    },
    outputs: {},
    lastModified: 0,
  },
  etag: '"etag-1"',
});

const LITERAL = 'literal-oidc-secret';
const REFERENCE = `{{resolve:secretsmanager:${SECRET_ARN}:SecretString:cs::}}`;

async function runDrift(args: string[]): Promise<string> {
  const original = process.stdout.write.bind(process.stdout);
  let out = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...args], {
      from: 'user',
    });
  } catch {
    // drift exits through the stubbed process.exit
  } finally {
    process.stdout.write = original;
  }
  return out;
}
const sent = (name: string) =>
  elbv2Send.mock.calls
    .map(([cmd]) => cmd as { constructor: { name: string }; input: Record<string, unknown> })
    .filter((cmd) => cmd.constructor.name === name)
    .map((cmd) => cmd.input);
const sentSecrets = (input: Record<string, unknown> | undefined) =>
  ((input?.['DefaultActions'] ?? []) as Array<{ AuthenticateOidcConfig?: Record<string, unknown> }>)
    .filter((a) => a.AuthenticateOidcConfig)
    .map((a) => a.AuthenticateOidcConfig!['ClientSecret']);

let exitSpy: ReturnType<typeof vi.spyOn>;
/** The revert reached AWS, AWS took it, and the post-revert check found it applied. */
const expectReverted = (): void => {
  expect(exitCode()).toBe(0);
  expect(logged.lines.join('\n')).toContain('1 reverted');
  expect(live.port).toBe(443);
};
const exitCode = (): number | undefined => {
  const calls = exitSpy.mock.calls;
  return calls.length === 0 ? 0 : (calls[calls.length - 1]![0] as number | undefined);
};
beforeEach(() => {
  logged.lines.length = 0;
  live.port = 443;
  live.actions = readActions();
  clearWriteOnlyDriftPathsCache();
  registry.provider = new ELBv2Provider();
  elbv2Send.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
    switch (cmd.constructor.name) {
      case 'ModifyListenerCommand': {
        // AWS applies the call and never reads the secret back.
        const input = cmd.input;
        if (input['Port'] !== undefined) live.port = input['Port'] as number;
        if (Array.isArray(input['DefaultActions'])) {
          live.actions = (input['DefaultActions'] as Array<Record<string, unknown>>).map((a) => {
            const oidc = a['AuthenticateOidcConfig'] as Record<string, unknown> | undefined;
            if (!oidc) return a;
            const { ClientSecret: _secret, ...rest } = oidc;
            return { ...a, AuthenticateOidcConfig: { ...rest, SessionTimeout: Number(rest['SessionTimeout']) } };
          });
        }
        return {};
      }
      case 'DescribeListenersCommand':
        return {
          Listeners: [
            {
              ListenerArn: ARN,
              LoadBalancerArn: LB,
              Port: live.port,
              Protocol: 'HTTP',
              DefaultActions: structuredClone(live.actions),
              Certificates: [],
              AlpnPolicy: [],
            },
          ],
        };
      case 'DescribeListenerAttributesCommand':
        return { Attributes: [] };
      case 'DescribeTagsCommand':
        return { TagDescriptions: [{ ResourceArn: ARN, Tags: [] }] };
      default:
        return {};
    }
  });
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
  setAwsEndpointOverrideSource(undefined);
});

describe('drift of an OIDC listener compared against its template (go-to-k/cdkd#8428)', () => {
  for (const [label, secret] of [
    ['a literal', LITERAL],
    ['a {{resolve:}} reference', REFERENCE],
    ['a mask', '***'],
  ] as const) {
    it(`${label} ClientSecret with nothing changed is clean, and --json prints no secret`, async () => {
      mockGetState.mockResolvedValue(stack({ properties: templateProps(secret, 604800) }));
      const out = await runDrift(['--json']);
      const [report] = JSON.parse(out) as Array<{ drifted: unknown[]; clean: Array<{ logicalId: string }> }>;
      expect(report!.drifted).toEqual([]);
      expect(report!.clean.map((c) => c.logicalId)).toEqual(['L']);
      expect(exitCode()).toBe(0);
      expect(out).not.toContain(LITERAL);
      expect(out).not.toContain('resolved-oidc-secret');
      expect(out).not.toContain('ClientSecret');
    });
  }

  it('a real change beside it is still drift, printed without the template secret', async () => {
    live.port = 8443;
    mockGetState.mockResolvedValue(stack({ properties: templateProps(LITERAL, 604800) }));
    const out = await runDrift(['--json']);
    const [report] = JSON.parse(out) as Array<{ drifted: Array<{ changes: Array<{ path: string }> }> }>;
    expect(report!.drifted.flatMap((d) => d.changes.map((c) => c.path))).toEqual(['Port']);
    expect(out).not.toContain(LITERAL);
  });
});

describe('drift --revert of an OIDC listener on AWS (go-to-k/cdkd#8427)', () => {
  for (const [label, record] of [
    ['an observed baseline', (s: string) => ({ properties: templateProps(s), observedProperties: observed() })],
    // A template baseline declaring SessionTimeout as CDK's string: the revert
    // verification reads it as the read's number (#8430).
    ['a template baseline', (s: string) => ({ properties: templateProps(s) })],
  ] as const) {
    it(`${label}: a port-only revert sends the template's literal secret`, async () => {
      live.port = 8443;
      mockGetState.mockResolvedValue(stack(record(LITERAL)));
      const out = await runDrift(['--revert', '--yes']);
      const [input] = sent('ModifyListenerCommand');
      expect(input?.['Port']).toBe(443);
      expect(sentSecrets(input)).toEqual([LITERAL]);
      expect(out).toContain("fills in the template's write-only fields of DefaultActions");
      expectReverted();
    });

    it(`${label}: a changed OIDC member reverts and verifies, the secret sent`, async () => {
      live.actions = readActions();
      (live.actions[0] as { AuthenticateOidcConfig: Record<string, unknown> }).AuthenticateOidcConfig[
        'ClientId'
      ] = 'oob';
      mockGetState.mockResolvedValue(stack(record(LITERAL)));
      await runDrift(['--revert', '--yes']);
      const [input] = sent('ModifyListenerCommand');
      expect(sentSecrets(input)).toEqual([LITERAL]);
      expectReverted();
    });

    it(`${label}: an OIDC action deleted out of band comes back with its secret`, async () => {
      live.actions = [readActions()[1]];
      mockGetState.mockResolvedValue(stack(record(LITERAL)));
      await runDrift(['--revert', '--yes']);
      const [input] = sent('ModifyListenerCommand');
      expect(sentSecrets(input)).toEqual([LITERAL]);
      expectReverted();
    });

    it(`${label}: a {{resolve:}} secret is sent resolved and printed nowhere`, async () => {
      live.port = 8443;
      mockGetState.mockResolvedValue(stack(record(REFERENCE)));
      const out = await runDrift(['--revert', '--yes']);
      const [input] = sent('ModifyListenerCommand');
      expect(sentSecrets(input)).toEqual(['resolved-oidc-secret']);
      expect(out + logged.lines.join('\n')).not.toContain('resolved-oidc-secret');
      expectReverted();
    });
  }

  it('a template declaring UseExistingClientSecret: false beside the secret still sends it (send-only flag, never read)', async () => {
    live.port = 8443;
    const props = templateProps(LITERAL);
    (props.DefaultActions[0]!.AuthenticateOidcConfig as Record<string, unknown>)[
      'UseExistingClientSecret'
    ] = false;
    mockGetState.mockResolvedValue(stack({ properties: props, observedProperties: observed() }));
    await runDrift(['--revert', '--yes']);
    const [input] = sent('ModifyListenerCommand');
    expect(sentSecrets(input)).toEqual([LITERAL]);
    expectReverted();
  });

  for (const [label, record] of [
    ['an observed baseline', (p: Record<string, unknown>) => ({ properties: p, observedProperties: observed() })],
    ['a template baseline', (p: Record<string, unknown>) => ({ properties: p })],
  ] as const) {
    it(`${label}: a template declaring UseExistingClientSecret: true instead of a secret sends the flag back`, async () => {
      live.port = 8443;
      const props = templateProps(LITERAL, 604800);
      const oidc = props.DefaultActions[0]!.AuthenticateOidcConfig as Record<string, unknown>;
      delete oidc['ClientSecret'];
      oidc['UseExistingClientSecret'] = true;
      mockGetState.mockResolvedValue(stack(record(props)));
      await runDrift(['--revert', '--yes']);
      const [input] = sent('ModifyListenerCommand');
      const sentOidc = (input?.['DefaultActions'] as Array<{ AuthenticateOidcConfig?: Record<string, unknown> }>)
        .find((a) => a.AuthenticateOidcConfig)!.AuthenticateOidcConfig!;
      expect(sentOidc['UseExistingClientSecret']).toBe(true);
      expect(sentOidc['ClientSecret']).toBeUndefined();
      expectReverted();
    });
  }

  it('a template baseline declaring UseExistingClientSecret: false compares clean', async () => {
    const props = templateProps(LITERAL, 604800);
    (props.DefaultActions[0]!.AuthenticateOidcConfig as Record<string, unknown>)[
      'UseExistingClientSecret'
    ] = false;
    mockGetState.mockResolvedValue(stack({ properties: props }));
    const out = await runDrift(['--json']);
    const [report] = JSON.parse(out) as Array<{ drifted: unknown[] }>;
    expect(report!.drifted).toEqual([]);
  });

  it('the update sees the secret on its previous side too, so a diffing provider reads no change there', async () => {
    live.port = 8443;
    const provider = registry.provider as ELBv2Provider;
    const update = vi.spyOn(provider, 'update');
    mockGetState.mockResolvedValue(
      stack({ properties: templateProps(LITERAL), observedProperties: observed() })
    );
    await runDrift(['--revert', '--yes']);
    expect(update).toHaveBeenCalledTimes(1);
    const [, , , desired, previous] = update.mock.calls[0]!;
    expect(sentSecrets(desired)).toEqual([LITERAL]);
    expect(sentSecrets(previous)).toEqual([LITERAL]);
    expect(previous['Port']).toBe(8443);
  });

  it('an action list that does not pair with the template is sent as it is, with a warning', async () => {
    live.port = 8443;
    // An `--accept` recorded another client id: no template action matches.
    const accepted = observed();
    (accepted.DefaultActions[0]!.AuthenticateOidcConfig as Record<string, unknown>)['ClientId'] = 'accepted';
    // AWS holds neither: a list holding the template's one is the deploy's own (go-to-k/cdkd#9108).
    live.actions = readActions();
    (live.actions[0] as { AuthenticateOidcConfig: Record<string, unknown> }).AuthenticateOidcConfig[
      'ClientId'
    ] = 'out-of-band';
    mockGetState.mockResolvedValue(
      stack({ properties: templateProps(LITERAL), observedProperties: accepted })
    );
    await runDrift(['--revert', '--yes']);
    const [input] = sent('ModifyListenerCommand');
    expect(sentSecrets(input)).toEqual([undefined]);
    expect(logged.lines.join('\n')).toContain(
      "did not fill in the template's write-only fields of DefaultActions"
    );
  });

  it('an --accepted sibling action does not keep the OIDC action from its secret', async () => {
    live.port = 8443;
    const accepted = observed();
    (accepted.DefaultActions[1]!.FixedResponseConfig as Record<string, unknown>)['StatusCode'] = '404';
    mockGetState.mockResolvedValue(
      stack({ properties: templateProps(LITERAL), observedProperties: accepted })
    );
    await runDrift(['--revert', '--yes']);
    const [input] = sent('ModifyListenerCommand');
    expect(sentSecrets(input)).toEqual([LITERAL]);
  });

  it('a reference the revert cannot resolve stops that revert before any write', async () => {
    live.port = 8443;
    const unresolvable =
      '{{resolve:secretsmanager:arn:aws:secretsmanager:us-east-1:000000000000:secret:gone-AbCdEf:SecretString:cs::}}';
    mockGetState.mockResolvedValue(
      stack({ properties: templateProps(unresolvable), observedProperties: observed() })
    );
    await runDrift(['--revert', '--yes']);
    // The lookup really ran and failed, and nothing reached AWS.
    expect(logged.lines.join('\n')).toContain("Secrets Manager can't find the specified secret.");
    expect(sent('ModifyListenerCommand')).toEqual([]);
    expect(exitCode()).not.toBe(0);
  });

  it("an --accepted OIDC endpoint does not take the template's secret", async () => {
    live.port = 8443;
    const accepted = observed();
    (accepted.DefaultActions[0]!.AuthenticateOidcConfig as Record<string, unknown>)['Issuer'] =
      'https://other-idp.example.com';
    live.actions = structuredClone(accepted.DefaultActions);
    mockGetState.mockResolvedValue(
      stack({ properties: templateProps(LITERAL), observedProperties: accepted })
    );
    await runDrift(['--revert', '--yes']);
    const [input] = sent('ModifyListenerCommand');
    expect(sentSecrets(input)).toEqual([undefined]);
    expect(logged.lines.join('\n')).toContain(
      "did not fill in the template's write-only fields of DefaultActions"
    );
  });

  it('a provider echoing what it sent as effectiveProperties records no secret in the baseline', async () => {
    live.port = 8443;
    const provider = registry.provider as ELBv2Provider;
    vi.spyOn(provider, 'update').mockImplementation(async (_l, physicalId, _t, desired) => {
      live.port = 443;
      return { physicalId, wasReplaced: false, effectiveProperties: structuredClone(desired) };
    });
    saved.mockClear();
    mockGetState.mockResolvedValue(
      stack({ properties: templateProps(LITERAL), observedProperties: observed() })
    );
    await runDrift(['--revert', '--yes']);
    expect(saved).toHaveBeenCalled();
    for (const call of saved.mock.calls) {
      const state = call[2] as StackState;
      expect(JSON.stringify(state.resources['L']?.observedProperties ?? {})).not.toContain(LITERAL);
    }
  });

  it('a masked recorded secret is never sent: the payload stays as before', async () => {
    live.port = 8443;
    mockGetState.mockResolvedValue(
      stack({ properties: templateProps('***'), observedProperties: observed() })
    );
    const out = await runDrift(['--revert', '--yes']);
    const [input] = sent('ModifyListenerCommand');
    expect(sentSecrets(input)).toEqual([undefined]);
    expect(JSON.stringify(input)).not.toContain('***');
    expect(out).not.toContain("template's write-only fields");
  });

  it('on AWS Emulator nothing is filled: the #8399 refusal stands', async () => {
    setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9297' }));
    live.port = 8443;
    mockGetState.mockResolvedValue(
      stack({ properties: templateProps(LITERAL), observedProperties: observed() })
    );
    await runDrift(['--revert', '--yes']);
    expect(sent('ModifyListenerCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toContain('an authenticate-oidc action would be sent without its client secret');
  });
});
