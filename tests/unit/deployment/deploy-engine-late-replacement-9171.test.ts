import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { ChangeAllowance } from '../../../src/analyzer/allow-change.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { DeploymentApprovalRequest } from '../../../src/deployment/deploy-engine/options.js';
import { STATE_SCHEMA_VERSION_CURRENT, type StackState } from '../../../src/types/state.js';
import type { UpdateContext } from '../../../src/types/resource.js';
import { isRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';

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

// DescribeType answers from the committed create-only AND write-only snapshots.
vi.mock('../../../src/utils/aws-clients.js', async () => {
  const { CREATE_ONLY_PATHS_SNAPSHOT } = await import(
    '../../../src/provisioning/create-only-snapshot.generated.js'
  );
  const { WRITE_ONLY_PATHS_SNAPSHOT } = await import(
    '../../../src/provisioning/write-only-snapshot.generated.js'
  );
  const pointers = (paths: ReadonlyArray<readonly string[]>): string[] =>
    paths.map((path) => `/properties/${path.join('/')}`);
  return {
    getAwsClients: () => ({
      cloudFormation: {
        send: vi.fn((command: { input?: { TypeName?: string } }) => {
          const type = command.input?.TypeName ?? '';
          const paths = CREATE_ONLY_PATHS_SNAPSHOT.get(type);
          if (paths === undefined) {
            return Promise.reject(
              Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
                name: 'AccessDeniedException',
                $metadata: { httpStatusCode: 403 },
              })
            );
          }
          return Promise.resolve({
            Schema: JSON.stringify({
              createOnlyProperties: pointers(paths),
              writeOnlyProperties: pointers(WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []),
            }),
          });
        }),
      },
      sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    }),
  };
});

vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const STACK = 'S';
const REGION = 'us-east-1';
const TYPE = 'AWS::SNS::Topic';

const ccRefusal = (): Error =>
  Object.assign(new Error('Resource type does not support UPDATE action'), {
    name: 'UnsupportedActionException',
  });

type Update = (id: string, physicalId: string, context: UpdateContext) => Promise<unknown>;

const ROUTES: ReadonlyArray<{
  name: string;
  options: Record<string, unknown>;
  update: Update;
  nothingSent: boolean;
}> = [
  {
    name: 'Cloud Control cannot update the type',
    options: {},
    nothingSent: true,
    update: () => Promise.reject(ccRefusal()),
  },
  {
    name: '--replace after a refused update',
    options: { replace: true },
    nothingSent: false,
    update: (id) => Promise.reject(new ResourceUpdateNotSupportedError(TYPE, id)),
  },
  {
    name: 'the provider replaces inside its update',
    options: {},
    nothingSent: true,
    update: async (id, _physicalId, context) => {
      await context.beforeReplace?.();
      return { physicalId: `${id}-new`, wasReplaced: true };
    },
  },
];

