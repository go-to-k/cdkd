import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

const SECRET_PLAINTEXT = 'super-secret-rotated-value';
const SECRET_EXPR = '{{resolve:secretsmanager:my-secret:SecretString:client_secret::}}';
const TOKEN_SHAPED_PLAINTEXT = '{{resolve:secretsmanager:decoy/other:SecretString:key}}';
const TOKEN_EXPR = '{{resolve:secretsmanager:my-secret:SecretString:token_shaped::}}';
const TOKEN_EXPR_STAGED =
  '{{resolve:secretsmanager:my-secret:SecretString:token_shaped:AWSCURRENT}}';
const SECURE_PLAINTEXT = 'decrypted-securestring-value';
const SECURE_EXPR = '{{resolve:ssm:/prod/idp/client-secret}}';
const mockSMSend = vi.fn(async () => ({
  SecretString: JSON.stringify({
    client_secret: SECRET_PLAINTEXT,
    token_shaped: TOKEN_SHAPED_PLAINTEXT,
  }),
}));
const mockSSMSend = vi.fn(async (_command: unknown) => ({
  Parameter: { Value: SECURE_PLAINTEXT, Type: 'SecureString' },
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    secretsManager: { send: mockSMSend },
    ssm: { send: mockSSMSend },
  }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

function res(overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys',
    resourceType: 'AWS::Cognito::UserPoolIdentityProvider',
    properties: {},
    attributes: {},
    dependencies: [],
    ...overrides,
  };
}

const silentLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => silentLogger,
} as unknown as RollbackExecutorContext['logger'];

