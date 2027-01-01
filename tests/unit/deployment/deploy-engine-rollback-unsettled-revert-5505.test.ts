/**
 * go-to-k/cdkd#5505, through the real `DeployEngine`: the automatic rollback
 * also reverts what the failed UPDATE left unsettled, as CloudFormation rolls a
 * failed update back. It waits (bounded) for the keys to stop moving, reverts
 * through the `--revert-failed` arm with the RECORD as the previous side, and
 * clears a name only on the post-check's proof. A key still moving, or a
 * revert that fails, keeps the names and the journal entry. `--no-rollback`
 * is unchanged.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const log = vi.hoisted(() => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: (): unknown => fns,
  };
  return fns;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => log }));
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (region: string): Record<string, unknown> => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    credentialConfig: {},
    config: { region: () => Promise.resolve(region) },
    withRegion: (target: string) => clients(target),
  });
  return { getAwsClients: () => clients('us-east-1') };
});
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: () => Promise.reject(new Error('DescribeType unavailable in this test')),
    })),
  };
});
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { noteAcceptedCall } from '../../../src/utils/accepted-writes.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';
import { acceptedWriteNoter } from '../../../src/deployment/deploy-engine/update-in-place/unsettled-marks.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { waitForUnsettledSettled } from '../../../src/deployment/unsettled-convergence.js';
import {
  revertUnsettledFailedUpdates,
  rollbackExecutorContext,
} from '../../../src/deployment/deploy-engine/rollback.js';
import { RollbackInlinePolicyWriters } from '../../../src/deployment/inline-policy-claims.js';
import { replayRollback, type FailedOperation } from '../../../src/deployment/rollback-executor.js';
import { segmentCleanupOptions } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import {
  RESOURCE_NOT_FOUND,
  type CloudFormationTemplate,
  type UpdateContext,
} from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const ENC = 'DeliveryStreamEncryptionConfigurationInput';

interface Call {
  props: Record<string, unknown>;
  prev: Record<string, unknown>;
  context: UpdateContext | undefined;
}

interface Run {
  thrown: unknown;
  calls: Call[];
  saved: StackState | undefined;
  /** Every journal segment appended, in order. */
  segments: Array<Record<string, unknown>>;
  transitionCalls: number;
}

/** A non-retryable failure, so the engine's retry backoff does not run. */
const failure = (message: string): Error => markNonRetryable(new Error(message));

async function deploy(opts: {
  record?: Partial<ResourceState>;
  template: CloudFormationTemplate;
  /** The deploy's update (call 0) and the rollback's revert (call 1). */
  update: (call: number, context: UpdateContext | undefined) => Promise<void>;
  /** `unsettledInTransition`'s answer per poll; absent = no hook. */
  moving?: (poll: number) => string[];
  /** What AWS holds now, per read (`readUnsettled`). */
  live?: (call: number, asked: Record<string, unknown>) => Record<string, unknown>;
  /** `unsettledReadHides`: the paths a read leaves out unless asked. */
  hides?: string[];
  options?: Record<string, unknown>;
  /** Set the user's Ctrl-C (`userInterrupted`) when this answers true for a poll. */
  interruptAt?: (poll: number) => boolean;
  /** `readCurrentState`'s answer; absent = no read path. */
  read?: () => Promise<unknown>;
  /** The provider's `create` (a rollback re-create, go-to-k/cdkd#8642). */
  create?: (props: Record<string, unknown>) => Promise<unknown>;
  /** The journal an earlier deploy left. */
  journal?: Array<Record<string, unknown>>;
  /** Only a Cloud Control handler can remove the resource it updates. */
  route?: 'sdk' | 'cc-api';
  /** The resource's type; a Firehose stream by default. */
  type?: string;
}): Promise<Run> {
  const route = opts.route ?? 'sdk';
  const calls: Call[] = [];
  const segments: Array<Record<string, unknown>> = [];
  let polls = 0;
  let engineRef: DeployEngine | undefined;
  const provider: Record<string, unknown> = {
    create: vi.fn(async (_id: string, _type: string, props: Record<string, unknown>) =>
      opts.create?.(props)
    ),
    update: vi.fn(
      async (
        _id: string,
        pid: string,
        _type: string,
        props: Record<string, unknown>,
        prev: Record<string, unknown>,
        context?: UpdateContext
      ) => {
        const call = calls.length;
        calls.push({ props, prev, context });
        await opts.update(call, context);
        return { physicalId: pid, attributes: {} };
      }
    ),
    delete: vi.fn(),
    getAttribute: vi.fn(),
  };
  if (opts.moving !== undefined) {
    const moving = opts.moving;
    provider['unsettledInTransition'] = vi.fn(async () => {
      const poll = polls++;
      if (opts.interruptAt?.(poll) === true && engineRef !== undefined) {
        (engineRef as { userInterrupted: boolean }).userInterrupted = true;
      }
      return new Set(moving(poll));
    });
  }
  if (opts.read !== undefined) provider['readCurrentState'] = vi.fn(opts.read);
  if (opts.live !== undefined) {
    const live = opts.live;
    provider['readUnsettled'] = vi.fn(async (...args: unknown[]) =>
      live(calls.length, args[4] as Record<string, unknown>)
    );
  }
  if (opts.hides !== undefined) {
    provider['unsettledReadHides'] = (path: string) => opts.hides!.includes(path);
  }
  const state: StackState = {
    version: 15,
    stackName: 's',
    region: 'us-east-1',
    resources: {
      S: {
        physicalId: 'stream',
        resourceType: opts.type ?? TYPE,
        properties: { DeliveryStreamName: 'stream' },
        attributes: {},
        dependencies: [],
        ...(route === 'cc-api' && { provisionedBy: route }),
        ...opts.record,
      } as ResourceState,
    },
    outputs: {},
    lastModified: 0,
  } as StackState;
  const saves: StackState[] = [];
  const engine = new DeployEngine(
    {
      getState: vi.fn(async () => ({ state, etag: 'e0' })),
      saveState: vi.fn(async (_s: string, _r: string, saved: StackState) => {
        saves.push(JSON.parse(JSON.stringify(saved)) as StackState);
        return 'etag';
      }),
      getStateIfExists: vi.fn(async () => ({ state, etag: 'e0' })),
      loadRollbackJournal: vi.fn(async () =>
        opts.journal === undefined ? null : { version: 1, stackName: 's', segments: opts.journal }
      ),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn(async (_s: string, _r: string, segment: unknown) => {
        segments.push(JSON.parse(JSON.stringify(segment)) as Record<string, unknown>);
      }),
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: vi.fn(),
      // go-to-k/cdkd#8662: in place over the appended segments, as S3's does.
      rewriteRollbackJournalFailedOperations: vi.fn(
        async (
          _s: string,
          _r: string,
          rewrite: (op: FailedOperation, segment: never) => FailedOperation | null
        ) => {
          for (const segment of segments) {
            const ops = segment['failedOperations'] as FailedOperation[] | undefined;
            if (ops === undefined) continue;
            segment['failedOperations'] = ops
              .map((op) => rewrite(op, segment as never))
              .filter((op): op is FailedOperation => op !== null);
          }
        }
      ),
    } as never,
    { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([['S']]),
      getDirectDependencies: vi.fn(() => []),
    } as never,
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: route }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    {
      dryRun: false,
      forceStatefulRecreation: true,
      unsettledRevertWait: { timeoutMs: 2_000, pollMs: 5 },
      ...opts.options,
    },
    'us-east-1'
  );
  engineRef = engine;
  let thrown: unknown;
  await engine.deploy('s', opts.template).catch((e: unknown) => {
    thrown = e;
  });
  return { thrown, calls, saved: saves.at(-1), segments, transitionCalls: polls };
}

const templateOf = (properties: Record<string, unknown>): CloudFormationTemplate =>
  ({ Resources: { S: { Type: TYPE, Properties: properties } } }) as CloudFormationTemplate;

const encrypted = templateOf({ DeliveryStreamName: 'stream', [ENC]: { KeyType: 'AWS_OWNED_CMK' } });

/** The deploy's update marks the key and fails; the revert does `revert`. */
const failsThen =
  (revert: () => Promise<void> = async () => undefined) =>
  async (call: number, context: UpdateContext | undefined): Promise<void> => {
    if (call === 0) {
      context?.markUnsettled?.(ENC);
      throw failure('ENABLING_FAILED');
    }
    await revert();
  };

const warned = (needle: string): boolean =>
  log.warn.mock.calls.some((args) => String(args[0]).includes(needle));

const infoed = (needle: string): boolean =>
  log.info.mock.calls.some((args) => String(args[0]).includes(needle));

/** Whether the last journal write keeps a failed op for `--revert-failed`. */
const keptForRevertFailed = (run: Run): boolean =>
  run.segments.some(
    (segment) =>
      segment['reason'] === 'auto-rollback-clean' &&
      JSON.stringify(segment['failedOperations'] ?? []).includes('"S"')
  );

beforeEach(() => {
  log.warn.mockClear();
  log.info.mockClear();
});

