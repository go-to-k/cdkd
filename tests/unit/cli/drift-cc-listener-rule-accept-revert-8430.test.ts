/**
 * go-to-k/cdkd#8430 through the real `cdkd drift` command: a Cloud Control
 * routed listener rule with an OIDC action and a forward action that declares
 * its one-target `ForwardConfig`. `--accept` of an out-of-band OIDC
 * `SessionCookieName` records the forward action with its declared
 * `ForwardConfig`, so the next `--revert` still pairs the template's actions
 * item by item: it grafts the write-only client secret and keeps the accepted
 * cookie name, never sending the template's list whole.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// The fake read keeps answering what the update sent; verification is
// covered by `drift-revert-verify-7025.test.ts`.
vi.mock('../../../src/cli/commands/drift/revert-verify.js', () => ({
  verifyRevertedStack: vi.fn(async () => ({ notApplied: 0, unverified: 0 })),
}));
import type { StackState } from '../../../src/types/state.js';

const logLines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const push =
    (level: string) =>
    (...args: unknown[]): void => {
      logLines.push(`${level} ${args.map(String).join(' ')}`);
    };
  const make = (): Record<string, unknown> => ({
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    child: () => make(),
  });
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => make() };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({ secretsManager: { send: vi.fn() } }),
}));

const stateStore = vi.hoisted(() => ({ current: undefined as StackState | undefined }));
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: vi.fn(async () =>
      stateStore.current ? { state: structuredClone(stateStore.current), etag: '"e"' } : null
    ),
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: vi.fn(async (_stack: string, _region: string, state: StackState) => {
      stateStore.current = structuredClone(state);
      return '"e2"';
    }),
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const provider = vi.hoisted(() => ({ readCurrentState: vi.fn(), update: vi.fn() }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => provider,
    getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }),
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
vi.mock('../../../src/provisioning/read-only-properties.js', () => ({
  getReadOnlyPropertyPaths: vi.fn(async () => ['RuleArn', 'IsDefault']),
}));
// The committed snapshots stand in for DescribeType.
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
    tryGetLiveTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  cachedCreateOnlyPropertyPaths: vi.fn(() => Promise.resolve([['ListenerArn']])),
  getCreateOnlyPropertyPaths: vi.fn(async () => [['ListenerArn']]),
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';

const TYPE = 'AWS::ElasticLoadBalancingV2::ListenerRule';
const RULE = 'arn:aws:elasticloadbalancing:us-east-1:000000000000:listener-rule/app/lb/0123456789abcdef/fedcba9876543210/1';
const LISTENER = 'arn:aws:elasticloadbalancing:us-east-1:000000000000:listener/app/lb/0123456789abcdef/fedcba9876543210';
const TG = 'arn:aws:elasticloadbalancing:us-east-1:000000000000:targetgroup/tg/7370e8ffd2ec9621';
const SECRET = 'literal-oidc-secret';
const ENDPOINTS = {
  Issuer: 'https://idp.example.com',
  AuthorizationEndpoint: 'https://idp.example.com/authorize',
  TokenEndpoint: 'https://idp.example.com/token',
  UserInfoEndpoint: 'https://idp.example.com/userinfo',
  ClientId: 'probe',
};
const EXPANSION = {
  TargetGroups: [{ TargetGroupArn: TG, Weight: 1 }],
  TargetGroupStickinessConfig: { Enabled: false },
};
const CONDITIONS = [{ Field: 'path-pattern', PathPatternConfig: { Values: ['/a'] } }];

/** The template: the forward action declares its one-target ForwardConfig. */
const template = {
  ListenerArn: LISTENER,
  Priority: 10,
  Conditions: CONDITIONS,
  Actions: [
    { Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: { ...ENDPOINTS, ClientSecret: SECRET } },
    { Type: 'forward', Order: 2, TargetGroupArn: TG, ForwardConfig: EXPANSION },
  ],
};
/** Cloud Control's read: AWS's filled members, never the secret. */
const read = (cookie: string, priority = 10) => ({
  ListenerArn: LISTENER,
  Priority: priority,
  Conditions: CONDITIONS,
  Actions: [
    {
      Order: 1,
      Type: 'authenticate-oidc',
      AuthenticateOidcConfig: {
        ...ENDPOINTS,
        OnUnauthenticatedRequest: 'authenticate',
        UseExistingClientSecret: false,
        SessionTimeout: 604800,
        Scope: 'openid',
        SessionCookieName: cookie,
        AuthenticationRequestExtraParams: {},
      },
    },
    { Order: 2, TargetGroupArn: TG, Type: 'forward', ForwardConfig: EXPANSION },
  ],
  RuleArn: RULE,
});

let exitSpy: ReturnType<typeof vi.spyOn>;
async function runDrift(flags: string[]): Promise<void> {
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', ...flags], { from: 'user' });
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    process.stdout.write = original;
  }
}

