import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { stsSend, kmsConfigs, stsConfigs } = vi.hoisted(() => ({
  stsSend: vi.fn(),
  kmsConfigs: [] as Record<string, unknown>[],
  stsConfigs: [] as Record<string, unknown>[],
}));

vi.mock('../../../../src/utils/logger.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('@aws-sdk/client-sts', async (original) => ({
  ...(await original<object>()),
  STSClient: class {
    constructor(config: Record<string, unknown>) {
      stsConfigs.push(config);
    }
    send = stsSend;
    destroy() {}
  },
}));
vi.mock('@aws-sdk/client-kms', async (original) => ({
  ...(await original<object>()),
  KMSClient: class {
    constructor(config: Record<string, unknown>) {
      kmsConfigs.push(config);
    }
    async send() {
      return { Aliases: [{ AliasName: 'alias/app', TargetKeyId: 'key-1' }] };
    }
    destroy() {}
  },
}));

import { ContextProviderRegistry } from '../../../../src/synthesis/context-providers/index.js';

const CALLER = '111111111111';
const OTHER = '222222222222';
const LOOKUP_ROLE = `arn:\${AWS::Partition}:iam::${OTHER}:role/cdk-lookup-role`;

function resolve(props: Record<string, unknown>, callerAccount: string | null = CALLER) {
  const registry = new ContextProviderRegistry({
    ...(callerAccount !== null && { callerAccount }),
  });
  const query = { region: 'us-east-1', aliasName: 'alias/app', ...props } as never;
  return registry.resolve([
    { key: 'one', provider: 'key-provider', props: query },
    { key: 'two', provider: 'key-provider', props: query },
  ]);
}

describe('the account a context lookup runs in', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    stsSend.mockReset();
    kmsConfigs.length = 0;
    stsConfigs.length = 0;
    stsSend.mockResolvedValue({
      Credentials: { AccessKeyId: 'AK', SecretAccessKey: 'SK', SessionToken: 'ST' },
    });
  });

  it("uses the current credentials in the caller's own account, without calling STS", async () => {
    const answers = await resolve({ account: CALLER, lookupRoleArn: LOOKUP_ROLE });
    expect(answers['one']).toEqual({ keyId: 'key-1' });
    expect(stsSend).not.toHaveBeenCalled();
    expect(kmsConfigs[0]).not.toHaveProperty('credentials.sessionToken', 'ST');
  });

  it('assumes the lookup role once for another account', async () => {
    const answers = await resolve({
      account: OTHER,
      lookupRoleArn: LOOKUP_ROLE,
      lookupRoleExternalId: 'ext',
      assumeRoleAdditionalOptions: { Tags: [{ Key: 'k', Value: 'v' }], RoleArn: 'ignored' },
    });
    expect(answers['one']).toEqual({ keyId: 'key-1' });
    expect(answers['two']).toEqual({ keyId: 'key-1' });
    expect(stsSend).toHaveBeenCalledTimes(1);
    expect(stsSend.mock.calls[0]![0].input).toMatchObject({
      RoleArn: `arn:aws:iam::${OTHER}:role/cdk-lookup-role`,
      ExternalId: 'ext',
      Tags: [{ Key: 'k', Value: 'v' }],
      TransitiveTagKeys: ['k'],
    });
    expect(stsConfigs[0]).toMatchObject({ region: 'us-east-1' });
    for (const config of kmsConfigs) {
      expect(config['credentials']).toEqual({
        accessKeyId: 'AK',
        secretAccessKey: 'SK',
        sessionToken: 'ST',
      });
    }
  });

  it("takes the session name as the CDK CLI does, and the stack's own options over it", async () => {
    vi.stubEnv('CDK_ROLE_SESSION_NAME', 'from-env');
    await resolve({ account: OTHER, lookupRoleArn: LOOKUP_ROLE });
    expect(stsSend.mock.calls[0]![0].input).toMatchObject({ RoleSessionName: 'from-env' });
    await resolve({
      account: OTHER,
      lookupRoleArn: LOOKUP_ROLE,
      lookupRoleExternalId: 'ext',
      assumeRoleAdditionalOptions: { RoleSessionName: 'own', ExternalId: 'own-ext' },
    });
    expect(stsSend.mock.calls[1]![0].input).toMatchObject({
      RoleSessionName: 'own',
      ExternalId: 'own-ext',
    });
  });

  it('does not reuse the credentials of another external id', async () => {
    const query = (lookupRoleExternalId: string) => ({
      key: lookupRoleExternalId,
      provider: 'key-provider',
      props: {
        region: 'us-east-1',
        aliasName: 'alias/app',
        account: OTHER,
        lookupRoleArn: LOOKUP_ROLE,
        lookupRoleExternalId,
      },
    });
    await new ContextProviderRegistry({ callerAccount: CALLER }).resolve([query('a'), query('b')]);
    expect(stsSend.mock.calls.map(([c]) => c.input.ExternalId)).toEqual(['a', 'b']);
  });

  it('refuses the lookup when STS returns no complete credentials', async () => {
    stsSend.mockResolvedValue({ Credentials: { AccessKeyId: 'AK', SecretAccessKey: 'SK' } });
    const answer = (await resolve({ account: OTHER, lookupRoleArn: LOOKUP_ROLE }))[
      'one'
    ] as Record<string, unknown>;
    expect(answer['$providerError']).toContain('STS returned no credentials');
    expect(kmsConfigs).toEqual([]);
  });

  it('uses the current credentials when the query names no concrete account', async () => {
    expect((await resolve({ account: 'unknown-account' }))['one']).toEqual({ keyId: 'key-1' });
    expect(stsSend).not.toHaveBeenCalled();
  });

  it.each([
    ['names no lookup role', { account: OTHER }],
    [
      "names a role of the caller's account",
      { account: OTHER, lookupRoleArn: `arn:aws:iam::${CALLER}:role/x` },
    ],
    ['names no role ARN', { account: OTHER, lookupRoleArn: 'not-an-arn' }],
  ])('refuses the lookup when the stack %s', async (_, props) => {
    const answer = (await resolve(props))['one'] as Record<string, unknown>;
    expect(answer['$providerError']).toContain(
      `the lookup is for account ${OTHER}, but the current credentials are for account ${CALLER}`
    );
    expect(answer['$dontSaveContext']).toBe(true);
    expect(stsSend).not.toHaveBeenCalled();
    expect(kmsConfigs).toEqual([]);
  });

  it('refuses the lookup when the account of the current credentials is unknown', async () => {
    const answer = (await resolve({ account: OTHER, lookupRoleArn: LOOKUP_ROLE }, null))[
      'one'
    ] as Record<string, unknown>;
    expect(answer['$providerError']).toContain(
      `the lookup is for account ${OTHER}, but cdkd could not tell which account`
    );
    expect(kmsConfigs).toEqual([]);
  });

  it('refuses the lookup when the role cannot be assumed', async () => {
    stsSend.mockRejectedValue(
      Object.assign(new Error('not authorized'), { name: 'AccessDenied', $metadata: {} })
    );
    const answer = (await resolve({ account: OTHER, lookupRoleArn: LOOKUP_ROLE }))[
      'one'
    ] as Record<string, unknown>;
    expect(answer['$providerError']).toContain('assuming the lookup role');
    expect(answer['$providerError']).toContain('--trust-for-lookup');
    expect(kmsConfigs).toEqual([]);
  });
});