describe('the automatic rollback reverts what a failed update left unsettled (go-to-k/cdkd#5505)', () => {
  it('waits for the key to settle, reverts it to the record, and clears the name on proof', async () => {
    const run = await deploy({
      template: encrypted,
      update: failsThen(),
      moving: (poll) => (poll < 2 ? [ENC] : []),
      // AWS holds the attempted encryption until the revert lands, then none.
      live: (call) => (call < 2 ? { [ENC]: { KeyType: 'AWS_OWNED_CMK' } } : {}),
    });
    expect(run.thrown).toBeDefined();
    // Premise: it polled while the key moved, then reverted once.
    expect(run.transitionCalls).toBeGreaterThanOrEqual(3);
    expect(run.calls).toHaveLength(2);
    const revert = run.calls[1]!;
    expect(revert.props).toEqual({ DeliveryStreamName: 'stream' });
    // The previous side took the key from AWS.
    expect(revert.prev[ENC]).toEqual({ KeyType: 'AWS_OWNED_CMK' });
    expect(revert.context?.unsettledProperties).toEqual(new Set([ENC]));
    expect(run.saved?.resources['S']).not.toHaveProperty('unsettledProperties');
    // Handled: the journal keeps no failed op for `--revert-failed`.
    expect(keptForRevertFailed(run)).toBe(false);
  });

  it('keeps the name when the post-check cannot prove AWS settled', async () => {
    const run = await deploy({
      // The record declares a value, so the read is compared against it.
      record: {
        properties: { DeliveryStreamName: 'stream', [ENC]: { KeyType: 'CUSTOMER_MANAGED_CMK' } },
      },
      template: encrypted,
      update: failsThen(),
      moving: () => [],
      // AWS still reports the attempted encryption after the revert.
      live: () => ({ [ENC]: { KeyType: 'AWS_OWNED_CMK' } }),
    });
    expect(run.calls).toHaveLength(2);
    expect(run.saved?.resources['S']?.unsettledProperties).toEqual([ENC]);
    expect(warned('AWS does not yet show the requested')).toBe(true);
  });

  it('keeps the name and warns when the key never settles within the bound', async () => {
    const run = await deploy({
      template: encrypted,
      update: failsThen(),
      moving: () => [ENC],
      options: { unsettledRevertWait: { timeoutMs: 40, pollMs: 5 } },
    });
    expect(run.thrown).toBeDefined();
    expect(run.calls).toHaveLength(1);
    expect(run.saved?.resources['S']?.unsettledProperties).toEqual([ENC]);
    expect(warned('the automatic rollback did not revert it')).toBe(true);
    expect(keptForRevertFailed(run)).toBe(true);
  });

  it('keeps the name, the journal entry, and warns when the revert fails', async () => {
    const run = await deploy({
      template: encrypted,
      update: failsThen(async () => {
        throw failure('revert refused');
      }),
      moving: () => [],
    });
    expect(run.calls).toHaveLength(2);
    expect(run.saved?.resources['S']?.unsettledProperties).toEqual([ENC]);
    expect(warned('could not revert what the failed update left unsettled')).toBe(true);
    // Not a rollback failure: the clean settle keeps it for `--revert-failed`.
    expect(keptForRevertFailed(run)).toBe(true);
  });

  // go-to-k/cdkd#8642 (was #6106's case here): the deploy's own update marked a
  // key (its call reached AWS) and the resource is gone after it, so that
  // update's own handler removed it: the rollback re-creates it from the
  // record instead of naming it deleted outside cdkd.
  it('re-creates a resource its own failed update removed, never "deleted outside cdkd"', async () => {
    const created: Array<Record<string, unknown>> = [];
    const run = await deploy({
      route: 'cc-api',
      template: encrypted,
      update: failsThen(async () => {
        throw failure('ResourceNotFoundException');
      }),
      moving: () => [],
      // The unsettled read answers (so the revert runs); the existence read is gone.
      live: () => ({}),
      read: async () => RESOURCE_NOT_FOUND,
      create: async (props) => {
        created.push(props);
        return { physicalId: 'stream', attributes: {} };
      },
    });
    expect(run.calls).toHaveLength(2);
    expect(created).toEqual([{ DeliveryStreamName: 'stream' }]);
    expect(infoed('the failed update removed it before it failed')).toBe(true);
    expect(warned('deleted outside cdkd')).toBe(false);
    expect(warned('--revert-failed')).toBe(false);
    expect(keptForRevertFailed(run)).toBe(false);
    expect(run.saved?.resources['S']?.physicalId).toBe('stream');
    expect(run.saved?.resources['S']).not.toHaveProperty('unsettledProperties');
  });

  // Review of #8642: an EARLIER deploy's unsettled name is no evidence that
  // this update removed the resource; one deleted outside cdkd since stays so.
  it('a record carrying only an earlier deploy\'s unsettled name keeps "deleted outside cdkd"', async () => {
    const created: unknown[] = [];
    const run = await deploy({
      record: { unsettledProperties: [ENC] },
      template: encrypted,
      // This run's update finds nothing there and marks nothing (a handler NotFound).
      update: async (call) => {
        if (call === 0) throw failure('NotFound');
      },
      moving: () => [],
      live: () => ({}),
      read: async () => RESOURCE_NOT_FOUND,
      create: async (props) => {
        created.push(props);
        return { physicalId: 'stream', attributes: {} };
      },
    });
    expect(run.thrown).toBeDefined();
    expect(created).toEqual([]);
    expect(warned('AWS reports this resource no longer exists (deleted outside cdkd)')).toBe(true);
    expect(keptForRevertFailed(run)).toBe(false);
  });

  // Review of #8642: this run's update marked again the name an earlier deploy
  // left, and its handler removed the resource: still its own removal.
  it('re-creates a resource whose update re-marked only an earlier deploy\'s name', async () => {
    const created: unknown[] = [];
    const run = await deploy({
      route: 'cc-api',
      record: { unsettledProperties: [ENC] },
      template: encrypted,
      update: failsThen(async () => {
        throw failure('ResourceNotFoundException');
      }),
      moving: () => [],
      live: () => ({}),
      read: async () => RESOURCE_NOT_FOUND,
      create: async (props) => {
        created.push(props);
        return { physicalId: 'stream', attributes: {} };
      },
    });
    expect(created).toEqual([{ DeliveryStreamName: 'stream' }]);
    expect(warned('deleted outside cdkd')).toBe(false);
    expect(keptForRevertFailed(run)).toBe(false);
  });

  // Review of #8642 (settle site): this run re-marked only the earlier name and
  // its re-create failed. The settle reads this run's marks, so the op stays
  // for --revert-failed instead of being called "deleted outside cdkd".
  it('keeps a re-marked removal whose re-create failed, never "deleted outside cdkd"', async () => {
    const run = await deploy({
      route: 'cc-api',
      record: { unsettledProperties: [ENC] },
      template: encrypted,
      update: failsThen(async () => {
        throw failure('ResourceNotFoundException');
      }),
      moving: () => [],
      live: () => ({}),
      read: async () => RESOURCE_NOT_FOUND,
      create: async () => {
        throw failure('LimitExceeded');
      },
    });
    expect(warned('deleted outside cdkd')).toBe(false);
    expect(keptForRevertFailed(run)).toBe(true);
  });

  it('keeps the op for --revert-failed when the re-create of a removed resource fails', async () => {
    const run = await deploy({
      route: 'cc-api',
      template: encrypted,
      update: failsThen(async () => {
        throw failure('ResourceNotFoundException');
      }),
      moving: () => [],
      live: () => ({}),
      read: async () => RESOURCE_NOT_FOUND,
      create: async () => {
        throw failure('LimitExceeded');
      },
    });
    expect(warned('deleted outside cdkd')).toBe(false);
    expect(run.saved?.resources['S']?.unsettledProperties).toEqual([ENC]);
    // As any unsettled revert that fails: kept for `--revert-failed`, which
    // re-creates it (the record still names the unsettled key).
    expect(warned('could not revert what the failed update left unsettled')).toBe(true);
    expect(keptForRevertFailed(run)).toBe(true);
    // The settle line says what ran (`specs/tla/failed-update-revert`'s TruthfulClaim).
    expect(infoed('restored the pre-deploy state')).toBe(false);
    expect(infoed('did not revert the failed resource')).toBe(true);
  });

  it('reverts nothing for a failed update that marked nothing (still opt-in)', async () => {
    const run = await deploy({
      template: encrypted,
      update: async () => {
        throw failure('refused before sending');
      },
      moving: () => [],
    });
    expect(run.calls).toHaveLength(1);
    expect(run.transitionCalls).toBe(0);
  });

  it('--no-rollback keeps today\'s behaviour: no wait, no revert, the name kept', async () => {
    const run = await deploy({
      template: encrypted,
      update: failsThen(),
      moving: () => [],
      live: () => ({}),
      options: { noRollback: true },
    });
    expect(run.calls).toHaveLength(1);
    expect(run.transitionCalls).toBe(0);
    expect(run.saved?.resources['S']?.unsettledProperties).toEqual([ENC]);
  });

  it('waits for the update call the deadline abandoned, and reverts its late marks too', async () => {
    const events: string[] = [];
    const run = await deploy({
      template: templateOf({
        DeliveryStreamName: 'stream',
        [ENC]: { KeyType: 'AWS_OWNED_CMK' },
        Note: 'attempted',
      }),
      update: async (call, context) => {
        if (call === 0) {
          context?.markUnsettled?.(ENC);
          // Past the 60 ms deadline: the engine has given up on this call.
          await new Promise((r) => setTimeout(r, 200));
          context?.markUnsettled?.('Note');
          events.push('abandoned call returned');
          throw failure('Note cut short');
        }
        events.push('revert');
      },
      moving: () => [],
      live: () => ({}),
      options: {
        resourceWarnAfterByType: { [TYPE]: 20 },
        resourceTimeoutByType: { [TYPE]: 60 },
      },
    });
    expect(run.thrown).toBeDefined();
    expect(events).toEqual(['abandoned call returned', 'revert']);
    expect(run.calls[1]!.context?.unsettledProperties).toEqual(new Set([ENC, 'Note']));
    expect(run.saved?.resources['S']).not.toHaveProperty('unsettledProperties');
  });

  it('an abandoned call that then completes is reverted whole, from the record it wrote', async () => {
    const run = await deploy({
      template: templateOf({
        DeliveryStreamName: 'stream',
        [ENC]: { KeyType: 'AWS_OWNED_CMK' },
        Note: 'attempted',
      }),
      update: async (call, context) => {
        if (call === 0) {
          context?.markUnsettled?.(ENC);
          await new Promise((r) => setTimeout(r, 200));
        }
      },
      moving: () => [],
      live: () => ({}),
      options: {
        resourceWarnAfterByType: { [TYPE]: 20 },
        resourceTimeoutByType: { [TYPE]: 60 },
      },
    });
    expect(run.thrown).toBeDefined();
    expect(run.calls).toHaveLength(2);
    // The late success wrote its record: the whole update is undone.
    expect(run.calls[1]!.prev).toHaveProperty('Note', 'attempted');
    expect(run.calls[1]!.props).toEqual({ DeliveryStreamName: 'stream' });
    expect(run.saved?.resources['S']?.properties).toEqual({ DeliveryStreamName: 'stream' });
    expect(infoed('whose call completed after the deploy gave up on it')).toBe(true);
    expect(run.saved?.resources['S']).not.toHaveProperty('unsettledProperties');
  });

  it('takes the record, not the attempted bag, as the previous side', async () => {
    const run = await deploy({
      template: templateOf({
        DeliveryStreamName: 'stream',
        [ENC]: { KeyType: 'AWS_OWNED_CMK' },
        Other: 'attempted',
      }),
      update: failsThen(),
      moving: () => [],
      live: (call) => (call < 2 ? { [ENC]: { KeyType: 'AWS_OWNED_CMK' } } : {}),
    });
    expect(run.calls).toHaveLength(2);
    // A key the attempt sent but did not leave unsettled is not reverted.
    expect(run.calls[1]!.prev).not.toHaveProperty('Other');
    expect(run.calls[1]!.prev).toHaveProperty('DeliveryStreamName', 'stream');
  });
});

