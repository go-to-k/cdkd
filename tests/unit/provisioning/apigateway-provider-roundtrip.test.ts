import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import {
  GetMethodCommand,
  GetAccountCommand,
  UpdateAccountCommand,
  PutMethodCommand,
  CreateAuthorizerCommand,
  UpdateAuthorizerCommand,
  UpdateMethodCommand,
} from '@aws-sdk/client-api-gateway';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    apiGateway: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));
// `CreateAuthorizer` / `CreateDeployment` go through a dedicated client the
// provider builds itself (issue #2080); route it to the same `mockSend`.
vi.mock('@aws-sdk/client-api-gateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-api-gateway')>();
  return {
    ...actual,
    APIGatewayClient: vi.fn(() => ({
      send: (command: unknown) => mockSend(command),
      config: { retryStrategy: () => Promise.resolve(undefined) },
    })),
  };
});


vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { ApiGatewayProvider } from '../../../src/provisioning/providers/apigateway-provider.js';

/**
 * Read-update round-trip suite for ApiGatewayProvider.
 *
 * Mechanical guard for the three latent failure modes documented in
 * docs/provider-rules.md#readcurrentstate-for-drift-detection — Class 1 (type-discriminator-
 * dependent fields), Class 2 (structurally-incomplete-when-empty
 * fields), and the truthy-gate `update()` bug — all of which only
 * surface on the `cdkd drift --revert` round-trip
 * (`observedProperties` → `provider.update`).
 */
