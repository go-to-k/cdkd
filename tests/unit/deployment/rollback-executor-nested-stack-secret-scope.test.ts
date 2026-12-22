import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { getCurrentResourceSecrets } from '../../../src/deployment/resource-secrets-scope.js';
import {
  inheritNestedStackParameterAssociations,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import type { ResourceState } from '../../../src/types/state.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';
import { resolveDynamicReferences } from '../../../src/deployment/intrinsic-resolver/dynamic-refs.js';
import { awsSdkError } from '../_aws-sdk-error.js';

// Mock the module: the resolver entry is a plain function, so a prototype spy sees nothing.
vi.mock('../../../src/deployment/intrinsic-resolver/dynamic-refs.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/intrinsic-resolver/dynamic-refs.js')>();
  return { ...actual, resolveDynamicReferences: vi.fn(actual.resolveDynamicReferences) };
});

// Keep the real retry loop: the binding is inside the retried thunk, so a pass-through stub is
// vacuous.
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return {
    ...actual,
    withRetry: (
      operation: () => Promise<unknown>,
      logicalId: string,
      opts: Record<string, unknown> = {}
    ) => actual.withRetry(operation, logicalId, { ...opts, sleep: async () => {} }),
  };
});

const SECRET_PLAINTEXT = 'nested-child-db-password-2086';
const SECRET_EXPR = '{{resolve:secretsmanager:prod/child/db:SecretString:password::}}';

