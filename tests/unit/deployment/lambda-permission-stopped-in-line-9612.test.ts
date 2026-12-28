/**
 * go-to-k/cdkd#9612 through `DeployEngine.deploy` with the real permission provider: creates of one
 * function wait in line, so a deploy can stop while they wait. Such a create was never sent, and
 * the rollback journal must not hold it as one that may have been applied.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => {
  const inert = await (
    await import('./_inert-cloudformation-client.js')
  ).withInertCloudFormationClient(importOriginal);
  return {
    ...inert,
    getAwsClients: () => ({
      ...(inert as { getAwsClients: () => object }).getAwsClients(),
      lambda: { send: mocks.send, config: { region: () => Promise.resolve('us-east-1') } },
    }),
  };
});
vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  };
  return { getLogger: () => l };
});
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { LambdaPermissionProvider } from '../../../src/provisioning/providers/lambda-permission-provider.js';
import {
  beginCommandInterruptScope,
  disarmInterruptWatchForTests,
} from '../../../src/provisioning/interrupt-watch.js';
import { markReplayMayCollide } from '../../../src/deployment/retryable-errors/name-collision.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange } from '../../../src/types/state.js';

const TYPE = 'AWS::Lambda::Permission';
const STACK = 'permissions-in-line';
const IDS = ['P0', 'P1', 'P2'];

/** The principal names the resource: a StatementId is generated. */
const sent: string[] = [];
let answers: Record<string, () => Promise<unknown>>;
const throttled = (): Promise<never> =>
  Promise.reject(Object.assign(new Error('Rate exceeded'), { name: 'TooManyRequestsException' }));
const after = (ms: number): Promise<object> =>
  new Promise((resolve) => setTimeout(() => resolve({}), ms));