function makeCtx(provider: { update?: unknown; create?: unknown; delete?: unknown }): {
  ctx: RollbackExecutorContext;
} {
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger: silentLogger,
    providerRegistry: {
      getProviderFor: () => ({ provider }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: () => {},
  };
  return { ctx };
}

beforeEach(() => {
  mockSMSend.mockClear();
  mockSSMSend.mockClear();
  // The reset clears the process-global SecureString verdict store, so one test's verdict cannot
  // decide another's.
  resetAccountInfoCache();
});

const IDP_TYPE = 'AWS::Cognito::UserPoolIdentityProvider';

describe('rollback replay - secret re-resolution + state redaction (GHSA #1899)', () => {
  it('revert: provider.update gets the RESOLVED secret, but state keeps the {{resolve:...}} expression', async () => {
    // The mock echoes the plaintext in effectiveProperties so the state redaction assertion is not
    // vacuous.
    const update = vi.fn().mockResolvedValue({
      physicalId: 'phys-B',
      effectiveProperties: { ProviderDetails: { client_id: 'pub', client_secret: SECRET_PLAINTEXT } },
    });
    const { ctx } = makeCtx({ update });
    const prev = res({
      physicalId: 'phys-B',
      resourceType: IDP_TYPE,
      properties: { ProviderDetails: { client_id: 'pub', client_secret: SECRET_EXPR } },
    });
    const ops: CompletedOperation[] = [
      { logicalId: 'Idp', changeType: 'UPDATE', resourceType: IDP_TYPE, physicalId: 'phys-B', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      Idp: res({
        physicalId: 'phys-B',
        resourceType: IDP_TYPE,
        properties: { ProviderDetails: { client_id: 'pub-CHANGED', client_secret: SECRET_EXPR } },
      }),
    };

    await replayRollback(ops, state, 'S', ctx);

    expect(mockSMSend).toHaveBeenCalled();
    const desiredArg = update.mock.calls[0]![3] as { ProviderDetails: { client_secret: string } };
    expect(desiredArg.ProviderDetails.client_secret).toBe(SECRET_PLAINTEXT);
    const prevArg = update.mock.calls[0]![4] as { ProviderDetails: { client_secret: string } };
    expect(prevArg.ProviderDetails.client_secret).toBe(SECRET_PLAINTEXT);
    const rec = state.Idp!;
    expect((rec.properties['ProviderDetails'] as Record<string, unknown>)['client_secret']).toBe(
      SECRET_EXPR
    );
    expect(JSON.stringify(state)).not.toContain(SECRET_PLAINTEXT);
  });

  it('revert: two references sharing one resolved value keep their OWN expressions', async () => {
    const STAGED_EXPR = '{{resolve:secretsmanager:my-secret:SecretString:client_secret:AWSCURRENT}}';
    const update = vi.fn().mockResolvedValue({
      physicalId: 'phys-B',
      effectiveProperties: {
        ProviderDetails: {
          client_id: 'pub',
          client_secret: SECRET_PLAINTEXT,
          client_secret_staged: SECRET_PLAINTEXT,
        },
      },
    });
    const { ctx } = makeCtx({ update });
    const journaled = {
      ProviderDetails: {
        client_id: 'pub',
        client_secret: SECRET_EXPR,
        client_secret_staged: STAGED_EXPR,
      },
    };
    const prev = res({ physicalId: 'phys-B', resourceType: IDP_TYPE, properties: journaled });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Idp',
        changeType: 'UPDATE',
        resourceType: IDP_TYPE,
        physicalId: 'phys-B',
        previousState: prev,
      },
    ];
    const state: Record<string, ResourceState> = {
      Idp: res({
        physicalId: 'phys-B',
        resourceType: IDP_TYPE,
        properties: {
          ProviderDetails: {
            client_id: 'pub-CHANGED',
            client_secret: SECRET_EXPR,
            client_secret_staged: STAGED_EXPR,
          },
        },
      }),
    };

    await replayRollback(ops, state, 'S', ctx);

    expect(mockSMSend).toHaveBeenCalled();
    const desiredArg = update.mock.calls[0]![3] as {
      ProviderDetails: Record<string, string>;
    };
    expect(desiredArg.ProviderDetails['client_secret']).toBe(SECRET_PLAINTEXT);
    expect(desiredArg.ProviderDetails['client_secret_staged']).toBe(SECRET_PLAINTEXT);

    const details = state.Idp!.properties['ProviderDetails'] as Record<string, string>;
    expect(details['client_secret']).toBe(SECRET_EXPR);
    expect(details['client_secret_staged']).toBe(STAGED_EXPR);
    expect(JSON.stringify(state)).not.toContain(SECRET_PLAINTEXT);
  });

  // Keep the fixture's plain-string list, token-shaped plaintext and colliding refs: each rules
  // out other rule constants.
  it('binds the replay writer to STATE_DERIVED_RULES, not merely to its behavior', async () => {
    const update = vi.fn().mockResolvedValue({
      physicalId: 'phys-B',
      effectiveProperties: {
        Label: 'pub',
        Scopes: [TOKEN_SHAPED_PLAINTEXT, TOKEN_SHAPED_PLAINTEXT],
      },
    });
    const { ctx } = makeCtx({ update });
    // `Label` must differ from the live record, or the replay short-circuits, resolves nothing and
    // the test is vacuous.
    const journaled = { Label: 'pub', Scopes: [TOKEN_EXPR, TOKEN_EXPR_STAGED] };
    const prev = res({ physicalId: 'phys-B', resourceType: IDP_TYPE, properties: journaled });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Idp',
        changeType: 'UPDATE',
        resourceType: IDP_TYPE,
        physicalId: 'phys-B',
        previousState: prev,
      },
    ];
    const state: Record<string, ResourceState> = {
      Idp: res({
        physicalId: 'phys-B',
        resourceType: IDP_TYPE,
        properties: { Label: 'pub-CHANGED', Scopes: [TOKEN_EXPR, TOKEN_EXPR_STAGED] },
      }),
    };

    await replayRollback(ops, state, 'S', ctx);

    expect(mockSMSend).toHaveBeenCalled();
    const desiredArg = update.mock.calls[0]![3] as { Scopes: string[] };
    expect(desiredArg.Scopes).toEqual([TOKEN_SHAPED_PLAINTEXT, TOKEN_SHAPED_PLAINTEXT]);

    const scopes = state.Idp!.properties['Scopes'] as string[];
    expect(scopes[0]).toBe(TOKEN_EXPR);
    expect(scopes[1]).toBe(TOKEN_EXPR_STAGED);
  });

  it('reverse-replacement: re-CREATE gets the resolved secret, state keeps the expression', async () => {
    const create = vi.fn().mockResolvedValue({
      physicalId: 'old-idp',
      attributes: {},
      effectiveProperties: { ProviderDetails: { client_secret: SECRET_PLAINTEXT } },
    });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const prev = res({
      physicalId: 'old-idp',
      resourceType: IDP_TYPE,
      properties: { ProviderDetails: { client_secret: SECRET_EXPR } },
    });
    const ops: CompletedOperation[] = [
      { logicalId: 'Idp', changeType: 'UPDATE', resourceType: IDP_TYPE, physicalId: 'new-idp', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      Idp: res({ physicalId: 'new-idp', resourceType: IDP_TYPE, properties: { ProviderDetails: { client_secret: SECRET_EXPR } } }),
    };

    await replayRollback(ops, state, 'S', ctx);

    expect(mockSMSend).toHaveBeenCalled();
    const createProps = create.mock.calls[0]![2] as { ProviderDetails: { client_secret: string } };
    expect(createProps.ProviderDetails.client_secret).toBe(SECRET_PLAINTEXT);
    expect(JSON.stringify(state)).not.toContain(SECRET_PLAINTEXT);
    expect((state.Idp!.properties['ProviderDetails'] as Record<string, unknown>)['client_secret']).toBe(
      SECRET_EXPR
    );
  });

  it('revert-failed-update: provider.update gets the resolved secret, state keeps the expression', async () => {
    const update = vi.fn().mockResolvedValue({
      physicalId: 'phys-B',
      effectiveProperties: { ProviderDetails: { client_secret: SECRET_PLAINTEXT } },
    });
    const { ctx } = makeCtx({ update });
    const prev = res({
      physicalId: 'phys-B',
      resourceType: IDP_TYPE,
      properties: { ProviderDetails: { client_secret: SECRET_EXPR } },
    });
    const failed: FailedOperation[] = [
      {
        logicalId: 'Idp',
        changeType: 'UPDATE',
        resourceType: IDP_TYPE,
        physicalId: 'phys-B',
        previousState: prev,
        attemptedProperties: { ProviderDetails: { client_secret: SECRET_EXPR } },
      },
    ];
    const state: Record<string, ResourceState> = {
      Idp: res({ physicalId: 'phys-B', resourceType: IDP_TYPE, properties: { ProviderDetails: { client_secret: SECRET_EXPR } } }),
    };

    await replayFailedOperations(failed, state, 'S', ctx);

    expect(mockSMSend).toHaveBeenCalled();
    const desiredArg = update.mock.calls[0]![3] as { ProviderDetails: { client_secret: string } };
    expect(desiredArg.ProviderDetails.client_secret).toBe(SECRET_PLAINTEXT);
    const prevArg = update.mock.calls[0]![4] as { ProviderDetails: { client_secret: string } };
    expect(prevArg.ProviderDetails.client_secret).toBe(SECRET_PLAINTEXT);
    expect(JSON.stringify(state)).not.toContain(SECRET_PLAINTEXT);
    expect((state.Idp!.properties['ProviderDetails'] as Record<string, unknown>)['client_secret']).toBe(
      SECRET_EXPR
    );
  });

  const STAGED_EXPR = '{{resolve:secretsmanager:my-secret:SecretString:client_secret:AWSCURRENT}}';
  const collidingDetails = {
    ProviderDetails: { client_secret: SECRET_EXPR, client_secret_staged: STAGED_EXPR },
  };
  const collidingEcho = {
    ProviderDetails: {
      client_secret: SECRET_PLAINTEXT,
      client_secret_staged: SECRET_PLAINTEXT,
    },
  };

  function expectUncollapsed(state: Record<string, ResourceState>): void {
    const details = state.Idp!.properties['ProviderDetails'] as Record<string, string>;
    expect(details['client_secret']).toBe(SECRET_EXPR);
    expect(details['client_secret_staged']).toBe(STAGED_EXPR);
    expect(JSON.stringify(state)).not.toContain(SECRET_PLAINTEXT);
  }

  it('reverse-replacement re-CREATE: a colliding pair keeps its OWN expressions', async () => {
    const create = vi.fn().mockResolvedValue({
      physicalId: 'old-idp',
      attributes: {},
      effectiveProperties: collidingEcho,
    });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const prev = res({
      physicalId: 'old-idp',
      resourceType: IDP_TYPE,
      properties: collidingDetails,
    });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Idp',
        changeType: 'UPDATE',
        resourceType: IDP_TYPE,
        physicalId: 'new-idp',
        previousState: prev,
      },
    ];
    const state: Record<string, ResourceState> = {
      Idp: res({ physicalId: 'new-idp', resourceType: IDP_TYPE, properties: collidingDetails }),
    };

    await replayRollback(ops, state, 'S', ctx);

    expect(mockSMSend).toHaveBeenCalled();
    expectUncollapsed(state);
  });

  it('revert-failed-update: a colliding pair keeps its OWN expressions', async () => {
    const update = vi.fn().mockResolvedValue({
      physicalId: 'phys-B',
      effectiveProperties: collidingEcho,
    });
    const { ctx } = makeCtx({ update });
    const prev = res({
      physicalId: 'phys-B',
      resourceType: IDP_TYPE,
      properties: collidingDetails,
    });
    const failed: FailedOperation[] = [
      {
        logicalId: 'Idp',
        changeType: 'UPDATE',
        resourceType: IDP_TYPE,
        physicalId: 'phys-B',
        previousState: prev,
        attemptedProperties: collidingDetails,
      },
    ];
    const state: Record<string, ResourceState> = {
      Idp: res({ physicalId: 'phys-B', resourceType: IDP_TYPE, properties: collidingDetails }),
    };

    await replayFailedOperations(failed, state, 'S', ctx);

    expect(mockSMSend).toHaveBeenCalled();
    expectUncollapsed(state);
  });

  it('does not fetch any secret when the reverted properties hold no {{resolve:...}} expression', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B' });
    const { ctx } = makeCtx({ update });
    const prev = res({ physicalId: 'phys-B', resourceType: 'AWS::S3::Bucket', properties: { a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::S3::Bucket', physicalId: 'phys-B', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ physicalId: 'phys-B', resourceType: 'AWS::S3::Bucket', properties: { a: 2 } }),
    };

    await replayRollback(ops, state, 'S', ctx);

    expect(mockSMSend).not.toHaveBeenCalled();
    expect(mockSSMSend).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(
      'B',
      'phys-B',
      'AWS::S3::Bucket',
      { a: 1 },
      { a: 2 },
      { maskSecrets: expect.any(Function), markAttempted: expect.any(Function), beforeReplace: expect.any(Function), beforeOldDelete: expect.any(Function), expectedRegion: 'us-east-1', replayingState: true, runningOperationWaits: { count: 0 }, recordSecretProperties: new Set(), recordedAttributes: {}, removedProperties: new Set() }
    );
    const context = update.mock.calls[0]![5] as { maskSecrets: (t: string) => string };
    expect(context.maskSecrets('AWS rejected "some-plain-value"')).toBe(
      'AWS rejected "some-plain-value"'
    );
  });

  it('revert: a SecureString ssm expression is re-resolved for the provider and re-redacted in state', async () => {
    const update = vi.fn().mockResolvedValue({
      physicalId: 'phys-B',
      effectiveProperties: { ProviderDetails: { client_secret: SECURE_PLAINTEXT } },
    });
    const { ctx } = makeCtx({ update });
    const prev = res({
      physicalId: 'phys-B',
      resourceType: IDP_TYPE,
      properties: { ProviderDetails: { client_id: 'pub', client_secret: SECURE_EXPR } },
    });
    const ops: CompletedOperation[] = [
      { logicalId: 'Idp', changeType: 'UPDATE', resourceType: IDP_TYPE, physicalId: 'phys-B', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      Idp: res({
        physicalId: 'phys-B',
        resourceType: IDP_TYPE,
        properties: { ProviderDetails: { client_id: 'pub-CHANGED', client_secret: SECURE_EXPR } },
      }),
    };

    await replayRollback(ops, state, 'S', ctx);

    expect(mockSSMSend).toHaveBeenCalled();
    const ssmInput = (
      mockSSMSend.mock.calls[0]![0] as { input: { Name?: string; WithDecryption?: boolean } }
    ).input;
    expect(ssmInput.WithDecryption).toBe(true);
    expect(ssmInput.Name).toBe('/prod/idp/client-secret');
    const desiredArg = update.mock.calls[0]![3] as { ProviderDetails: { client_secret: string } };
    expect(desiredArg.ProviderDetails.client_secret).toBe(SECURE_PLAINTEXT);
    const prevArg = update.mock.calls[0]![4] as { ProviderDetails: { client_secret: string } };
    expect(prevArg.ProviderDetails.client_secret).toBe(SECURE_PLAINTEXT);
    const rec = state.Idp!;
    expect((rec.properties['ProviderDetails'] as Record<string, unknown>)['client_secret']).toBe(
      SECURE_EXPR
    );
    expect(JSON.stringify(state)).not.toContain(SECURE_PLAINTEXT);
  });
});