describe('ApiGatewayProvider read-update round-trip', () => {
  let provider: ApiGatewayProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new ApiGatewayProvider();
  });

  // ─── AWS::ApiGateway::Account ───────────────────────────────────────

  it('Account round-trip: empty CloudWatchRoleArn placeholder reaches AWS as a real clear-patch (truthy-gate fix)', async () => {
    // Truthy-gate guard. Before the fix, `updateAccountWithRetry` used
    // `cloudWatchRoleArn ? [...] : []` which silently dropped `''`,
    // so a `cdkd drift --revert` from "AWS-set CW role" → "state has
    // empty placeholder" would succeed with zero AWS-side change and
    // the next drift would re-detect the same drift forever.
    //
    // After the fix: `cloudWatchRoleArn !== undefined` ships
    // `replace /cloudwatchRoleArn ''`, which AWS documents as "clear
    // this field".
    mockSend.mockResolvedValueOnce({});

    await provider.update(
      'AccountLogical',
      'ApiGatewayAccount',
      'AWS::ApiGateway::Account',
      { CloudWatchRoleArn: '' },
      { CloudWatchRoleArn: 'arn:aws:iam::123:role/cw' }
    );

    const updateCall = mockSend.mock.calls.find((c) => c[0] instanceof UpdateAccountCommand);
    expect(updateCall).toBeDefined();
    const input = updateCall![0].input as {
      patchOperations: Array<{ op: string; path: string; value: string }>;
    };
    expect(input.patchOperations).toEqual([
      { op: 'replace', path: '/cloudwatchRoleArn', value: '' },
    ]);
  });

  it('Account round-trip: state == AWS produces zero AWS-side mutations', async () => {
    // readCurrentState produces `CloudWatchRoleArn: ''` placeholder on
    // an account that has no CloudWatch role configured. Round-tripping
    // that placeholder through update() with no drift must not change
    // AWS state — but the truthy-gate fix means an explicit `''` does
    // get pushed back. The AWS-side behavior is "replace with empty",
    // which is idempotent on an already-empty account; the SDK call
    // count below is the orthogonal "no call beyond the patch we sent"
    // assertion.
    mockSend.mockResolvedValueOnce({}); // UpdateAccount (idempotent)

    const observed = { CloudWatchRoleArn: '' };
    await provider.update(
      'AccountLogical',
      'ApiGatewayAccount',
      'AWS::ApiGateway::Account',
      observed,
      observed
    );

    // Exactly one UpdateAccount call (the idempotent clear). No other
    // commands.
    const updateCalls = mockSend.mock.calls.filter((c) => c[0] instanceof UpdateAccountCommand);
    expect(updateCalls).toHaveLength(1);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('Account readCurrentState emits the CloudWatchRoleArn placeholder', async () => {
    // Always-emit contract for the user-controllable top-level key.
    mockSend.mockResolvedValueOnce({}); // GetAccount: no CW role configured

    const observed = await provider.readCurrentState(
      'ApiGatewayAccount',
      'AccountLogical',
      'AWS::ApiGateway::Account'
    );

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(GetAccountCommand);
    expect(observed).toEqual({ CloudWatchRoleArn: '' });
  });

  // ─── AWS::ApiGateway::Method ────────────────────────────────────────

  it('Method readCurrentState (NONE auth): AuthorizerId is NOT emitted (Class 1 guard)', async () => {
    // Class 1: AuthorizerId is only valid when AuthorizationType is
    // CUSTOM or COGNITO_USER_POOLS. Emitting `''` on a NONE method
    // would make `cdkd drift --revert`'s round-trip push an invalid
    // input back to PutMethod (AWS rejects with "Invalid authorizer
    // ID specified"). The guard prevents the placeholder from ever
    // landing in observedProperties.
    mockSend.mockResolvedValueOnce({
      httpMethod: 'GET',
      authorizationType: 'NONE',
      methodIntegration: { type: 'AWS_PROXY', uri: 'arn:aws:lambda:...' },
    });

    const observed = await provider.readCurrentState(
      'api-1|res-1|GET',
      'MethodLogical',
      'AWS::ApiGateway::Method'
    );

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(GetMethodCommand);
    expect(observed).toBeDefined();
    expect(observed).not.toHaveProperty('AuthorizerId');
    // Sanity: AuthorizationScopes (COGNITO_USER_POOLS-only Class 1
    // sibling) also not emitted.
    expect(observed).not.toHaveProperty('AuthorizationScopes');
  });

  it('Method readCurrentState (COGNITO auth): AuthorizerId IS emitted (Class 1 discriminator true)', async () => {
    // Complement of the NONE test: a COGNITO_USER_POOLS method
    // legitimately has AuthorizerId, and readCurrentState must emit
    // it so drift can detect a console-side change.
    mockSend.mockResolvedValueOnce({
      httpMethod: 'POST',
      authorizationType: 'COGNITO_USER_POOLS',
      authorizerId: 'auth-xyz',
      methodIntegration: { type: 'AWS_PROXY', uri: 'arn:aws:lambda:...' },
    });

    const observed = await provider.readCurrentState(
      'api-1|res-1|POST',
      'MethodLogical',
      'AWS::ApiGateway::Method'
    );

    expect(observed).toMatchObject({
      AuthorizationType: 'COGNITO_USER_POOLS',
      AuthorizerId: 'auth-xyz',
    });
  });

  it('Method update() emits replace patches for changed primitive fields', async () => {
    // AuthorizationType / AuthorizerId / ApiKeyRequired / OperationName /
    // RequestValidatorId all change → one `replace` op each, only for
    // changed fields (no patch op for unchanged fields).
    mockSend.mockResolvedValueOnce({});

    await provider.update(
      'MethodLogical',
      'api-1|res-1|GET',
      'AWS::ApiGateway::Method',
      {
        RestApiId: 'api-1',
        ResourceId: 'res-1',
        HttpMethod: 'GET',
        AuthorizationType: 'COGNITO_USER_POOLS',
        AuthorizerId: 'auth-new',
        ApiKeyRequired: true,
        OperationName: 'getThing',
        RequestValidatorId: 'val-1',
      },
      {
        RestApiId: 'api-1',
        ResourceId: 'res-1',
        HttpMethod: 'GET',
        AuthorizationType: 'NONE',
        AuthorizerId: undefined,
        ApiKeyRequired: false,
        OperationName: undefined,
        RequestValidatorId: undefined,
      }
    );

    const updateCall = mockSend.mock.calls.find((c) => c[0] instanceof UpdateMethodCommand);
    expect(updateCall).toBeDefined();
    const input = updateCall![0].input as {
      restApiId: string;
      resourceId: string;
      httpMethod: string;
      patchOperations: Array<{ op: string; path: string; value?: string }>;
    };
    expect(input.restApiId).toBe('api-1');
    expect(input.resourceId).toBe('res-1');
    expect(input.httpMethod).toBe('GET');
    expect(input.patchOperations).toEqual(
      expect.arrayContaining([
        { op: 'replace', path: '/authorizationType', value: 'COGNITO_USER_POOLS' },
        { op: 'replace', path: '/authorizerId', value: 'auth-new' },
        { op: 'replace', path: '/apiKeyRequired', value: 'true' },
        { op: 'replace', path: '/operationName', value: 'getThing' },
        { op: 'replace', path: '/requestValidatorId', value: 'val-1' },
      ])
    );
    expect(input.patchOperations).toHaveLength(5);
  });

  it('Method update() ApiKeyRequired=false reaches AWS as a real replace (not-truthy gate)', async () => {
    // The `!== undefined` gate is load-bearing: a console-side toggle
    // from `ApiKeyRequired: true` back to `false` MUST surface as
    // `replace /apiKeyRequired false` on revert, otherwise the
    // round-trip is a silent no-op and the next drift run re-detects
    // the same divergence forever.
    mockSend.mockResolvedValueOnce({});

    await provider.update(
      'MethodLogical',
      'api-1|res-1|GET',
      'AWS::ApiGateway::Method',
      { ApiKeyRequired: false },
      { ApiKeyRequired: true }
    );

    const updateCall = mockSend.mock.calls.find((c) => c[0] instanceof UpdateMethodCommand);
    const input = updateCall![0].input as {
      patchOperations: Array<{ op: string; path: string; value?: string }>;
    };
    expect(input.patchOperations).toEqual([
      { op: 'replace', path: '/apiKeyRequired', value: 'false' },
    ]);
  });

  it('Method update() emits per-key add / remove / replace ops on RequestParameters', async () => {
    // Map-shaped property: each diffed key gets its own JSON Pointer
    // patch op. Unchanged keys produce no op.
    mockSend.mockResolvedValueOnce({});

    await provider.update(
      'MethodLogical',
      'api-1|res-1|GET',
      'AWS::ApiGateway::Method',
      {
        RequestParameters: {
          'method.request.querystring.foo': true, // added
          'method.request.querystring.bar': false, // changed (was true)
          'method.request.header.keep': true, // unchanged
        },
      },
      {
        RequestParameters: {
          'method.request.querystring.bar': true,
          'method.request.header.keep': true,
          'method.request.querystring.gone': true, // removed
        },
      }
    );

    const updateCall = mockSend.mock.calls.find((c) => c[0] instanceof UpdateMethodCommand);
    const input = updateCall![0].input as {
      patchOperations: Array<{ op: string; path: string; value?: string }>;
    };
    expect(input.patchOperations).toEqual(
      expect.arrayContaining([
        { op: 'add', path: '/requestParameters/method.request.querystring.foo', value: 'true' },
        {
          op: 'replace',
          path: '/requestParameters/method.request.querystring.bar',
          value: 'false',
        },
        { op: 'remove', path: '/requestParameters/method.request.querystring.gone' },
      ])
    );
    expect(input.patchOperations).toHaveLength(3);
  });

  it('Method update() escapes "/" in RequestModels content-type keys per RFC 6901', async () => {
    // The `application/json` content-type key MUST be escaped to
    // `application~1json` in the JSON Pointer path or AWS rejects the
    // patch op as a malformed path.
    mockSend.mockResolvedValueOnce({});

    await provider.update(
      'MethodLogical',
      'api-1|res-1|POST',
      'AWS::ApiGateway::Method',
      { RequestModels: { 'application/json': 'MyModel' } },
      {}
    );

    const updateCall = mockSend.mock.calls.find((c) => c[0] instanceof UpdateMethodCommand);
    const input = updateCall![0].input as {
      patchOperations: Array<{ op: string; path: string; value?: string }>;
    };
    expect(input.patchOperations).toEqual([
      { op: 'add', path: '/requestModels/application~1json', value: 'MyModel' },
    ]);
  });

  it('Method update() AuthorizationScopes diff emits per-element add / remove patches', async () => {
    // API Gateway refuses `replace /authorizationScopes` ("Must be one of:
    // [add, remove]"); each scope is an add / remove against the list path
    // with the scope as the value (go-to-k/cdkd#5408).
    mockSend.mockResolvedValueOnce({});

    await provider.update(
      'MethodLogical',
      'api-1|res-1|POST',
      'AWS::ApiGateway::Method',
      { AuthorizationScopes: ['pets:write', 'pets:admin'] },
      { AuthorizationScopes: ['pets:read'] }
    );

    const updateCall = mockSend.mock.calls.find((c) => c[0] instanceof UpdateMethodCommand);
    const input = updateCall![0].input as {
      patchOperations: Array<{ op: string; path: string; value?: string }>;
    };
    expect(input.patchOperations).toEqual([
      { op: 'add', path: '/authorizationScopes', value: 'pets:write' },
      { op: 'add', path: '/authorizationScopes', value: 'pets:admin' },
      { op: 'remove', path: '/authorizationScopes', value: 'pets:read' },
    ]);
  });

  it('Method update() AuthorizationScopes set -> undefined removes each scope', async () => {
    // Drift --revert use case: state has no scopes, AWS-current has one
    // (console addition). Each scope is removed by value.
    mockSend.mockResolvedValueOnce({});

    await provider.update(
      'MethodLogical',
      'api-1|res-1|POST',
      'AWS::ApiGateway::Method',
      {}, // new: undefined (cleared)
      { AuthorizationScopes: ['pets:read'] } // prev: had one scope
    );

    const updateCall = mockSend.mock.calls.find((c) => c[0] instanceof UpdateMethodCommand);
    const input = updateCall![0].input as {
      patchOperations: Array<{ op: string; path: string; value?: string }>;
    };
    expect(input.patchOperations).toEqual([
      { op: 'remove', path: '/authorizationScopes', value: 'pets:read' },
    ]);
  });

  it('Method update() diffs AuthorizationScopes as a set (go-to-k/cdkd#5408)', async () => {
    // Measured: an `add` of a scope already present is a no-op on AWS, while a
    // `remove` takes out one occurrence. Counting occurrences would let a
    // [r] -> [r, r] -> [r] sequence remove the only `r` AWS holds.
    const scopeOps = async (next: string[], prev: string[]) => {
      vi.clearAllMocks();
      await provider.update(
        'MethodLogical',
        'api-1|res-1|POST',
        'AWS::ApiGateway::Method',
        { AuthorizationScopes: next },
        { AuthorizationScopes: prev }
      );
      const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateMethodCommand);
      return (call?.[0].input as { patchOperations: unknown[] } | undefined)?.patchOperations;
    };
    expect(await scopeOps(['s/read', 's/read'], ['s/read'])).toBeUndefined();
    expect(await scopeOps(['s/read'], ['s/read', 's/read'])).toBeUndefined();
    expect(await scopeOps([], ['s/read', 's/read'])).toEqual([
      { op: 'remove', path: '/authorizationScopes', value: 's/read' },
    ]);
  });

  it('Method update() removes a dropped scope once per LIVE occurrence on a readback revert', async () => {
    // AWS removes one copy per op; a method created outside cdkd can hold a
    // repeat, and the revert's previous side is the live readback.
    const scopeOps = async (desiredFromAwsReadback: boolean) => {
      vi.clearAllMocks();
      await provider.update(
        'MethodLogical',
        'api-1|res-1|POST',
        'AWS::ApiGateway::Method',
        { AuthorizationScopes: ['s/write'] },
        { AuthorizationScopes: ['s/read', 's/read', 's/write'] },
        { desiredFromAwsReadback }
      );
      const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateMethodCommand);
      return (call?.[0].input as { patchOperations: unknown[] }).patchOperations;
    };
    expect(await scopeOps(true)).toEqual([
      { op: 'remove', path: '/authorizationScopes', value: 's/read' },
      { op: 'remove', path: '/authorizationScopes', value: 's/read' },
    ]);
    // A template previous side: createMethod sent the scopes deduplicated.
    expect(await scopeOps(false)).toEqual([
      { op: 'remove', path: '/authorizationScopes', value: 's/read' },
    ]);
  });

  it('a repeated scope in the template is not drift against a live set (go-to-k/cdkd#5408)', () => {
    const type = 'AWS::ApiGateway::Method';
    const canon = (b: Record<string, unknown>) => provider.canonicalizeDriftProperties(type, b);
    const unorderedPaths = provider.getDriftUnorderedPaths(type);
    expect(
      calculateResourceDrift(
        canon({ AuthorizationScopes: ['a', 'a'] }),
        canon({ AuthorizationScopes: ['a'] }),
        { unorderedPaths }
      )
    ).toEqual([]);
    expect(
      calculateResourceDrift(
        canon({ AuthorizationScopes: ['a', 'a'] }),
        canon({ AuthorizationScopes: ['b'] }),
        { unorderedPaths }
      )
    ).not.toEqual([]);
    const untouched = { AuthorizationScopes: ['a'] };
    expect(canon(untouched)).toBe(untouched);
  });

  it('Method update() reordered AuthorizationScopes sends no UpdateMethodCommand', async () => {
    await provider.update(
      'MethodLogical',
      'api-1|res-1|POST',
      'AWS::ApiGateway::Method',
      { AuthorizationScopes: ['pets:read', 'pets:write'] },
      { AuthorizationScopes: ['pets:write', 'pets:read'] }
    );

    expect(mockSend).not.toHaveBeenCalled();
  });

  it('Method update() with no diff sends no UpdateMethodCommand', async () => {
    // The drift --revert "no real change" round-trip case: if state
    // already matches AWS (or the only diffs are on Integration /
    // MethodResponses, which updateMethod intentionally ignores), no
    // SDK call should fire.
    const same = {
      RestApiId: 'api-1',
      ResourceId: 'res-1',
      HttpMethod: 'GET',
      AuthorizationType: 'NONE',
      Integration: {} as Record<string, unknown>,
      MethodResponses: {} as Record<string, unknown>,
    };

    await provider.update(
      'MethodLogical',
      'api-1|res-1|GET',
      'AWS::ApiGateway::Method',
      same,
      same
    );

    expect(mockSend).not.toHaveBeenCalled();
    const putMethodCalls = mockSend.mock.calls.filter((c) => c[0] instanceof PutMethodCommand);
    expect(putMethodCalls).toHaveLength(0);
  });

  // ─── AWS::ApiGateway::Authorizer ─────────────────────────────────────

  it('Authorizer update() emits replace patches for changed primitive fields', async () => {
    mockSend.mockResolvedValueOnce({});

    await provider.update(
      'AuthLogical',
      'auth-1',
      'AWS::ApiGateway::Authorizer',
      {
        RestApiId: 'api-1',
        Name: 'AuthV2',
        AuthorizerUri: 'arn:aws:apigateway:us-east-1:lambda:path/v2',
        AuthorizerCredentials: 'arn:aws:iam::123:role/v2',
        IdentitySource: 'method.request.header.AuthorizationV2',
        IdentityValidationExpression: '^Bearer ',
        AuthorizerResultTtlInSeconds: 600,
      },
      {
        RestApiId: 'api-1',
        Name: 'AuthV1',
        AuthorizerUri: 'arn:aws:apigateway:us-east-1:lambda:path/v1',
        AuthorizerCredentials: 'arn:aws:iam::123:role/v1',
        IdentitySource: 'method.request.header.Authorization',
        IdentityValidationExpression: '',
        AuthorizerResultTtlInSeconds: 300,
      }
    );

    const updateCall = mockSend.mock.calls.find((c) => c[0] instanceof UpdateAuthorizerCommand);
    expect(updateCall).toBeDefined();
    const input = updateCall![0].input as {
      restApiId: string;
      authorizerId: string;
      patchOperations: Array<{ op: string; path: string; value?: string }>;
    };
    expect(input.restApiId).toBe('api-1');
    expect(input.authorizerId).toBe('auth-1');
    expect(input.patchOperations).toEqual(
      expect.arrayContaining([
        { op: 'replace', path: '/name', value: 'AuthV2' },
        { op: 'replace', path: '/authorizerUri', value: 'arn:aws:apigateway:us-east-1:lambda:path/v2' },
        { op: 'replace', path: '/authorizerCredentials', value: 'arn:aws:iam::123:role/v2' },
        { op: 'replace', path: '/identitySource', value: 'method.request.header.AuthorizationV2' },
        { op: 'replace', path: '/identityValidationExpression', value: '^Bearer ' },
        { op: 'replace', path: '/authorizerResultTtlInSeconds', value: '600' },
      ])
    );
    expect(input.patchOperations).toHaveLength(6);
  });

  it('Authorizer update() empty IdentitySource placeholder reaches AWS as real clear-patch (not-truthy gate)', async () => {
    // Same not-truthy gate guarantee as Account.CloudWatchRoleArn: an
    // empty placeholder coming from readCurrentStateAuthorizer must
    // round-trip as `replace /identitySource ''`, otherwise drift
    // --revert silently fails to clear a console-side change.
    mockSend.mockResolvedValueOnce({});

    await provider.update(
      'AuthLogical',
      'auth-1',
      'AWS::ApiGateway::Authorizer',
      { RestApiId: 'api-1', IdentitySource: '' },
      { RestApiId: 'api-1', IdentitySource: 'method.request.header.Authorization' }
    );

    const updateCall = mockSend.mock.calls.find((c) => c[0] instanceof UpdateAuthorizerCommand);
    const input = updateCall![0].input as {
      patchOperations: Array<{ op: string; path: string; value?: string }>;
    };
    expect(input.patchOperations).toEqual([
      { op: 'replace', path: '/identitySource', value: '' },
    ]);
  });

  // API Gateway refuses `replace /providerARNs` and any per-element path
  // (`/providerARNs/<arn>`, escaped or not); each pool is an add / remove
  // against `/providerARNs` with the ARN as the value, applied in order, and a
  // step that leaves a Cognito authorizer with no pool is refused. Measured in
  // us-east-1 (go-to-k/cdkd#5408).
  describe('Authorizer ProviderARNs patches (go-to-k/cdkd#5408)', () => {
    const POOL_A = 'arn:aws:cognito-idp:us-east-1:123:userpool/us-east-1_A';
    const POOL_B = 'arn:aws:cognito-idp:us-east-1:123:userpool/us-east-1_B';
    const POOL_C = 'arn:aws:cognito-idp:us-east-1:123:userpool/us-east-1_C';
    const URI = 'arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/fn/invocations';

    async function authorizerOps(
      next: Record<string, unknown>,
      prev: Record<string, unknown>
    ): Promise<Array<{ op: string; path: string; value?: string }> | undefined> {
      // No queued response: a no-op case would never consume a once-value,
      // so priming one would describe a call the path does not make.
      await provider.update(
        'AuthLogical',
        'auth-1',
        'AWS::ApiGateway::Authorizer',
        { RestApiId: 'api-1', ...next },
        { RestApiId: 'api-1', ...prev }
      );
      const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateAuthorizerCommand);
      return (call?.[0].input as { patchOperations: Array<{ op: string; path: string }> })
        ?.patchOperations;
    }

    it('an added pool is an add of that ARN', async () => {
      expect(
        await authorizerOps({ ProviderARNs: [POOL_A, POOL_B] }, { ProviderARNs: [POOL_A] })
      ).toEqual([{ op: 'add', path: '/providerARNs', value: POOL_B }]);
    });

    it('a dropped pool is a remove of that ARN', async () => {
      expect(
        await authorizerOps({ ProviderARNs: [POOL_A] }, { ProviderARNs: [POOL_A, POOL_B] })
      ).toEqual([{ op: 'remove', path: '/providerARNs', value: POOL_B }]);
    });

    it('swapping the only pool adds the new one BEFORE removing the old one', async () => {
      // Remove-first would leave the list empty and AWS refuses that step.
      expect(await authorizerOps({ ProviderARNs: [POOL_B] }, { ProviderARNs: [POOL_A] })).toEqual(
        [
          { op: 'add', path: '/providerARNs', value: POOL_B },
          { op: 'remove', path: '/providerARNs', value: POOL_A },
        ]
      );
    });

    it('a mixed change adds every new pool, then removes every dropped one', async () => {
      expect(
        await authorizerOps(
          { ProviderARNs: [POOL_B, POOL_C] },
          { ProviderARNs: [POOL_A, POOL_B] }
        )
      ).toEqual([
        { op: 'add', path: '/providerARNs', value: POOL_C },
        { op: 'remove', path: '/providerARNs', value: POOL_A },
      ]);
    });

    it('a pool AWS holds twice is removed once per occurrence', async () => {
      // AWS keeps duplicates and a remove takes out one occurrence.
      expect(
        await authorizerOps({ ProviderARNs: [POOL_B] }, { ProviderARNs: [POOL_A, POOL_A, POOL_B] })
      ).toEqual([
        { op: 'remove', path: '/providerARNs', value: POOL_A },
        { op: 'remove', path: '/providerARNs', value: POOL_A },
      ]);
    });

    it('reordered pools send nothing', async () => {
      expect(
        await authorizerOps(
          { ProviderARNs: [POOL_B, POOL_A] },
          { ProviderARNs: [POOL_A, POOL_B] }
        )
      ).toBeUndefined();
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('TOKEN -> COGNITO_USER_POOLS adds the pool before the /type replace and keeps the removed AuthorizerUri', async () => {
      // CloudFormation keeps the old authorizerUri on this switch (measured).
      expect(
        await authorizerOps(
          { Type: 'COGNITO_USER_POOLS', ProviderARNs: [POOL_A] },
          { Type: 'TOKEN', AuthorizerUri: URI }
        )
      ).toEqual([
        { op: 'add', path: '/providerARNs', value: POOL_A },
        { op: 'replace', path: '/type', value: 'COGNITO_USER_POOLS' },
      ]);
    });

    it('COGNITO_USER_POOLS -> TOKEN removes the pools after the /type replace', async () => {
      // Removing the last pool while the authorizer is still Cognito is
      // refused; CloudFormation drops the removed ProviderARNs (measured).
      expect(
        await authorizerOps(
          { Type: 'TOKEN', AuthorizerUri: URI },
          { Type: 'COGNITO_USER_POOLS', ProviderARNs: [POOL_A] }
        )
      ).toEqual([
        { op: 'replace', path: '/type', value: 'TOKEN' },
        { op: 'replace', path: '/authorizerUri', value: URI },
        { op: 'remove', path: '/providerARNs', value: POOL_A },
      ]);
    });

    it('a removed AuthorizerUri on a TOKEN authorizer sends nothing, as CloudFormation keeps it', async () => {
      // AWS refuses an empty URI on TOKEN / REQUEST; CFn leaves the URI.
      expect(
        await authorizerOps({ Type: 'TOKEN' }, { Type: 'TOKEN', AuthorizerUri: URI })
      ).toBeUndefined();
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('an explicit empty AuthorizerUri (drift --revert placeholder) still clears it', async () => {
      expect(
        await authorizerOps(
          { Type: 'COGNITO_USER_POOLS', AuthorizerUri: '' },
          { Type: 'COGNITO_USER_POOLS', AuthorizerUri: URI }
        )
      ).toEqual([{ op: 'replace', path: '/authorizerUri', value: '' }]);
    });

    it('a reordered list compares clean in drift, for both list fields', () => {
      // The update path sends nothing for a reorder, so drift must not report
      // one either (it could never be reverted on the template baseline).
      for (const [type, key, a, b] of [
        ['AWS::ApiGateway::Authorizer', 'ProviderARNs', POOL_A, POOL_B],
        ['AWS::ApiGateway::Method', 'AuthorizationScopes', 's/read', 's/write'],
      ] as const) {
        const unorderedPaths = provider.getDriftUnorderedPaths(type);
        expect(
          calculateResourceDrift({ [key]: [a, b] }, { [key]: [b, a] }, { unorderedPaths })
        ).toEqual([]);
        expect(
          calculateResourceDrift({ [key]: [a, b] }, { [key]: [a] }, { unorderedPaths })
        ).not.toEqual([]);
      }
    });
  });

  it('Authorizer update() with no diff sends no UpdateAuthorizerCommand', async () => {
    const same = {
      RestApiId: 'api-1',
      Name: 'Auth',
      Type: 'COGNITO_USER_POOLS',
      ProviderARNs: ['arn:aws:cognito-idp:us-east-1:123:userpool/pool-A'],
      IdentitySource: 'method.request.header.Authorization',
    };

    await provider.update('AuthLogical', 'auth-1', 'AWS::ApiGateway::Authorizer', same, same);

    expect(mockSend).not.toHaveBeenCalled();
  });

  it('Authorizer update() throws ProvisioningError when RestApiId is missing', async () => {
    await expect(
      provider.update(
        'AuthLogical',
        'auth-1',
        'AWS::ApiGateway::Authorizer',
        { Name: 'Auth' },
        { Name: 'OldAuth' }
      )
    ).rejects.toThrow(/RestApiId is required/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  // ─── Authorizer #609 backfill: AuthType ────────────────────────────

  it('Authorizer create() forwards AuthType to CreateAuthorizerCommand', async () => {
    mockSend.mockResolvedValueOnce({ id: 'auth-1' });

    await provider.create('AuthLogical', 'AWS::ApiGateway::Authorizer', {
      RestApiId: 'api-1',
      Name: 'Auth',
      Type: 'REQUEST',
      AuthType: 'custom',
      AuthorizerUri:
        'arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123:function:fn/invocations',
      IdentitySource: 'method.request.header.Authorization',
    });

    expect(mockSend).toHaveBeenCalledTimes(1);
    const call = mockSend.mock.calls[0]?.[0];
    expect(call).toBeInstanceOf(CreateAuthorizerCommand);
    expect((call as CreateAuthorizerCommand).input.authType).toBe('custom');
  });

  it('Authorizer create() omits authType from CreateAuthorizerCommand when AuthType is absent', async () => {
    mockSend.mockResolvedValueOnce({ id: 'auth-1' });

    await provider.create('AuthLogical', 'AWS::ApiGateway::Authorizer', {
      RestApiId: 'api-1',
      Name: 'Auth',
      Type: 'REQUEST',
      AuthorizerUri:
        'arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123:function:fn/invocations',
      IdentitySource: 'method.request.header.Authorization',
    });

    expect(mockSend).toHaveBeenCalledTimes(1);
    const call = mockSend.mock.calls[0]?.[0];
    expect(call).toBeInstanceOf(CreateAuthorizerCommand);
    expect((call as CreateAuthorizerCommand).input.authType).toBeUndefined();
  });

  it('Authorizer update() emits replace patch when AuthType changes (existing patch-op machinery)', async () => {
    mockSend.mockResolvedValueOnce({});

    await provider.update(
      'AuthLogical',
      'auth-1',
      'AWS::ApiGateway::Authorizer',
      { RestApiId: 'api-1', Name: 'Auth', Type: 'REQUEST', AuthType: 'custom' },
      { RestApiId: 'api-1', Name: 'Auth', Type: 'REQUEST', AuthType: 'cognito_user_pools' }
    );

    expect(mockSend).toHaveBeenCalledTimes(1);
    const call = mockSend.mock.calls[0]?.[0];
    expect(call).toBeInstanceOf(UpdateAuthorizerCommand);
    const patches = (call as UpdateAuthorizerCommand).input.patchOperations as Array<{
      op: string;
      path: string;
      value: string;
    }>;
    expect(patches).toContainEqual({ op: 'replace', path: '/authType', value: 'custom' });
  });

  it('Authorizer update() AuthType removal from a template sends nothing (CloudFormation keeps it, #7538)', async () => {
    await provider.update(
      'AuthLogical',
      'auth-1',
      'AWS::ApiGateway::Authorizer',
      { RestApiId: 'api-1', Name: 'Auth', Type: 'REQUEST' /* AuthType removed */ },
      { RestApiId: 'api-1', Name: 'Auth', Type: 'REQUEST', AuthType: 'custom' }
    );

    expect(mockSend).not.toHaveBeenCalled();
  });

  it('Authorizer update() drift --revert of an absent AuthType still clears it via empty string', async () => {
    // The readback bag's absent key is AWS holding none: `drift --revert`
    // must push the empty string back to clear a console-side change.
    mockSend.mockResolvedValueOnce({});

    await provider.update(
      'AuthLogical',
      'auth-1',
      'AWS::ApiGateway::Authorizer',
      { RestApiId: 'api-1', Name: 'Auth', Type: 'REQUEST' },
      { RestApiId: 'api-1', Name: 'Auth', Type: 'REQUEST', AuthType: 'custom' },
      { desiredFromAwsReadback: true }
    );

    const call = mockSend.mock.calls[0]?.[0] as UpdateAuthorizerCommand;
    const patches = call.input.patchOperations as Array<{
      op: string;
      path: string;
      value: string;
    }>;
    expect(patches).toContainEqual({ op: 'replace', path: '/authType', value: '' });
  });

  it('Authorizer update() AuthType absent in both prev+new emits NO /authType patch', async () => {
    // Both prev and new lack AuthType; the primitiveFields gate
    // `newVal !== prevVal` is false, so no patch op fires. Any other
    // sibling field that changed would still produce its own patch.
    mockSend.mockResolvedValueOnce({});

    await provider.update(
      'AuthLogical',
      'auth-1',
      'AWS::ApiGateway::Authorizer',
      { RestApiId: 'api-1', Name: 'AuthNew', Type: 'REQUEST' },
      { RestApiId: 'api-1', Name: 'AuthOld', Type: 'REQUEST' }
    );

    const call = mockSend.mock.calls[0]?.[0] as UpdateAuthorizerCommand;
    const patches = call.input.patchOperations as Array<{
      op: string;
      path: string;
      value: string;
    }>;
    expect(patches.some((p) => p.path === '/authType')).toBe(false);
  });

  // ─── AWS::ApiGateway::Stage (#609 backfilled fields) ────────────────

  it('Stage round-trip: state == AWS produces zero AWS-side mutations for the #609-backfilled fields', async () => {
    // GetStage returns all six backfilled fields; feeding the CFn-shaped
    // readback into update() as BOTH sides must emit no UpdateStage call —
    // the `cdkd drift --revert` no-drift invariant.
    mockSend.mockResolvedValueOnce({
      stageName: 'prod',
      deploymentId: 'dep-1',
      cacheClusterEnabled: true,
      cacheClusterSize: '0.5',
      clientCertificateId: 'cert-123',
      documentationVersion: 'v1',
      accessLogSettings: { destinationArn: 'arn:log', format: '$context.requestId' },
      canarySettings: {
        percentTraffic: 25,
        deploymentId: 'dep-canary',
        stageVariableOverrides: { flag: 'canary' },
        useStageCache: false,
      },
    });

    const observed = await provider.readCurrentState('prod', 'S', 'AWS::ApiGateway::Stage', {
      RestApiId: 'api-1',
    });
    expect(observed).toBeDefined();

    await provider.update(
      'S',
      'prod',
      'AWS::ApiGateway::Stage',
      JSON.parse(JSON.stringify(observed)),
      JSON.parse(JSON.stringify(observed))
    );

    // Only the GetStage read — no UpdateStage mutation.
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  // ─── Other sub-resources ──────

  it('Deployment round-trip: readCurrentState → update() is a no-op', async () => {
    // go-to-k/cdkd#5391: Deployment.update patches `/description`; the
    // observed state handed back on both sides sends nothing.
    mockSend.mockResolvedValueOnce({ id: 'dep-1', description: 'v1' });
    const observed = await provider.readCurrentState('dep-1', 'D', 'AWS::ApiGateway::Deployment', {
      RestApiId: 'api-1',
    });
    expect(observed).toEqual({ RestApiId: 'api-1', Description: 'v1' });

    await provider.update(
      'D',
      'dep-1',
      'AWS::ApiGateway::Deployment',
      JSON.parse(JSON.stringify(observed)),
      JSON.parse(JSON.stringify(observed))
    );

    // Only the GetDeployment read — no UpdateDeployment mutation.
    expect(mockSend).toHaveBeenCalledTimes(1);
  });
});