const mockSMSend = vi.fn(async () => ({
  SecretString: JSON.stringify({ password: SECRET_PLAINTEXT }),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ secretsManager: { send: mockSMSend } }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const QUEUE = 'AWS::SQS::Queue';
const NESTED = 'AWS::CloudFormation::Stack';

function res(overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child',
    resourceType: NESTED,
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

function makeCtx(provider: {
  update?: unknown;
  create?: unknown;
  delete?: unknown;
  disableOuterRetry?: boolean;
}): RollbackExecutorContext {
  return {
    region: 'us-east-1',
    logger: silentLogger,
    providerRegistry: {
      getProviderFor: () => ({ provider }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: () => {},
  };
}

/** Copy to a plain object: the executor keeps mutating the live map after the call. */
function captureScope(seen: Array<Record<string, string> | undefined>): void {
  const bag = getCurrentResourceSecrets();
  seen.push(bag ? Object.fromEntries(bag) : undefined);
}

function prevNestedRow(): ResourceState {
  return res({
    properties: { Parameters: { DbPassword: SECRET_EXPR }, TemplateURL: 'child.json' },
  });
}

beforeEach(() => {
  mockSMSend.mockClear();
  resetAccountInfoCache();
});

describe('rollback-executor binds the nested-stack secrets scope (#2086)', () => {
  it('revert UPDATE, retried branch: provider.update sees the re-resolved plaintext bag', async () => {
    const seen: Array<Record<string, string> | undefined> = [];
    const update = vi.fn(async () => {
      captureScope(seen);
      return { physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child' };
    });
    const ctx = makeCtx({ update });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Child',
        changeType: 'UPDATE',
        resourceType: NESTED,
        physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child',
        previousState: prevNestedRow(),
      },
    ];
    const state: Record<string, ResourceState> = {
      Child: res({
        properties: { Parameters: { DbPassword: SECRET_EXPR }, TemplateURL: 'child-v2.json' },
      }),
    };

    await replayRollback(ops, state, 'Parent', ctx);

    expect(mockSMSend).toHaveBeenCalled();
    expect(update).toHaveBeenCalledOnce();
    expect(seen).toEqual([{ [SECRET_PLAINTEXT]: SECRET_EXPR }]);
  });

  it('revert UPDATE, SINGLE-SHOT branch (disableOuterRetry, which is what NestedStackProvider sets)', async () => {
    const seen: Array<Record<string, string> | undefined> = [];
    const update = vi.fn(async () => {
      captureScope(seen);
      return { physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child' };
    });
    const ctx = makeCtx({ update, disableOuterRetry: true });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Child',
        changeType: 'UPDATE',
        resourceType: NESTED,
        physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child',
        previousState: prevNestedRow(),
      },
    ];
    const state: Record<string, ResourceState> = {
      Child: res({
        properties: { Parameters: { DbPassword: SECRET_EXPR }, TemplateURL: 'child-v2.json' },
      }),
    };

    await replayRollback(ops, state, 'Parent', ctx);

    expect(update).toHaveBeenCalledOnce();
    expect(seen).toEqual([{ [SECRET_PLAINTEXT]: SECRET_EXPR }]);
  });

  it('revert a FAILED UPDATE: the second updateWithRollbackRetry caller binds it too', async () => {
    const seen: Array<Record<string, string> | undefined> = [];
    const update = vi.fn(async () => {
      captureScope(seen);
      return { physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child' };
    });
    const ctx = makeCtx({ update });
    const failed: FailedOperation[] = [
      {
        logicalId: 'Child',
        changeType: 'UPDATE',
        resourceType: NESTED,
        physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child',
        previousState: prevNestedRow(),
        attemptedProperties: {
          Parameters: { DbPassword: SECRET_EXPR },
          TemplateURL: 'child-v2.json',
        },
      },
    ];
    const state: Record<string, ResourceState> = {
      Child: res({
        properties: { Parameters: { DbPassword: SECRET_EXPR }, TemplateURL: 'child-v2.json' },
      }),
    };

    await replayFailedOperations(failed, state, 'Parent', ctx);

    expect(update).toHaveBeenCalledOnce();
    expect(seen).toEqual([{ [SECRET_PLAINTEXT]: SECRET_EXPR }]);
  });

  it('reverse-replacement replay-CREATE: createProvider.create sees the bag on every attempt', async () => {
    const seen: Array<Record<string, string> | undefined> = [];
    let attempts = 0;
    const create = vi.fn(async () => {
      captureScope(seen);
      attempts += 1;
      if (attempts === 1) {
        throw new Error('The role defined for the function cannot be assumed by Lambda.');
      }
      return { physicalId: 'old-child' };
    });
    const del = vi.fn().mockResolvedValue(undefined);
    const ctx = makeCtx({ create, delete: del });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Child',
        changeType: 'UPDATE',
        resourceType: NESTED,
        physicalId: 'new-child',
        previousState: res({
          physicalId: 'old-child',
          properties: { Parameters: { DbPassword: SECRET_EXPR }, TemplateURL: 'child.json' },
        }),
      },
    ];
    const state: Record<string, ResourceState> = { Child: res({ physicalId: 'new-child' }) };

    const result = await replayRollback(ops, state, 'Parent', ctx);

    expect(result.failures).toBe(0);
    expect(create).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([
      { [SECRET_PLAINTEXT]: SECRET_EXPR },
      { [SECRET_PLAINTEXT]: SECRET_EXPR },
    ]);
  });

  it('reverse-replacement DELETE-NEW-FIRST fallback: the second replay-CREATE binds it too', async () => {
    const seen: Array<Record<string, string> | undefined> = [];
    let attempts = 0;
    const create = vi.fn(async () => {
      captureScope(seen);
      attempts += 1;
      // "already exists" is not a transient-retry pattern, so it reaches the collision catch.
      if (attempts === 1) throw awsSdkError('Parameter already exists: new-child');
      return { physicalId: 'old-child' };
    });
    const del = vi.fn().mockResolvedValue(undefined);
    const ctx = makeCtx({ create, delete: del });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Child',
        changeType: 'UPDATE',
        // Must be a named queue: a nested stack's collision never reaches delete-new-first.
        resourceType: QUEUE,
        physicalId: 'new-child',
        previousState: res({
          resourceType: QUEUE,
          physicalId: 'old-child',
          properties: { QueueName: 'q', Password: SECRET_EXPR },
        }),
      },
    ];
    const state: Record<string, ResourceState> = {
      Child: res({ resourceType: QUEUE, physicalId: 'new-child', properties: { QueueName: 'q' } }),
    };

    const result = await replayRollback(ops, state, 'Parent', ctx);

    expect(result.failures).toBe(0);
    expect(del).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([
      { [SECRET_PLAINTEXT]: SECRET_EXPR },
      { [SECRET_PLAINTEXT]: SECRET_EXPR },
    ]);
  });

  it('binds an EMPTY bag rather than leaking a previous op scope when the op carries no secret', async () => {
    const seen: Array<Record<string, string> | undefined> = [];
    const update = vi.fn(async () => {
      captureScope(seen);
      return { physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child' };
    });
    const ctx = makeCtx({ update });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Child',
        changeType: 'UPDATE',
        resourceType: NESTED,
        physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child',
        previousState: res({
          properties: { Parameters: { Stage: 'prod' }, TemplateURL: 'child.json' },
        }),
      },
    ];
    const state: Record<string, ResourceState> = {
      Child: res({ properties: { Parameters: { Stage: 'dev' }, TemplateURL: 'child.json' } }),
    };

    await replayRollback(ops, state, 'Parent', ctx);

    expect(mockSMSend).not.toHaveBeenCalled();
    expect(seen).toEqual([{}]);
  });

  it('binds the very bag the replay resolved with, not a copy of it (#3114)', async () => {
    const resolvedWith = new Set<unknown>();
    const spy = vi.mocked(resolveDynamicReferences);
    const original = spy.getMockImplementation()!;
    spy.mockImplementation((...args: Parameters<typeof resolveDynamicReferences>) => {
      const bag: RecordedSecretValues | undefined = args[2]?.recordedSecretValues;
      if (bag) resolvedWith.add(bag);
      return original(...args);
    });
    try {
      const bound: unknown[] = [];
      const update = vi.fn(async () => {
        bound.push(getCurrentResourceSecrets());
        return { physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child' };
      });
      const ops: CompletedOperation[] = [
        {
          logicalId: 'Child',
          changeType: 'UPDATE',
          resourceType: NESTED,
          physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child',
          previousState: prevNestedRow(),
        },
      ];
      const state: Record<string, ResourceState> = {
        Child: res({
          properties: { Parameters: { DbPassword: SECRET_EXPR }, TemplateURL: 'child-v2.json' },
        }),
      };

      await replayRollback(ops, state, 'Parent', makeCtx({ update }));

      expect(update).toHaveBeenCalledOnce();
      expect(resolvedWith.size).toBeGreaterThan(0);
      expect(bound).toHaveLength(1);
      expect(resolvedWith.has(bound[0])).toBe(true);
    } finally {
      spy.mockImplementation(original);
    }
  });
});

