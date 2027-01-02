/**
 * go-to-k/cdkd#9887, recurrence of #7874: a service still counts a reference for seconds after the
 * run removed it, and each words the refusal its own way. Every delete loop, error kind, way of
 * letting go and invented wording, against one rule: the delete is sent again because this run
 * dropped a reference to the resource, never because the wording is in a list.
 */
import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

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

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import {
  DELETE_CONFLICT_RESEND_DELAYS_MS,
  endingReleaseWaits,
  resetLetGoForTests,
} from '../../../src/deployment/dependent-release-wait.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { isRetryableDeleteFailure, markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  leavingSharedIds,
  updateLeavingSharedIds,
} from '../../../src/deployment/same-id-holder.js';
import {
  destroyStackRecordsView,
  withStackRecords,
} from '../../../src/deployment/stack-records-scope.js';
import {
  deleteSupersededEntry,
  retryWhileInUse,
} from '../../../src/deployment/superseded-resources.js';
import {
  deleteChangedNothing,
  isDeleteStarted,
  markDeleteStarted,
} from '../../../src/provisioning/delete-started.js';
import {
  FINAL_HANDLER_ERROR_CODES,
  SETTLING_HANDLER_ERROR_CODES,
} from '../../../src/provisioning/cloud-control/handler-settle.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control/shared.js';
import {
  withDeferredReadinessScope,
  type DeferredReadinessScope,
} from '../../../src/provisioning/deferred-readiness.js';
import { markNotGone } from '../../../src/provisioning/not-gone.js';
import { carriedSupersededRetrier } from '../../../src/deployment/deploy-engine/superseded-retry.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const GROUP = 'AWS::NetworkFirewall::RuleGroup';
const POLICY = 'AWS::NetworkFirewall::FirewallPolicy';
const GROUP_ARN = 'arn:aws:network-firewall:us-east-1:123456789012:stateful-rulegroup/two';
const POLICY_ARN = 'arn:aws:network-firewall:us-east-1:123456789012:firewall-policy/p';
/** What AWS answered (us-east-1). */
const MEASURED =
  'Unable to delete the object because it is still in use (Service: NetworkFirewall, Status Code: 400, Request ID: 1)';

type Make = (text: string, type?: string) => Error;
const viaHandler =
  (code: string): Make =>
  (text, type = GROUP) =>
    new CloudControlOperationFailedError(
      `DELETE failed for Two: ${text}`,
      type,
      'Two',
      GROUP_ARN,
      code,
      'DELETE'
    );
const viaSdk =
  (name: string, httpStatusCode: number): Make =>
  (text, type = GROUP) =>
    new ProvisioningError(
      `Failed to delete Two: ${text}`,
      type,
      'Two',
      GROUP_ARN,
      Object.assign(new Error(text), { name, $metadata: { httpStatusCode } })
    );

let refusal: () => Error;
let releasedAt: number;
let sends: number;

const record = (
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown> = {},
  dependencies: string[] = []
): ResourceState =>
  ({ physicalId, resourceType, properties, attributes: {}, dependencies }) as ResourceState;

const provider = {
  create: async () => ({ physicalId: `${POLICY_ARN}-again`, attributes: {} }),
  update: async (_id: string, physicalId: string) => ({ physicalId, wasReplaced: false }),
  delete: async (logicalId: string) => {
    if (logicalId !== 'Two') return undefined;
    sends++;
    if (Date.now() < releasedAt) throw refusal();
    return undefined;
  },
} as unknown as ResourceProvider;

const NAMING = { Groups: [{ ResourceArn: GROUP_ARN }] };
/** How the run let go of the resource before it deletes it. */
const LETS_GO = {
  'a dependent updated, known by its recorded dependency': async () => {
    await updateLeavingSharedIds(provider).update('Policy', POLICY_ARN, POLICY, {}, {});
  },
  'a dependent deleted, known by its recorded dependency': () =>
    leavingSharedIds(provider, record(POLICY, POLICY_ARN, {}, ['Two'])).delete(
      'Policy',
      POLICY_ARN,
      POLICY,
      {}
    ),
  'a resource of another stack updated, known by the ARN it named': () =>
    updateLeavingSharedIds(provider).update('Other', POLICY_ARN, POLICY, {}, NAMING),
  'a resource of another stack deleted, known by the ARN it named': () =>
    leavingSharedIds(provider, record(POLICY, POLICY_ARN, NAMING)).delete(
      'Other',
      POLICY_ARN,
      POLICY,
      NAMING
    ),
} as const;
const KEEPS = {
  'nothing at all': async () => undefined,
  'an update that still names it': () =>
    updateLeavingSharedIds(provider).update('Other', POLICY_ARN, POLICY, NAMING, NAMING),
  'the delete of a resource that never named it': () =>
    leavingSharedIds(provider, record(POLICY, POLICY_ARN, {}, ['One'])).delete(
      'Policy',
      POLICY_ARN,
      POLICY,
      {}
    ),
} as const;