describe('a resource deleted outside cdkd, updated on the SDK route (go-to-k/cdkd#9318)', () => {
  const answers = {
    'no transition hook': undefined,
    'a hook that settles': (): string[] => [],
    'a hook that never settles': (): string[] => [ENC],
  };
  const records: Record<string, Partial<ResourceState>> = {
    'a clean record': {},
    "an earlier deploy's unsettled name": { unsettledProperties: [ENC] },
  };
  for (const [hook, moving] of Object.entries(answers)) {
    for (const [held, record] of Object.entries(records)) {
      for (const noRollback of [false, true]) {
        it(`${hook}, ${held}, ${noRollback ? '--no-rollback' : 'rollback'}: no wait, no re-create`, async () => {
          const create = vi.fn(async () => ({ physicalId: 'stream', attributes: {} }));
          const run = await deploy({
            record,
            template: encrypted,
            // The provider marks right before the call AWS answers with not-found.
            update: async (_call, context) => {
              context?.markUnsettled?.(ENC);
              throw failure('ResourceNotFoundException');
            },
            ...(moving !== undefined &&
              // The pre-update check of an already unsettled record settles; later reads do not.
              { moving: (poll: number) => (poll === 0 && held !== 'a clean record' ? [] : moving()) }),
            live: () => ({}),
            read: async () => RESOURCE_NOT_FOUND,
            create,
            options: { noRollback, unsettledRevertWait: { timeoutMs: 60_000, pollMs: 5 } },
          });
          expect(run.thrown).toBeDefined();
          expect(run.calls).toHaveLength(1);
          expect(create).not.toHaveBeenCalled();
          expect(infoed('to settle before reverting')).toBe(false);
          expect(run.segments.some((s) => JSON.stringify(s).includes('ownUpdateMarked'))).toBe(
            false
          );
          expect(run.saved?.resources['S']?.unsettledProperties).toEqual(
            record.unsettledProperties
          );
          if (!noRollback) {
            expect(warned('AWS reports this resource no longer exists (deleted outside cdkd)')).toBe(
              true
            );
            expect(keptForRevertFailed(run)).toBe(false);
          }
        });
      }
    }
  }

  // The read right after the failure finds the resource (still deleting) or cannot answer; it is
  // gone only later, while the rollback waits.
  for (const [first, answer] of [
    ['finds the resource', async () => ({ DeliveryStreamName: 'stream' })],
    [
      'fails',
      async () => {
        throw new Error('ThrottlingException');
      },
    ],
  ] as const) {
    it(`never re-creates a resource that goes missing after a first read that ${first}`, async () => {
      const create = vi.fn(async () => ({ physicalId: 'stream', attributes: {} }));
      let failed = false;
      let reads = 0;
      const run = await deploy({
        template: encrypted,
        update: async (_call, context) => {
          context?.markUnsettled?.(ENC);
          failed = true;
          throw failure('ResourceInUseException');
        },
        moving: () => [ENC],
        live: () => ({}),
        read: async () => {
          if (!failed) return { DeliveryStreamName: 'stream' };
          return ++reads === 1 ? answer() : RESOURCE_NOT_FOUND;
        },
        create,
        options: { unsettledRevertWait: { timeoutMs: 60_000, pollMs: 5 } },
      });
      expect(reads).toBeGreaterThan(1);
      expect(infoed('to settle before reverting')).toBe(true);
      expect(create).not.toHaveBeenCalled();
      expect(infoed('re-creating')).toBe(false);
      expect(warned('AWS reports this resource no longer exists (deleted outside cdkd)')).toBe(true);
      expect(keptForRevertFailed(run)).toBe(false);
    });
  }

  it('keeps the marks when the read cannot say the resource is gone', async () => {
    const run = await deploy({
      template: encrypted,
      update: failsThen(),
      moving: () => [],
      read: async () => {
        throw new Error('AccessDenied');
      },
      options: { noRollback: true },
    });
    expect(run.saved?.resources['S']?.unsettledProperties).toEqual([ENC]);
  });

  it.each(['sdk', 'cc-api'] as const)('journals which route made the update (%s)', async (route) => {
    const run = await deploy({
      route,
      template: encrypted,
      update: failsThen(),
      options: { noRollback: true },
    });
    const ops = run.segments.flatMap((segment) => segment.failedOperations ?? []);
    expect(ops.map((op) => (op as { updatedViaSdk?: true }).updatedViaSdk)).toEqual([
      route === 'sdk' ? true : undefined,
    ]);
  });

  it('refuses the next update of an unsettled record as deleted, not as still changing', async () => {
    const run = await deploy({
      record: { unsettledProperties: [ENC] },
      template: encrypted,
      update: async () => undefined,
      moving: () => [ENC],
      read: async () => RESOURCE_NOT_FOUND,
      options: { noRollback: true },
    });
    expect(run.calls).toHaveLength(0);
    const text = String((run.thrown as Error & { cause?: Error }).cause ?? run.thrown);
    expect(text).toContain('AWS reports this resource no longer exists');
    expect(text).toContain('remove it from the CDK app and deploy');
    expect(text).not.toContain('once the resource has settled');
  });
});

describe('removing a tag the failed update added (go-to-k/cdkd#5505 on #5498)', () => {
  const tagged = (tags: Array<[string, string]>): Array<{ Key: string; Value: string }> =>
    tags.map(([Key, Value]) => ({ Key, Value }));

  it('removes only a tag that is attempted AND absent from the pre-failure record', async () => {
    const run = await deploy({
      record: {
        properties: { DeliveryStreamName: 'stream', Tags: tagged([['keep', '1']]) },
      },
      template: templateOf({
        DeliveryStreamName: 'stream',
        Tags: tagged([
          ['keep', '1'],
          ['added', '2'],
        ]),
      }),
      update: async (call, context) => {
        if (call === 0) {
          context?.markUnsettled?.('Tags');
          // `keep` is attempted too, but the record already declares it.
          context?.markAttempted?.('Tags', ['added', 'keep']);
          throw failure('tagging cut short');
        }
      },
      moving: () => [],
      // `foreign` is live but no call of the failed update added it.
      live: (call) => ({
        Tags:
          call < 2
            ? tagged([
                ['keep', '1'],
                ['added', '2'],
                ['foreign', '3'],
              ])
            : tagged([
                ['keep', '1'],
                ['foreign', '3'],
              ]),
      }),
    });
    expect(run.calls).toHaveLength(2);
    const revert = run.calls[1]!;
    expect(revert.props['Tags']).toEqual(tagged([['keep', '1']]));
    // The previous side gains exactly the attempted, unrecorded tag.
    expect(revert.prev['Tags']).toEqual(
      tagged([
        ['keep', '1'],
        ['added', '2'],
      ])
    );
    expect(run.saved?.resources['S']).not.toHaveProperty('unsettledProperties');
    expect(run.saved?.resources['S']).not.toHaveProperty('unsettledItems');
  });
});

