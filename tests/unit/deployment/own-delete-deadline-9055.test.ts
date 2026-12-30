/**
 * go-to-k/cdkd#9055: a delete no resource row of the run encloses (a replaced
 * resource's old copy, a copy an earlier deploy kept, a failed create's
 * leftover, a create only the token ledger names) runs under its own
 * `--resource-timeout`, on deploy and on destroy.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, sep } from 'node:path';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  deleteReplacedAfterCreate,
  retryDeferredReplacedDeletes,
} from '../../../src/deployment/deploy-engine/replacement.js';
import { retryCarriedSupersededResources } from '../../../src/deployment/deploy-engine/superseded-retry.js';
import {
  deleteMinTimeoutMs,
  withOwnDeleteDeadline,
} from '../../../src/deployment/own-delete-deadline.js';
import { deleteWithRollbackRetry } from '../../../src/deployment/rollback-executor/replay-retry.js';
import {
  deleteJournaledOrphans,
  settleJournaledOrphansOnSuccess,
} from '../../../src/deployment/rollback-executor/journaled-orphans.js';
import type { RollbackExecutorContext } from '../../../src/deployment/rollback-executor.js';
import { isTerminalDeleteFailure } from '../../../src/provisioning/providers/deletion-protection-compensation/flip-record.js';
import { raiseDefaultDeadline } from '../../../src/deployment/optional-resource-deadline.js';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';
import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';
import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import type { ResourceState, StackState, SupersededResourceRecord } from '../../../src/types/state.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const printed = vi.hoisted(() => ({ warn: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const fns: Record<string, unknown> = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((m: unknown) => void printed.warn.push(String(m))),
    error: vi.fn(),
  };
  fns['child'] = () => fns;
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));
vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  }),
}));

await loadProviderClasses();

const SG = 'AWS::EC2::SecurityGroup';
const REGION = 'us-east-1';
const inUse = (): Error =>
  Object.assign(new Error('resource sg-old has a dependent object'), {
    name: 'DependencyViolation',
  });
const oldSg = {
  physicalId: 'sg-old',
  resourceType: SG,
  properties: {},
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
} as unknown as ResourceState;
const entry = (): SupersededResourceRecord => ({
  logicalId: 'Sg',
  supersededAt: 1,
  state: oldSg,
});

/** Each delete takes 10 min, longer than the 1 min timeout, and is then refused. */
const slowDelete = () =>
  vi.fn(
    (_id: string, _physicalId: string) =>
      new Promise<void>((_resolve, reject) => setTimeout(() => reject(inUse()), 600_000))
  );
const providerWith = (del: ReturnType<typeof slowDelete>): ResourceProvider =>
  ({
    create: vi.fn(),
    update: vi.fn(),
    getAttribute: vi.fn(),
    delete: del,
  }) as unknown as ResourceProvider;

function engineWith(provider: ResourceProvider): DeployEngine {
  return new DeployEngine(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      getProvider: () => provider,
    } as never,
    { concurrency: 1 } as never,
    REGION
  );
}

async function settledWithin(done: Promise<unknown>, ms: number): Promise<boolean> {
  let settled = false;
  void done.then(
    () => (settled = true),
    () => (settled = true)
  );
  await vi.advanceTimersByTimeAsync(ms);
  return settled;
}