const recordsOf = (): Record<string, ResourceState> => ({
  Two: record(GROUP, GROUP_ARN),
  Policy: record(POLICY, POLICY_ARN, {}, ['Two']),
});
/** Every step runs under the one view of its stack, as in a command. */
const inStack = <T,>(run: () => Promise<T>, records = recordsOf()): Promise<T> =>
  withStackRecords(destroyStackRecordsView(records), run);

const deployEngine = (): DeployEngine =>
  new DeployEngine(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { getRegisteredTypes: () => [] } as never,
    { dryRun: false },
    'us-east-1',
    {} as never
  );
const removeIt = (type = GROUP): Promise<unknown> => {
  return deployEngine().withRetry(
    () => leavingSharedIds(provider, record(type, GROUP_ARN)).delete('Two', GROUP_ARN, type, {}),
    'Two',
    3,
    5_000,
    provider
  );
};

async function timed(story: () => Promise<unknown>): Promise<{ seconds: number; error?: unknown }> {
  const run = (): Promise<unknown> => inStack(story);
  const start = Date.now();
  let done: { seconds: number; error?: unknown } | undefined;
  void run().then(
    () => (done = { seconds: (Date.now() - start) / 1000 }),
    (error: unknown) => (done = { seconds: (Date.now() - start) / 1000, error })
  );
  for (let i = 0; i < 1_000 && done === undefined; i++) await vi.advanceTimersByTimeAsync(500);
  if (done === undefined) throw new Error('the delete never ended');
  return done;
}

const reset = (make: Make, text: string, releaseSeconds: number): void => {
  resetLetGoForTests();
  sends = 0;
  refusal = () => make(text);
  releasedAt = Date.now() + releaseSeconds * 1000;
};

beforeEach(() => {
  vi.useFakeTimers();
  reset(viaHandler('InvalidRequest'), MEASURED, Infinity);
});
afterEach(() => vi.useRealTimers());

/** Wordings no list can hold; the ones another rule owns are filtered out by that rule itself. */
const wording = fc
  .array(fc.constantFrom('object', 'group', 'still', 'used', 'by', 'has', 'users', 'Q7', 'link'), {
    minLength: 1,
    maxLength: 8,
  })
  .map((words) => words.join(' '));
const busy = fc.constant(viaHandler('ResourceConflict'));
const kind = fc.oneof(
  fc.constantFrom('InvalidRequest', 'GeneralServiceException').map(viaHandler),
  fc
    .record({
      name: fc.constantFrom('InvalidOperationException', 'ConflictException', 'BadRequest'),
      status: fc.constantFrom(400, 409),
    })
    .map(({ name, status }) => viaSdk(name, status))
);