const PAIR_EXPR_A = '{{resolve:secretsmanager:prod/child/db:SecretString:password::}}';
const PAIR_EXPR_B = '{{resolve:secretsmanager:prod/child/db:SecretString:password:AWSCURRENT:}}';
const PAIR_A = 'DbPasswordA';
const PAIR_B = 'DbPasswordB';

function collidingNestedRow(templateUrl = 'child.json'): ResourceState {
  return res({
    properties: {
      Parameters: { [PAIR_A]: PAIR_EXPR_A, [PAIR_B]: PAIR_EXPR_B },
      TemplateURL: templateUrl,
    },
  });
}

function childLeavesFromBoundScope(): { value: unknown; description: unknown; size: number } {
  const bound = getCurrentResourceSecrets();
  if (!bound) return { value: undefined, description: undefined, size: -1 };
  const childBag: RecordedSecretValues = new Map(bound);
  inheritNestedStackParameterAssociations(childBag, bound);
  const persisted = redactSecretsForState(
    { Value: SECRET_PLAINTEXT, Description: SECRET_PLAINTEXT },
    childBag,
    { Value: { Ref: PAIR_A }, Description: { Ref: PAIR_B } }
  ) as Record<string, unknown>;
  return { value: persisted['Value'], description: persisted['Description'], size: bound.size };
}

