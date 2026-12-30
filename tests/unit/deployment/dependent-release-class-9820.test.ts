/**
 * go-to-k/cdkd#9820, recurrence of #7874: AWS counts a listener for minutes after its delete
 * returns, and refuses to delete the trust store or certificate it named meanwhile. Every delete
 * loop, held type, way of letting go and release time, against one rule: the delete waits as long
 * as the dependent this run removed can take, and only for that. The twin of
 * `specs/tla/dependent-release/CdkdDependentRelease.tla`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const logged = vi.hoisted(() => ({ info: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const logger = {
    setLevel: () => {},
    debug: () => {},
    info: (message: string) => void logged.info.push(message),
    warn: () => {},
    error: () => {},
    child: () => logger,
  };
  return { getLogger: () => logger };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: class {},
  setAwsClients: () => {},
  getAwsClients: () => ({}),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: async () => ({}),
  registerAllProviders: () => {},
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({ ProviderRegistry: class {} }));
vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: () => {},
    stop: () => {},
    addTask: () => {},
    removeTask: () => {},
    updateTaskLabel: () => {},
    printAbove: (write: () => void) => write(),
  }),
}));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import {
  DEPENDENT_RELEASE_BUDGET_MS,
  resetLetGoForTests,
} from '../../../src/deployment/dependent-release-wait.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS } from '../../../src/deployment/retryable-errors.js';
import { SLOW_RELEASE_ERROR_MESSAGE_PATTERNS } from '../../../src/deployment/retryable-errors/dependent-release.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { deleteWithRollbackRetry } from '../../../src/deployment/rollback-executor/replay-retry.js';
import {
  leavingSharedIds,
  updateLeavingSharedIds,
} from '../../../src/deployment/same-id-holder.js';
import { withStackRecords } from '../../../src/deployment/stack-records-scope.js';
import { retryWhileInUse } from '../../../src/deployment/superseded-resources.js';
import {
  interruptWatchTestSeam,
  isInterruptedWaitError,
  resetInterruptWatchLatch,
} from '../../../src/provisioning/interrupt-watch.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const LISTENER = 'AWS::ElasticLoadBalancingV2::Listener';
const LISTENER_ARN =
  'arn:aws:elasticloadbalancing:us-east-2:123456789012:listener/net/n/1111111111111111/2222222222222222';
const TS_ARN = 'arn:aws:elasticloadbalancing:us-east-2:123456789012:truststore/ts/0d3f620a58d5ed6f';
const ACM_ARN = 'arn:aws:acm:us-east-2:123456789012:certificate/c4d62113-b2a1-413e-9f69-1100935f4004';
const IAM_ARN = 'arn:aws:iam::123456789012:server-certificate/app/web-cert';

interface Held {
  type: string;
  physicalId: string;
  refusal: string;
  listener: Record<string, unknown>;
  /** The listener after an update that names something else. */
  changed: Record<string, unknown>;
}
const OTHER_CERTIFICATE = {
  Protocol: 'TLS',
  Certificates: [{ CertificateArn: 'arn:aws:iam::123456789012:server-certificate/other' }],
};
const TRUST_STORE: Held = {
  type: 'AWS::ElasticLoadBalancingV2::TrustStore',
  physicalId: TS_ARN,
  refusal: `DELETE failed for Held: Trust store with ARN '${TS_ARN}' is currently associated (Service: ElasticLoadBalancingV2, Status Code: 400, Request ID: 1)`,
  listener: { Protocol: 'TLS', MutualAuthentication: { Mode: 'verify', TrustStoreArn: TS_ARN } },
  changed: { Protocol: 'TLS', MutualAuthentication: { Mode: 'off' } },
};
const ACM_CERTIFICATE: Held = {
  type: 'AWS::CertificateManager::Certificate',
  physicalId: ACM_ARN,
  refusal: `Certificate ${ACM_ARN} in account 123456789012 is in use.`,
  listener: { Protocol: 'TLS', Certificates: [{ CertificateArn: ACM_ARN }] },
  changed: OTHER_CERTIFICATE,
};
const IAM_CERTIFICATE: Held = {
  type: 'AWS::IAM::ServerCertificate',
  physicalId: 'web-cert',
  refusal:
    'DELETE failed for Held: Certificate: ASCAEXAMPLE is currently in use by arn:aws:elasticloadbalancing:us-east-2:123456789012:loadbalancer/net/n/1. Please remove it first',
  listener: { Protocol: 'TLS', Certificates: [{ CertificateArn: IAM_ARN }] },
  changed: OTHER_CERTIFICATE,
};
const HELD: Array<[string, Held]> = [
  ['trust store', TRUST_STORE],
  ['ACM certificate', ACM_CERTIFICATE],
  ['IAM server certificate', IAM_CERTIFICATE],
];