describe('a refused delete in a wording cdkd does not know', () => {
  it.each(Object.entries(LETS_GO))('is sent again after %s', async (_name, letGo) => {
    await fc.assert(
      fc.asyncProperty(wording, fc.oneof(kind, busy), fc.integer({ min: 1, max: 25 }), async (text, make, after) => {
        reset(make, text, after);
        const { seconds, error } = await timed(async () => {
          await letGo();
          await removeIt();
        });
        expect(error).toBeUndefined();
        expect(seconds).toBeLessThan(after + 18);
      }),
      { numRuns: 40 }
    );
  });

  it.each(Object.entries(KEEPS))('fails at once after %s', async (_name, letGo) => {
    await fc.assert(
      fc.asyncProperty(wording, kind, async (text, make) => {
        reset(make, text, Infinity);
        const { seconds, error } = await timed(async () => {
          await letGo();
          await removeIt();
        });
        expect((error as Error).message).toContain(text);
        expect(sends).toBe(1);
        expect(seconds).toBeLessThan(2);
      }),
      { numRuns: 20 }
    );
  });

  const deleted = LETS_GO['a dependent deleted, known by its recorded dependency'];

  it('gives up after half a minute, with the refusal AWS gave', async () => {
    const { seconds, error } = await timed(async () => {
      await deleted();
      await removeIt();
    });
    expect((error as Error).message).toContain('still in use');
    expect(sends).toBe(4);
    expect(seconds).toBeLessThan(32);
  });

  it('does not credit a dependent that let go long ago', async () => {
    await timed(() => Promise.resolve(deleted()));
    await vi.advanceTimersByTimeAsync(400_000);
    await timed(() => removeIt());
    expect(sends).toBe(1);
  });

  it.each([
    // After the settling ones the delete can still be running.
    ...[
      ...FINAL_HANDLER_ERROR_CODES,
      ...['NotStabilized', 'InternalFailure', 'ServiceTimeout', 'NetworkFailure'],
    ].map((code): [string, Make, string] => [
      `the handler code ${code}`,
      viaHandler(code),
      'no',
    ]),
    ['a denied call', viaSdk('AccessDeniedException', 400), 'Access Denied'],
    ['a protected resource', viaSdk('InvalidParameter', 400), 'Deletion protection is enabled'],
    ['a bucket that holds objects', viaSdk('BucketNotEmpty', 409), 'The bucket is not empty'],
    ['a server error', viaSdk('InternalError', 501), 'no'],
    [
      'another object that is gone',
      (text) => markNotGone(viaHandler('GeneralServiceException')(text)),
      'Subnet subnet-1 not found',
    ],
  ])('is not sent again for %s', async (_name, make, text) => {
    reset(make, text, Infinity);
    await timed(async () => {
      await deleted();
      await removeIt();
    });
    expect(sends).toBe(1);
  });

  // Cloud Control marks a refusal that reads as not-found, which a logical id can cause.
  it.each([
    ['ProtectedGroup', (error: Error) => error],
    ['NotFoundGroup', markNotGone],
  ])('reads the refusal, not the name %s in it', async (id, marked) => {
    reset((text) => marked(viaHandler('InvalidRequest')(text)), `${MEASURED} ${id}`, 5);
    const { error } = await timed(async () => {
      await leavingSharedIds(provider, record(POLICY, POLICY_ARN, {}, [id])).delete(
        'Policy',
        POLICY_ARN,
        POLICY,
        {}
      );
      const named = { delete: (_id: string) => provider.delete('Two', GROUP_ARN, GROUP, {}) };
      await leavingSharedIds(named as unknown as ResourceProvider, record(GROUP, GROUP_ARN)).delete(
        id,
        GROUP_ARN,
        GROUP,
        {}
      );
    });
    expect(error).toBeUndefined();
  });

  it('does not credit the same logical id of another stack', async () => {
    const other = recordsOf();
    await timed(async () => {
      await withStackRecords(destroyStackRecordsView(other), () => Promise.resolve(deleted()));
      await removeIt();
    });
    expect(sends).toBe(1);
  });

  it('credits what the deleted copy named, not the record a rollback has put back', async () => {
    reset(viaHandler('InvalidRequest'), MEASURED, 5);
    const restored = (dependency: string) => ({
      Policy: record(POLICY, `${POLICY_ARN}-old`, {}, [dependency]),
    });
    const drop = (copy: ResourceState, back: string): Promise<unknown> =>
      inStack(async () => {
        await leavingSharedIds(provider, copy).delete('Policy', POLICY_ARN, POLICY, {});
        await removeIt();
      }, restored(back));
    expect((await timed(() => drop(record(POLICY, POLICY_ARN, {}, ['Two']), 'One'))).error).toBe(undefined);

    reset(viaHandler('InvalidRequest'), MEASURED, Infinity);
    const { dependencies: _unknown, ...bare } = record(POLICY, POLICY_ARN);
    await timed(() => drop(bare as ResourceState, 'Two'));
    expect(sends).toBe(1);
  });

  it('is not multiplied by the loop around it', async () => {
    reset(viaSdk('ResourceInUseException', 400), 'object Q7', Infinity);
    await timed(async () => {
      await deleted();
      await retryWhileInUse(
        () => leavingSharedIds(provider, record(GROUP, GROUP_ARN)).delete('Two', GROUP_ARN, GROUP, {}),
        () => false
      );
    });
    // The outer loop's own six.
    expect(sends).toBe(6);
  });

  it('keeps the mark of an attempt that changed the resource', async () => {
    refusal = () =>
      sends === 1
        ? markDeleteStarted(viaSdk('InvalidOperationException', 400)('object Q7'))
        : viaSdk('DeleteConflictException', 409)('object Q7');
    const { error } = await timed(async () => {
      await deleted();
      await removeIt();
    });
    expect(sends).toBeGreaterThan(1);
    expect(deleteChangedNothing(error)).toBe(false);
  });

  it.each([true, false])('asks who holds the name before each re-send (once: %s)', async (once) => {
    const mine = 'us-east-1|2026-11-19T00:00:00.000Z';
    let holder = mine;
    const taken = {
      delete: async () => {
        holder = 'us-east-1|2026-11-20T00:00:00.000Z';
        return provider.delete('Two', GROUP_ARN, GROUP, {});
      },
    } as unknown as ResourceProvider;
    const remove = (): ReturnType<typeof deleteSupersededEntry> =>
      deleteSupersededEntry(
        { logicalId: 'Two', supersededAt: 1, state: record('AWS::S3::Bucket', 'old'), identity: mine },
        {
          provider: taken,
          region: 'us-east-1',
          maskSecrets: (text) => text,
          secretCorpora: [],
          withDeadline: (_context, send) => send(),
          stop: () => false,
          once,
          holderProvider: () => ({
            replacedSurvivorIdentity: async () => ({ kind: 'owned', identity: holder }) as const,
          }),
        }
      );
    // Loads the lazy modules, which the fake clock would outrun.
    vi.useRealTimers();
    releasedAt = 0;
    expect(await inStack(remove)).toEqual({ kind: 'deleted' });
    vi.useFakeTimers();
    reset(viaHandler('InvalidRequest'), MEASURED, Infinity);
    holder = mine;
    let outcome: unknown;
    await timed(async () => {
      await deleted();
      outcome = await remove();
    });
    expect(outcome).toMatchObject({ kind: 'failed' });
    expect(sends).toBe(1);
  });

  it.each([
    ['AWS::RDS::DBInstance', 1],
    [GROUP, 4],
  ])('with --remove-protection, a %s delete is sent %i time(s)', async (type, times) => {
    await timed(async () => {
      await deleted();
      const deletes = leavingSharedIds(provider, record(type, GROUP_ARN));
      await deletes.delete('Two', GROUP_ARN, type, {}, { removeProtection: true });
    });
    expect(sends).toBe(times);
  });

  it('leaves the object to a record that names it since the refusal', async () => {
    const state = recordsOf();
    const job = record('AWS::Glue::Job', 'job', { Name: 'job' });
    setTimeout(() => (state['New'] = { ...job, deletionPolicy: 'Retain' }), 2_000);
    let result: unknown;
    await timed(() =>
      inStack(async () => {
        await deleted();
        result = await leavingSharedIds(provider, job).delete('Two', 'job', job.resourceType, job.properties);
      }, state)
    );
    expect(sends).toBe(1);
    expect(result).toMatchObject({ handedOver: true });
  });

  it('proves nothing by a denied call after an unclear refusal', async () => {
    refusal = () =>
      sends === 1
        ? viaSdk('InvalidOperationException', 400)('object Q7')
        : viaSdk('AccessDeniedException', 400)('Access Denied');
    const { error } = await timed(async () => {
      await deleted();
      await removeIt();
    });
    expect(sends).toBe(2);
    expect(isDeleteStarted(error)).toBe(true);
  });

  it.each(['Custom::Thing', 'AWS::CloudFormation::CustomResource', 'AWS::CloudFormation::Stack'])(
    'never runs a %s delete a second time',
    async (type) => {
      await timed(async () => {
        await deleted();
        await removeIt(type);
      });
      expect(sends).toBe(1);
    }
  );
});