describe('a replacement the plan did not list is asked about before it runs (go-to-k/cdkd#9171)', () => {
  let provider: Record<string, ReturnType<typeof vi.fn>>;
  let saveState: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    provider = {
      create: vi.fn((id: string) => Promise.resolve({ physicalId: `${id}-new` })),
      update: vi.fn(),
      delete: vi.fn(() => Promise.resolve(undefined)),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn(() => Promise.resolve(undefined)),
    };
    saveState = vi.fn(() => Promise.resolve('etag-new'));
  });

  function deploy(
    route: (typeof ROUTES)[number],
    options: Record<string, unknown>,
    props: { type?: string; old: Record<string, unknown>; next: Record<string, unknown> } = {
      old: { DisplayName: 'a' },
      next: { DisplayName: 'b' },
    }
  ) {
    provider['update']!.mockImplementation(
      (id: string, physicalId: string, _t: string, _p: unknown, _o: unknown, context: UpdateContext) =>
        route.update(id, physicalId, context)
    );
    const state: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: REGION,
      stackName: STACK,
      resources: {
        T: {
          physicalId: 't-old',
          resourceType: props.type ?? TYPE,
          properties: props.old,
          observedProperties: props.old,
          attributes: {},
          dependencies: [],
        },
      },
      outputs: {},
      lastModified: 0,
    };
    const engine = new DeployEngine(
      { getState: vi.fn(() => Promise.resolve({ state, etag: 'e' })), saveState } as never,
      {
        acquireLockWithRetry: vi.fn(() => Promise.resolve(true)),
        releaseLock: vi.fn(() => Promise.resolve(undefined)),
      } as never,
      new DagBuilder(),
      new DiffCalculator(),
      {
        getProvider: vi.fn(() => provider),
        getProviderFor: vi.fn(() => ({ provider, provisionedBy: 'sdk' })),
        getRegisteredTypes: vi.fn(() => []),
        ccRouteUnavailableReason: vi.fn(() => undefined),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      { dryRun: false, forceStatefulRecreation: true, ...route.options, ...options },
      REGION,
      {
        updateForStack: vi.fn(() => Promise.resolve(undefined)),
        prefetch: vi.fn(() => Promise.resolve(undefined)),
        lookup: vi.fn(() => Promise.resolve(null)),
        patchEntry: vi.fn(() => Promise.resolve(undefined)),
      } as never
    );
    return engine.deploy(STACK, {
      Resources: { T: { Type: props.type ?? TYPE, Properties: props.next } },
    });
  }

  const asked = (answer: boolean) =>
    vi.fn((_request: DeploymentApprovalRequest) => Promise.resolve(answer));
  const savedIds = (): unknown[] =>
    saveState.mock.calls
      .flat()
      .map((arg) => (arg as StackState | undefined)?.resources?.['T']?.physicalId)
      .filter((id) => id !== undefined);
  const messages = (error: unknown): string => {
    const seen: string[] = [];
    for (let e = error as Error | undefined; e; e = e.cause as Error | undefined) seen.push(e.message);
    return seen.join('\n');
  };

  describe.each(ROUTES)('$name', (route) => {
    it('a no, or no terminal, fails the deploy and leaves the resource', async () => {
      for (const approve of [asked(false), vi.fn(() => Promise.reject(new Error('no terminal')))]) {
        const error = await deploy(route, {
          requireApproval: 'destructive',
          approveDeployment: approve,
        }).then(
          () => undefined,
          (thrown: unknown) => thrown
        );
        expect(messages(error)).toContain('T was not replaced');
        expect(messages(error)).toContain('approve T with "destructive=<construct path>"');
        expect(isRefusedBeforeApplying(error, 'T')).toBe(route.nothingSent);
        expect(approve).toHaveBeenCalledTimes(1);
        expect(provider['create']).not.toHaveBeenCalled();
        expect(provider['delete']).not.toHaveBeenCalled();
        expect(savedIds().every((id) => id === 't-old')).toBe(true);
      }
    });

    it('a yes replaces it after one question that names it', async () => {
      const approve = asked(true);
      await deploy(route, { requireApproval: 'destructive', approveDeployment: approve });
      expect(approve).toHaveBeenCalledTimes(1);
      expect(approve.mock.calls[0]![0].destructiveChanges).toEqual([
        expect.objectContaining({ logicalId: 'T', impact: 'WILL_REPLACE' }),
      ]);
      expect(savedIds().at(-1)).toBe('T-new');
    });

    it('any-change asks again: its first question showed an update', async () => {
      const approve = asked(true);
      await deploy(route, { requireApproval: 'any-change', approveDeployment: approve });
      expect(approve).toHaveBeenCalledTimes(2);
      expect(approve.mock.calls[0]![0].destructiveChanges).toEqual([]);
      expect(approve.mock.calls[1]![0].destructiveChanges).toHaveLength(1);
    });

    it('never and broadening ask nothing', async () => {
      for (const requireApproval of ['never', 'broadening']) {
        const approve = asked(false);
        await deploy(route, { requireApproval, approveDeployment: approve });
        expect(approve).not.toHaveBeenCalled();
      }
    });

    it('only a rule that names the check and the whole resource approves it', async () => {
      const approve = asked(false);
      const withRule = (rule: string) =>
        deploy(route, {
          requireApproval: 'destructive',
          approveDeployment: approve,
          allowChange: new ChangeAllowance([rule]),
        });
      await withRule(`destructive=${TYPE}`);
      expect(approve).not.toHaveBeenCalled();
      await expect(withRule(`destructive=${TYPE}#DisplayName`)).rejects.toThrow();
      await expect(withRule(TYPE)).rejects.toThrow();
      await expect(withRule(`any-change=${TYPE}`)).rejects.toThrow();
      expect(approve).toHaveBeenCalledTimes(3);
    });
  });

  it('a replacement the plan listed is asked about once', async () => {
    const approve = asked(true);
    await deploy(
      ROUTES[0]!,
      { requireApproval: 'destructive', approveDeployment: approve },
      { old: { TopicName: 'a' }, next: { TopicName: 'b' } }
    );
    expect(approve).toHaveBeenCalledTimes(1);
  });

  const SUBSCRIPTION = 'AWS::SNS::Subscription';
  const droppedRole = {
    type: SUBSCRIPTION,
    old: { TopicArn: 'arn:t', Protocol: 'firehose', Endpoint: 'arn:f', SubscriptionRoleArn: 'arn:r' },
    next: { TopicArn: 'arn:t', Protocol: 'firehose', Endpoint: 'arn:f' },
  };
  const providerRoute = ROUTES.find((route) => route.name.startsWith('the provider'))!;

  it.each([
    SUBSCRIPTION,
    `destructive=${SUBSCRIPTION}`,
    `destructive=${SUBSCRIPTION}#SubscriptionRoleArn`,
  ])('a replacement the plan showed and the rule %s approved is not asked about', async (rule) => {
    const approve = asked(false);
    await deploy(
      providerRoute,
      {
        requireApproval: 'destructive',
        approveDeployment: approve,
        allowChange: new ChangeAllowance([rule]),
      },
      droppedRole
    );
    expect(approve).not.toHaveBeenCalled();
    expect(savedIds().at(-1)).toBe('T-new');
  });

  it('the same replacement without a rule is asked about once, before the deploy', async () => {
    const approve = asked(true);
    await deploy(
      providerRoute,
      { requireApproval: 'destructive', approveDeployment: approve },
      droppedRole
    );
    expect(approve).toHaveBeenCalledTimes(1);
  });
});
