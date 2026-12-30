/**
 * go-to-k/cdkd#9823 through the real `cdkd drift`: Cloud Control always reads a listener rule's
 * `UseExistingClientSecret` as `false`, so a template declaring `true` was drift nobody made.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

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

const provider = vi.hoisted(() => ({
  readCurrentState: vi.fn(),
  update: vi.fn(),
  getDriftUnknownPaths: vi.fn(),
}));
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
import { misreadMemberPaths } from '../../../src/provisioning/cloud-control/send-only-members.js';

const RULE_TYPE = 'AWS::ElasticLoadBalancingV2::ListenerRule';
const ARN = 'arn:aws:elasticloadbalancing:us-east-1:000000000000:';
const SECRET = 'literal-oidc-secret';
const ENDPOINTS = {
  Issuer: 'https://idp.example.com',
  AuthorizationEndpoint: 'https://idp.example.com/authorize',
  TokenEndpoint: 'https://idp.example.com/token',
  UserInfoEndpoint: 'https://idp.example.com/userinfo',
  ClientId: 'probe',
};
const TARGET = { Type: 'forward', Order: 2, TargetGroupArn: `${ARN}targetgroup/tg/7370e8ffd2ec9621` };
type Bag = Record<string, unknown>;

const properties = (oidc: Bag): Bag => ({
  ListenerArn: `${ARN}listener/app/lb/0123456789abcdef/fedcba9876543210`,
  Priority: 10,
  Conditions: [{ Field: 'path-pattern', PathPatternConfig: { Values: ['/a'] } }],
  Actions: [
    { Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: { ...ENDPOINTS, ...oidc } },
    TARGET,
  ],
});
/** Cloud Control's read shows no secret and always `false` for the flag. */
const read = (over: Bag = {}, flag = false): Bag =>
  properties({
    OnUnauthenticatedRequest: 'authenticate',
    SessionTimeout: 604800,
    Scope: 'openid',
    SessionCookieName: 'AWSELBAuthSessionCookie',
    AuthenticationRequestExtraParams: {},
    ...over,
    UseExistingClientSecret: flag,
  });

/** What the template may declare to keep or set the secret. */
const DECLARED: Array<[string, Bag]> = [
  ['UseExistingClientSecret: true', { UseExistingClientSecret: true }],
  ['ClientSecret', { ClientSecret: SECRET }],
  ['ClientSecret and UseExistingClientSecret: false', { ClientSecret: SECRET, UseExistingClientSecret: false }],
];

async function runDrift(flags: string[]): Promise<number> {
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', ...flags], { from: 'user' });
  } catch (error) {
    if ((error as Error).message !== '__exit__') throw error;
  } finally {
    write.mockRestore();
  }
  const code = exit.mock.calls[0]?.[0] as number | undefined;
  exit.mockRestore();
  return code ?? 0;
}

const oidcOf = (bag: Bag): Bag =>
  ((bag['Actions'] as Bag[])[0] as Bag)['AuthenticateOidcConfig'] as Bag;

beforeEach(() => {
  logLines.length = 0;
  provider.getDriftUnknownPaths.mockImplementation((type: string) =>
    misreadMemberPaths(type).map((path) => path.join('.'))
  );
  provider.update.mockImplementation(async (_l: string, physicalId: string) => ({
    physicalId,
    wasReplaced: false,
  }));
});

describe.each(DECLARED)('a listener rule declaring %s', (_name, declared) => {
  // A deploy before this fix kept the template's flag in the baseline.
  describe.each([false, true])('its baseline holding the flag as %s', (flag) => {
    beforeEach(() => {
      const record = {
        physicalId: `${ARN}listener-rule/app/lb/0123456789abcdef/fedcba9876543210/1`,
        resourceType: RULE_TYPE,
        provisionedBy: 'cc-api',
        properties: properties(declared),
        observedProperties: read({}, flag),
      };
      stateStore.current = {
        version: 3,
        stackName: 'TestStack',
        region: 'us-east-1',
        resources: { R: record },
        outputs: {},
        lastModified: 0,
      } as unknown as StackState;
    });

    it('is clean when nobody changed it', async () => {
      provider.readCurrentState.mockResolvedValue(read());
      expect(await runDrift([])).toBe(0);
    });

    it('reports a change of another member, and --revert keeps the secret usable', async () => {
      provider.readCurrentState.mockResolvedValue(read({ ClientId: 'changed' }));
      expect(await runDrift([])).toBe(1);
      expect(await runDrift(['--revert', '--yes'])).toBe(0);
      expect(provider.update).toHaveBeenCalledTimes(1);
      const sent = oidcOf(provider.update.mock.calls[0]![3] as Bag);
      expect(sent['ClientId']).toBe('probe');
      expect(sent['ClientSecret']).toBe(declared['ClientSecret']);
      // The template leaves SessionTimeout out: the action was paired, not replaced by its own.
      expect(sent['SessionTimeout']).toBe(604800);
      if (declared['UseExistingClientSecret'] !== undefined) {
        expect(sent['UseExistingClientSecret']).toBe(declared['UseExistingClientSecret']);
      }
      expect(logLines.join('\n')).not.toContain(SECRET);
    });
  });
});