/** go-to-k/cdkd#10014: CloudFormation sends such a delete again, whoever changes the resource. */
describe('a Cloud Control delete refused with a conflict', () => {
  const TOTAL = DELETE_CONFLICT_RESEND_DELAYS_MS.reduce((sum, ms) => sum + ms, 0) / 1000;
  const SENDS = DELETE_CONFLICT_RESEND_DELAYS_MS.length + 1;
  const BUSY =
    'Cannot delete because cluster c currently has update u in progress (Service: Eks, Status Code: 409)';
  const conflict = viaHandler('ResourceConflict');

  // Property twin of specs/tla/busy-call/CdkdBusyCall.tla (B-create, B-create-long).
  it.each(Object.entries({ ...KEEPS, ...LETS_GO }))(
    'passes once AWS is done within the waits, after %s',
    async (_name, before) => {
      await fc.assert(
        fc.asyncProperty(fc.integer({ min: 1, max: TOTAL * 2 }), async (after) => {
          reset(conflict, BUSY, after);
          const { seconds, error } = await timed(async () => {
            await before();
            await removeIt();
          });
          expect(error === undefined).toBe(after <= TOTAL);
          if (error !== undefined) expect((error as Error).message).toContain(BUSY);
          expect(sends).toBeLessThanOrEqual(SENDS);
          expect(seconds).toBeLessThan(TOTAL + 3);
        }),
        { numRuns: 20 }
      );
    }
  );

  it.each([
    'There is an operation running on the Cluster',
    'An update is in progress for resource: c',
    'A conflicting operation is currently in progress against this resource',
  ])('waits as long for a wording the loops around it know: %s', async (text) => {
    reset(conflict, text, TOTAL - 1);
    expect((await timed(() => removeIt())).error).toBeUndefined();

    reset(conflict, text, Infinity);
    const { error } = await timed(() => removeIt());
    expect(error).toBeDefined();
    expect(sends).toBe(SENDS);
  });

  it('is not waited for again after a wait of its own', async () => {
    reset((text) => markNonRetryable(conflict(text)), 'Namespace has associated services', Infinity);
    await timed(() => removeIt());
    expect(sends).toBe(1);
  });

  it('stops once the deploy has failed', async () => {
    reset(conflict, BUSY, Infinity);
    let failed = false;
    setTimeout(() => (failed = true), 20_000);
    const scope = {
      logicalId: 'Two',
      resourceType: GROUP,
      stoppedBy: () => (failed ? 'sibling-failure' : undefined),
    } as unknown as DeferredReadinessScope;
    await timed(() =>
      withDeferredReadinessScope(scope, () =>
        leavingSharedIds(provider, record(GROUP, GROUP_ARN)).delete('Two', GROUP_ARN, GROUP, {})
      )
    );
    expect(sends).toBe(3);
  });

  it.each([
    ['a protected resource', conflict, 'Deletion protection is enabled'],
    ['a resource that holds others', conflict, 'The repository is not empty'],
    ['a conflict of an update', (text: string) =>
      new CloudControlOperationFailedError(text, GROUP, 'Two', GROUP_ARN, 'ResourceConflict', 'UPDATE'), BUSY],
  ] as [string, Make, string][])('is sent once for %s', async (_name, make, text) => {
    reset(make, text, Infinity);
    await timed(() => removeIt());
    expect(sends).toBe(1);
  });

  it('stops waiting when the run is stopped', async () => {
    reset(conflict, BUSY, Infinity);
    let stop = false;
    setTimeout(() => (stop = true), 20_000);
    const { seconds } = await timed(() =>
      endingReleaseWaits(
        () => stop,
        () => leavingSharedIds(provider, record(GROUP, GROUP_ARN)).delete('Two', GROUP_ARN, GROUP, {})
      )
    );
    expect(sends).toBe(3);
    expect(seconds).toBeLessThan(22);
  });
});