describe('rollback replay - one resolver per REPLAY, not per op (issue #1933)', () => {
  function opFor(logicalId: string, expr: string): CompletedOperation {
    return {
      logicalId,
      changeType: 'UPDATE',
      resourceType: IDP_TYPE,
      physicalId: `phys-${logicalId}`,
      previousState: res({
        physicalId: `phys-${logicalId}`,
        resourceType: IDP_TYPE,
        properties: { ProviderDetails: { client_id: 'pub', client_secret: expr } },
      }),
    };
  }

  function stateFor(logicalIds: string[], expr: string): Record<string, ResourceState> {
    const out: Record<string, ResourceState> = {};
    for (const logicalId of logicalIds) {
      out[logicalId] = res({
        physicalId: `phys-${logicalId}`,
        resourceType: IDP_TYPE,
        properties: { ProviderDetails: { client_id: 'pub-CHANGED', client_secret: expr } },
      });
    }
    return out;
  }

  it('fetches ONE expression once for a multi-op replay', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys' });
    const { ctx } = makeCtx({ update });
    const logicalIds = ['IdpA', 'IdpB', 'IdpC', 'IdpD'];
    const ops = logicalIds.map((id) => opFor(id, SECRET_EXPR));

    await replayRollback(ops, stateFor(logicalIds, SECRET_EXPR), 'S', ctx);

    expect(update).toHaveBeenCalledTimes(4);
    for (const call of update.mock.calls) {
      const desired = call[3] as { ProviderDetails: { client_secret: string } };
      expect(desired.ProviderDetails.client_secret).toBe(SECRET_PLAINTEXT);
    }
    expect(mockSMSend).toHaveBeenCalledTimes(1);
  });

  it('keeps DIFFERENT expressions apart across ops of the same replay', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys' });
    const { ctx } = makeCtx({ update });
    const ops = [opFor('IdpSecret', SECRET_EXPR), opFor('IdpSecure', SECURE_EXPR)];
    const state = {
      ...stateFor(['IdpSecret'], SECRET_EXPR),
      ...stateFor(['IdpSecure'], SECURE_EXPR),
    };

    await replayRollback(ops, state, 'S', ctx);

    const bySecret = new Map<string, string>();
    for (const call of update.mock.calls) {
      const logicalId = call[0] as string;
      const desired = call[3] as { ProviderDetails: { client_secret: string } };
      bySecret.set(logicalId, desired.ProviderDetails.client_secret);
    }
    expect(bySecret.get('IdpSecret')).toBe(SECRET_PLAINTEXT);
    expect(bySecret.get('IdpSecure')).toBe(SECURE_PLAINTEXT);
    expect(mockSMSend).toHaveBeenCalledTimes(1);
    expect(mockSSMSend).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(state['IdpSecret'])).not.toContain(SECURE_PLAINTEXT);
    expect(JSON.stringify(state['IdpSecure'])).not.toContain(SECRET_PLAINTEXT);
  });
});
