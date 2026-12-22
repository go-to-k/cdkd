import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import type { CreateContext, UpdateContext } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';
import { relayedAwsSdkError } from '../_aws-sdk-error.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

const SECRET_PLAINTEXT = 'super-secret-rotated-value';
const SECRET_EXPR = '{{resolve:secretsmanager:my-secret:SecretString:client_secret::}}';

const mockSMSend = vi.fn(async () => ({
  SecretString: JSON.stringify({ client_secret: SECRET_PLAINTEXT }),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ secretsManager: { send: mockSMSend }, ssm: { send: vi.fn() } }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const IDP_TYPE = 'AWS::Cognito::UserPoolIdentityProvider';

function res(overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys',
    resourceType: IDP_TYPE,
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

function makeCtx(provider: { update?: unknown; create?: unknown; delete?: unknown }): RollbackExecutorContext {
  return {
    region: 'us-east-1',
    logger: silentLogger,
    providerRegistry: {
      getProviderFor: () => ({ provider }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: () => {},
  };
}

/**
 * Checking presence alone would pass a masker bound to an empty map, so it must be bound to the
 * re-resolved bag.
 */
function expectWorkingMasker(context: CreateContext | UpdateContext | undefined): void {
  expect(context).toBeDefined();
  expect(typeof context!.maskSecrets).toBe('function');
  expect(context!.maskSecrets!(`rejected "${SECRET_PLAINTEXT}"`)).toBe(`rejected "${SECRET_MASK}"`);
  expect(context!.maskSecrets!('rejected "PLAIN"')).toBe('rejected "PLAIN"');
}

beforeEach(() => {
  mockSMSend.mockClear();
  resetAccountInfoCache();
});

describe('rollback replay - provider calls carry a working secret masker (issue #1932 item 3)', () => {
  it('revert UPDATE: passes a masker bound to this op re-resolved secrets', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B' });
    const ctx = makeCtx({ update });
    const prev = res({
      physicalId: 'phys-B',
      properties: { ProviderDetails: { client_id: 'pub', client_secret: SECRET_EXPR } },
    });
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
        properties: { ProviderDetails: { client_id: 'pub-CHANGED', client_secret: SECRET_EXPR } },
      }),
    };

    await replayRollback(ops, state, 'S', ctx);

    expect(mockSMSend).toHaveBeenCalled();
    expectWorkingMasker(update.mock.calls[0]![5] as UpdateContext | undefined);
  });

  it('revert UPDATE: the masker rides alongside, and does not become, the readback flag', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B' });
    const ctx = makeCtx({ update });
    const prev = res({ physicalId: 'phys-B', properties: { Name: 'old' } });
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
      Idp: res({ physicalId: 'phys-B', properties: { Name: 'new' } }),
    };

    await replayRollback(ops, state, 'S', ctx);

    const context = update.mock.calls[0]![5] as UpdateContext | undefined;
    expect(typeof context?.maskSecrets).toBe('function');
    expect(context?.desiredFromAwsReadback).toBeUndefined();
  });

  it('reverse-replacement CREATE: passes a masker AND keeps replayingState', async () => {
    const create = vi.fn().mockResolvedValue({ physicalId: 'old-idp', attributes: {} });
    const del = vi.fn().mockResolvedValue(undefined);
    const ctx = makeCtx({ create, delete: del });
    const prev = res({
      physicalId: 'old-idp',
      properties: { ProviderDetails: { client_secret: SECRET_EXPR } },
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
      Idp: res({
        physicalId: 'new-idp',
        properties: { ProviderDetails: { client_secret: SECRET_EXPR } },
      }),
    };

    await replayRollback(ops, state, 'S', ctx);

    expect(mockSMSend).toHaveBeenCalled();
    const context = create.mock.calls[0]![3] as CreateContext | undefined;
    expectWorkingMasker(context);
    expect(context?.replayingState).toBe(true);
  });

  it('reverse-replacement REFUSAL under Retain: fires, and puts no plaintext on the persisted event (issue #2598)', async () => {
    // Does not pin construction-time masking: downstream readers mask independently, so this stays
    // green without it.
    const create = vi.fn().mockRejectedValue(
      // The rejection must echo the secret, or this passes with masking removed.
      relayedAwsSdkError(`Idp already exists (client_secret "${SECRET_PLAINTEXT}")`)
    );
    const del = vi.fn().mockResolvedValue(undefined);
    const ctx = makeCtx({ create, delete: del });
    const errors: string[] = [];
    ctx.recordEvent = (e) => {
      if (e.error?.message) errors.push(e.error.message);
    };
    const idpName = { UserPoolId: 'us-east-1_pool', ProviderName: 'idp' };
    const prev = res({
      physicalId: 'old-idp',
      properties: { ...idpName, ProviderDetails: { client_secret: SECRET_EXPR } },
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
      Idp: res({
        physicalId: 'new-idp',
        properties: { ...idpName, ProviderDetails: { client_secret: SECRET_EXPR } },
        updateReplacePolicy: 'Retain',
      }),
    };

    const result = await replayRollback(ops, state, 'S', ctx, { isInterrupted: () => false });

    expect(mockSMSend).toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    expect(result.failures).toBe(1);
    const text = errors.join('\n');
    expect(text).toContain('Cannot reverse the replacement of Idp');
    expect(text).toContain('UpdateReplacePolicy: Retain');
    expect(text).not.toContain(SECRET_PLAINTEXT);
    expect(text).toContain(SECRET_MASK);
  });

  it('the DURABLE survivor reason carries no plaintext (issue #2598)', async () => {
    const create = vi.fn().mockResolvedValue({ physicalId: 'old-idp' });
    const del = vi
      .fn()
      .mockRejectedValue(new Error(`AccessDenied on client_secret "${SECRET_PLAINTEXT}"`));
    const ctx = makeCtx({ create, delete: del });
    const reasons: string[] = [];
    ctx.recordEvent = (e) => {
      if (e.reason) reasons.push(e.reason);
    };
    const prev = res({
      physicalId: 'old-idp',
      properties: { ProviderDetails: { client_secret: SECRET_EXPR } },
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
      Idp: res({
        physicalId: 'new-idp',
        properties: { ProviderDetails: { client_secret: SECRET_EXPR } },
      }),
    };

    await replayRollback(ops, state, 'S', ctx);

    expect(mockSMSend).toHaveBeenCalled();
    const text = reasons.join('\n');
    expect(text).toContain('could not be deleted');
    expect(text).not.toContain(SECRET_PLAINTEXT);
    expect(text).toContain(SECRET_MASK);
  });

  it('revert-failed UPDATE: passes a masker bound to this op re-resolved secrets', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B' });
    const ctx = makeCtx({ update });
    const prev = res({
      physicalId: 'phys-B',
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
      Idp: res({
        physicalId: 'phys-B',
        properties: { ProviderDetails: { client_secret: SECRET_EXPR } },
      }),
    };

    await replayFailedOperations(failed, state, 'S', ctx);

    expect(mockSMSend).toHaveBeenCalled();
    expectWorkingMasker(update.mock.calls[0]![5] as UpdateContext | undefined);
  });
});
