import { describe, it, expect, vi, afterEach, beforeEach } from 'vite-plus/test';

const ccSend = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => {
  const inert = await (
    await import('./_inert-cloudformation-client.js')
  ).withInertCloudFormationClient(importOriginal);
  const clients = () => ({
    cloudControl: { send: ccSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: () => Promise.resolve({ Schema: '{}' }) },
    dynamoDB: { send: vi.fn() },
    apiGateway: { send: vi.fn() },
    cloudFront: { send: vi.fn() },
    lambda: { send: vi.fn() },
    eventBridge: { send: vi.fn() },
  });
  return { ...inert, getAwsClients: clients };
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

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { replayFailedOperations, replayRollback } from '../../../src/deployment/rollback-executor.js';
import { startForceQuitFlushes } from '../../../src/deployment/force-quit-journal.js';
import { updatesToResend } from '../../../src/deployment/resent-updates.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { InterruptedWaitError } from '../../../src/provisioning/interrupt-watch.js';
import { getLogger } from '../../../src/utils/logger.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { noteAcceptedCall, noteUnansweredCall } from '../../../src/utils/accepted-writes.js';

/**
 * An update AWS accepted that then does not finish must leave a record, or the next deploy of the
 * original template calls it unchanged. Every update route must be in ROWS, every way a run can end
 * an update in ENDINGS.
 */
const ENDINGS = [
  'fails',
  'times out',
  'times out before the answer',
  'times out, answered while the state is saved',
  'times out, succeeds while the state is saved',
  'Ctrl-C',
  'force-quit',
  'force-quit before the answer',
] as const;
type Ending = (typeof ENDINGS)[number];
const LATE_MS = 100;
let answerLate: (() => void) | undefined;
/** What AWS holds. */
let live: Record<string, unknown>;
/** The SIGINT listeners there before the deploy. */
let ownListeners: Set<unknown>;
let interrupted: boolean;
/** Numbers the Cloud Control requests, so a deploy left running cannot poll a later case's. */
let requests = 0;

const deployListeners = (): ((signal: 'SIGINT') => void)[] =>
  process.listeners('SIGINT').filter((listener) => !ownListeners.has(listener));

/** One Ctrl-C, as the deploy sees it. */
function interrupt(): void {
  const listeners = deployListeners();
  interrupted = listeners.length > 0;
  for (const listener of listeners) listener('SIGINT');
}

const SDK_TYPE = 'AWS::AppSync::Resolver';
const ID = 'R';

/** An update whose write AWS accepts, and which then ends as `ending` says. */
function sdkProvider(command: string, answersWhenDone = false, marks = false) {
  return (ending: Ending) => ({
    ...(marks && { marksEveryWrite: true }),
    update: vi.fn(async (...args: unknown[]) => {
      if (marks) (args[5] as { markUnsettled: (name: string) => void }).markUnsettled('Name');
      live = { ...(args[3] as Record<string, unknown>) };
      if (answersWhenDone) noteUnansweredCall(command);
      if (ending === 'force-quit before the answer') return new Promise(() => undefined);
      if (ending === 'times out before the answer') await new Promise((r) => setTimeout(r, LATE_MS));
      if (ending === 'times out, answered while the state is saved') {
        await new Promise<void>((r) => (answerLate = r));
      }
      noteAcceptedCall({ clientName: 'ThingClient', commandName: command });
      if (ending === 'times out, succeeds while the state is saved') {
        return new Promise((r) => (answerLate = () => r({ physicalId: 'phys', wasReplaced: false })));
      }
      if (ending === 'fails') return Promise.reject(new Error('the wait failed'));
      if (ending === 'Ctrl-C') {
        interrupt();
        return Promise.reject(new InterruptedWaitError('the wait'));
      }
      return new Promise(() => undefined);
    }),
  });
}

interface SentCommand {
  constructor: { name: string };
  input: { PatchDocument?: string; RequestToken?: string };
}

type ProvisionedBy = NonNullable<ResourceState['provisionedBy']>;
interface Route {
  type: string;
  provisionedBy: ProvisionedBy;
  provider: (ending: Ending) => object;
}

// Keyed by the recorded route, so the type check fails on a new one without a row.
const ROWS: { [P in ProvisionedBy]: Record<string, Route & { provisionedBy: P }> } = {
  sdk: {
    'an SDK provider': {
      type: SDK_TYPE,
      provisionedBy: 'sdk',
      provider: sdkProvider('UpdateThingCommand'),
    },
    'an SDK provider that marks every write itself': {
      type: SDK_TYPE,
      provisionedBy: 'sdk',
      provider: sdkProvider('UpdateThingCommand', false, true),
    },
    'a custom resource': {
      type: 'Custom::Thing',
      provisionedBy: 'sdk',
      provider: sdkProvider('InvokeCommand', true),
    },
  },
  'cc-api': {
    'Cloud Control': {
      type: SDK_TYPE,
      provisionedBy: 'cc-api',
      provider: (ending) => {
        let polls = 0;
        const token = `update-${++requests}`;
        ccSend.mockImplementation((cmd: SentCommand) => {
          const name = cmd.constructor.name;
          if (name === 'UpdateResourceCommand') {
            live = { Name: 'sent' };
            if (ending === 'force-quit before the answer') return new Promise(() => undefined);
            const answer = { ProgressEvent: { RequestToken: token } };
            if (ending === 'times out, answered while the state is saved') {
              return new Promise((r) => (answerLate = () => r(answer)));
            }
            return ending === 'times out before the answer'
              ? new Promise((r) => setTimeout(() => r(answer), LATE_MS))
              : Promise.resolve(answer);
          }
          if (name !== 'GetResourceRequestStatusCommand') return Promise.resolve({});
          if (cmd.input.RequestToken !== token) return new Promise(() => undefined);
          if (ending === 'fails') {
            return Promise.resolve({
              ProgressEvent: {
                OperationStatus: 'FAILED',
                ErrorCode: 'NotStabilized',
                StatusMessage: 'x',
              },
            });
          }
          if (ending === 'times out, succeeds while the state is saved') {
            return new Promise(
              (r) =>
                (answerLate = () =>
                  r({ ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'phys' } }))
            );
          }
          // Cloud Control's own wait for an update runs on after one Ctrl-C.
          if (ending === 'Ctrl-C') {
            if (polls++ === 0) {
              interrupt();
              return Promise.resolve({ ProgressEvent: { OperationStatus: 'IN_PROGRESS' } });
            }
            return Promise.resolve({
              ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'phys' },
            });
          }
          return Promise.resolve({ ProgressEvent: { OperationStatus: 'IN_PROGRESS' } });
        });
        return new CloudControlProvider();
      },
    },
  },
};
const ROUTES: Record<string, Route> = Object.assign({}, ...Object.values(ROWS));