describe('a Cloud Control listener rule: --accept, then --revert (go-to-k/cdkd#8430)', () => {
  beforeEach(() => {
    logLines.length = 0;
    stateStore.current = {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: {
        R: {
          physicalId: RULE,
          resourceType: TYPE,
          provisionedBy: 'cc-api',
          properties: structuredClone(template),
          observedProperties: read('AWSELBAuthSessionCookie'),
        },
      },
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    provider.update.mockImplementation(async (_l: string, physicalId: string) => ({
      physicalId,
      wasReplaced: false,
    }));
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });
  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('the accepted forward action keeps its declared ForwardConfig, and the revert grafts item by item', async () => {
    provider.readCurrentState.mockResolvedValue(read('custom-cookie'));
    await runDrift(['--accept', '--yes']);
    const accepted = stateStore.current!.resources['R']!.observedProperties as {
      Actions: Array<Record<string, unknown>>;
    };
    const forward = accepted.Actions.find((a) => a['Type'] === 'forward');
    expect(forward?.['ForwardConfig']).toEqual(EXPANSION);
    const oidc = accepted.Actions.find((a) => a['Type'] === 'authenticate-oidc');
    expect((oidc?.['AuthenticateOidcConfig'] as Record<string, unknown>)['SessionCookieName']).toBe(
      'custom-cookie'
    );

    // A later out-of-band priority change, reverted from the accepted baseline.
    provider.readCurrentState.mockResolvedValue(read('custom-cookie', 20));
    await runDrift(['--revert', '--yes']);
    expect(provider.update).toHaveBeenCalledTimes(1);
    const sent = provider.update.mock.calls[0]![3] as { Priority: unknown; Actions: Array<Record<string, unknown>> };
    expect(sent.Priority).toBe(10);
    const sentOidc = sent.Actions.find((a) => a['Type'] === 'authenticate-oidc')!['AuthenticateOidcConfig'] as Record<
      string,
      unknown
    >;
    expect(sentOidc['ClientSecret']).toBe(SECRET);
    // Not the template's list whole: the accepted cookie name survives.
    expect(sentOidc['SessionCookieName']).toBe('custom-cookie');
    expect(logLines.join('\n')).not.toContain('could not be matched');
  });
});

describe('a Cloud Control listener whose template spells SessionTimeout as a number: --revert (go-to-k/cdkd#8430)', () => {
  const LISTENER_TYPE = 'AWS::ElasticLoadBalancingV2::Listener';
  // The listener's schema types SessionTimeout as a string, which Cloud
  // Control reads back (`"3600"`); a template override may spell a number.
  const listenerTemplate = {
    LoadBalancerArn: 'arn:aws:elasticloadbalancing:us-east-1:000000000000:loadbalancer/app/lb/0123456789abcdef',
    Port: 443,
    Protocol: 'HTTPS',
    DefaultActions: [
      {
        Type: 'authenticate-oidc',
        Order: 1,
        AuthenticateOidcConfig: { ...ENDPOINTS, SessionTimeout: 3600, ClientSecret: SECRET },
      },
    ],
  };
  const listenerRead = (port: number) => ({
    ...listenerTemplate,
    Port: port,
    DefaultActions: [
      {
        Order: 1,
        Type: 'authenticate-oidc',
        AuthenticateOidcConfig: {
          ...ENDPOINTS,
          OnUnauthenticatedRequest: 'authenticate',
          UseExistingClientSecret: false,
          SessionTimeout: '3600',
          Scope: 'openid',
          SessionCookieName: 'AWSELBAuthSessionCookie',
          AuthenticationRequestExtraParams: {},
        },
      },
    ],
    ListenerArn: LISTENER,
  });

  beforeEach(() => {
    logLines.length = 0;
    stateStore.current = {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: {
        L: {
          physicalId: LISTENER,
          resourceType: LISTENER_TYPE,
          provisionedBy: 'cc-api',
          properties: structuredClone(listenerTemplate),
          observedProperties: listenerRead(443),
        },
      },
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    provider.update.mockReset().mockImplementation(async (_l: string, physicalId: string) => ({
      physicalId,
      wasReplaced: false,
    }));
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });
  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('grafts the secret into the read action, not the template list whole', async () => {
    provider.readCurrentState.mockResolvedValue(listenerRead(8443));
    await runDrift(['--revert', '--yes']);
    expect(provider.update).toHaveBeenCalledTimes(1);
    const sent = provider.update.mock.calls[0]![3] as { Port: unknown; DefaultActions: Array<Record<string, unknown>> };
    expect(sent.Port).toBe(443);
    const oidc = sent.DefaultActions[0]!['AuthenticateOidcConfig'] as Record<string, unknown>;
    expect(oidc['ClientSecret']).toBe(SECRET);
    // The read's item, grafted: it keeps the members only the read holds.
    expect(oidc['Scope']).toBe('openid');
    expect(logLines.join('\n')).not.toContain('could not be matched');
  });
});