describe('only THIS run\'s marks are reverted (go-to-k/cdkd#5505 review B1)', () => {
  it('a retry refused before any write (still in transition) is not a revert candidate', async () => {
    const run = await deploy({
      // An earlier run (--no-rollback) left ENC unsettled; AWS is still moving it.
      record: { unsettledProperties: [ENC] },
      template: encrypted,
      update: async () => {
        throw new Error('update() must not be reached: the convergence step refuses first');
      },
      moving: () => [ENC],
      live: () => ({}),
    });
    // Premise: the deploy failed on the in-transition refusal, before update().
    expect(run.thrown).toBeDefined();
    const chain: string[] = [];
    for (let e: unknown = run.thrown; e instanceof Error; e = (e as { cause?: unknown }).cause) {
      chain.push(e.message);
    }
    expect(chain.join(' | ')).toContain('AWS is still changing it');
    // The rollback neither waits for nor reverts the earlier run's name.
    expect(run.calls).toHaveLength(0);
    expect(infoed('Rollback: waiting for')).toBe(false);
    expect(warned('the automatic rollback did not revert')).toBe(false);
    expect(run.saved?.resources['S']?.unsettledProperties).toEqual([ENC]);
  });

  it('a name an earlier failed deploy left is neither waited for nor reverted', async () => {
    const run = await deploy({
      // deploy1 failed under --no-rollback and left ENC; this deploy marks nothing.
      record: { unsettledProperties: [ENC] },
      template: encrypted,
      update: async () => {
        throw failure('refused before sending');
      },
      moving: () => [],
      live: () => ({}),
    });
    expect(run.calls).toHaveLength(1);
    expect(infoed('Rollback: waiting for')).toBe(false);
    expect(run.saved?.resources['S']?.unsettledProperties).toEqual([ENC]);
  });

  it("reverts this run's name and keeps an earlier deploy's other name", async () => {
    const run = await deploy({
      record: {
        properties: { DeliveryStreamName: 'stream', Other: 'kept' },
        unsettledProperties: ['Other'],
      },
      template: templateOf({
        DeliveryStreamName: 'stream',
        Other: 'kept',
        [ENC]: { KeyType: 'AWS_OWNED_CMK' },
      }),
      update: failsThen(),
      moving: () => [],
      live: (call) => (call < 2 ? { [ENC]: { KeyType: 'AWS_OWNED_CMK' } } : {}),
    });
    expect(run.calls).toHaveLength(2);
    expect(run.calls[1]!.context?.unsettledProperties).toEqual(new Set([ENC]));
    expect(run.saved?.resources['S']?.unsettledProperties).toEqual(['Other']);
    // Not a late success: the record-side revert never touches `Other`, so
    // there is nothing to leave out.
    expect(warned('left unsettled by an earlier failed deploy')).toBe(false);
  });

  it("a shared name removes only this run's attempted item and keeps the earlier one", async () => {
    const tagged = (tags: Array<[string, string]>): Array<{ Key: string; Value: string }> =>
      tags.map(([Key, Value]) => ({ Key, Value }));
    const run = await deploy({
      // deploy1 (--no-rollback) was accepted for adding `old` and failed.
      record: {
        properties: { DeliveryStreamName: 'stream', Tags: tagged([['keep', '1']]) },
        unsettledProperties: ['Tags'],
        unsettledItems: { Tags: ['old'] },
      },
      template: templateOf({
        DeliveryStreamName: 'stream',
        Tags: tagged([
          ['keep', '1'],
          ['added', '2'],
        ]),
      }),
      update: async (call, context) => {
        if (call === 0) {
          context?.markUnsettled?.('Tags');
          context?.markAttempted?.('Tags', ['added']);
          throw failure('tagging cut short');
        }
      },
      moving: () => [],
      live: (call) => ({
        Tags:
          call < 2
            ? tagged([
                ['keep', '1'],
                ['old', '0'],
                ['added', '2'],
              ])
            : tagged([
                ['keep', '1'],
                ['old', '0'],
              ]),
      }),
    });
    expect(run.calls).toHaveLength(2);
    // `old` is not on the previous side: this run never added it.
    expect(run.calls[1]!.prev['Tags']).toEqual(
      tagged([
        ['keep', '1'],
        ['added', '2'],
      ])
    );
    expect(run.saved?.resources['S']?.unsettledProperties).toEqual(['Tags']);
    expect(run.saved?.resources['S']?.unsettledItems).toEqual({ Tags: ['old'] });
  });
});

describe('a call the deadline abandoned (go-to-k/cdkd#5505 review C1 / T3)', () => {
  const deadline = {
    resourceWarnAfterByType: { [TYPE]: 20 },
    resourceTimeoutByType: { [TYPE]: 60 },
  };

  it('is a candidate although the deadline fired before its first mark', async () => {
    const run = await deploy({
      template: encrypted,
      update: async (call, context) => {
        if (call === 0) {
          await new Promise((r) => setTimeout(r, 150));
          context?.markUnsettled?.(ENC);
          throw failure('ENABLING_FAILED');
        }
      },
      moving: () => [],
      live: () => ({}),
      options: deadline,
    });
    expect(run.calls).toHaveLength(2);
    expect(run.calls[1]!.context?.unsettledProperties).toEqual(new Set([ENC]));
    expect(run.saved?.resources['S']).not.toHaveProperty('unsettledProperties');
  });

  it('that then fails without marking is left alone, without a warning', async () => {
    const run = await deploy({
      template: encrypted,
      update: async () => {
        await new Promise((r) => setTimeout(r, 150));
        throw failure('refused late');
      },
      moving: () => [],
      options: deadline,
    });
    expect(run.calls).toHaveLength(1);
    expect(warned('the automatic rollback did not revert')).toBe(false);
  });

  it('that never returns within the bound is not reverted, with its own warning', async () => {
    const run = await deploy({
      template: encrypted,
      update: async (call, context) => {
        if (call === 0) {
          context?.markUnsettled?.(ENC);
          await new Promise(() => undefined);
        }
      },
      moving: () => [],
      options: { ...deadline, unsettledRevertWait: { timeoutMs: 150, pollMs: 5 } },
    });
    expect(run.calls).toHaveLength(1);
    expect(run.saved?.resources['S']?.unsettledProperties).toEqual([ENC]);
    expect(warned("cdkd's own update call, abandoned at the per-resource deadline, had not returned")).toBe(
      true
    );
    expect(warned('AWS had not settled')).toBe(false);
  });
});

describe('a late success over an earlier deploy\'s unsettled key (go-to-k/cdkd#5505 review R1)', () => {
  it("leaves the earlier deploy's key out of the whole-update revert, and keeps its name", async () => {
    const run = await deploy({
      // deploy1 (--no-rollback) left `Other` unsettled.
      record: {
        properties: { DeliveryStreamName: 'stream', Other: 'pre' },
        unsettledProperties: ['Other'],
      },
      template: templateOf({
        DeliveryStreamName: 'stream',
        Other: 'late',
        [ENC]: { KeyType: 'AWS_OWNED_CMK' },
      }),
      update: async (call, context) => {
        if (call === 0) {
          context?.markUnsettled?.(ENC);
          // Completes after the 60 ms deadline, rewriting the record.
          await new Promise((r) => setTimeout(r, 200));
        }
      },
      moving: () => [],
      live: () => ({}),
      options: {
        resourceWarnAfterByType: { [TYPE]: 20 },
        resourceTimeoutByType: { [TYPE]: 60 },
      },
    });
    expect(run.calls).toHaveLength(2);
    const revert = run.calls[1]!;
    // `Other` is equal on both sides: not undone, nothing of it removed.
    expect(revert.prev['Other']).toEqual(revert.props['Other']);
    // A key the earlier deploy did not leave is reverted as before.
    expect(revert.prev[ENC]).toEqual({ KeyType: 'AWS_OWNED_CMK' });
    expect(revert.props).not.toHaveProperty(ENC);
    expect(run.saved?.resources['S']?.unsettledProperties).toEqual(['Other']);
    expect(warned('left unsettled by an earlier failed deploy')).toBe(true);
  });
});

/** go-to-k/cdkd#8662: `ownUpdateMarked` of S's failed op in each segment, by reason. */
const ownMarkedBySegment = (run: Run): Array<[unknown, unknown]> =>
  run.segments.flatMap((segment) =>
    ((segment['failedOperations'] ?? []) as FailedOperation[])
      .filter((op) => op.logicalId === 'S')
      .map((op): [unknown, unknown] => [segment['reason'], op.ownUpdateMarked])
  );

