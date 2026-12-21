/**
 * go-to-k/cdkd#8106, driven through `DeployEngine.deploy` with the REAL
 * `DiffCalculator`, `DagBuilder` and retry loop (sleeps removed): the engine
 * stamps a principal's write when its create / update completes, and hands the
 * stamp to the retry of every create / update whose template properties
 * reference it. An opaque handler failure is then retried; the same failure
 * against a role this deploy did not write fails on its first attempt.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

const renderer = {
  start: vi.fn(),
  stop: vi.fn(),
  addTask: vi.fn(),
  removeTask: vi.fn(),
  updateTaskLabel: vi.fn(),
  printAbove: (write: () => void) => write(),
};
vi.mock('../../../src/utils/live-renderer.js', () => ({ getLiveRenderer: () => renderer }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: vi.fn(() =>
        Promise.reject(
          Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        )
      ),
    },
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));

vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const seen: Array<{ logicalId: string; freshPrincipalWrittenAtMs: unknown; freshPrincipalCreatedAtMs?: unknown }> = [];
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return {
    ...actual,
    withRetry: (
      operation: () => Promise<unknown>,
      logicalId: string,
      opts: Record<string, unknown> = {}
    ) => {
      seen.push({
        logicalId,
        freshPrincipalWrittenAtMs: opts['freshPrincipalWrittenAtMs'],
        freshPrincipalCreatedAtMs: opts['freshPrincipalCreatedAtMs'],
      });
      return actual.withRetry(operation, logicalId, { ...opts, sleep: async () => {} });
    },
  };
});

const REGION = 'us-east-1';
const STACK = 'opaque-8106';
const ROLE_ARN = 'arn:aws:iam::123456789012:role/r';
const ROLE_PROPS = { AssumeRolePolicyDocument: { Statement: [] } };

type Provider = Record<string, ReturnType<typeof vi.fn>>;

function makeEngine(
  provider: Provider,
  stateBackend: { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn> }
): DeployEngine {
  return new DeployEngine(
    stateBackend as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as never,
    new DagBuilder(),
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'cc-api' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { dryRun: false },
    REGION,
    {
      updateForStack: vi.fn().mockResolvedValue(undefined),
      prefetch: vi.fn().mockResolvedValue(undefined),
      lookup: vi.fn().mockResolvedValue(null),
      patchEntry: vi.fn().mockResolvedValue(undefined),
    } as never
  );
}

const opaque = (): Error =>
  Object.assign(
    new Error("CREATE failed for G: Error occurred during operation 'AWS::MediaPackage::PackagingGroup'."),
    { name: 'CloudControlOperationFailedError', ccOperation: 'CREATE', ccErrorCode: 'GeneralServiceException', physicalId: 'g' }
  );

/** go-to-k/cdkd#8803: an informative refusal no wording table lists. */
const informative = (): Error =>
  Object.assign(new Error('The provided configuration was rejected by the service'), {
    name: 'ValidationException',
    $metadata: { httpStatusCode: 400 },
  });

/** G fails `failures` times (opaque unless `fail` says otherwise), then succeeds. */
function provider(
  failures: number,
  fail: () => Error = opaque,
  roleReplaced: false | 'full' | 'partial' = false
): Provider {
  let gCalls = 0;
  return {
    create: vi.fn((id: string) => {
      if (id === 'Role') return Promise.resolve({ physicalId: 'r', attributes: { Arn: ROLE_ARN } });
      gCalls++;
      if (gCalls <= failures) return Promise.reject(fail());
      return Promise.resolve({ physicalId: `${id}-new`, attributes: {} });
    }),
    delete: vi.fn().mockResolvedValue(undefined),
    getAttribute: vi.fn().mockResolvedValue(ROLE_ARN),
    readCurrentState: vi.fn().mockResolvedValue(undefined),
    update: vi.fn((id: string, physicalId: string) =>
      Promise.resolve(
        id === 'Role' && roleReplaced !== false
          ? {
              physicalId: 'r2',
              wasReplaced: true,
              attributes: { Arn: ROLE_ARN },
              ...(roleReplaced === 'partial' && { outcome: 'partial', reason: 'old role r left behind' }),
            }
          : { physicalId, wasReplaced: false }
      )
    ),
  };
}

