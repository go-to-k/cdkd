import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend, warnSpy } = vi.hoisted(() => ({ mockSend: vi.fn(), warnSpy: vi.fn() }));

vi.mock('@aws-sdk/client-appsync', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-appsync')>(
    '@aws-sdk/client-appsync'
  );
  return {
    ...actual,
    AppSyncClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

import {
  GetGraphqlApiCommand,
  GetGraphqlApiEnvironmentVariablesCommand,
  UpdateGraphqlApiCommand,
} from '@aws-sdk/client-appsync';
import { AppSyncProvider } from '../../../src/provisioning/providers/appsync-provider.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const TYPE = 'AWS::AppSync::GraphQLApi';
const ROLE = 'arn:aws:iam::123456789012:role/AppSyncLogs';
const FN = 'arn:aws:lambda:us-east-1:123456789012:function:auth';

/** The config block each primary `AuthenticationType` needs, CFn-shaped, and its SDK member. */
const PRIMARY: Array<[string, string, Record<string, unknown>, string]> = [
  [
    'AMAZON_COGNITO_USER_POOLS',
    'UserPoolConfig',
    { UserPoolId: 'us-east-1_pool', AwsRegion: 'us-east-1', DefaultAction: 'ALLOW' },
    'userPoolConfig',
  ],
  ['OPENID_CONNECT', 'OpenIDConnectConfig', { Issuer: 'https://issuer.example.com' }, 'openIDConnectConfig'],
  ['AWS_LAMBDA', 'LambdaAuthorizerConfig', { AuthorizerUri: FN }, 'lambdaAuthorizerConfig'],
];

/**
 * go-to-k/cdkd#7538: what a GraphQL API removal leaves, against
 * CloudFormation's A/B. `UpdateGraphqlApi` REPLACES every member (measured:
 * an omitted one is reset), and AppSync refuses an `AuthenticationType` whose
 * config block is missing.
 */
describe('AppSync GraphQLApi removals (#7538)', () => {
  let provider: AppSyncProvider;
  const base = { Name: 'MyApi', AuthenticationType: 'API_KEY' };
  const sentInput = () => {
    const cmd = mockSend.mock.calls.find((c) => c[0] instanceof UpdateGraphqlApiCommand)?.[0];
    expect(cmd).toBeDefined();
    return (cmd as UpdateGraphqlApiCommand).input;
  };
  const warned = () => warnSpy.mock.calls.map((c) => String(c[0])).join('\n');

  beforeEach(() => {
    mockSend.mockReset();
    warnSpy.mockReset();
    mockSend.mockResolvedValue({});
    provider = new AppSyncProvider();
  });

  it('sends xrayEnabled: false for a removed XrayEnabled (CloudFormation resets it to false)', async () => {
    await provider.update('L', 'api-1', TYPE, base, { ...base, XrayEnabled: true });
    expect(sentInput().xrayEnabled).toBe(false);
  });

  it('says that it left out a name it did not change (go-to-k/cdkd#9626)', async () => {
    const recorded = { ...base, Name: 'n-{{resolve:secretsmanager:s}}' };
    const desired = { ...base, Name: 'n-hunter22' };
    const leftOut = async (...changed: string[]) =>
      (
        await provider.update('L', 'api-1', TYPE, desired, recorded, {
          changedProperties: new Set(changed),
        })
      ).leftOutProperties;
    expect(await leftOut('Tags')).toEqual(['Name']);
    expect(await leftOut('Name')).toBeUndefined();
  });

  it('leaves xrayEnabled off the call when neither side declares it', async () => {
    await provider.update('L', 'api-1', TYPE, { ...base, QueryDepthLimit: 3 }, base);
    expect(sentInput()).not.toHaveProperty('xrayEnabled');
  });

  it.each([
    ['with a recorded role', { CloudWatchLogsRoleArn: ROLE, FieldLogLevel: 'ALL' }],
    ['without a recorded role', { FieldLogLevel: 'ERROR' }],
  ])('omits logConfig for a removed LogConfig %s, without a warning', async (_label, log) => {
    await provider.update('L', 'api-1', TYPE, base, { ...base, LogConfig: log });
    expect(sentInput()).not.toHaveProperty('logConfig');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('omits enhancedMetricsConfig for a removed EnhancedMetricsConfig, without a warning', async () => {
    await provider.update('L', 'api-1', TYPE, base, {
      ...base,
      EnhancedMetricsConfig: {
        ResolverLevelMetricsBehavior: 'FULL_REQUEST_RESOLVER_METRICS',
        DataSourceLevelMetricsBehavior: 'FULL_REQUEST_DATA_SOURCE_METRICS',
        OperationLevelMetricsConfig: 'ENABLED',
      },
    });
    expect(sentInput()).not.toHaveProperty('enhancedMetricsConfig');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  describe.each(PRIMARY)('primary %s with %s removed', (authType, key, block, sdkMember) => {
    const previous = { Name: 'MyApi', AuthenticationType: authType, [key]: block, XrayEnabled: true };
    const desired = { Name: 'MyApi', AuthenticationType: authType };

    it('refuses on a template-path update before any call, naming the type and the block', async () => {
      const promise = provider.update('L', 'api-1', TYPE, desired, previous);
      await expect(promise).rejects.toBeInstanceOf(ProvisioningError);
      await expect(promise).rejects.toThrow(`AuthenticationType ${authType} requires ${key}`);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it.each([['replayingState'], ['desiredFromAwsReadback']])(
      'keeps the recorded block on a %s update, records it, and warns',
      async (flag) => {
        const result = await provider.update('L', 'api-1', TYPE, desired, previous, {
          [flag]: true,
        });
        expect(sentInput()[sdkMember as keyof UpdateGraphqlApiCommand['input']]).toBeDefined();
        expect(result.effectiveProperties).toEqual({ ...desired, [key]: block });
        expect(warned()).toContain(`keeping the recorded ${key}`);
      }
    );

    it('warns and sends the state-borne bag as is when nothing is recorded', async () => {
      const { [key]: _dropped, ...previousWithout } = previous;
      const result = await provider.update('L', 'api-1', TYPE, desired, previousWithout, {
        replayingState: true,
      });
      expect(sentInput()).not.toHaveProperty(sdkMember);
      expect(result.effectiveProperties).toBeUndefined();
      expect(warned()).toContain(
        `no ${key} for its AuthenticationType and no usable one is recorded`
      );
    });

    it('never sends a recorded block holding a *** mask (a NoEcho value)', async () => {
      const masked = Object.fromEntries(Object.keys(block).map((k) => [k, '***']));
      const result = await provider.update(
        'L',
        'api-1',
        TYPE,
        desired,
        { ...previous, [key]: masked },
        { replayingState: true }
      );
      expect(sentInput()).not.toHaveProperty(sdkMember);
      expect(result.effectiveProperties).toBeUndefined();
      expect(warned()).toContain('no usable one is recorded');
    });

    it('records the kept block beside a skipped environment-variable map', async () => {
      // The skipped PUT records the map AWS still holds, read back live.
      mockSend.mockImplementation(async (cmd: unknown) =>
        cmd instanceof GetGraphqlApiEnvironmentVariablesCommand
          ? { environmentVariables: { K: 'v' } }
          : {}
      );
      const result = await provider.update(
        'L',
        'api-1',
        TYPE,
        { ...desired, EnvironmentVariables: 'not-a-map' },
        { ...previous, EnvironmentVariables: { K: 'v' } },
        { replayingState: true }
      );
      expect(result.effectiveProperties).toEqual({
        ...desired,
        [key]: block,
        EnvironmentVariables: { K: 'v' },
      });
    });
  });

  it('refuses a template-path update with the block present but the primary type changed to need another', async () => {
    const promise = provider.update(
      'L',
      'api-1',
      TYPE,
      { Name: 'MyApi', AuthenticationType: 'AWS_LAMBDA', OpenIDConnectConfig: { Issuer: 'https://i' } },
      { Name: 'MyApi', AuthenticationType: 'OPENID_CONNECT', OpenIDConnectConfig: { Issuer: 'https://i' } }
    );
    await expect(promise).rejects.toThrow('AuthenticationType AWS_LAMBDA requires LambdaAuthorizerConfig');
    expect(mockSend).not.toHaveBeenCalled();
  });

  describe('an additional provider without its config block', () => {
    const fullList = [
      { AuthenticationType: 'OPENID_CONNECT', OpenIDConnectConfig: { Issuer: 'https://i' } },
      { AuthenticationType: 'AWS_LAMBDA', LambdaAuthorizerConfig: { AuthorizerUri: FN } },
    ];
    const brokenList = [fullList[0], { AuthenticationType: 'AWS_LAMBDA' }];
    const previous = { ...base, AdditionalAuthenticationProviders: fullList };
    const desired = { ...base, AdditionalAuthenticationProviders: brokenList };

    it('refuses on a template-path update before any call, naming the entry', async () => {
      const promise = provider.update('L', 'api-1', TYPE, desired, previous);
      await expect(promise).rejects.toThrow(
        'AdditionalAuthenticationProviders[1] (AuthenticationType AWS_LAMBDA) requires LambdaAuthorizerConfig'
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('fills only the missing block from the recorded entry on a state-borne update', async () => {
      // The desired list drops the recorded OIDC entry and adds AWS_IAM: both
      // stay as desired; only the Lambda entry's block comes from the record.
      const stateDesired = {
        ...base,
        AdditionalAuthenticationProviders: [
          { AuthenticationType: 'AWS_IAM' },
          { AuthenticationType: 'AWS_LAMBDA' },
        ],
      };
      const result = await provider.update('L', 'api-1', TYPE, stateDesired, previous, {
        replayingState: true,
      });
      const sent = sentInput().additionalAuthenticationProviders;
      expect(sent?.map((p) => p.authenticationType)).toEqual(['AWS_IAM', 'AWS_LAMBDA']);
      expect(sent?.[1]?.lambdaAuthorizerConfig).toEqual({ authorizerUri: FN });
      expect(result.effectiveProperties).toEqual({
        ...base,
        AdditionalAuthenticationProviders: [
          { AuthenticationType: 'AWS_IAM' },
          { AuthenticationType: 'AWS_LAMBDA', LambdaAuthorizerConfig: { AuthorizerUri: FN } },
        ],
      });
      expect(warned()).toContain(
        'AdditionalAuthenticationProviders[1] has no LambdaAuthorizerConfig; keeping the recorded'
      );
    });

    it('never guesses between two recorded entries of the same type', async () => {
      const twoIssuers = [
        { AuthenticationType: 'OPENID_CONNECT', OpenIDConnectConfig: { Issuer: 'https://a' } },
        { AuthenticationType: 'OPENID_CONNECT', OpenIDConnectConfig: { Issuer: 'https://b' } },
      ];
      const result = await provider.update(
        'L',
        'api-1',
        TYPE,
        // Index 0 of the desired list is AWS_IAM, so neither recorded entry sits at its index.
        {
          ...base,
          AdditionalAuthenticationProviders: [
            { AuthenticationType: 'AWS_IAM' },
            { AuthenticationType: 'API_KEY' },
            { AuthenticationType: 'OPENID_CONNECT' },
          ],
        },
        { ...base, AdditionalAuthenticationProviders: twoIssuers },
        { replayingState: true }
      );
      expect(result.effectiveProperties).toBeUndefined();
      expect(sentInput().additionalAuthenticationProviders?.[2]).not.toHaveProperty(
        'openIDConnectConfig'
      );
      expect(warned()).toContain('no single usable one is recorded');
    });

    it('never takes the same-index entry either when two share its type', async () => {
      // The forward change inserted issuer X at index 0; the revert keeps only
      // issuer Y, whose block is missing. Index 0 matching must not trust X.
      const recorded = [
        { AuthenticationType: 'OPENID_CONNECT', OpenIDConnectConfig: { Issuer: 'https://x' } },
        { AuthenticationType: 'OPENID_CONNECT', OpenIDConnectConfig: { Issuer: 'https://y' } },
      ];
      const result = await provider.update(
        'L',
        'api-1',
        TYPE,
        { ...base, AdditionalAuthenticationProviders: [{ AuthenticationType: 'OPENID_CONNECT' }] },
        { ...base, AdditionalAuthenticationProviders: recorded },
        { replayingState: true }
      );
      expect(result.effectiveProperties).toBeUndefined();
      expect(sentInput().additionalAuthenticationProviders?.[0]).not.toHaveProperty(
        'openIDConnectConfig'
      );
      expect(warned()).toContain('no single usable one is recorded');
    });

    it('sends the entry as is when no recorded entry of its type is usable', async () => {
      const result = await provider.update(
        'L',
        'api-1',
        TYPE,
        desired,
        { ...base, AdditionalAuthenticationProviders: [null, { AuthenticationType: 'AWS_LAMBDA' }] },
        { replayingState: true }
      );
      expect(result.effectiveProperties).toBeUndefined();
      expect(warned()).toContain('no single usable one is recorded');
    });

    it('accepts AWS_IAM / API_KEY entries, which need no block', async () => {
      await provider.update(
        'L',
        'api-1',
        TYPE,
        {
          ...base,
          AdditionalAuthenticationProviders: [
            { AuthenticationType: 'AWS_IAM' },
            { AuthenticationType: 'API_KEY' },
          ],
        },
        base
      );
      expect(sentInput().additionalAuthenticationProviders).toHaveLength(2);
    });
  });

  // go-to-k/cdkd#7538: `UpdateGraphqlApi` resets a member it is not sent, so a
  // malformed block the shape guard leaves off would CLEAR the live one. The
  // live block is read and sent instead.
  describe('an unusable block is sent as it is live', () => {
    const livePool = { userPoolId: 'us-east-1_live', awsRegion: 'us-east-1', defaultAction: 'DENY' };
    const liveExtra = [
      { authenticationType: 'OPENID_CONNECT', openIDConnectConfig: { issuer: 'https://live' } },
    ];
    const liveMetrics = {
      resolverLevelMetricsBehavior: 'PER_RESOLVER_METRICS',
      dataSourceLevelMetricsBehavior: 'PER_DATA_SOURCE_METRICS',
      operationLevelMetricsConfig: 'ENABLED',
    };
    const armLive = (api: Record<string, unknown>) =>
      mockSend.mockImplementation(async (cmd: unknown) =>
        cmd instanceof GetGraphqlApiCommand ? { graphqlApi: { name: 'MyApi', ...api } } : {}
      );
    const pool = { Name: 'MyApi', AuthenticationType: 'AMAZON_COGNITO_USER_POOLS' };

    it.each([['replayingState'], ['desiredFromAwsReadback']])(
      'keeps and records the live UserPoolConfig on a %s update',
      async (flag) => {
        armLive({ authenticationType: 'AMAZON_COGNITO_USER_POOLS', userPoolConfig: livePool });
        const desired = { ...pool, UserPoolConfig: 'not-an-object', OwnerContact: 'o' };
        const result = await provider.update(
          'L',
          'api-1',
          TYPE,
          desired,
          { ...pool, UserPoolConfig: { UserPoolId: 'us-east-1_old' } },
          { [flag]: true }
        );
        expect(sentInput().userPoolConfig).toEqual(livePool);
        expect(result.effectiveProperties).toEqual({
          ...desired,
          UserPoolConfig: { UserPoolId: 'us-east-1_live', AwsRegion: 'us-east-1', DefaultAction: 'DENY' },
        });
        expect(warned()).toContain('keeping the live value');
      }
    );

    it('keeps the live additional-provider list when one entry is malformed', async () => {
      armLive({ authenticationType: 'API_KEY', additionalAuthenticationProviders: liveExtra });
      const result = await provider.update(
        'L',
        'api-1',
        TYPE,
        { ...base, AdditionalAuthenticationProviders: ['not-an-object'] },
        { ...base, OwnerContact: 'o' },
        { replayingState: true }
      );
      expect(sentInput().additionalAuthenticationProviders).toEqual(liveExtra);
      expect(result.effectiveProperties).toEqual({
        ...base,
        AdditionalAuthenticationProviders: [
          { AuthenticationType: 'OPENID_CONNECT', OpenIDConnectConfig: { Issuer: 'https://live' } },
        ],
      });
    });

    it('sends and records nothing for a block the API does not hold live', async () => {
      armLive({ authenticationType: 'API_KEY' });
      const result = await provider.update(
        'L',
        'api-1',
        TYPE,
        { ...base, EnhancedMetricsConfig: 'not-an-object' },
        { ...base, OwnerContact: 'o' },
        { replayingState: true }
      );
      expect(sentInput()).not.toHaveProperty('enhancedMetricsConfig');
      expect(result.effectiveProperties).toEqual(base);
    });

    it('keeps the live block for an UNCHANGED malformed one on a template-path update, recording nothing', async () => {
      armLive({ authenticationType: 'API_KEY', enhancedMetricsConfig: liveMetrics });
      const result = await provider.update(
        'L',
        'api-1',
        TYPE,
        { ...base, EnhancedMetricsConfig: 'not-an-object', QueryDepthLimit: 4 },
        { ...base, EnhancedMetricsConfig: 'not-an-object', QueryDepthLimit: 3 }
      );
      expect(sentInput().enhancedMetricsConfig).toEqual(liveMetrics);
      expect(sentInput().queryDepthLimit).toBe(4);
      expect(result.effectiveProperties).toBeUndefined();
    });

    it('reads nothing live when every block is usable', async () => {
      await provider.update('L', 'api-1', TYPE, { ...base, QueryDepthLimit: 4 }, base);
      expect(mockSend.mock.calls.some((c) => c[0] instanceof GetGraphqlApiCommand)).toBe(false);
    });
  });
});