/** An SDK provider of the next process: it sends what differs, or is unsettled. */
const settledSdkProvider = {
  update: (...args: unknown[]) => {
    const [desired, previous] = [args[3], args[4]] as Record<string, unknown>[];
    const { unsettledProperties } = (args[5] ?? {}) as { unsettledProperties?: ReadonlySet<string> };
    for (const key of new Set([...Object.keys(desired!), ...Object.keys(previous!)])) {
      if (desired![key] !== previous![key] || unsettledProperties?.has(key)) live[key] = desired![key];
    }
    return Promise.resolve({ physicalId: 'phys', wasReplaced: false });
  },
};

function settledCloudControl(): CloudControlProvider {
  ccSend.mockImplementation((cmd: SentCommand) => {
    switch (cmd.constructor.name) {
      case 'UpdateResourceCommand':
        for (const { path, value } of JSON.parse(cmd.input.PatchDocument!)) {
          live[path.slice(1)] = value;
        }
        return Promise.resolve({ ProgressEvent: { RequestToken: 'undo' } });
      case 'GetResourceRequestStatusCommand':
        // The interrupted deploy still polls its own.
        if (cmd.input.RequestToken !== 'undo') return new Promise(() => undefined);
        return Promise.resolve({
          ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'phys' },
        });
      case 'GetResourceCommand':
        return Promise.resolve({
          ResourceDescription: { Identifier: 'phys', Properties: JSON.stringify(live) },
        });
      default:
        return Promise.resolve({});
    }
  });
  // The revert watches for a late apply for a minute: skip that wait, and move the clock with it.
  const provider = new CloudControlProvider();
  const realNow = Date.now.bind(Date);
  let slept = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + slept);
  vi.spyOn(provider as unknown as { sleep: (ms: number) => Promise<void> }, 'sleep').mockImplementation(
    (ms) => {
      slept += ms;
      return Promise.resolve();
    }
  );
  return provider;
}