/** Which wordings may wait for minutes, and why. */
const VERDICTS: Array<[string, 'long' | 'short', string]> = [
  [TRUST_STORE.refusal, 'long', 'measured: ALB 14-25 s, NLB 220-296 s'],
  [ACM_CERTIFICATE.refusal, 'long', 'held by the same listeners; measured on an ALB: 5-8 s'],
  [IAM_CERTIFICATE.refusal, 'long', 'measured: ALB 13-14 s, NLB 268-291 s'],
  ['Cannot delete system with associated services: x', 'short', 'measured: seconds'],
  [
    'TargetGroup has targets registered with it.',
    'short',
    'the Cloud Control route waits for the drain before it sends the delete',
  ],
];

type LetGo =
  | 'deleted'
  | 'updated'
  | 'deleted, and a kept parameter names it'
  | 'deleted, and a kept listener has a tag naming it'
  | 'not at all'
  | 'still recorded elsewhere'
  | 'only a parameter naming it'
  | 'left in place by the update'
  | 'replaced and retained';
const WAITS = [
  'deleted',
  'updated',
  'deleted, and a kept parameter names it',
  'deleted, and a kept listener has a tag naming it',
] as const;
const STANDS = [
  'not at all',
  'still recorded elsewhere',
  'only a parameter naming it',
  'left in place by the update',
  'replaced and retained',
] as const;
const PARAMETER = 'AWS::SSM::Parameter';
type Loop = 'deploy' | 'rollback' | 'replaced copy';
const LOOPS: Loop[] = ['deploy', 'rollback', 'replaced copy'];

const record = (resourceType: string, physicalId: string, properties = {}): ResourceState =>
  ({ physicalId, resourceType, properties, attributes: {}, dependencies: [] }) as ResourceState;

let releasedAt = Infinity;
let sends = 0;

function providerFor(held: Held, oldRetained = false): ResourceProvider {
  return {
    update: async (_id: string, physicalId: string) => ({
      physicalId,
      wasReplaced: oldRetained,
      ...(oldRetained && { oldRetained }),
    }),
    delete: async (_id: string, physicalId: string) => {
      if (physicalId !== held.physicalId) return undefined;
      sends++;
      if (Date.now() < releasedAt) {
        throw new ProvisioningError(held.refusal, held.type, 'Held', physicalId, new Error('AWS'));
      }
      return undefined;
    },
  } as unknown as ResourceProvider;
}

function engine(): DeployEngine {
  return new DeployEngine(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { getRegisteredTypes: () => [] } as never,
    { dryRun: false },
    'us-east-2',
    {} as never
  );
}

