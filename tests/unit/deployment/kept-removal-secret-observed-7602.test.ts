import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { recordResolvedPair } from '../../../src/deployment/secret-redaction.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';

// No real AWS client: the create-only DescribeType prefetch reads the
// process-global client factory (see _inert-cloudformation-client.ts).
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

/**
 * go-to-k/cdkd#7602: a keep-on-removal update (#7538) sends nothing for a key
 * the template removes, and AWS keeps the live value. When the removed value
 * was a `{{resolve:secretsmanager:...}}` reference, the next readback returns
 * its PLAINTEXT under a key the template no longer sets: no position covers it
 * (the template holds no reference there) and no needle does (nothing resolved
 * it this deploy).
 *
 * Driven through `DeployEngine.deploy()` end to end: the provider's `update()`
 * keeps the value, `readCurrentState` returns it, and the asserted bag is the
 * one `saveState` received.
 */
const SECRET_EXPR = '{{resolve:secretsmanager:prod/app7602:SecretString:desc}}';
const SECRET = 'kept-s3cret-7602';
const RESOURCE_TYPE = 'AWS::StepFunctions::StateMachine';

function resolveWithSecrets(
  value: unknown,
  ctx: { recordedSecretValues?: Map<string, string> }
): unknown {
  if (typeof value === 'string') {
    if (!value.includes(SECRET_EXPR)) return value;
    ctx.recordedSecretValues?.set(SECRET, SECRET_EXPR);
    if (ctx.recordedSecretValues) recordResolvedPair(ctx.recordedSecretValues, SECRET_EXPR, SECRET);
    return value.split(SECRET_EXPR).join(SECRET);
  }
  if (Array.isArray(value)) return value.map((v) => resolveWithSecrets(v, ctx));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = resolveWithSecrets(v, ctx);
    }
    return out;
  }
  return value;
}

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi
      .fn()
      .mockImplementation((props: unknown, ctx: { recordedSecretValues?: Map<string, string> }) =>
        Promise.resolve(resolveWithSecrets(props, ctx ?? {}))
      ),
    resolveDynamicReferences: vi
      .fn()
      .mockImplementation((leaf: string, ctx: { recordedSecretValues?: Map<string, string> }) =>
        Promise.resolve(resolveWithSecrets(leaf, ctx ?? {}))
      ),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));
vi.mock('../../../src/deployment/intrinsic-resolver/dynamic-refs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/intrinsic-resolver/dynamic-refs.js')>()),
  resolveDynamicReferences: vi.fn(
    (resolver: { resolveDynamicReferences: (...args: unknown[]) => unknown }, ...rest: unknown[]) =>
      resolver.resolveDynamicReferences(...rest)
  ),
}));

/** AWS's merge on an update that sends nothing for a removed key or member: the live value stays. */
function keepOnRemoval(
  live: Record<string, unknown>,
  sent: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...live };
  for (const [key, value] of Object.entries(sent)) {
    const before = live[key];
    out[key] =
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      before !== null &&
      typeof before === 'object' &&
      !Array.isArray(before)
        ? keepOnRemoval(before as Record<string, unknown>, value as Record<string, unknown>)
        : value;
  }
  return out;
}

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