describe('the other commands that delete', () => {
  const state = (): Record<string, ResourceState> => ({
    Two: record(GROUP, GROUP_ARN),
    Policy: record(POLICY, POLICY_ARN, {}, ['Two']),
  });

  const rollback = async (
    changeType: 'CREATE' | 'UPDATE',
    replaced?: { oldResourceRetained: boolean }
  ): Promise<void> => {
    const logger = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {}, child: () => logger };
    const completed = [
      { logicalId: 'Two', changeType: 'CREATE', resourceType: GROUP, physicalId: GROUP_ARN },
      {
        logicalId: 'Policy',
        changeType,
        resourceType: POLICY,
        physicalId: POLICY_ARN,
        ...(changeType === 'UPDATE' && {
          previousState: record(POLICY, replaced ? `${POLICY_ARN}-old` : POLICY_ARN, { Old: true }),
          oldResourceRetained: false,
          ...(replaced !== undefined && { wasReplaced: true, ...replaced }),
        }),
      },
    ].map((op) => ({ provisionedBy: 'sdk', properties: {}, ...op }));
    const { failures } = await replayRollback(
      completed as unknown as CompletedOperation[],
      state(),
      'S',
      {
        region: 'us-east-1',
        logger,
        providerRegistry: {
          getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
          getProvider: () => provider,
        },
      } as unknown as RollbackExecutorContext
    );
    if (failures > 0) throw new Error('rollback failed');
  };

  /** `superseded` names what is left as an earlier deploy's old copy. */
  const destroy = async (superseded?: 'Two' | 'Policy'): Promise<void> => {
    const { [superseded ?? '']: old, ...live } = state();
    const stored = {
      version: 15,
      stackName: 'S',
      region: 'us-east-1',
      resources: old === undefined ? live : { ...live, [superseded!]: record(old.resourceType, 'new') },
      ...(old !== undefined && {
        supersededResources: [{ logicalId: superseded, supersededAt: 1, state: old }],
      }),
      outputs: {},
      lastModified: 1,
    };
    const result = await runDestroyForStack('S', stored as never, {
      stateBackend: {
        saveState: async () => '"etag"',
        loadCreateTokenLedger: async () => null,
        deleteState: async () => undefined,
        getState: async () => ({ state: stored, etag: 'e' }),
        listStacks: async () => [],
      },
      lockManager: { acquireLock: async () => true, releaseLock: async () => undefined },
      providerRegistry: { getProviderFor: () => ({ provider }) },
      baseAwsClients: {},
      baseRegion: 'us-east-1',
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
      skipConfirmation: true,
    } as never);
    if (result.errorCount > 0) throw new Error('destroy failed');
  };

  /** The old copies an earlier deploy left, at the start of the next one. */
  const carried = async (): Promise<void> => {
    const logger = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {}, child: () => logger };
    const records = { Policy: record(POLICY, 'new'), Two: record(GROUP, 'new') };
    const old = (logicalId: 'Two' | 'Policy') => ({
      logicalId,
      supersededAt: 1,
      state: state()[logicalId]!,
    });
    const entries = [old('Policy'), old('Two')];
    const host: { supersededResources?: typeof entries } = { supersededResources: [...entries] };
    const engine = Object.assign(deployEngine(), {
      logger,
      options: { finalSnapshotClients: {} },
      providerRegistry: { getProviderFor: () => ({ provider }), getProvider: () => provider },
    });
    const retry = carriedSupersededRetrier(engine as never, host, records);
    for (const entry of entries) await retry(entry);
    if (host.supersededResources !== undefined) throw new Error('an old copy is left');
  };

  it.each([
    ['a rollback of a created dependent', () => rollback('CREATE')],
    ['a rollback of an updated dependent', () => rollback('UPDATE')],
    [
      'a rollback that creates the replaced dependent again',
      () => rollback('UPDATE', { oldResourceRetained: false }),
    ],
    [
      'a rollback that returns to the kept old dependent',
      () => rollback('UPDATE', { oldResourceRetained: true }),
    ],
    ['cdkd destroy', () => destroy()],
    // Its first send comes before the dependent's delete.
    ['cdkd destroy, of an old copy,', () => destroy('Two'), 4],
    ['cdkd destroy, after an old copy of the dependent,', () => destroy('Policy')],
    ['a deploy, of the old copies it carries,', carried],
  ])('%s sends the refused delete again', async (_name, run, times = 3) => {
    // Loads the lazy modules, which the fake clock would outrun.
    vi.useRealTimers();
    releasedAt = 0;
    await run();
    vi.useFakeTimers();
    // No loop for old copies knows this wording either.
    reset(viaHandler('InvalidRequest'), 'object Q7', 13);
    const { error } = await timed(run);
    expect(error).toBeUndefined();
    expect(sends).toBe(times);

    reset(viaHandler('ResourceConflict'), 'object Q7', 60);
    const conflicted = await timed(run);
    // The next deploy sends the delete of a carried copy again.
    expect(conflicted.error === undefined).toBe(run !== carried);
    if (run !== carried) expect(sends).toBe(times + 2);
  });
});