async function runLoop(
  loop: Loop,
  held: Held,
  letGo: LetGo,
  stop: () => boolean = () => false,
  judge?: Parameters<typeof retryWhileInUse>[2]
): Promise<unknown> {
  const provider = providerFor(held, letGo === 'replaced and retained');
  const records: Record<string, ResourceState> = {};
  if (letGo === 'still recorded elsewhere') {
    records['Other'] = record(LISTENER, `${LISTENER_ARN}-other`, held.listener);
  }
  if (letGo === 'deleted, and a kept parameter names it') {
    records['Kept'] = record(PARAMETER, 'kept', held.listener);
  }
  if (letGo === 'deleted, and a kept listener has a tag naming it') {
    const tags = [{ Key: 'was', Value: held.type.includes('IAM') ? IAM_ARN : held.physicalId }];
    records['Kept'] = record(LISTENER, `${LISTENER_ARN}-kept`, { Tags: tags });
  }
  const view = { live: () => Object.entries(records), survivors: () => Object.entries(records) };
  return withStackRecords(view, async () => {
    const listener = record(LISTENER, LISTENER_ARN, held.listener);
    const desired = {
      updated: held.changed,
      'left in place by the update': { Protocol: 'TLS' },
      'replaced and retained': held.changed,
    }[letGo as string];
    if (desired !== undefined) {
      const updates = updateLeavingSharedIds(provider);
      await updates.update('Listener', LISTENER_ARN, LISTENER, desired, held.listener);
    } else if (letGo === 'only a parameter naming it') {
      const deletes = leavingSharedIds(provider, record(PARAMETER, 'p', held.listener));
      await deletes.delete('Parameter', 'p', PARAMETER, held.listener);
    } else if (letGo !== 'not at all') {
      const deletes = leavingSharedIds(provider, listener);
      await deletes.delete('Listener', LISTENER_ARN, LISTENER, held.listener);
    }
    const copy = record(held.type, held.physicalId);
    const send = (): Promise<unknown> => {
      const deletes = leavingSharedIds(provider, copy);
      return deletes.delete('Held', held.physicalId, held.type, {});
    };
    if (loop === 'replaced copy') return retryWhileInUse(send, stop, judge);
    if (loop === 'rollback') {
      return deleteWithRollbackRetry(provider, send, 'Held', {
        logger: { debug() {}, info() {}, warn() {}, error() {} } as never,
        isInterrupted: undefined,
        mask: (text: string) => text,
      });
    }
    const deploying = engine();
    const poll = setInterval(() => {
      if (stop()) deploying.interrupted = true;
    }, 100);
    try {
      return await deploying.withRetry(send, 'Held', 3, 5_000, provider);
    } finally {
      clearInterval(poll);
    }
  });
}

/** Runs to the end on the fake clock; the seconds it took and what it threw. */
async function timed(run: () => Promise<unknown>): Promise<{ seconds: number; error?: unknown }> {
  const start = Date.now();
  let done: { seconds: number; error?: unknown } | undefined;
  void run().then(
    () => (done = { seconds: (Date.now() - start) / 1000 }),
    (error: unknown) => (done = { seconds: (Date.now() - start) / 1000, error })
  );
  for (let i = 0; i < 4_000 && done === undefined; i++) await vi.advanceTimersByTimeAsync(500);
  if (done === undefined) throw new Error('the delete never ended');
  return done;
}

const releaseAfter = (seconds: number): void => {
  releasedAt = Date.now() + seconds * 1000;
};

beforeEach(() => {
  vi.useFakeTimers();
  resetLetGoForTests();
  logged.info.length = 0;
  sends = 0;
  releasedAt = Infinity;
});
afterEach(() => vi.useRealTimers());

it('every wording has one verdict on waiting for minutes', () => {
  for (const pattern of DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS) {
    const rows = VERDICTS.filter(([text]) => pattern.test(text));
    expect(rows, String(pattern)).toHaveLength(1);
    expect(SLOW_RELEASE_ERROR_MESSAGE_PATTERNS.includes(pattern), String(pattern)).toBe(
      rows[0]![1] === 'long'
    );
  }
  expect(VERDICTS).toHaveLength(DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS.length);
});