/** In the command's order: the failed operations of each segment, then the completed. */
async function revertFailed(
  route: Route,
  state: StackState,
  segments: RollbackJournalSegment[]
): Promise<{ failures: number; warnings: number; remaining: number }> {
  const provider = route.provisionedBy === 'cc-api' ? settledCloudControl() : settledSdkProvider;
  const ctx = {
    region: 'us-east-1',
    logger: getLogger(),
    captureObservedState: false,
    providerRegistry: {
      getProviderFor: (asked: { provisionedBy?: ProvisionedBy }) => {
        expect(asked.provisionedBy).toBe(route.provisionedBy);
        return { provider, provisionedBy: route.provisionedBy };
      },
    },
  } as never;
  const sum = { failures: 0, warnings: 0, remaining: 0 };
  for (const { failedOperations = [], operations } of [...segments].reverse()) {
    const failed = await replayFailedOperations(failedOperations, state.resources, 'S', ctx);
    const completed = await replayRollback(operations, state.resources, 'S', ctx);
    sum.failures += failed.failures + completed.failures;
    sum.warnings += failed.warnings + completed.warnings;
    sum.remaining += failed.remainingFailedOps.length;
  }
  return sum;
}

/** Why the next deploy has no evidence to act on, or no cell is needed. */
const NOT_A_CELL = {
  killed: 'no cdkd code runs; the docs name it ("A deploy that was killed")',
  'an SDK write cut off before its answer': 'nothing says it was sent; the docs say it is not noted',
  'a Cloud Control request force-quit before its answer':
    'the exit has no time to wait for it; the docs say it is not noted',
  'a nested stack': "the child's own run journals its resources, each on one of ROWS",
};