describe('a value kept on template removal is never read back into state in plaintext (go-to-k/cdkd#7602)', () => {
  const stackName = 'kept-removal-secret-7602';

  let live: Record<string, unknown>;
  let mockProvider: Record<string, ReturnType<typeof vi.fn>>;
  let mockStateBackend: Record<string, ReturnType<typeof vi.fn>>;
  let mockDagBuilder: Record<string, ReturnType<typeof vi.fn>>;
  let mockDiffCalculator: Record<string, ReturnType<typeof vi.fn>>;
  let mockProviderRegistry: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    vi.clearAllMocks();
    live = {};
    mockProvider = {
      create: vi.fn().mockResolvedValue({ physicalId: 'sm-phys', attributes: {} }),
      // Keep-on-removal: a key the bag lacks keeps its live value; a key it
      // sets is written. The resolved bag carries the plaintext.
      update: vi
        .fn()
        .mockImplementation(
          (_l: string, _p: string, _t: string, props: Record<string, unknown>) => {
            live = keepOnRemoval(live, structuredClone(props));
            return Promise.resolve({ physicalId: 'sm-phys', wasReplaced: false });
          }
        ),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn().mockImplementation(() => Promise.resolve(structuredClone(live))),
    };
    mockDagBuilder = {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([['Sm']]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    };
    mockDiffCalculator = {
      calculateDiff: vi.fn(),
      hasChanges: vi.fn().mockReturnValue(true),
      filterByType: vi
        .fn()
        .mockImplementation((changes: Map<string, ResourceChange>, type: string) =>
          Array.from(changes.values()).filter((c) => c.changeType === type)
        ),
    };
    mockProviderRegistry = {
      hasProvider: vi.fn().mockReturnValue(true),
      getProvider: vi.fn().mockReturnValue(mockProvider),
      getProviderFor: vi.fn().mockReturnValue({ provider: mockProvider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      getAllowedUnsupportedProperties: vi.fn().mockReturnValue(new Set<string>()),
    };
    mockStateBackend = {
      listStacks: vi.fn().mockResolvedValue([]),
      getState: vi.fn().mockResolvedValue({ state: null, etag: undefined }),
      saveState: vi.fn().mockResolvedValue('etag-new'),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
      popRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    };
  });

  function makeEngine(): DeployEngine {
    return new DeployEngine(
      mockStateBackend as never,
      { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as never,
      mockDagBuilder as never,
      mockDiffCalculator as never,
      mockProviderRegistry as never,
      { dryRun: false },
      'us-east-1'
    );
  }

  function savedState(): StackState {
    return mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
  }

  /** One deploy of `desired` over `prior`, the stored state. */
  async function deploy(
    prior: StackState | null,
    desired: Record<string, unknown>
  ): Promise<StackState> {
    mockStateBackend.saveState!.mockClear();
    mockStateBackend.getState!.mockResolvedValue({ state: prior, etag: 'etag-1' });
    const current = prior?.resources['Sm'];
    mockDiffCalculator.calculateDiff!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Sm',
          {
            logicalId: 'Sm',
            changeType: current === undefined ? 'CREATE' : 'UPDATE',
            resourceType: RESOURCE_TYPE,
            desiredProperties: desired,
            ...(current !== undefined && { currentProperties: current.properties }),
          },
        ],
      ])
    );
    if (current === undefined) {
      mockProvider.create!.mockImplementationOnce(
        (_l: string, _t: string, props: Record<string, unknown>) => {
          live = structuredClone(props);
          return Promise.resolve({ physicalId: 'sm-phys', attributes: {} });
        }
      );
    }
    const template: CloudFormationTemplate = {
      Resources: { Sm: { Type: RESOURCE_TYPE, Properties: desired } },
    };
    await makeEngine().deploy(stackName, template);
    return structuredClone(savedState());
  }

  it('the removal deploy, the deploys after it, and a re-declaration', async () => {
    // N: the reference is declared; position redaction keeps it a token.
    const n = await deploy(null, { Name: 'sm-7602', Description: SECRET_EXPR });
    expect(JSON.stringify(n)).not.toContain(SECRET);
    expect(n.resources['Sm']!.observedProperties?.['Description']).toBe(SECRET_EXPR);

    // N+1: the template removes it; AWS keeps the plaintext and reads it back.
    const n1 = await deploy(n, { Name: 'sm-7602' });
    expect(live['Description']).toBe(SECRET);
    expect(JSON.stringify(n1)).not.toContain(SECRET);
    expect(n1.resources['Sm']!.observedProperties?.['Description']).toBe('***');
    expect(n1.resources['Sm']!.observedMaskedLeaves).toEqual([['Description']]);

    // N+2: an unrelated update re-reads the resource. Nothing in this
    // deploy's template or resolution names the secret any more: the fact
    // that the position held one is carried from the stored record.
    const n2 = await deploy(n1, { Name: 'sm-7602', Comment: 'second' });
    expect(live['Description']).toBe(SECRET);
    expect(JSON.stringify(n2)).not.toContain(SECRET);
    expect(n2.resources['Sm']!.observedMaskedLeaves).toEqual([['Description']]);

    // N+3: a template that declares the key again owns the position: a
    // public value is recorded as itself and the entry lapses.
    const n3 = await deploy(n2, { Name: 'sm-7602', Comment: 'second', Description: 'public-7602' });
    expect(n3.resources['Sm']!.observedProperties?.['Description']).toBe('public-7602');
    expect(n3.resources['Sm']!.observedMaskedLeaves).toBeUndefined();
  });

  it('a removed nested member, the plaintext also echoed under a derived key', async () => {
    const n = await deploy(null, {
      LoggingConfiguration: { Level: 'ALL', Token: SECRET_EXPR },
    });
    expect(JSON.stringify(n)).not.toContain(SECRET);
    mockProvider.readCurrentState!.mockImplementation(() =>
      Promise.resolve({ ...structuredClone(live), Summary: `token=${SECRET}` })
    );
    const n1 = await deploy(n, { LoggingConfiguration: { Level: 'ALL' } });
    expect(JSON.stringify(n1)).not.toContain(SECRET);
    const record = n1.resources['Sm']!;
    expect((record.observedProperties?.['LoggingConfiguration'] as Record<string, unknown>)['Level']).toBe('ALL');
    expect(record.observedMaskedLeaves).toEqual([['LoggingConfiguration', 'Token'], ['Summary']]);
  });

  it('a removal deploy with no readback keeps the position for the next one that reads', async () => {
    const n = await deploy(null, { Name: 'sm-7602', Description: SECRET_EXPR });
    // The capture fails at N+1 (a throttle, `--no-capture-observed-state`).
    mockProvider.readCurrentState!.mockRejectedValueOnce(new Error('Throttling'));
    const n1 = await deploy(n, { Name: 'sm-7602' });
    expect(JSON.stringify(n1)).not.toContain(SECRET);
    const n2 = await deploy(n1, { Name: 'sm-7602', Comment: 'second' });
    expect(live['Description']).toBe(SECRET);
    expect(JSON.stringify(n2)).not.toContain(SECRET);
  });

  it('the automatic rollback reverts a deploy that ADDED the reference, and AWS keeps it', async () => {
    const n = await deploy(null, { Name: 'sm-7602' });
    mockDagBuilder.getExecutionLevels!.mockReturnValue([['Sm'], ['Bad']]);
    mockDagBuilder.getDirectDependencies!.mockImplementation((_dag: unknown, id: string) =>
      id === 'Bad' ? ['Sm'] : []
    );
    mockProvider.create!.mockRejectedValue(new Error('AWS rejected the CREATE'));
    const desired = { Name: 'sm-7602', Description: SECRET_EXPR };
    mockStateBackend.getState!.mockResolvedValue({ state: n, etag: 'etag-1' });
    mockStateBackend.saveState!.mockClear();
    mockDiffCalculator.calculateDiff!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Sm',
          {
            logicalId: 'Sm',
            changeType: 'UPDATE',
            resourceType: RESOURCE_TYPE,
            desiredProperties: desired,
            currentProperties: n.resources['Sm']!.properties,
          },
        ],
        [
          'Bad',
          {
            logicalId: 'Bad',
            changeType: 'CREATE',
            resourceType: 'AWS::SQS::Queue',
            desiredProperties: { QueueName: 'bad' },
          },
        ],
      ])
    );
    await makeEngine()
      .deploy(stackName, {
        Resources: {
          Sm: { Type: RESOURCE_TYPE, Properties: desired },
          Bad: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'bad' } },
        },
      })
      .catch(() => undefined);
    // Forward then revert; the revert's bag lacks the key, so AWS kept it.
    expect(mockProvider.update).toHaveBeenCalledTimes(2);
    expect(live['Description']).toBe(SECRET);
    for (const call of mockStateBackend.saveState!.mock.calls) {
      expect(JSON.stringify(call[2])).not.toContain(SECRET);
    }
    for (const call of mockStateBackend.appendRollbackJournalSegment!.mock.calls) {
      expect(JSON.stringify(call[2])).not.toContain(SECRET);
    }
    const rolledBack = structuredClone(savedState());
    expect(rolledBack.resources['Sm']!.properties['Description']).toBeUndefined();
    // That deploy resolved the reference, so its own value scan hid the
    // plaintext; only the NAMED position keeps it masked on the next deploy,
    // which resolves nothing (go-to-k/cdkd#7602 review B1).
    expect(rolledBack.resources['Sm']!.observedMaskedLeaves).toEqual([['Description']]);
    mockDagBuilder.getExecutionLevels!.mockReturnValue([['Sm']]);
    mockDagBuilder.getDirectDependencies!.mockReturnValue([]);
    const next = await deploy(rolledBack, { Name: 'sm-7602', Comment: 'after-rollback' });
    expect(live['Description']).toBe(SECRET);
    expect(JSON.stringify(next)).not.toContain(SECRET);
    expect(next.resources['Sm']!.observedMaskedLeaves).toEqual([['Description']]);
  });

  it('a position recorded by one deploy survives a later removal-free deploy that took no readback', async () => {
    const n = await deploy(null, { Name: 'sm-7602', Description: SECRET_EXPR });
    const n1 = await deploy(n, { Name: 'sm-7602' });
    expect(n1.resources['Sm']!.observedMaskedLeaves).toEqual([['Description']]);
    mockProvider.readCurrentState!.mockRejectedValueOnce(new Error('Throttling'));
    const n2 = await deploy(n1, { Name: 'sm-7602', Comment: 'unread' });
    expect(n2.resources['Sm']!.observedMaskedLeaves).toEqual([['Description']]);
    const n3 = await deploy(n2, { Name: 'sm-7602', Comment: 'read' });
    expect(live['Description']).toBe(SECRET);
    expect(JSON.stringify(n3)).not.toContain(SECRET);
  });

  it('a key removed inside a list element AWS returns reordered', async () => {
    const n = await deploy(null, {
      Rules: [
        { Name: 'a', Token: SECRET_EXPR },
        { Name: 'b', Token: 'public-b' },
      ],
    });
    mockProvider.readCurrentState!.mockImplementation(() => {
      const rules = (live['Rules'] as Array<Record<string, unknown>>).map((rule) => ({
        ...rule,
        // AWS kept the removed member and returns the list reordered.
        ...(rule['Name'] === 'a' && { Token: SECRET }),
      }));
      return Promise.resolve({ ...structuredClone(live), Rules: rules.reverse() });
    });
    const n1 = await deploy(n, { Rules: [{ Name: 'a' }, { Name: 'b', Token: 'public-b' }] });
    expect(JSON.stringify(n1)).not.toContain(SECRET);
    expect(n1.resources['Sm']!.observedMaskedLeaves).toEqual([['Rules', 1, 'Token']]);
  });

  it('an in-place update that REPLACED the resource seeds nothing from the old record', async () => {
    const n = await deploy(null, { Name: 'sm-7602', Description: SECRET_EXPR });
    mockProvider.update!.mockImplementationOnce(() => {
      live = { Name: 'sm-7602', Description: 'public-default' };
      return Promise.resolve({ physicalId: 'sm-phys-2', wasReplaced: true });
    });
    const n1 = await deploy(n, { Name: 'sm-7602' });
    expect(n1.resources['Sm']!.observedProperties?.['Description']).toBe('public-default');
    expect(n1.resources['Sm']!.observedMaskedLeaves).toBeUndefined();
  });

  it('control: a deploy that never held a secret at the removed key keeps its readback as is', async () => {
    const n = await deploy(null, { Name: 'sm-7602', Description: 'public-desc-7602' });
    const n1 = await deploy(n, { Name: 'sm-7602' });
    expect(n1.resources['Sm']!.observedProperties?.['Description']).toBe('public-desc-7602');
    expect(n1.resources['Sm']!.observedMaskedLeaves).toBeUndefined();
  });
});