describe.each(LOOPS)('the %s delete loop', (loop) => {
  describe.each(HELD)('%s', (_name, held) => {
    it.each(WAITS)(
      'waits out a listener the run let go (%s), whenever AWS lets go within the budget',
      async (letGo) => {
        for (const seconds of [1, 14, 25, 48, 120, 296, 570]) {
          resetLetGoForTests();
          releaseAfter(seconds);
          const { seconds: took, error } = await timed(() => runLoop(loop, held, letGo));
          expect(error, `${seconds}s`).toBeUndefined();
          expect(took).toBeLessThan(seconds + 21);
          expect(took).toBeGreaterThanOrEqual(seconds);
        }
      }
    );

    it.each(STANDS)(
      'reports a standing hold after the short budget when the run let go %s',
      async (letGo) => {
        const { seconds, error } = await timed(() => runLoop(loop, held, letGo));
        expect((error as Error).message).toBe(held.refusal);
        expect(seconds).toBeLessThan(75);
        expect(logged.info.join('\n')).not.toContain('keeps trying');
      }
    );

    it('gives up once the budget is spent, and has said what it waits for', async () => {
      const { seconds, error } = await timed(() => runLoop(loop, held, 'deleted'));
      expect((error as Error).message).toBe(held.refusal);
      expect(seconds).toBeGreaterThan(DEPENDENT_RELEASE_BUDGET_MS / 1000 - 30);
      expect(seconds).toBeLessThan(DEPENDENT_RELEASE_BUDGET_MS / 1000 + 75);
      expect(logged.info.filter((line) => line.includes('Held'))).toHaveLength(1);
      expect(logged.info.join('\n')).not.toContain(held.physicalId);
    });
  });

  // A rollback has no stop signal of its own, only Ctrl-C.
  it.skipIf(loop === 'rollback')('stops soon after its stop signal', async () => {
    let stopped = false;
    setTimeout(() => (stopped = true), 100_000);
    const { seconds, error } = await timed(() =>
      runLoop(loop, TRUST_STORE, 'deleted', () => stopped)
    );
    expect(error).toBeDefined();
    expect(seconds).toBeLessThan(103);
    const sent = sends;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sends).toBe(sent);
  });

  it('stops soon after Ctrl-C, which does not read as a refusal', async () => {
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    interruptWatchTestSeam.forceQuit = () => {};
    const other = (): void => {};
    process.on('SIGINT', other);
    try {
      setTimeout(() => process.emit('SIGINT'), 100_000);
      const { seconds, error } = await timed(() => runLoop(loop, TRUST_STORE, 'deleted'));
      expect(isInterruptedWaitError(error)).toBe(true);
      expect(seconds).toBeLessThan(103);
    } finally {
      process.removeListener('SIGINT', other);
      delete interruptWatchTestSeam.commandOwnsInterrupts;
      delete interruptWatchTestSeam.forceQuit;
      resetInterruptWatchLatch();
    }
  });

  it('sends nothing once its --resource-timeout has passed', async () => {
    const { error } = await timed(() =>
      withResourceDeadline(() => runLoop(loop, TRUST_STORE, 'deleted'), {
        warnAfterMs: 60_000,
        timeoutMs: 120_000,
        onTimeout: () => new Error('deadline fired'),
      })
    );
    expect([TRUST_STORE.refusal, 'deadline fired']).toContain((error as Error).message);
    const sent = sends;
    expect(sent).toBeGreaterThan(5);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sends).toBe(sent);
  });
});

it.each(HELD.slice(1))('%s: a listener that leaves TLS lets go of it', async (_name, held) => {
  for (const [desired, waits] of [
    [{ Protocol: 'TCP' }, true],
    [{ Protocol: 'TLS' }, false],
    [{ Protocol: 'TLS', Certificates: [] }, false],
    [{}, false],
  ] as const) {
    resetLetGoForTests();
    releaseAfter(296);
    const provider = providerFor(held);
    const { error } = await timed(async () => {
      const updates = updateLeavingSharedIds(provider);
      await updates.update('Listener', LISTENER_ARN, LISTENER, desired, held.listener);
      const deletes = leavingSharedIds(provider, record(held.type, held.physicalId));
      await deletes.delete('Held', held.physicalId, held.type, {});
    });
    expect(error === undefined, JSON.stringify(desired)).toBe(waits);
  }
});

it('a name taken again during the wait is never deleted', async () => {
  releaseAfter(100);
  const takenAt = Date.now() + 60_000;
  const { error } = await timed(() =>
    runLoop('replaced copy', IAM_CERTIFICATE, 'deleted', undefined, async () =>
      Date.now() < takenAt ? 'ours' : { notOurs: 'creation time' }
    )
  );
  expect((error as Error).message).toBe(IAM_CERTIFICATE.refusal);
  const sent = sends;
  await vi.advanceTimersByTimeAsync(600_000);
  expect(sends).toBe(sent);
});