async function endUpdate(
  route: (typeof ROUTES)[string],
  ending: Ending,
  noRollback = true,
  alsoSent: Record<string, unknown> = {}
): Promise<{
  state: StackState;
  segments: RollbackJournalSegment[];
  update: { mock: { calls: unknown[][] } };
}> {
  const record: ResourceState = {
    physicalId: 'phys',
    resourceType: route.type,
    properties: { Name: 'recorded' },
    attributes: {},
    dependencies: [],
    provisionedBy: route.provisionedBy,
  };
  let state: StackState = {
    version: 8,
    stackName: 'S',
    region: 'us-east-1',
    resources: { [ID]: record },
    outputs: {},
    lastModified: 1,
  };
  const segments: RollbackJournalSegment[] = [];
  let ended = false;
  ownListeners = new Set(process.listeners('SIGINT'));
  interrupted = false;
  const provider = route.provider(ending) as { update: (...args: unknown[]) => Promise<unknown> };
  const update = vi.spyOn(provider, 'update');
  const change = {
    logicalId: ID,
    changeType: 'UPDATE',
    resourceType: route.type,
    currentProperties: record.properties,
    desiredProperties: { Name: 'sent', ...alsoSent },
    propertyChanges: [
      { path: 'Name', oldValue: 'recorded', newValue: 'sent', requiresReplacement: false },
    ],
  };
  const engine = new DeployEngine(
    {
      getState: () => Promise.resolve({ state: structuredClone(state), etag: 'e0' }),
      saveState: async (_s: string, _r: string, next: StackState) => {
        state = structuredClone(next);
        // A force-quit deploy goes on here, and may save during a later case.
        if (!ended) answerLate?.();
        await new Promise((r) => setTimeout(r, 20));
        return 'e1';
      },
      listStacks: () => Promise.resolve([]),
      appendRollbackJournalSegment: (_s: string, _r: string, segment: RollbackJournalSegment) => {
        segments.push(structuredClone(segment));
        return Promise.resolve();
      },
      rewriteRollbackJournalFailedOperations: () => Promise.resolve(false),
      deleteRollbackJournal: () => Promise.resolve(),
      loadRollbackJournal: () => Promise.resolve(null),
      purgeRollbackJournalVersions: () => Promise.resolve(),
      rollbackJournalReadAbsent: () => false,
      warmConnections: () => Promise.resolve(),
      popRollbackJournalSegment: () => Promise.resolve(0),
    } as never,
    {
      acquireLockWithRetry: () => Promise.resolve(true),
      listRetiringExports: () => Promise.resolve(undefined),
      releaseLock: () => Promise.resolve(),
    } as never,
    {
      buildGraph: () => ({}),
      getExecutionLevels: () => [[ID]],
      getDirectDependencies: () => [],
    } as never,
    {
      calculateDiff: () => Promise.resolve(new Map([[ID, change]])),
      hasChanges: () => true,
      filterByType: (all: Map<string, { changeType: string }>, type: string) =>
        [...all.values()].filter((c) => c.changeType === type),
    } as never,
    {
      getProvider: () => provider,
      getProviderFor: () => ({ provider, provisionedBy: route.provisionedBy }),
      getRegisteredTypes: () => [],
      getCloudControlProvider: () => provider,
      validateResourceTypes: () => undefined,
      validateResourceProperties: () => undefined,
    } as never,
    {
      concurrency: 1,
      noRollback,
      ...(ending.startsWith('times out') && { resourceTimeoutMs: 60, resourceWarnAfterMs: 30 }),
    } as never,
    'us-east-1'
  );
  const deploying = engine
    .deploy('S', {
      Resources: { [ID]: { Type: route.type, Properties: { Name: 'sent', ...alsoSent } } },
    })
    .catch(() => undefined);
  await vi.waitFor(() => expect(update).toHaveBeenCalled());
  if (ending.startsWith('force-quit')) {
    await new Promise((r) => setTimeout(r, 50));
    await startForceQuitFlushes().done;
  } else {
    await deploying;
  }
  ended = true;
  expect(interrupted).toBe(ending === 'Ctrl-C');
  for (const listener of deployListeners()) process.removeListener('SIGINT', listener);
  return { state, segments, update };
}