describe('a delete outside any resource row has its own --resource-timeout (#9055)', () => {
  beforeEach(() => {
    printed.warn.length = 0;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    setResolvedResourceTimeouts({ perTypeMs: { [SG]: 60_000 } }, { perTypeMs: { [SG]: 20_000 } });
  });
  afterEach(() => {
    vi.useRealTimers();
    clearResolvedResourceTimeouts();
  });

  const expectWarnedAndTimedOut = (): void => {
    expect(printed.warn.filter((l) => l.includes('has been deleting for 20s'))).toHaveLength(1);
    expect(printed.warn.join('\n')).toContain('timed out after 1m during DELETE');
  };

  it('deploy: the old copy of a resource this deploy replaced', async () => {
    const del = slowDelete();
    const provider = providerWith(del);
    const engine = engineWith(provider);
    const run = engine.replacementRun;
    run.deferredReplacedDeletes = new Map();
    const host: Pick<StackState, 'supersededResources'> = {};
    run.supersededHost = host;
    await deleteReplacedAfterCreate(
      run,
      engine.replacementDeps(),
      'Sg',
      SG,
      oldSg,
      provider,
      {},
      undefined,
      undefined,
      new Map(),
      'sdk',
      undefined
    );
    expect(del).not.toHaveBeenCalled();

    const done = retryDeferredReplacedDeletes(run, engine.replacementDeps(), 'S', {
      updated: 1,
      updatePartial: 0,
    });
    await vi.waitFor(() => expect(del).toHaveBeenCalled());
    expect(await settledWithin(done, 61_000)).toBe(true);
    expectWarnedAndTimedOut();
    expect(host.supersededResources?.map((e) => e.state.physicalId)).toEqual(['sg-old']);
    expect(run.replacedOldMaySurvive.get('Sg')).toBe('unconfirmed');
    // Nothing is re-sent behind the timeout.
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(del).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    'deploy: a copy an earlier deploy kept (waitInUse %s)',
    async (waitInUse) => {
      const del = slowDelete();
      const engine = engineWith(providerWith(del));
      const e = entry();
      const host: Pick<StackState, 'supersededResources'> = { supersededResources: [e] };
      const done = retryCarriedSupersededResources(engine, host, [e], {}, { waitInUse });
      await vi.waitFor(() => expect(del).toHaveBeenCalled());
      expect(await settledWithin(done, 61_000)).toBe(true);
      expectWarnedAndTimedOut();
      expect(host.supersededResources).toEqual([e]);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(del).toHaveBeenCalledTimes(1);
    }
  );

  function destroy(state: StackState, provider: unknown, extra: Record<string, unknown> = {}) {
    const deleteState = vi.fn(async () => undefined);
    const saveState = vi.fn(async (..._args: unknown[]) => '"e"');
    const done = runDestroyForStack('S', state, {
      stateBackend: {
        getState: vi.fn(async () => ({ state, etag: 'e' })),
        saveState,
        deleteState,
        listStacks: vi.fn(async () => []),
        loadCreateTokenLedger: vi.fn(async () => null),
        earlierStateResources: vi.fn(async () => []),
        listRawKeys: vi.fn(async () => []),
        getRawObject: vi.fn(async () => null),
        prefix: 'cdkd',
        saveCreateTokenLedger: vi.fn(async () => undefined),
        ...((extra['stateBackend'] as object | undefined) ?? {}),
      },
      lockManager: { acquireLock: vi.fn(async () => true), releaseLock: vi.fn(async () => undefined) },
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
      baseAwsClients: {},
      baseRegion: REGION,
      stateBucket: 'b',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
      skipConfirmation: true,
      ...(extra['noEchoReresolver'] !== undefined && {
        noEchoReresolver: extra['noEchoReresolver'],
      }),
    } as unknown as Parameters<typeof runDestroyForStack>[2]);
    return { done, deleteState, saveState };
  }

  const stackState = (extra: Partial<StackState>): StackState => ({
    version: 8,
    stackName: 'S',
    region: REGION,
    resources: {},
    outputs: {},
    lastModified: 1,
    ...extra,
  });

  it('destroy: a superseded copy', async () => {
    const del = slowDelete();
    const { done, deleteState } = destroy(
      stackState({ supersededResources: [entry()] }),
      providerWith(del)
    );
    await vi.waitFor(() => expect(del).toHaveBeenCalled());
    expect(await settledWithin(done, 61_000)).toBe(true);
    expect((await done).errorCount).toBe(1);
    expectWarnedAndTimedOut();
    expect(deleteState).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(del).toHaveBeenCalledTimes(1);
  });

  it('destroy: a create only the token ledger names', async () => {
    const EFS = 'AWS::EFS::FileSystem';
    setResolvedResourceTimeouts({ perTypeMs: { [EFS]: 60_000 } }, { perTypeMs: { [EFS]: 20_000 } });
    const del = slowDelete();
    const provider = { ...providerWith(del), findByCreateToken: vi.fn(async () => ['fs-1']) };
    const { done, deleteState } = destroy(
      stackState({ resources: { Q: { ...oldSg, physicalId: 'q', resourceType: 'AWS::SQS::Queue' } } }),
      {
        ...provider,
        delete: vi.fn((id: string, physicalId: string) =>
          physicalId === 'fs-1' ? del(id, physicalId) : Promise.resolve()
        ),
      },
      {
        stateBackend: {
          loadCreateTokenLedger: vi.fn(async () => ({
            ledgerVersion: 1,
            nonce: 'n',
            stateRecorded: true,
            sent: { Fs: { base: 'Fs', token: 'tok', firstSentAt: 1 } },
          })),
        },
        noEchoReresolver: { templateOf: () => ({ Resources: { Fs: { Type: EFS } } }) },
      }
    );
    await vi.waitFor(() => expect(del).toHaveBeenCalled());
    expect(await settledWithin(done, 61_000)).toBe(true);
    expectWarnedAndTimedOut();
    expect(deleteState).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "a failed create's journaled leftover (ownDeadline %s)",
    async (ownDeadline) => {
      const del = slowDelete();
      const provider = providerWith(del);
      const op = {
        logicalId: 'Sg',
        changeType: 'CREATE',
        resourceType: SG,
        physicalId: 'sg-old',
        physicalIdRecoveredFromError: true,
        attemptedProperties: {},
        provisionedBy: 'sdk',
      };
      const segment = { timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [], failedOperations: [op] };
      const logger = { debug: vi.fn(), info: vi.fn(), error: vi.fn(), warn: (m: string) => void printed.warn.push(m) };
      const done = deleteJournaledOrphans(
        { segments: [{ segment, ops: [op] }], count: 1 } as never,
        {},
        'S',
        undefined,
        {
          providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
          region: REGION,
          logger,
        } as unknown as RollbackExecutorContext,
        { ownDeadline }
      );
      await vi.waitFor(() => expect(del).toHaveBeenCalled());
      // Without it (a leftover deleted inside a create's row) the row's deadline is the one.
      expect(await settledWithin(done, 61_000)).toBe(ownDeadline);
      if (!ownDeadline) return;
      expect((await done).failures).toBe(1);
      expectWarnedAndTimedOut();
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(del).toHaveBeenCalledTimes(1);
    }
  );

  const journalOf = (logicalId: string) => ({
    journalVersion: 1,
    stackName: 'S',
    region: REGION,
    segments: [
      {
        timestamp: 1,
        reason: 'no-rollback-failure',
        initialDeploy: false,
        operations: [],
        failedOperations: [
          {
            logicalId,
            changeType: 'CREATE',
            resourceType: SG,
            physicalId: 'sg-old',
            physicalIdRecoveredFromError: true,
            createdResourceIdentity: 'token',
            attemptedProperties: {},
            provisionedBy: 'sdk',
          },
        ],
      },
    ],
  });

  const deployEntry = (provider: ResourceProvider): Promise<unknown> => {
    const engine = engineWith(provider);
    const run = engine.replacementRun;
    run.deferredReplacedDeletes = new Map();
    run.supersededHost = {};
    return deleteReplacedAfterCreate(
      run,
      engine.replacementDeps(),
      'Sg',
      SG,
      oldSg,
      provider,
      {},
      undefined,
      undefined,
      new Map(),
      'sdk',
      undefined
    ).then(() =>
      retryDeferredReplacedDeletes(run, engine.replacementDeps(), 'S', { updated: 1, updatePartial: 0 })
    );
  };
  const settleEntry = (provider: ResourceProvider): Promise<unknown> =>
    settleJournaledOrphansOnSuccess({
      stackInstanceId: undefined,
      stateBackend: {
        loadRollbackJournal: vi.fn(async () => journalOf('Sg')),
        reduceRollbackJournalToFailedOperations: vi.fn(async () => 1),
        markRollbackJournalSuperseded: vi.fn(async () => undefined),
        dropRollbackJournalFailedOperations: vi.fn(async () => 1),
      } as never,
      stackName: 'S',
      region: REGION,
      stateResources: {},
      rollbackOrphans: undefined,
      newerOperations: [],
      foreignHolder: async () => undefined,
      ctx: {
        providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
        region: REGION,
        logger: { debug: vi.fn(), info: vi.fn(), error: vi.fn(), warn: (m: string) => void printed.warn.push(m) },
      } as unknown as RollbackExecutorContext,
      logger: { debug: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn() } as never,
    });
  /** Every command path that sends such a delete, entered where the command enters it. */
  const ENTRIES: Record<string, (provider: ResourceProvider) => Promise<unknown>> = {
    'deploy: replaced by this deploy': deployEntry,
    'deploy: kept by an earlier deploy': (provider) => {
      const e = entry();
      return retryCarriedSupersededResources(
        engineWith(provider),
        { supersededResources: [e] },
        [e],
        {},
        { waitInUse: true }
      );
    },
    'deploy: journaled leftover': settleEntry,
    'destroy: superseded copy': (provider) =>
      destroy(stackState({ supersededResources: [entry()] }), provider).done,
    'destroy: journaled leftover': (provider) =>
      destroy(stackState({}), provider, {
        stateBackend: {
          loadRollbackJournal: vi.fn(async () => journalOf('Sg')),
          dropRollbackJournalFailedOperations: vi.fn(async () => 1),
          deleteRollbackJournal: vi.fn(async () => undefined),
        },
      }).done,
    'destroy: token ledger': (provider) =>
      destroy(
        stackState({ resources: { Q: { ...oldSg, physicalId: 'q', resourceType: 'AWS::SQS::Queue' } } }),
        provider,
        {
          stateBackend: {
            loadCreateTokenLedger: vi.fn(async () => ({
              ledgerVersion: 1,
              nonce: 'n',
              stateRecorded: true,
              sent: { Fs: { base: 'Fs', token: 'tok', firstSentAt: 1 } },
            })),
          },
          noEchoReresolver: {
            templateOf: () => ({ Resources: { Fs: { Type: 'AWS::EFS::FileSystem' } } }),
          },
        }
      ).done,
  };

  it.each(Object.keys(ENTRIES))(
    '%s: a bare --resource-timeout ends it, but not before the provider minimum',
    async (name) => {
      setResolvedResourceTimeouts({ globalMs: 60_000 }, { globalMs: 20_000 });
      const del = slowDelete();
      const provider = {
        ...providerWith(del),
        delete: vi.fn((id: string, physicalId: string) =>
          physicalId === 'q' ? Promise.resolve() : del(id, physicalId)
        ),
        findByCreateToken: vi.fn(async () => ['fs-1']),
        resourceIdentity: vi.fn(async () => 'token'),
        getMinResourceTimeoutMs: () => 120_000,
      } as unknown as ResourceProvider;
      const done = ENTRIES[name]!(provider);
      await vi.waitFor(() => expect(del).toHaveBeenCalled());
      expect(await settledWithin(done, 119_000)).toBe(false);
      expect(await settledWithin(done, 3_000)).toBe(true);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(del).toHaveBeenCalledTimes(1);
    }
  );

  it("destroy: a custom resource's old copy that timed out is not sent again, and stays recorded", async () => {
    const CR = 'Custom::Thing';
    setResolvedResourceTimeouts({ perTypeMs: { [CR]: 60_000 } }, { globalMs: 20_000 });
    const del = slowDelete();
    const e: SupersededResourceRecord = { ...entry(), state: { ...oldSg, resourceType: CR } };
    const { done, deleteState } = destroy(stackState({ supersededResources: [e] }), providerWith(del));
    await vi.waitFor(() => expect(del).toHaveBeenCalled());
    expect(await settledWithin(done, 61_000)).toBe(true);
    expect((await done).errorCount).toBe(1);
    expect(printed.warn.join('\n')).toContain('timed out after 1m during DELETE');
    expect(deleteState).not.toHaveBeenCalled();
    expect(del).toHaveBeenCalledTimes(1);
  });

  describe('the rollback delete loop under a deadline', () => {
    const throttled = (): Error =>
      Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
    const target = {
      logicalId: 'Sg',
      resourceType: SG,
      region: REGION,
      minTimeoutMs: 0,
      label: 'Sg',
      warn: () => undefined,
    };
    const loop = (removeProtection: boolean) => {
      const final: boolean[] = [];
      const attempt = vi.fn(async () => {
        final.push(isTerminalDeleteFailure(throttled()));
        throw throttled();
      });
      const done = withOwnDeleteDeadline(target, () =>
        deleteWithRollbackRetry({}, attempt, 'Sg', {
          logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
          isInterrupted: undefined,
          mask: (t: string) => t,
          removeProtection,
        })
      );
      done.catch(() => undefined);
      return { done, attempt, final };
    };

    it('with --remove-protection, the last attempt that fits is told it is final', async () => {
      setResolvedResourceTimeouts({ perTypeMs: { [SG]: 9_000 } }, { perTypeMs: { [SG]: 1_000 } });
      const { done, attempt, final } = loop(true);
      expect(await settledWithin(done, 60_000)).toBe(true);
      await expect(done).rejects.toThrow('Rate exceeded');
      expect(attempt).toHaveBeenCalledTimes(2);
      expect(final).toEqual([false, true]);
    });

    it('spends its whole budget inside a long enough deadline', async () => {
      const { done, attempt, final } = loop(true);
      expect(await settledWithin(done, 59_000)).toBe(true);
      expect(attempt).toHaveBeenCalledTimes(4);
      expect(final).toEqual([false, false, false, true]);
    });

    it('without it, starts no attempt after the deadline', async () => {
      setResolvedResourceTimeouts({ perTypeMs: { [SG]: 4_000 } }, { perTypeMs: { [SG]: 1_000 } });
      const { done, attempt } = loop(false);
      await settledWithin(done, 60_000);
      await expect(done).rejects.toThrow('timed out after 4s');
      expect(attempt).toHaveBeenCalledTimes(1);
    });
  });

  describe('the budget', () => {
    const limitOf = async (minTimeoutMs = 0): Promise<number> => {
      const start = Date.now();
      const done = withOwnDeleteDeadline(
        { logicalId: 'X', resourceType: SG, region: REGION, minTimeoutMs, label: 'X', warn: () => undefined },
        () => new Promise<void>(() => undefined)
      );
      let at = 0;
      done.catch(() => (at = Date.now() - start));
      for (let i = 0; i < 100 && at === 0; i++) await vi.advanceTimersByTimeAsync(60_000);
      return at;
    };

    it('is 30 minutes by default, or the provider minimum when longer', async () => {
      clearResolvedResourceTimeouts();
      expect(await limitOf()).toBe(1_800_000);
      expect(await limitOf(3_600_000)).toBe(3_600_000);
    });

    it('takes a bare value, still floored by the provider minimum; a per-type value wins', async () => {
      setResolvedResourceTimeouts({ globalMs: 600_000 });
      expect(await limitOf()).toBe(600_000);
      expect(await limitOf(3_600_000)).toBe(3_600_000);
      setResolvedResourceTimeouts({ globalMs: 600_000, perTypeMs: { [SG]: 900_000 } });
      expect(await limitOf(3_600_000)).toBe(900_000);
    });

    it('lets a Cloud Control delete raise the default, never a value the user set', async () => {
      const ends = async (): Promise<boolean> => {
        const done = withOwnDeleteDeadline(
          { logicalId: 'X', resourceType: SG, region: REGION, minTimeoutMs: 0, label: 'X', warn: () => undefined },
          async () => {
            raiseDefaultDeadline('DELETE', SG, 7_200_000);
            await new Promise((resolve) => setTimeout(resolve, 7_000_000));
          }
        );
        await settledWithin(done, 7_100_000);
        return done.then(
          () => true,
          () => false
        );
      };
      clearResolvedResourceTimeouts();
      expect(await ends()).toBe(true);
      setResolvedResourceTimeouts({ globalMs: 600_000 });
      expect(await ends()).toBe(false);
    });

    it("counts the SDK provider's minimum for a Cloud Control delete that may hand off", () => {
      const sdk = { getMinResourceTimeoutMs: () => 3_600_000 };
      const getProviderFor = vi.fn(() => ({ provider: sdk }));
      const min = (provisionedBy: 'sdk' | 'cc-api', resourceType: string): number =>
        deleteMinTimeoutMs({
          providerRegistry: { getProviderFor } as never,
          provider: {},
          resourceType,
          provisionedBy,
          context: { removeProtection: true, deletionPolicy: 'Delete' },
        });
      expect(min('cc-api', 'AWS::RDS::DBInstance')).toBe(3_600_000);
      expect(min('sdk', 'AWS::RDS::DBInstance')).toBe(0);
      expect(min('cc-api', 'AWS::SQS::Queue')).toBe(0);
    });
  });
});

/**
 * The class: every provider delete the deploy, destroy or rollback code sends.
 * `own` runs under `withOwnDeleteDeadline`; `row` runs only inside a resource
 * row's deadline; `rollback` keeps its own retries by design (#8836). A new
 * call site fails until classified here.
 */
const DELETE_SITES: Record<string, 'own' | 'row' | 'rollback' | 'forwards'> = {
  'src/cli/commands/destroy-runner/delete-resource.ts': 'row',
  'src/cli/commands/destroy-runner/ledger-only-creates.ts': 'own',
  'src/deployment/deploy-engine/delete.ts': 'row',
  'src/deployment/deploy-engine/replacement/delete-first.ts': 'row',
  'src/deployment/deploy-engine/replacement/delete-replaced.ts': 'own',
  'src/deployment/deploy-engine/update-in-place/replace-fallback.ts': 'row',
  'src/deployment/deploy-engine/update-replace/create-first.ts': 'row',
  'src/deployment/deploy-engine/update-replace/recreate.ts': 'row',
  // Every rollback delete; a failed CREATE's (`replay-failed.ts`) is `own`, asserted below.
  'src/deployment/rollback-executor/delete-gate.ts': 'rollback',
  // Its callers supply the deadline: `withDeadline` is a required input.
  'src/deployment/superseded-resources.ts': 'own',
  // Sends for the sites above, inside their deadline.
  'src/deployment/same-id-holder.ts': 'forwards',
};

describe('every provider delete call site has a deadline decision (#9055)', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : name.endsWith('.ts') ? [path] : [];
    });

  it('is classified, one call per file, and an `own` site uses the shared deadline', () => {
    const found: Record<string, number> = {};
    for (const file of [...files(join(root, 'src/deployment')), ...files(join(root, 'src/cli'))]) {
      const text = readFileSync(file, 'utf8');
      // Any receiver: a provider's `delete` takes several arguments, a Map's or Set's takes one.
      const calls = [...text.matchAll(/\??\.delete\(\s*[^(),;]+,/g)];
      if (calls.length === 0) continue;
      const rel = relative(root, file).split(sep).join('/');
      found[rel] = calls.length;
      if (DELETE_SITES[rel] === 'own') {
        expect(text, rel).toMatch(/withOwnDeleteDeadline\(|input\.withDeadline\(/);
      }
    }
    expect(found).toEqual(Object.fromEntries(Object.keys(DELETE_SITES).map((f) => [f, 1])));
  });

  it("the rollback's failed-CREATE delete runs its gated send under the shared deadline", () => {
    const text = readFileSync(join(root, 'src/deployment/rollback-executor/replay-failed.ts'), 'utf8');
    expect(text).toMatch(/const sendFailedCreateDelete = gatedDeleteSend\(/);
    expect(text).toMatch(/withOwnDeleteDeadline\([\s\S]*?sendFailedCreateDelete/);
  });
});