describe("the journal carries the failed update's own marks (go-to-k/cdkd#8662)", () => {
  const recorder = { eventRecorder: { runId: 'run-1', record: vi.fn(), finalize: vi.fn() } };

  // The issue's path: this run re-marked only the name an earlier deploy left,
  // its handler removed the resource, and the automatic re-create failed. The
  // record cannot tell, so the op itself says its update reached AWS.
  it('marks the re-marked op in every segment that keeps it', async () => {
    const run = await deploy({
      route: 'cc-api',
      record: { unsettledProperties: [ENC] },
      template: encrypted,
      update: failsThen(async () => {
        throw failure('ResourceNotFoundException');
      }),
      moving: () => [],
      live: () => ({}),
      read: async () => RESOURCE_NOT_FOUND,
      create: async () => {
        throw failure('LimitExceeded');
      },
    });
    expect(keptForRevertFailed(run)).toBe(true);
    expect(ownMarkedBySegment(run)).toEqual([
      ['auto-rollback-started', true],
      ['auto-rollback-clean', true],
    ]);
  });

  it('marks it under --no-rollback', async () => {
    const run = await deploy({
      record: { unsettledProperties: [ENC] },
      template: encrypted,
      update: failsThen(),
      options: { noRollback: true },
    });
    expect(ownMarkedBySegment(run)).toEqual([['no-rollback-failure', true]]);
  });

  it('does not mark an update that marked nothing (the handler found no resource)', async () => {
    const run = await deploy({
      record: { unsettledProperties: [ENC] },
      template: encrypted,
      update: async (call) => {
        if (call === 0) throw failure('NotFound');
      },
      options: { noRollback: true },
    });
    expect(ownMarkedBySegment(run)).toEqual([['no-rollback-failure', undefined]]);
  });

  // A call the deadline abandoned marks after its op was journaled: the
  // segment a rollback that did not finish keeps is rewritten.
  it("writes a late mark into the kept segment of this run's interrupted rollback", async () => {
    const run = await deploy({
      template: encrypted,
      update: async (call, context) => {
        if (call === 0) {
          await new Promise((r) => setTimeout(r, 150));
          context?.markUnsettled?.(ENC);
          throw failure('ENABLING_FAILED');
        }
      },
      moving: () => [ENC],
      interruptAt: () => true,
      options: {
        resourceWarnAfterByType: { [TYPE]: 20 },
        resourceTimeoutByType: { [TYPE]: 60 },
        ...recorder,
      },
    });
    expect(warned('The automatic rollback was interrupted')).toBe(true);
    expect(ownMarkedBySegment(run)).toEqual([['auto-rollback-started', true]]);
  });

  it('rewrites no segment it cannot match to this run (no run id)', async () => {
    const run = await deploy({
      template: encrypted,
      update: async (call, context) => {
        if (call === 0) {
          await new Promise((r) => setTimeout(r, 150));
          context?.markUnsettled?.(ENC);
          throw failure('ENABLING_FAILED');
        }
      },
      moving: () => [ENC],
      interruptAt: () => true,
      options: {
        resourceWarnAfterByType: { [TYPE]: 20 },
        resourceTimeoutByType: { [TYPE]: 60 },
      },
    });
    expect(ownMarkedBySegment(run)).toEqual([['auto-rollback-started', undefined]]);
  });
});

describe('a Ctrl-C during the automatic rollback (go-to-k/cdkd#5505 review T1)', () => {
  it('during the wait: no revert, the name kept, the rollback reported interrupted', async () => {
    const run = await deploy({
      template: encrypted,
      update: failsThen(),
      moving: () => [ENC],
      // The deploy itself never polls (nothing was unsettled before it).
      interruptAt: () => true,
    });
    expect(run.calls).toHaveLength(1);
    expect(run.saved?.resources['S']?.unsettledProperties).toEqual([ENC]);
    expect(warned('The automatic rollback was interrupted')).toBe(true);
    expect(warned('did not revert')).toBe(false);
  });

  it('after the wait settled: the replay stops, and no "could not revert" line', async () => {
    const run = await deploy({
      template: encrypted,
      update: failsThen(),
      // The poll that answers "settled" also brings the Ctrl-C.
      moving: () => [],
      interruptAt: () => true,
    });
    expect(run.calls).toHaveLength(1);
    expect(run.saved?.resources['S']?.unsettledProperties).toEqual([ENC]);
    expect(warned('could not revert')).toBe(false);
    expect(warned('The automatic rollback was interrupted')).toBe(true);
  });
});

describe('waitForUnsettledSettled (go-to-k/cdkd#5505)', () => {
  const identity = {
    logicalId: 'S',
    physicalId: 'stream',
    resourceType: TYPE,
    recordedProperties: {},
    names: new Set([ENC]),
    timeoutMs: 40,
    pollMs: 5,
  };

  it('is settled at once for a provider without the hook', async () => {
    const verdict = await waitForUnsettledSettled({
      ...identity,
      provider: {} as never,
      isInterrupted: () => false,
    });
    expect(verdict).toBe('settled');
  });

  it('counts a hook that throws as moving', async () => {
    const verdict = await waitForUnsettledSettled({
      ...identity,
      provider: {
        unsettledInTransition: async () => {
          throw new Error('DescribeDeliveryStream throttled');
        },
      } as never,
      isInterrupted: () => false,
    });
    expect(verdict).toBe('moving');
  });

  it('ends the wait for a resource AWS reports gone, whatever the hook answers', async () => {
    for (const unsettledInTransition of [
      async () => new Set([ENC]),
      async () => {
        throw new Error('ResourceNotFoundException');
      },
    ]) {
      const verdict = await waitForUnsettledSettled({
        ...identity,
        timeoutMs: 60_000,
        provider: {
          unsettledInTransition,
          readCurrentState: async () => RESOURCE_NOT_FOUND,
        } as never,
        isInterrupted: () => false,
      });
      expect(verdict).toBe('settled');
    }
  });

  it('stops on an interrupt', async () => {
    let polls = 0;
    const verdict = await waitForUnsettledSettled({
      ...identity,
      timeoutMs: 60_000,
      provider: { unsettledInTransition: async () => new Set([ENC]) } as never,
      isInterrupted: () => polls++ > 2,
    });
    expect(verdict).toBe('interrupted');
  });

  it('an interrupt already set ends the wait before it reports settled', async () => {
    const hook = vi.fn(async () => new Set<string>());
    const verdict = await waitForUnsettledSettled({
      ...identity,
      provider: { unsettledInTransition: hook } as never,
      isInterrupted: () => true,
    });
    expect(verdict).toBe('interrupted');
    expect(hook).not.toHaveBeenCalled();
  });
});