describe('an update AWS accepted leaves something the next deploy acts on (#9944)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    answerLate = undefined;
    live = { Name: 'recorded' };
    void startForceQuitFlushes().done;
  });
  afterEach(() => void vi.restoreAllMocks());

  const allCells = Object.keys(ROUTES).flatMap((route) =>
    ENDINGS.map((ending) => [route, ending] as const)
  );
  // The others are in NOT_A_CELL.
  const cells = allCells.filter(
    ([route, ending]) =>
      route === 'a custom resource' ||
      !/answer/.test(ending) ||
      (route === 'Cloud Control' && ending.startsWith('times out'))
  );

  it('has a row for each recorded route, each under its own name', () => {
    const names = Object.values(ROWS).map((rows) => Object.keys(rows));
    expect(names.every((of) => of.length > 0)).toBe(true);
    expect(Object.keys(ROUTES)).toHaveLength(names.flat().length);
  });

  it.each(cells)(
    '%s, %s',
    async (route, ending) => {
      const { state, segments } = await endUpdate(ROUTES[route]!, ending);
      const record = state.resources[ID]!;
      const kept = [
        ...(record.properties?.['Name'] === 'sent' ? ['recorded as deployed'] : []),
        ...(record.unsettledProperties?.includes('Name') ? ['unsettled'] : []),
        ...(updatesToResend(state, segments).get(ID)?.keys.has('Name') ? ['sent again'] : []),
      ];
      expect(kept).not.toEqual([]);
      // Its marks are saved after a timeout, and say what was sent.
      if (ending.startsWith('times out') && !route.includes('marks every write')) {
        const ops = segments.flatMap((segment) => segment.failedOperations ?? []);
        expect(ops.map((op) => op.acceptedWrite)).toEqual([true]);
      }
    },
    // One cell outlasts the wait for an answer after a timeout.
    15_000
  );

  // Cloud Control's wait runs on after one Ctrl-C, and here no work is left to cut off.
  const finishes = ([route, ending]: readonly [string, Ending]): boolean =>
    route === 'Cloud Control' && ending === 'Ctrl-C';

  it.each(allCells.filter(finishes))('%s, %s, leaves nothing to undo', async (name, ending) => {
    const { state, segments } = await endUpdate(ROUTES[name]!, ending);
    expect(segments).toEqual([]);
    expect(state.resources[ID]!.properties).toEqual({ Name: 'sent' });
    expect(state.resources[ID]!.unsettledProperties).toBeUndefined();
  });

  it.each(allCells.filter((cell) => !finishes(cell)))(
    '%s, %s, is undone by a rollback --revert-failed',
    async (name, ending) => {
      const route = ROUTES[name]!;
      const { state, segments } = await endUpdate(route, ending);
      expect(live).toEqual({ Name: 'sent' });
      const reverted = await revertFailed(route, state, segments);
      expect(live).toEqual({ Name: 'recorded' });
      expect(reverted).toEqual({ failures: 0, warnings: 0, remaining: 0 });
      expect(state.resources[ID]!.properties).toEqual({ Name: 'recorded' });
      expect(state.resources[ID]!.unsettledProperties).toBeUndefined();
    },
    15_000
  );

  it('is reverted by the automatic rollback when it ended before that began', async () => {
    const first = ROUTES['an SDK provider']!.provider(
      'times out, succeeds while the state is saved'
    ) as { update: (...args: unknown[]) => Promise<unknown> };
    const { state, update } = await endUpdate(
      {
        type: SDK_TYPE,
        provisionedBy: 'sdk',
        provider: () => {
          let call = 0;
          return {
            update: (...args: unknown[]) =>
              call++ === 0
                ? first.update(...args)
                : Promise.resolve({ physicalId: 'phys', wasReplaced: false }),
          };
        },
      },
      'times out, succeeds while the state is saved',
      false
    );
    expect(update.mock.calls.map((args) => args[3])).toEqual([
      { Name: 'sent' },
      { Name: 'recorded' },
    ]);
    expect(state.resources[ID]!.properties).toEqual({ Name: 'recorded' });
  });

  it('reverts only what a provider marked when its update timed out midway', async () => {
    const { update } = await endUpdate(
      {
        type: SDK_TYPE,
        provisionedBy: 'sdk',
        provider: () => {
          let call = 0;
          return {
            marksEveryWrite: true,
            update: async (...args: unknown[]) => {
              if (call++ > 0) return { physicalId: 'phys', wasReplaced: false };
              (args[5] as { markUnsettled: (name: string) => void }).markUnsettled('Name');
              noteAcceptedCall({ clientName: 'ThingClient', commandName: 'UpdateThingCommand' });
              await new Promise((r) => setTimeout(r, LATE_MS));
              throw new Error('stopped before it sent Limit');
            },
          };
        },
      },
      'times out',
      false,
      { Limit: 5 }
    );
    expect(update.mock.calls).toHaveLength(2);
    // As the previous side, an unsent Limit would read as one to remove.
    expect(update.mock.calls[1]![4]).not.toHaveProperty('Limit');
  });

  it('names a reason for what is not in the table', () => {
    expect(Object.values(NOT_A_CELL).every((reason) => reason !== '')).toBe(true);
  });
});