describe('rollback-executor keeps colliding child Parameters apart on replay (#2291)', () => {
  const PIN_EXPR = '{{resolve:secretsmanager:prod/child/db:SecretString:pin::}}';
  const CHILD_ARN = 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child';
  function pinRow(templateUrl: string, physicalId = CHILD_ARN): ResourceState {
    return res({
      physicalId,
      properties: { Parameters: { Pin: `port:${PIN_EXPR}` }, TemplateURL: templateUrl },
    });
  }
  function pinLeafFromBoundScope(): { value: unknown; carried: unknown; size: number } {
    const bound = getCurrentResourceSecrets();
    if (!bound) return { value: undefined, carried: undefined, size: -1 };
    const childBag: RecordedSecretValues = new Map(bound);
    inheritNestedStackParameterAssociations(childBag, bound);
    const persisted = redactSecretsForState({ Value: 'port:q7' }, childBag, {
      Value: { Ref: 'Pin' },
    }) as Record<string, unknown>;
    return { value: persisted['Value'], carried: bound.get('port:q7'), size: bound.size };
  }
  async function withPinSecret(run: () => Promise<void>): Promise<void> {
    const original = mockSMSend.getMockImplementation()!;
    mockSMSend.mockImplementation(
      async () =>
        ({ SecretString: JSON.stringify({ password: SECRET_PLAINTEXT, pin: 'q7' }) }) as never
    );
    try {
      await run();
    } finally {
      mockSMSend.mockImplementation(original);
    }
  }
  function expectCarried(seen: ReadonlyArray<ReturnType<typeof pinLeafFromBoundScope>>): void {
    expect(seen.length).toBeGreaterThan(0);
    for (const observed of seen) {
      expect(observed.size).toBe(2);
      expect(observed.carried).toBe(`port:${PIN_EXPR}`);
      expect(observed.value).toBe(`port:${PIN_EXPR}`);
    }
  }

  it('carries a sub-floor LITERAL frame to the child as a WHOLE-VALUE entry on the revert-UPDATE arm (#2745)', async () => {
    await withPinSecret(async () => {
      const seen: Array<ReturnType<typeof pinLeafFromBoundScope>> = [];
      const update = vi.fn(async () => {
        seen.push(pinLeafFromBoundScope());
        return { physicalId: CHILD_ARN };
      });
      const ctx = makeCtx({ update, disableOuterRetry: true });
      const ops: CompletedOperation[] = [
        {
          logicalId: 'Child',
          changeType: 'UPDATE',
          resourceType: NESTED,
          physicalId: CHILD_ARN,
          previousState: pinRow('child.json'),
        },
      ];
      const state: Record<string, ResourceState> = { Child: pinRow('child-v2.json') };

      await replayRollback(ops, state, 'Parent', ctx);

      expect(update).toHaveBeenCalledOnce();
      expectCarried(seen);
    });
  });

  it('binds each of two same-frame twins to ITS OWN frame on replay, through the per-name association (#3079)', async () => {
    const PIN_TWIN_EXPR = '{{resolve:secretsmanager:prod/child/db:SecretString:pintwin::}}';
    const original = mockSMSend.getMockImplementation()!;
    mockSMSend.mockImplementation(
      async () =>
        ({
          SecretString: JSON.stringify({ password: SECRET_PLAINTEXT, pin: 'q7', pintwin: 'q7' }),
        }) as never
    );
    try {
      const seen: Array<Record<string, unknown>> = [];
      const update = vi.fn(async () => {
        const bound = getCurrentResourceSecrets()!;
        const childBag: RecordedSecretValues = new Map(bound);
        inheritNestedStackParameterAssociations(childBag, bound);
        seen.push(
          redactSecretsForState(
            { Value: 'port:q7', Twin: 'port:q7' },
            childBag,
            { Value: { Ref: 'Pin' }, Twin: { Ref: 'PinTwin' } }
          ) as Record<string, unknown>
        );
        return { physicalId: CHILD_ARN };
      });
      const twinRow = (templateUrl: string): ResourceState =>
        res({
          physicalId: CHILD_ARN,
          properties: {
            Parameters: { Pin: `port:${PIN_EXPR}`, PinTwin: `port:${PIN_TWIN_EXPR}` },
            TemplateURL: templateUrl,
          },
        });
      const ctx = makeCtx({ update, disableOuterRetry: true });
      const ops: CompletedOperation[] = [
        {
          logicalId: 'Child',
          changeType: 'UPDATE',
          resourceType: NESTED,
          physicalId: CHILD_ARN,
          previousState: twinRow('child.json'),
        },
      ];
      await replayRollback(ops, { Child: twinRow('child-v2.json') }, 'Parent', ctx);

      expect(update).toHaveBeenCalledOnce();
      expect(seen[0]!['Value']).toBe(`port:${PIN_EXPR}`);
      expect(seen[0]!['Twin']).toBe(`port:${PIN_TWIN_EXPR}`);
    } finally {
      mockSMSend.mockImplementation(original);
    }
  });

  it('carries it on the --revert-failed arm, whose bag also resolved the attempted row (#2745)', async () => {
    await withPinSecret(async () => {
      const seen: Array<ReturnType<typeof pinLeafFromBoundScope>> = [];
      const update = vi.fn(async () => {
        seen.push(pinLeafFromBoundScope());
        return { physicalId: CHILD_ARN };
      });
      const ctx = makeCtx({ update });
      const failed: FailedOperation[] = [
        {
          logicalId: 'Child',
          changeType: 'UPDATE',
          resourceType: NESTED,
          physicalId: CHILD_ARN,
          previousState: pinRow('child.json'),
          attemptedProperties: { Parameters: { Pin: `port:${PIN_EXPR}` }, TemplateURL: 'child-v2.json' },
        },
      ];
      const state: Record<string, ResourceState> = { Child: pinRow('child-v2.json') };

      await replayFailedOperations(failed, state, 'Parent', ctx);

      expect(update).toHaveBeenCalledOnce();
      expectCarried(seen);
    });
  });

  it('carries it on the reverse-replacement replay-CREATE arm, on every attempt (#2745)', async () => {
    await withPinSecret(async () => {
      const seen: Array<ReturnType<typeof pinLeafFromBoundScope>> = [];
      let attempts = 0;
      const create = vi.fn(async () => {
        seen.push(pinLeafFromBoundScope());
        attempts += 1;
        if (attempts === 1) {
          throw new Error('The role defined for the function cannot be assumed by Lambda.');
        }
        return { physicalId: 'old-child' };
      });
      const del = vi.fn().mockResolvedValue(undefined);
      const ctx = makeCtx({ create, delete: del });
      const ops: CompletedOperation[] = [
        {
          logicalId: 'Child',
          changeType: 'UPDATE',
          resourceType: NESTED,
          physicalId: 'new-child',
          previousState: pinRow('child.json', 'old-child'),
        },
      ];
      const state: Record<string, ResourceState> = { Child: res({ physicalId: 'new-child' }) };

      const result = await replayRollback(ops, state, 'Parent', ctx);

      expect(result.failures).toBe(0);
      expect(create).toHaveBeenCalledTimes(2);
      expectCarried(seen);
    });
  });

  it('revert UPDATE, SINGLE-SHOT branch (the one NestedStackProvider takes)', async () => {
    const seen: Array<ReturnType<typeof childLeavesFromBoundScope>> = [];
    const update = vi.fn(async () => {
      seen.push(childLeavesFromBoundScope());
      return { physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child' };
    });
    const ctx = makeCtx({ update, disableOuterRetry: true });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Child',
        changeType: 'UPDATE',
        resourceType: NESTED,
        physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child',
        previousState: collidingNestedRow(),
      },
    ];
    const state: Record<string, ResourceState> = { Child: collidingNestedRow('child-v2.json') };

    await replayRollback(ops, state, 'Parent', ctx);

    expect(mockSMSend).toHaveBeenCalled();
    expect(update).toHaveBeenCalledOnce();
    expect(seen[0]!.size).toBe(1);
    expect(seen[0]!.value).toBe(PAIR_EXPR_A);
    expect(seen[0]!.description).toBe(PAIR_EXPR_B);
  });

  it('revert a FAILED UPDATE (--revert-failed)', async () => {
    const seen: Array<ReturnType<typeof childLeavesFromBoundScope>> = [];
    const update = vi.fn(async () => {
      seen.push(childLeavesFromBoundScope());
      return { physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child' };
    });
    const ctx = makeCtx({ update });
    const failed: FailedOperation[] = [
      {
        logicalId: 'Child',
        changeType: 'UPDATE',
        resourceType: NESTED,
        physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child',
        previousState: collidingNestedRow(),
        attemptedProperties: {
          Parameters: { [PAIR_A]: PAIR_EXPR_A, [PAIR_B]: PAIR_EXPR_B },
          TemplateURL: 'child-v2.json',
        },
      },
    ];
    const state: Record<string, ResourceState> = { Child: collidingNestedRow('child-v2.json') };

    await replayFailedOperations(failed, state, 'Parent', ctx);

    expect(update).toHaveBeenCalledOnce();
    expect(seen[0]!.size).toBe(1);
    expect(seen[0]!.value).toBe(PAIR_EXPR_A);
    expect(seen[0]!.description).toBe(PAIR_EXPR_B);
  });

  it('reverse-replacement replay-CREATE, on every attempt', async () => {
    const seen: Array<ReturnType<typeof childLeavesFromBoundScope>> = [];
    let attempts = 0;
    const create = vi.fn(async () => {
      seen.push(childLeavesFromBoundScope());
      attempts += 1;
      if (attempts === 1) {
        throw new Error('The role defined for the function cannot be assumed by Lambda.');
      }
      return { physicalId: 'old-child' };
    });
    const del = vi.fn().mockResolvedValue(undefined);
    const ctx = makeCtx({ create, delete: del });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Child',
        changeType: 'UPDATE',
        resourceType: NESTED,
        physicalId: 'new-child',
        previousState: res({
          physicalId: 'old-child',
          properties: {
            Parameters: { [PAIR_A]: PAIR_EXPR_A, [PAIR_B]: PAIR_EXPR_B },
            TemplateURL: 'child.json',
          },
        }),
      },
    ];
    const state: Record<string, ResourceState> = { Child: res({ physicalId: 'new-child' }) };

    const result = await replayRollback(ops, state, 'Parent', ctx);

    expect(result.failures).toBe(0);
    expect(create).toHaveBeenCalledTimes(2);
    for (const observed of seen) {
      expect(observed.size).toBe(1);
      expect(observed.value).toBe(PAIR_EXPR_A);
      expect(observed.description).toBe(PAIR_EXPR_B);
    }
  });

  it('uses STATE_DERIVED_RULES, which a TOKEN-SHAPED plaintext discriminates (#2291)', async () => {
    // A token-shaped plaintext is what tells STATE_DERIVED_RULES apart from TEMPLATE_DERIVED_RULES
    // here.
    const TOKEN_SHAPED_PW = '{{resolve:secretsmanager:decoy/other:SecretString:v::}}';
    const original = mockSMSend.getMockImplementation()!;
    mockSMSend.mockImplementation(
      async () => ({ SecretString: JSON.stringify({ password: TOKEN_SHAPED_PW }) }) as never
    );
    try {
      const seen: Array<{ value: unknown; description: unknown; size: number }> = [];
      const update = vi.fn(async () => {
        const bound = getCurrentResourceSecrets();
        const childBag: RecordedSecretValues = new Map(bound);
        inheritNestedStackParameterAssociations(childBag, bound!);
        const persisted = redactSecretsForState(
          { Value: TOKEN_SHAPED_PW, Description: TOKEN_SHAPED_PW },
          childBag,
          { Value: { Ref: PAIR_A }, Description: { Ref: PAIR_B } }
        ) as Record<string, unknown>;
        seen.push({
          value: persisted['Value'],
          description: persisted['Description'],
          size: bound!.size,
        });
        return { physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child' };
      });
      const ctx = makeCtx({ update, disableOuterRetry: true });
      const ops: CompletedOperation[] = [
        {
          logicalId: 'Child',
          changeType: 'UPDATE',
          resourceType: NESTED,
          physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child',
          previousState: collidingNestedRow(),
        },
      ];
      const state: Record<string, ResourceState> = { Child: collidingNestedRow('child-v2.json') };

      await replayRollback(ops, state, 'Parent', ctx);

      expect(update).toHaveBeenCalledOnce();
      expect(seen[0]!.size).toBe(1);
      expect(seen[0]!.value).toBe(PAIR_EXPR_A);
      expect(seen[0]!.description).toBe(PAIR_EXPR_B);
    } finally {
      mockSMSend.mockImplementation(original);
    }
  });

  it('records nothing for a NON-nested row, so an ordinary resource is unaffected', async () => {
    const seen: Array<ReturnType<typeof childLeavesFromBoundScope>> = [];
    const update = vi.fn(async () => {
      seen.push(childLeavesFromBoundScope());
      return { physicalId: 'phys' };
    });
    const ctx = makeCtx({ update, disableOuterRetry: true });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Pipeline',
        changeType: 'UPDATE',
        resourceType: 'AWS::SageMaker::Pipeline',
        physicalId: 'phys',
        previousState: res({
          physicalId: 'phys',
          resourceType: 'AWS::SageMaker::Pipeline',
          properties: { Parameters: { [PAIR_A]: PAIR_EXPR_A, [PAIR_B]: PAIR_EXPR_B } },
        }),
      },
    ];
    // The current row must differ from the journaled one, or the op is already-reverted and calls
    // no provider.
    const state: Record<string, ResourceState> = {
      Pipeline: res({
        physicalId: 'phys',
        resourceType: 'AWS::SageMaker::Pipeline',
        properties: {
          Parameters: { [PAIR_A]: PAIR_EXPR_A, [PAIR_B]: PAIR_EXPR_B },
          PipelineDefinition: 'v2',
        },
      }),
    };

    await replayRollback(ops, state, 'Parent', ctx);

    expect(update).toHaveBeenCalledOnce();
    expect(seen[0]!.value).toBe(seen[0]!.description);
  });
});