describe('revertUnsettledFailedUpdates, called directly (go-to-k/cdkd#5505 review C2 / C3 / T2)', () => {
  const record = (extra: Partial<ResourceState> = {}): ResourceState =>
    ({
      physicalId: 'stream',
      resourceType: TYPE,
      properties: { DeliveryStreamName: 'stream' },
      attributes: {},
      dependencies: [],
      unsettledProperties: [ENC],
      ...extra,
    }) as ResourceState;

  function harness(getProviderFor: () => unknown) {
    const registry = {
      getProvider: vi.fn(),
      getProviderFor: vi.fn(getProviderFor),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
    const engine = new DeployEngine(
      {} as never,
      {} as never,
      {} as never,
      new DiffCalculator(),
      registry as never,
      { dryRun: false, unsettledRevertWait: { timeoutMs: 40, pollMs: 5 } },
      'us-east-1'
    );
    const state = {
      version: 15,
      stackName: 's',
      region: 'us-east-1',
      resources: {},
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    const deps = engine.rollbackDeps();
    return { deps, ctx: rollbackExecutorContext(deps, state, 's'), registry };
  }
  const hooks = {
    runMarks: () => ({ names: new Set([ENC]), items: new Map() }),
    stillRunning: () => undefined,
    recordMarks: vi.fn(),
    onReverted: vi.fn(),
  };
  const op = (extra: Partial<FailedOperation> = {}): FailedOperation =>
    ({
      changeType: 'UPDATE',
      logicalId: 'S',
      resourceType: TYPE,
      physicalId: 'stream',
      previousState: record({ unsettledProperties: undefined }),
      ...extra,
    }) as FailedOperation;

  it('a failed op --revert-failed would not force-revert is neither waited for nor reverted', async () => {
    const { deps, ctx, registry } = harness(() => {
      throw new Error('not reached');
    });
    const out = await revertUnsettledFailedUpdates(
      deps,
      ctx,
      's',
      { S: record() },
      // A replacement that made its new resource: `skip-failed-noop`.
      [op({ replacementOrphaned: 'create-first' } as Partial<FailedOperation>)],
      new Set(),
      { emitEnvelope: false, inlinePolicyWriters: new RollbackInlinePolicyWriters(), hooks }
    );
    expect(out).toEqual({ handled: [], warnings: 0, interrupted: false, held: [] });
    expect(registry.getProviderFor).not.toHaveBeenCalled();
  });

  it('a provider it cannot reach says so, not that AWS is still moving', async () => {
    const { deps, ctx } = harness(() => {
      throw new Error('no provider');
    });
    const out = await revertUnsettledFailedUpdates(deps, ctx, 's', { S: record() }, [op()], new Set(), {
      emitEnvelope: false,
      inlinePolicyWriters: new RollbackInlinePolicyWriters(),
      hooks,
    });
    expect(out.handled).toEqual([]);
    expect(out.warnings).toBe(1);
    expect(warned('cdkd could not reach its provider')).toBe(true);
    expect(warned('AWS had not settled')).toBe(false);
  });

  it('a revert the arm skips is not handled: the journal keeps it, with a warning', async () => {
    const provider = { update: vi.fn(), unsettledInTransition: async () => new Set<string>() };
    const { deps, ctx } = harness(() => ({ provider, provisionedBy: 'sdk' }));
    // A pre-deploy record with no `properties`: the arm refuses to restore it.
    const failed = op({ previousState: { ...record(), properties: undefined } as never });
    const out = await revertUnsettledFailedUpdates(deps, ctx, 's', { S: record() }, [failed], new Set(), {
      emitEnvelope: false,
      inlinePolicyWriters: new RollbackInlinePolicyWriters(),
      hooks,
    });
    expect(provider.update).not.toHaveBeenCalled();
    expect(out.handled).toEqual([]);
    expect(out.warnings).toBeGreaterThanOrEqual(1);
    expect(warned('could not revert what the failed update left unsettled')).toBe(true);
    expect(hooks.onReverted).not.toHaveBeenCalled();
  });

  it('an abandoned custom-resource Update that moved its id: the revert keeps the id moved off in state and deletes it with the completed replay (#6120)', async () => {
    const CR = 'Custom::Thing';
    const calls: string[] = [];
    const provider = {
      update: vi.fn(async (logicalId: string, physicalId: string) => {
        calls.push(`update ${logicalId} ${physicalId}`);
        return { physicalId: 'name-9', wasReplaced: true, oldPhysicalIdLeftForCleanup: true };
      }),
      delete: vi.fn(async (logicalId: string, physicalId: string) => {
        calls.push(`delete ${logicalId} ${physicalId}`);
      }),
    };
    const { deps, ctx } = harness(() => ({ provider, provisionedBy: 'sdk' }));
    const crRecord = (properties: Record<string, unknown>) =>
      ({
        physicalId: 'name-1',
        resourceType: CR,
        properties,
        attributes: {},
        dependencies: [],
      }) as ResourceState;
    const state: Record<string, ResourceState> = { Res: crRecord({ Name: 'new' }) };
    const host: Pick<StackState, 'supersededResources'> = {};
    const cleanup = segmentCleanupOptions(true, host);
    const out = await revertUnsettledFailedUpdates(
      deps,
      ctx,
      's',
      state,
      [
        {
          changeType: 'UPDATE',
          logicalId: 'Res',
          resourceType: CR,
          physicalId: 'name-1',
          previousState: crRecord({ Name: 'old' }),
        } as FailedOperation,
      ],
      new Set(),
      {
        emitEnvelope: false,
        inlinePolicyWriters: new RollbackInlinePolicyWriters(),
        // No unsettled mark: the deadline-abandoned call is what selects it.
        hooks: {
          runMarks: () => ({ names: new Set<string>(), items: new Map() }),
          stillRunning: () => Promise.resolve(true),
          recordMarks: vi.fn(),
          onReverted: vi.fn(),
        },
        cleanup,
      }
    );
    expect(out.handled).toEqual([0]);
    expect(state['Res']?.physicalId).toBe('name-9');
    // Recorded, not yet deleted: the completed-op replay runs the queue.
    expect(calls).toEqual(['update Res name-1']);
    expect(host.supersededResources?.map((e) => e.state.physicalId)).toEqual(['name-1']);
    await replayRollback([], state, 's', ctx, cleanup);
    expect(calls).toEqual(['update Res name-1', 'delete Res name-1']);
    expect(host.supersededResources ?? []).toEqual([]);
  });
});

/** What the SDK logs once AWS accepts a call. */
const accept = (commandName: string, clientName = 'ECSClient'): void =>
  noteAcceptedCall({ clientName, commandName });

describe('an update that fails after AWS accepted a write, in a provider that marks nothing (go-to-k/cdkd#9326)', () => {
  /** The deploy's update writes, then its wait fails. */
  const writesThenFails =
    (...commands: string[]) =>
    async (call: number): Promise<void> => {
      if (call > 0) return;
      await Promise.resolve();
      for (const command of commands) accept(command);
      throw failure('did not reach steady state');
    };

  const attempted = { DeliveryStreamName: 'stream', [ENC]: { KeyType: 'AWS_OWNED_CMK' } };
  const failedOps = (run: Run): FailedOperation[] =>
    (run.segments.at(-1)?.['failedOperations'] ?? []) as FailedOperation[];
  const leftFailed = () =>
    deploy({
      template: encrypted,
      update: writesThenFails('UpdateServiceCommand'),
      options: { noRollback: true },
    });

  it('is undone from what it sent, never from a read of what others put there', async () => {
    const run = await deploy({
      template: encrypted,
      update: writesThenFails('UpdateServiceCommand'),
      read: async () => ({ ...attempted, Tags: [{ Key: 'sibling', Value: 'x' }] }),
    });
    expect(run.thrown).toBeDefined();
    expect(run.calls).toHaveLength(2);
    expect(run.calls[1]!.props).toEqual({ DeliveryStreamName: 'stream' });
    expect(run.calls[1]!.prev).toEqual(attempted);
    expect(run.saved?.resources['S']).not.toHaveProperty('unsettledProperties');
    expect(keptForRevertFailed(run)).toBe(false);
  });

  it('is undone when the provider marks nothing for this update but has a transition hook', async () => {
    const run = await deploy({
      template: encrypted,
      update: writesThenFails('UpdateServiceCommand'),
      moving: () => [],
    });
    expect(run.calls).toHaveLength(2);
    expect(run.calls[1]!.prev).toEqual(attempted);
  });

  it('leaves a name an earlier failed deploy marked to the next deploy', async () => {
    const run = await deploy({
      record: {
        properties: { DeliveryStreamName: 'stream', Policy: 'p' },
        unsettledProperties: ['Policy'],
      },
      template: templateOf({ ...attempted, Policy: 'p' }),
      update: writesThenFails('UpdateServiceCommand'),
      read: async () => ({ Policy: 'q' }),
    });
    expect(run.calls).toHaveLength(2);
    expect(run.calls[1]!.prev['Policy']).toBe('p');
    expect(run.saved?.resources['S']?.unsettledProperties).toEqual(['Policy']);
  });

  it('keeps the journal entry and warns when the revert fails too', async () => {
    const run = await deploy({
      template: encrypted,
      update: async () => {
        accept('UpdateServiceCommand');
        throw failure('refused');
      },
    });
    expect(run.calls).toHaveLength(2);
    expect(keptForRevertFailed(run)).toBe(true);
    expect(failedOps(run)[0]?.acceptedWrite).toBe(true);
    expect(warned('could not revert the failed update')).toBe(true);
  });

  it('leaves a key an earlier failed deploy marked out of the revert, also when this one changed it', async () => {
    const run = await deploy({
      record: {
        properties: { DeliveryStreamName: 'stream', Policy: 'p' },
        unsettledProperties: ['Policy'],
      },
      template: templateOf({ ...attempted, Policy: 'q' }),
      update: writesThenFails('UpdateServiceCommand'),
      read: async () => ({ Policy: 'live' }),
    });
    expect(run.calls[1]).toMatchObject({ props: { Policy: 'p' }, prev: { Policy: 'p' } });
    expect(run.saved?.resources['S']?.unsettledProperties).toEqual(['Policy']);
  });

  it('is not noted for what the update wrote to a new copy', async () => {
    const run = await deploy({
      template: encrypted,
      update: async (_call, context) => {
        await context?.beforeReplace?.('create-first');
        accept('CreateServiceCommand');
        throw failure('the new copy failed');
      },
      options: { noRollback: true },
    });
    expect(run.calls).toHaveLength(1);
    expect(failedOps(run)[0]).not.toHaveProperty('acceptedWrite');
  });

  it('is forgotten once a retry of the update succeeded', async () => {
    const run = await deploy({
      template: encrypted,
      update: async (call) => {
        accept('UpdateServiceCommand');
        if (call === 0) throw Object.assign(new Error('slow down'), { name: 'ThrottlingException' });
      },
    });
    expect(run.thrown).toBeUndefined();
    expect(run.calls).toHaveLength(2);
    expect(run.segments).toHaveLength(0);
  });

  it('is undone from what AWS holds when AWS refuses to undo it all', async () => {
    const run = await deploy({
      record: { properties: { DeliveryStreamName: 'stream', Cidrs: ['a'] } },
      template: templateOf({ DeliveryStreamName: 'stream', Cidrs: ['a', 'open', 'bad'] }),
      update: async (call) => {
        if (call === 0) {
          accept('AuthorizeSecurityGroupIngressCommand');
          throw failure('bad is malformed');
        }
        if (call === 1)
          throw Object.assign(failure('bad is malformed'), { $metadata: { httpStatusCode: 400 } });
      },
      read: async () => ({ Cidrs: ['a', 'open'] }),
    });
    expect(run.calls.map((c) => c.prev['Cidrs'])).toEqual([
      ['a'],
      ['a', 'open', 'bad'],
      ['a', 'open'],
    ]);
    expect(keptForRevertFailed(run)).toBe(false);
    expect(warned('AWS refused to undo all')).toBe(true);
  });

  const rejected = () =>
    Object.assign(failure('bad is malformed'), { $metadata: { httpStatusCode: 400 } });
  const openedThenFailed = () =>
    deploy({
      record: { properties: { DeliveryStreamName: 'stream', Cidrs: ['a'] } },
      template: templateOf({ DeliveryStreamName: 'stream', Cidrs: ['a', 'open', 'bad'] }),
      update: writesThenFails('AuthorizeSecurityGroupIngressCommand'),
      options: { noRollback: true },
    });

  it.each([
    ['is undone from what AWS holds by the next deploy too', false, 2],
    ['is not sent again once a replacement has begun', true, 1],
  ])('%s', async (_title, replaces, sends) => {
    const record = { properties: { DeliveryStreamName: 'stream', Cidrs: ['a'] } };
    const run = await deploy({
      record,
      template: templateOf(record.properties),
      journal: (await openedThenFailed()).segments,
      update: async (call, context) => {
        if (call > 0) return;
        if (replaces) await context?.beforeReplace?.('create-first');
        throw rejected();
      },
      read: async () => ({ Cidrs: ['a', 'open'] }),
      options: { noRollback: true },
    });
    expect(run.calls).toHaveLength(sends);
    expect(run.calls.at(-1)!.prev['Cidrs']).toContain('open');
    expect(run.thrown === undefined).toBe(!replaces);
  });

  it.each([
    ['sends the revert again from what AWS holds', false, 3],
    ['does not once the revert has begun a replacement', true, 2],
  ])('%s', async (_title, replaces, calls) => {
    const run = await deploy({
      record: { properties: { DeliveryStreamName: 'stream', Cidrs: ['a'] } },
      template: templateOf({ DeliveryStreamName: 'stream', Cidrs: ['a', 'open', 'bad'] }),
      update: async (call, context) => {
        accept('AuthorizeSecurityGroupIngressCommand');
        if (call > 1) return;
        if (call === 1 && replaces) await context?.beforeReplace?.('create-first');
        throw rejected();
      },
      read: async () => ({ Cidrs: ['a', 'open'] }),
    });
    expect(run.calls).toHaveLength(calls);
  });

  it('warns of an entry it cannot remove because it holds a secret', async () => {
    const record = { properties: { DeliveryStreamName: 'stream', Keys: ['a'] } };
    const first = await deploy({
      record,
      template: templateOf({ DeliveryStreamName: 'stream', Keys: ['a', 'b'] }),
      update: writesThenFails('UpdateServiceCommand'),
      options: { noRollback: true },
    });
    const [segment] = first.segments;
    const ops = segment!['failedOperations'] as FailedOperation[];
    const masked = ops.map((op) => ({
      ...op,
      attemptedProperties: { ...op.attemptedProperties, Keys: ['a', '***'] },
    }));
    await deploy({
      record,
      template: templateOf(record.properties),
      journal: [{ ...segment, failedOperations: masked }],
      update: async () => undefined,
    });
    expect(warned('may have added something to Keys that holds a secret')).toBe(true);
  });

  it('stays journaled when AWS denies the undo, whatever the read shows', async () => {
    const run = await deploy({
      record: { properties: { DeliveryStreamName: 'stream', Users: ['u1'] } },
      template: templateOf({ DeliveryStreamName: 'stream', Users: ['u1', 'u2', 'missing'] }),
      update: async (call) => {
        accept('AddUserToGroupCommand');
        if (call === 0) throw failure('missing not found');
        throw Object.assign(failure('denied'), { $metadata: { httpStatusCode: 403 } });
      },
      read: async () => ({ Users: ['u1'] }),
    });
    expect(run.calls).toHaveLength(2);
    expect(keptForRevertFailed(run)).toBe(true);
  });

  it('under --no-rollback goes to the journal, and the old template is then sent again', async () => {
    const first = await leftFailed();
    expect(first.calls).toHaveLength(1);
    expect(first.saved?.resources['S']).not.toHaveProperty('unsettledProperties');
    expect(failedOps(first)[0]?.acceptedWrite).toBe(true);

    const second = await deploy({
      template: templateOf({ DeliveryStreamName: 'stream' }),
      journal: first.segments,
      update: async () => undefined,
    });
    expect(second.thrown).toBeUndefined();
    expect(second.calls).toHaveLength(1);
    expect(second.calls[0]!.props).toEqual({ DeliveryStreamName: 'stream' });
    expect(second.calls[0]!.prev).toEqual(attempted);
    expect(second.calls[0]!.context?.changedProperties).toEqual(new Set([ENC]));
    expect(second.saved?.resources['S']).not.toHaveProperty('unsettledProperties');
  });

  it('sends a template that still differs from the record as on any deploy', async () => {
    const run = await deploy({
      template: encrypted,
      journal: (await leftFailed()).segments,
      update: async () => undefined,
    });
    expect(run.calls).toHaveLength(1);
    expect(run.calls[0]!.prev).toEqual({ DeliveryStreamName: 'stream' });
  });

  it.each<[string, (op: FailedOperation) => FailedOperation]>([
    ['AWS accepted nothing', ({ acceptedWrite: _dropped, ...op }) => op as FailedOperation],
    [
      'the record moved since',
      (op) => ({ ...op, previousState: { ...op.previousState!, properties: { A: 'b' } } }),
    ],
    ['the update went to a new copy', (op) => ({ ...op, replacementAttempt: 'old-untouched' })],
  ])('sends nothing again when %s', async (_why, edit) => {
    const [segment] = (await leftFailed()).segments;
    const ops = segment!['failedOperations'] as FailedOperation[];
    const run = await deploy({
      template: templateOf({ DeliveryStreamName: 'stream' }),
      journal: [{ ...segment, failedOperations: ops.map(edit) }],
      update: async () => undefined,
    });
    expect(run.calls).toHaveLength(0);
  });

  it('is undone when AWS accepts the write after the deadline gave the call up', async () => {
    const run = await deploy({
      template: encrypted,
      update: async (call) => {
        if (call > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 120));
        accept('UpdateServiceCommand');
        throw failure('late');
      },
      options: { resourceTimeoutMs: 40, resourceWarnAfterMs: 20 },
    });
    expect(run.calls).toHaveLength(2);
    expect(run.calls[1]!.prev).toEqual(attempted);
  });

  it.each([
    ['no call was accepted', []],
    ['only reads were', ['DescribeServicesCommand', 'GetFunctionCommand', 'ListTagsCommand']],
  ])('stays opt-in when %s', async (_why, commands) => {
    const run = await deploy({ template: encrypted, update: writesThenFails(...commands) });
    expect(run.calls).toHaveLength(1);
    expect(run.saved?.resources['S']).not.toHaveProperty('unsettledProperties');
    expect(keptForRevertFailed(run)).toBe(true);
  });

  // An RDS instance: the modify marks nothing, the role calls after it mark AssociatedRoles.
  const partlyMarked = (options: Record<string, unknown>, live?: Record<string, unknown>) =>
    deploy({
      template: templateOf({
        DeliveryStreamName: 'stream',
        [ENC]: { KeyType: 'AWS_OWNED_CMK' },
        Size: 20,
      }),
      record: { properties: { DeliveryStreamName: 'stream', Size: 10 } },
      update: async (call, context) => {
        if (call > 0) return;
        accept('ModifyDBInstanceCommand');
        context?.markUnsettled?.(ENC);
        throw failure('the role was refused');
      },
      moving: () => [],
      live: () => live ?? {},
      options,
    });

  it('undoes the unmarked keys from what was sent and the marked one from AWS', async () => {
    const run = await partlyMarked({}, { [ENC]: { KeyType: 'LIVE' } });
    expect(run.calls).toHaveLength(2);
    expect(run.calls[1]).toMatchObject({
      props: { Size: 10 },
      prev: { Size: 20, [ENC]: { KeyType: 'LIVE' } },
    });
    expect(run.calls[1]?.context?.unsettledProperties).toEqual(new Set([ENC]));
  });

  it('keeps both words in the journal under --no-rollback', async () => {
    const run = await partlyMarked({ noRollback: true });
    expect(run.saved?.resources['S']?.unsettledProperties).toEqual([ENC]);
    expect(failedOps(run)[0]).toMatchObject({ ownUpdateMarked: true, acceptedWrite: true });
  });
});

describe('a member the read hides (go-to-k/cdkd#9327)', () => {
  const recorded = { DeliveryStreamName: 'stream', [ENC]: { KeyType: 'A' } };
  const failing = templateOf({ DeliveryStreamName: 'stream', [ENC]: { KeyType: 'B', Hidden: 'sent' } });
  const hiding = (Hidden: string) => ({
    hides: [`${ENC}.Hidden`],
    live: (_call: number, asked: Record<string, unknown>) => {
      const shown = 'Hidden' in (asked[ENC] as object);
      return { [ENC]: { KeyType: 'B', ...(shown && { Hidden }) } };
    },
  });
  const laterDeploy = async (Hidden: string, journaled = true): Promise<Run> => {
    const first = await deploy({
      record: { properties: recorded },
      template: failing,
      update: failsThen(),
      options: { noRollback: true },
    });
    return deploy({
      record: first.saved!.resources['S']!,
      template: templateOf(recorded),
      ...(journaled && { journal: first.segments }),
      update: async () => undefined,
      ...hiding(Hidden),
    });
  };

  it('is undone by the automatic rollback', async () => {
    const run = await deploy({
      record: { properties: recorded },
      template: failing,
      update: failsThen(),
      ...hiding('sent'),
    });
    expect(run.calls).toHaveLength(2);
    expect(run.calls[1]!.prev[ENC]).toEqual({ KeyType: 'B', Hidden: 'sent' });
  });

  it('is undone by the next deploy after --no-rollback', async () => {
    const run = await laterDeploy('sent');
    expect(run.calls.map((call) => call.prev[ENC])).toEqual([{ KeyType: 'B', Hidden: 'sent' }]);
  });

  it('is named as possibly left when the journal is gone', async () => {
    const run = await laterDeploy('sent', false);
    expect(run.calls.map((call) => call.prev[ENC])).toEqual([{ KeyType: 'B' }]);
    expect(warned(`left ${ENC} unsettled, and cdkd no longer has what it sent`)).toBe(true);
    log.warn.mockClear();
    await laterDeploy('sent');
    expect(warned('no longer has what it sent')).toBe(false);
  });

  it('is left alone, with a warning, when AWS holds another value', async () => {
    const run = await laterDeploy('theirs');
    expect(run.calls.map((call) => call.prev[ENC])).toEqual([{ KeyType: 'B' }]);
    expect(warned(`${ENC}.Hidden`)).toBe(true);
  });
});

describe('a whole policy a refused write named (go-to-k/cdkd#9333)', () => {
  const policy = (Action: string, Principal: unknown = '*') => ({
    PolicyDocument: { Statement: [{ Effect: 'Allow', Principal, Action }] },
  });
  const plain = { DeliveryStreamName: 'stream' };
  const run = (held: unknown) =>
    deploy({
      record: { properties: plain },
      template: templateOf({ ...plain, [ENC]: policy('a:sent') }),
      update: failsThen(),
      hides: [],
      live: () => ({ [ENC]: held }),
    });

  it.each<[string, unknown]>([
    ['as sent', policy('a:sent')],
    ["with a deleted role's id for its principal", policy('a:sent', { AWS: 'AROAEXAMPLE' })],
  ])('is undone where AWS holds it %s', async (_label, held) => {
    const { calls } = await run(held);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.prev[ENC]).toEqual(held);
  });

  it('is left alone, with one warning, where AWS holds another one', async () => {
    const { calls, saved } = await run(policy('a:theirs'));
    expect(calls.slice(1).every((call) => call.prev[ENC] === undefined)).toBe(true);
    expect(log.warn.mock.calls.flat().filter((m) => String(m).includes(`set ${ENC}, and AWS holds`))).toHaveLength(1);
    expect(saved?.resources['S']?.unsettledProperties).toBeUndefined();
  });
});