describe('`replayRollback`', () => {
  const replay = async (
    held: Held,
    listenerOp: 'CREATE' | 'UPDATE'
  ): Promise<Record<string, ResourceState>> => {
    const provider = providerFor(held);
    const logger = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {}, child: () => logger };
    const old = record(LISTENER, LISTENER_ARN, held.changed);
    const state: Record<string, ResourceState> = {
      Held: record(held.type, held.physicalId),
      Listener: { ...record(LISTENER, LISTENER_ARN, held.listener), dependencies: ['Held'] },
    };
    const completed = [
      {
        logicalId: 'Held',
        changeType: 'CREATE',
        resourceType: held.type,
        provisionedBy: 'sdk',
        physicalId: held.physicalId,
        properties: {},
      },
      {
        logicalId: 'Listener',
        changeType: listenerOp,
        resourceType: LISTENER,
        provisionedBy: 'sdk',
        physicalId: LISTENER_ARN,
        properties: held.listener,
        ...(listenerOp === 'UPDATE' && { previousState: old, oldResourceRetained: false }),
      },
    ] as unknown as CompletedOperation[];
    const { failures } = await replayRollback(completed, state, 'S', {
      region: 'us-east-2',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
        getProvider: () => provider,
      },
    } as unknown as RollbackExecutorContext);
    if (failures > 0) throw new Error('rollback failed');
    return state;
  };

  describe.each(HELD)('%s', (_name, held) => {
    it.each(['CREATE', 'UPDATE'] as const)(
      'goes once the listener whose %s it reverts lets go',
      async (listenerOp) => {
        vi.useRealTimers();
        releasedAt = 0;
        await replay(held, listenerOp);
        vi.useFakeTimers();
        resetLetGoForTests();
        sends = 0;
        releaseAfter(296);
        let left: Record<string, ResourceState> = {};
        const { error } = await timed(async () => {
          left = await replay(held, listenerOp);
        });
        expect(error).toBeUndefined();
        expect(sends).toBeGreaterThan(5);
        expect(Object.keys(left)).toEqual(listenerOp === 'CREATE' ? [] : ['Listener']);
      }
    );
  });
});

describe('`cdkd destroy`', () => {
  let stateDeleted = 0;
  const destroy = async (held: Held): Promise<void> => {
    const state = {
      version: 15,
      stackName: 'TestStack',
      region: 'us-east-2',
      resources: {
        Held: record(held.type, held.physicalId),
        Listener: { ...record(LISTENER, LISTENER_ARN, held.listener), dependencies: ['Held'] },
      },
      outputs: {},
      lastModified: 1,
    };
    const result = await runDestroyForStack('TestStack', state as never, {
      stateBackend: {
        saveState: async () => '"etag"',
        loadCreateTokenLedger: async () => null,
        deleteState: async () => void stateDeleted++,
        getState: async () => ({ state, etag: 'e' }),
        listStacks: async () => [],
      },
      lockManager: { acquireLock: async () => true, releaseLock: async () => undefined },
      providerRegistry: { getProviderFor: () => ({ provider: providerFor(held) }) },
      baseAwsClients: {},
      baseRegion: 'us-east-2',
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
      skipConfirmation: true,
    } as never);
    if (result.errorCount > 0) throw new Error('destroy failed');
  };

  it.each(HELD)('%s: completes in one pass', async (_name, held) => {
    // Loads the lazy modules, which the fake clock would outrun.
    vi.useRealTimers();
    releasedAt = 0;
    await destroy(held);
    vi.useFakeTimers();
    for (const seconds of [25, 296]) {
      resetLetGoForTests();
      releaseAfter(seconds);
      sends = stateDeleted = 0;
      const { seconds: took, error } = await timed(() => destroy(held));
      expect(error, `${seconds}s`).toBeUndefined();
      expect(sends).toBeGreaterThan(1);
      expect(stateDeleted).toBe(1);
      expect(took).toBeLessThan(seconds + 25);
    }
  });
});