const template: CloudFormationTemplate = {
  Resources: {
    Role: { Type: 'AWS::IAM::Role', Properties: ROLE_PROPS },
    G: {
      Type: 'AWS::MediaPackage::PackagingGroup',
      Properties: { Id: 'g', Authorization: { SecretsRoleArn: { 'Fn::GetAtt': ['Role', 'Arn'] } } },
    },
  },
};

function backend(withRole: boolean): {
  getState: ReturnType<typeof vi.fn>;
  saveState: ReturnType<typeof vi.fn>;
} {
  const state: StackState = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    outputs: {},
    lastModified: 0,
    resources: withRole
      ? {
          Role: {
            physicalId: 'r',
            resourceType: 'AWS::IAM::Role',
            properties: ROLE_PROPS,
            observedProperties: ROLE_PROPS,
            attributes: { Arn: ROLE_ARN },
            dependencies: [],
          },
        }
      : {},
  };
  return {
    getState: vi.fn().mockResolvedValue({ state, etag: 'e' }),
    saveState: vi.fn().mockResolvedValue('e2'),
  };
}

const gCreates = (p: Provider): number => p.create.mock.calls.filter((c) => c[0] === 'G').length;

describe('DeployEngine: an opaque failure against a principal this deploy wrote (#8106)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seen.length = 0;
  });

  it('retries the consumer of a role created in this deploy, and the deploy succeeds', async () => {
    const p = provider(1);
    await makeEngine(p, backend(false)).deploy(STACK, template);
    expect(gCreates(p)).toBe(2);
    expect(seen.find((s) => s.logicalId === 'G')?.freshPrincipalWrittenAtMs).toEqual(expect.any(Number));
    // The role's own create references no principal.
    expect(seen.find((s) => s.logicalId === 'Role')?.freshPrincipalWrittenAtMs).toBeUndefined();
  });

  it('does not retry the same failure when the role was not written in this deploy (negative control)', async () => {
    const p = provider(1);
    await expect(makeEngine(p, backend(true)).deploy(STACK, template)).rejects.toThrow();
    expect(p.create.mock.calls.filter((c) => c[0] === 'Role')).toHaveLength(0);
    expect(gCreates(p)).toBe(1);
    expect(seen.find((s) => s.logicalId === 'G')?.freshPrincipalWrittenAtMs).toBeUndefined();
  });
});

describe('DeployEngine: any refusal against a principal this deploy CREATED (#8803)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seen.length = 0;
  });

  it('retries an informative refusal of the consumer of a role created in this deploy', async () => {
    const p = provider(1, informative);
    await makeEngine(p, backend(false)).deploy(STACK, template);
    expect(gCreates(p)).toBe(2);
    expect(seen.find((s) => s.logicalId === 'G')?.freshPrincipalCreatedAtMs).toEqual(expect.any(Number));
  });

  it('does not retry it when the role was not created in this deploy (negative control)', async () => {
    const p = provider(1, informative);
    await expect(makeEngine(p, backend(true)).deploy(STACK, template)).rejects.toThrow();
    expect(gCreates(p)).toBe(1);
    expect(seen.find((s) => s.logicalId === 'G')?.freshPrincipalCreatedAtMs).toBeUndefined();
  });

  // The provider's own replacement during an in-place update (an IAM role's
  // RoleName change) creates a new role: the same propagation race, also when
  // the old role's delete failed and the update ended partial.
  const updated: CloudFormationTemplate = {
    Resources: {
      ...template.Resources,
      Role: { Type: 'AWS::IAM::Role', Properties: { ...ROLE_PROPS, MaxSessionDuration: 7200 } },
    },
  };

  it.each([
    ['full' as const, 2],
    ['partial' as const, 2],
    [false as const, 1],
  ])('a role the provider replaced in an in-place update (%s) counts as created: %i create(s) of G', async (replaced, creates) => {
    const p = provider(1, informative, replaced);
    const run = makeEngine(p, backend(true)).deploy(STACK, updated);
    if (replaced !== false) await run;
    else await expect(run).rejects.toThrow();
    // The forward update (a failed deploy's rollback adds a second).
    expect(p.update.mock.calls[0]?.[0]).toBe('Role');
    expect(gCreates(p)).toBe(creates);
  });
});