describe('a key the next deploy cannot set back in place (go-to-k/cdkd#9326)', () => {
  it('is sent from the record the second time, so the rest of the update goes on', async () => {
    const first = await deploy({
      record: { properties: { K: 1 } },
      template: templateOf({ K: 2 }),
      update: async () => {
        accept('UpdateServiceCommand');
        throw failure('did not reach steady state');
      },
      options: { noRollback: true },
    });
    const run = await deploy({
      record: { properties: { K: 1 } },
      template: templateOf({ K: 1 }),
      journal: first.segments,
      update: async (call) => {
        if (call === 0) throw new ResourceUpdateNotSupportedError(TYPE, 'S', 'K cannot change');
      },
    });
    expect(run.thrown).toBeUndefined();
    expect(run.calls.map((call) => call.prev['K'])).toEqual([2, 1]);
    expect(warned('K')).toBe(true);
  });
});

describe('acceptedWriteNoter', () => {
  const noted = (resourceType: string, provisionedBy = 'sdk', replaced = false): boolean => {
    const acceptedWrites = new Set<string>();
    const noter = acceptedWriteNoter({ replacementRun: { acceptedWrites, sentIfCutOff: new Set(), markedWrites: new Set(), unansweredRequests: new Map() }, unsettledMarks: new Map() } as never, {
      logicalId: 'R',
      resourceType,
      provider: {} as never,
      provisionedBy,
    });
    if (replaced) noter.stop();
    noter.note?.('UpdateThingCommand');
    return acceptedWrites.has('R');
  };

  it.each<[string, boolean, Parameters<typeof noted>]>([
    ['an SDK provider', true, ['AWS::ECS::Service']],
    ['Cloud Control', false, ['AWS::ECS::Service', 'cc-api']],
    ['a nested stack', false, ['AWS::CloudFormation::Stack']],
    ['a custom resource', false, ['Custom::Thing']],
    ['AWS::CloudFormation::CustomResource', false, ['AWS::CloudFormation::CustomResource']],
    ['a write to a new copy', false, ['AWS::IAM::Role', 'sdk', true]],
  ])('%s: %s', (_title, expected, args) => {
    expect(noted(...args)).toBe(expected);
  });
});