/** `recreated` ones exist, and are deleted and created again as by `--recreate-via-sdk-provider`. */
function setup(
  ids: readonly string[],
  fn: string,
  recreated: readonly string[] = [],
  createStartsAfterMs = 0
) {
  const permissions = new LambdaPermissionProvider();
  const provider = {
    create: async (id: string, type: string, props: Record<string, unknown>, context: never) => {
      if (id === 'Bad') return after(500).then(() => Promise.reject(new Error('Bad is refused')));
      if (createStartsAfterMs > 0 && !recreated.includes(id)) await after(createStartsAfterMs);
      return permissions.create(id, type, props, context);
    },
    update: vi.fn(),
    delete: (id: string, physicalId: string, type: string, props: Record<string, unknown>) =>
      permissions.delete(id, physicalId, type, props),
  };
  const properties = (id: string) => ({
    FunctionName: fn,
    Action: 'lambda:InvokeFunction',
    Principal: id,
  });
  const changes = new Map(
    ids.map((logicalId) => [
      logicalId,
      {
        logicalId,
        changeType: recreated.includes(logicalId) ? 'UPDATE' : 'CREATE',
        resourceType: TYPE,
        desiredProperties: properties(logicalId),
        ...(recreated.includes(logicalId) && { currentProperties: properties(logicalId) }),
        propertyChanges: [],
      } as unknown as ResourceChange,
    ])
  );
  const append = vi.fn(async (..._args: unknown[]) => undefined);
  const engine = new DeployEngine(
    {
      getState: vi.fn(async () => ({
        state: {
          version: 8,
          stackName: STACK,
          region: 'us-east-1',
          resources: Object.fromEntries(
            recreated.map((id) => [
              id,
              {
                physicalId: `old-${id}`,
                resourceType: TYPE,
                properties: properties(id),
                provisionedBy: 'cc-api',
              },
            ])
          ),
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      })),
      saveState: vi.fn(async () => 'e1'),
      stackRef: vi.fn((name: string, region: string) => `${name} (${region})`),
      stackInstanceIdForFirstWrite: vi.fn(async () => '00000000-0000-4000-8000-000000000000'),
      listStacks: vi.fn(async () => []),
      appendRollbackJournalSegment: append,
      deleteRollbackJournal: vi.fn(async () => undefined),
      loadRollbackJournal: vi.fn(async () => null),
      purgeRollbackJournalVersions: vi.fn(async () => undefined),
      rollbackJournalReadAbsent: vi.fn(() => true),
      warmConnections: vi.fn(async () => undefined),
      popRollbackJournalSegment: vi.fn(async () => 0),
    } as never,
    {
      acquireLockWithRetry: vi.fn(async () => true),
      releaseLock: vi.fn(async () => undefined),
    } as never,
    {
      buildGraph: vi.fn(() => ({})),
      getExecutionLevels: vi.fn(() => [ids]),
      getDirectDependencies: vi.fn(() => []),
    } as never,
    {
      calculateDiff: vi.fn(async () => changes),
      hasChanges: vi.fn(() => true),
      filterByType: vi.fn((all: Map<string, ResourceChange>, type: string) =>
        [...all.values()].filter((c) => c.changeType === type)
      ),
    } as never,
    {
      getProvider: vi.fn(() => provider),
      getProviderFor: vi.fn(() => ({ provider, provisionedBy: 'sdk' })),
      getRegisteredTypes: vi.fn(() => []),
      getCloudControlProvider: vi.fn(() => provider),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    {
      concurrency: 10,
      noRollback: true,
      ...(recreated.length > 0 && {
        recreateTargets: {
          stackName: STACK,
          viaCcApi: new Set<string>(),
          viaSdkProvider: new Set(recreated),
        },
      }),
    },
    'us-east-1'
  );
  const template = {
    Resources: Object.fromEntries(
      ids.map((id) => [id, { Type: TYPE, Properties: properties(id) }])
    ),
  } as CloudFormationTemplate;
  const journaled = (): Array<{ logicalId: string; attemptedProperties?: unknown }> =>
    append.mock.calls.flatMap((call) =>
      call.flatMap(
        (arg) =>
          (arg as { failedOperations?: Array<{ logicalId: string }> } | undefined)
            ?.failedOperations ?? []
      )
    );
  return { deploy: () => engine.deploy(STACK, template), append, journaled };
}

let run = 0;
beforeEach(() => {
  // As every command does: without it no wait hears the Ctrl-C.
  beginCommandInterruptScope();
  vi.useFakeTimers();
  sent.length = 0;
  answers = {};
  run += 1;
  mocks.send.mockReset();
  mocks.send.mockImplementation((command: { input: { Principal?: string; StatementId: string } }) => {
    // A removal names only the statement: `old-P0`.
    const id = command.input.Principal ?? command.input.StatementId;
    sent.push(id);
    return answers[id]?.() ?? after(1_000);
  });
});
afterEach(() => {
  disarmInterruptWatchForTests();
  vi.useRealTimers();
});

const realImmediate = setImmediate;
/** The engine imports modules on demand, which fake timers alone never let finish. */
async function until(done: () => boolean): Promise<void> {
  while (!done()) {
    await vi.advanceTimersByTimeAsync(100);
    await new Promise((resolve) => realImmediate(resolve));
  }
}

async function settled(
  deploy: () => Promise<unknown>,
  during?: () => Promise<void>
): Promise<string> {
  let outcome: string | undefined;
  void deploy().then(
    () => (outcome = 'deployed'),
    () => (outcome = 'failed')
  );
  await during?.();
  await until(() => outcome !== undefined);
  return outcome!;
}

async function failed(deploy: () => Promise<unknown>, during?: () => Promise<void>): Promise<void> {
  expect(await settled(deploy, during)).toBe('failed');
}

describe('a deploy that stops while permission creates wait in line (#9612)', () => {
  it("after a sibling's failure none of them is sent or journaled", async () => {
    const { deploy, append, journaled } = setup(['Bad', ...IDS], `fn${run}`);
    await failed(deploy);
    expect(sent).toHaveLength(1);
    expect(append).toHaveBeenCalled();
    expect(journaled().map((op) => op.logicalId)).toEqual(['Bad']);
  });

  it("a retry that comes back after a sibling's failure, with nobody ahead, sends nothing", async () => {
    answers['P0'] = throttled;
    const { deploy, journaled } = setup(['Bad', 'P0'], `fn${run}`);
    await failed(deploy);
    expect(sent).toEqual(['P0']);
    expect(journaled().map((op) => op.logicalId)).toEqual(['Bad']);
  });

  it('a retry that comes back after a Ctrl-C, with nobody ahead, sends nothing', async () => {
    answers['P0'] = throttled;
    const { deploy, append } = setup(['P0'], `fn${run}`);
    await failed(deploy, async () => {
      await until(() => sent.length === 1);
      await vi.advanceTimersByTimeAsync(300);
      process.emit('SIGINT');
    });
    expect(sent).toEqual(['P0']);
    // Nothing was applied, so there is no journal to write.
    expect(append).not.toHaveBeenCalled();
  });

  it("one refused only after the SDK's own replay is journaled when a sibling fails", async () => {
    answers['P0'] = () =>
      Promise.reject(
        markReplayMayCollide(
          Object.assign(new Error('refused due to a concurrent update operation'), {
            name: 'ResourceConflictException',
          })
        )
      );
    const { deploy, journaled } = setup(['Bad', 'P0'], `fn${run}`);
    await failed(deploy);
    expect(
      journaled()
        .map((op) => op.logicalId)
        .sort()
    ).toEqual(['Bad', 'P0']);
  });

  it('after a Ctrl-C none of them is sent or journaled', async () => {
    const { deploy, append, journaled } = setup(IDS, `fn${run}`);
    await failed(deploy, async () => {
      await until(() => sent.length === 1);
      await vi.advanceTimersByTimeAsync(300);
      process.emit('SIGINT');
    });
    expect(sent).toHaveLength(1);
    expect(append).toHaveBeenCalled();
    expect(journaled()).toEqual([]);
  });

  it('one whose earlier attempt may have been applied is journaled with what it sent', async () => {
    // P0 fails ambiguously and is retried behind P1, which still runs at the Ctrl-C.
    answers['P0'] = () =>
      Promise.reject(
        Object.assign(new Error('internal'), {
          name: 'ServiceException',
          $metadata: { httpStatusCode: 500 },
        })
      );
    answers['P1'] = () => after(20_000);
    const { deploy, journaled } = setup(['P0', 'P1'], `fn${run}`);
    await failed(deploy, async () => {
      await until(() => sent.length === 2);
      await vi.advanceTimersByTimeAsync(10_000);
      process.emit('SIGINT');
    });
    expect(sent).toEqual(['P0', 'P1']);
    expect(journaled()).toEqual([
      expect.objectContaining({
        logicalId: 'P0',
        attemptedProperties: expect.objectContaining({ Principal: 'P0' }),
      }),
    ]);
  });
});

describe('Ctrl-C once a re-create has started to delete its old statement (#9612)', () => {
  const interruptWhen = async (reached: () => boolean): Promise<void> => {
    await until(reached);
    await vi.advanceTimersByTimeAsync(300);
    process.emit('SIGINT');
  };
  const duringDelete = () => sent.length === 1;

  it('with nobody ahead, the new statement is still sent', async () => {
    const { deploy } = setup(['P0'], `fn${run}`, ['P0']);
    await settled(deploy, () => interruptWhen(duringDelete));
    expect(sent).toEqual(['old-P0', 'P0']);
  });

  it('with others in line, they stop and the new statement is still sent', async () => {
    const { deploy, journaled } = setup(IDS, `fn${run}`, ['P0'], 100);
    await settled(deploy, () => interruptWhen(duringDelete));
    expect(sent).toEqual(['old-P0', 'P0']);
    expect(journaled()).toEqual([]);
  });

  it('behind a running change, it waits for that one and is then sent', async () => {
    const { deploy } = setup(['P0', 'P1'], `fn${run}`, ['P0'], 100);
    await settled(deploy, () => interruptWhen(() => sent.length === 2));
    expect(sent).toEqual(['old-P0', 'P1', 'P0']);
  });

  const conflict = () =>
    Promise.reject(
      Object.assign(new Error('refused due to a concurrent update operation'), {
        name: 'ResourceConflictException',
      })
    );

  it('refused with a conflict at first, it is sent again', async () => {
    let refusals = 2;
    answers['P0'] = () => (refusals-- > 0 ? conflict() : after(1_000));
    const { deploy } = setup(['P0'], `fn${run}`, ['P0']);
    await settled(deploy, () => interruptWhen(duringDelete));
    expect(sent).toEqual(['old-P0', 'P0', 'P0', 'P0']);
  });

  it('interrupted while it waits to retry a throttled create, it is sent again', async () => {
    let refusals = 1;
    answers['P0'] = () => (refusals-- > 0 ? throttled() : after(1_000));
    const { deploy } = setup(['P0'], `fn${run}`, ['P0']);
    await settled(deploy, () => interruptWhen(() => sent.length === 2));
    expect(sent).toEqual(['old-P0', 'P0', 'P0']);
  });

  it('refused every time, it ends after a bounded number of sends', async () => {
    answers['P0'] = conflict;
    const { deploy } = setup(['P0'], `fn${run}`, ['P0']);
    await failed(deploy, () => interruptWhen(duringDelete));
    expect(sent).toEqual(['old-P0', ...Array(6).fill('P0')]);
  });

  it('while the delete is still in line, neither is sent', async () => {
    answers['P1'] = () => after(20_000);
    const { deploy } = setup(['P1', 'P0'], `fn${run}`, ['P0']);
    let polls = 0;
    const outcome = await settled(deploy, () =>
      interruptWhen(() => sent.length === 1 && ++polls > 50)
    );
    expect({ sent, outcome }).toEqual({ sent: ['P1'], outcome: 'failed' });
  });
});