describe("a value AWS always reads back in its own spelling (go-to-k/cdkd#9327)", () => {
  const declared = { Statement: { Principal: '111122223333' } };
  const spelled = { Statement: { Principal: 'arn:aws:iam::111122223333:root' } };
  const attempted = { Statement: { Principal: 'arn:aws:iam::111122223333:role/x' } };
  const record = {
    properties: { DeliveryStreamName: 'stream', Policy: declared },
    observedProperties: { DeliveryStreamName: 'stream', Policy: spelled },
  };
  const next = templateOf({ DeliveryStreamName: 'stream', Policy: attempted });
  const fails = async (call: number, context: UpdateContext | undefined): Promise<void> => {
    if (call > 0) return;
    context?.markUnsettled?.('Policy');
    throw failure('a later call failed');
  };

  it('settles once AWS shows what it showed before the failed update', async () => {
    const run = await deploy({
      record,
      template: next,
      update: fails,
      live: (call) => ({ Policy: call < 2 ? attempted : spelled }),
    });
    expect(run.calls).toHaveLength(2);
    expect(run.saved?.resources['S']).not.toHaveProperty('unsettledProperties');
  });

  it('stays unsettled while AWS shows the attempted value', async () => {
    const run = await deploy({
      record,
      template: next,
      update: fails,
      live: () => ({ Policy: attempted }),
    });
    expect(run.saved?.resources['S']?.unsettledProperties).toEqual(['Policy']);
  });

  it.each([
    ['settles on the next deploy that moves AWS back', attempted, undefined],
    // The baseline may be a read taken after the marks: no proof without a move.
    ['stays when AWS showed the baseline before the update too', spelled, ['Policy']],
  ])('%s', async (_title, before, left) => {
    const run = await deploy({
      record: { ...record, unsettledProperties: ['Policy'] },
      template: templateOf(record.properties),
      update: async () => undefined,
      live: (call) => ({ Policy: call < 1 ? before : spelled }),
    });
    expect(run.thrown).toBeUndefined();
    expect(run.saved?.resources['S']?.unsettledProperties).toEqual(left);
  });
});

describe('a custom resource whose handler fails its Update (go-to-k/cdkd#9329)', () => {
  const CR = 'Custom::Thing';
  const before = { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:h', Name: 'old' };
  const after = { ...before, Name: 'new' };
  const template = {
    Resources: { S: { Type: CR, Properties: after } },
  } as unknown as CloudFormationTemplate;
  const failed = (commandName: string, clientName: string, revert?: () => void) =>
    deploy({
      type: CR,
      record: { properties: before },
      template,
      update: async (call) => {
        accept(commandName, clientName);
        if (call === 0) throw failure('the handler reported FAILED');
        revert?.();
      },
    });

  it.each([
    ['InvokeCommand', 'LambdaClient'],
    ['PublishCommand', 'SNSClient'],
  ])('calls the handler again with the previous properties after %s', async (command, client) => {
    const run = await failed(command, client);
    expect(run.calls).toHaveLength(2);
    expect(run.calls[1]).toMatchObject({ props: before, prev: after });
    expect(run.saved?.resources['S']?.properties).toEqual(before);
    expect(keptForRevertFailed(run)).toBe(false);
  });

  it.each([
    ['the connection dropped', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), 2],
    ['AWS answered 500', Object.assign(new Error('x'), { $metadata: { httpStatusCode: 500 } }), 2],
    ['AWS refused the call', Object.assign(new Error('x'), { $metadata: { httpStatusCode: 403 } }), 1],
  ])('when %s, the rollback calls the handler only if it may have run', async (_name, error, calls) => {
    const run = await deploy({
      type: CR,
      record: { properties: before },
      template,
      update: async (call) => {
        if (call > 0) return;
        noteAcceptedCall({ clientName: 'LambdaClient', commandName: 'InvokeCommand', error });
        throw failure('the call failed');
      },
    });
    expect(run.calls).toHaveLength(calls);
  });

  it('warns on the next deploy when the handler gets a mask for a value to undo', async () => {
    const first = await deploy({
      type: CR,
      record: { properties: before },
      template: { Resources: { S: { Type: CR, Properties: { ...before, Key: 'k' } } } } as never,
      update: async () => {
        accept('InvokeCommand', 'LambdaClient');
        throw failure('the handler reported FAILED');
      },
      options: { noRollback: true },
    });
    const [segment] = first.segments;
    const masked = (segment!['failedOperations'] as FailedOperation[]).map((op) => ({
      ...op,
      attemptedProperties: { ...op.attemptedProperties, Key: '***' },
    }));
    const next = await deploy({
      type: CR,
      record: { properties: before },
      template: { Resources: { S: { Type: CR, Properties: before } } } as never,
      journal: [{ ...segment, failedOperations: masked }],
      update: async () => undefined,
    });
    expect(next.calls.map((call) => call.prev['Key'])).toEqual(['***']);
    expect(warned('may have added something to Key that holds a secret')).toBe(true);
  });

  it('is not called again when the request never reached the handler', async () => {
    // cdkd's own placeholder for the response, written before the handler is called.
    const run = await failed('PutObjectCommand', 'S3Client');
    expect(run.calls).toHaveLength(1);
    expect(keptForRevertFailed(run)).toBe(true);
  });

  it('is called once for the rollback, and kept for a retry, when that call fails too', async () => {
    const run = await failed('InvokeCommand', 'LambdaClient', () => {
      throw failure('the handler reported FAILED again');
    });
    expect(run.calls).toHaveLength(2);
    expect(keptForRevertFailed(run)).toBe(true);
    expect(warned('could not revert the failed update')).toBe(true);
  });
});
