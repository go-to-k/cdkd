import { describe, it, expect, vi, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

/**
 * Issue #1348 class, reached through a new door (#2053 / #1952 review round 3).
 *
 * `runDestroyForStack`'s `finally` used to remove its SIGINT handler FIRST and
 * release the stack lock LAST. At the time, `destroy.ts` / `state.ts` registered
 * no handler of their own (issue #2117 has since given them one), so from that
 * removal until the release resolved the command had NO
 * SIGINT handler while still holding the lock — and the provider-side interrupt
 * watch, armed by any DynamoDB / CustomResource / ELBv2 / CloudMap wait earlier
 * in the run, answers a Ctrl-C with a last-listener force-quit. The process
 * exited 130 and the release never ran: the lock sat for its full 30-minute TTL.
 * On `cdkd destroy --all` the watch stays armed across stacks, so every later
 * stack inherited it.
 *
 * The ordering is the fix and the ordering is what these pin. This file's twin
 * rule is already stated in the same source at the strong-ref refusal path:
 * "Release FIRST, remove the listener LAST: while the release round-trip is in
 * flight the handler stays armed."
 */

// STABLE spies, not a per-call factory: since issue #2168 a failed release is
// reported by a WARNING rather than by a throw, so the warning is the only
// evidence the failure happened at all -- and a fresh mock per `getLogger()`
// call cannot be asserted on.
const logs = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...logs, child: () => logs }),
}));

// Keep the import graph light: the runner only touches these on the
// cross-region path, which these tests never exercise.
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));
// ONE renderer object for the whole module, so a case can make `stop()` throw.
// The inline-factory form returns a fresh object per call, which no test can
// reach.
vi.mock('../../../src/utils/live-renderer.js', () => {
  const renderer = {
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  };
  return { getLiveRenderer: () => renderer };
});

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { getLiveRenderer } from '../../../src/utils/live-renderer.js';
import { InterruptedWaitError } from '../../../src/provisioning/interrupt-watch.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const REGION = 'us-east-1';

/**
 * A logical id carrying the classifier's own needle.
 *
 * Not a contrived name: `HandleNotFoundException` is an ordinary thing to call
 * a construct, and the interrupt message interpolates it verbatim.
 */
const NEEDLE_LOGICAL_ID = 'HandleNotFoundException';

function makeState(logicalId: string): StackState {
  const resource: ResourceState = {
    physicalId: 'phys-id',
    resourceType: 'AWS::DynamoDB::Table',
    properties: {},
    attributes: {},
    dependencies: [],
  };
  return {
    version: 8,
    stackName: 'TestStack',
    region: REGION,
    resources: { [logicalId]: resource },
    outputs: {},
    lastModified: 1,
  };
}

function makeCtx(mockProviderDelete: ReturnType<typeof vi.fn>, current: StackState = makeState('Table')) {
  const saveState = vi.fn().mockResolvedValue('"etag"');
  const deleteState = vi.fn().mockResolvedValue(undefined);
  return {
    saveState,
    deleteState,
    ctx: {
      stateBackend: {
        saveState,
        // go-to-k/cdkd#7710: no create-token ledger.
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState,
        // The under-lock re-read (#5220) sees the same record this run
        // started with by default -- nothing changed -- unless a case
        // overrides it to exercise a divergent re-read.
        getState: vi.fn().mockResolvedValue({ state: current, etag: 'e' }),
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn(),
      } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: mockProviderDelete } }),
      } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      skipConfirmation: true,
    },
  };
}

describe('runDestroyForStack releases the lock BEFORE unregistering its SIGINT handler', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** SIGINT listeners present at the moment `releaseLock` was entered. */
  function ctxObservingRelease(): {
    ctx: ReturnType<typeof makeCtx>['ctx'];
    listenersDuringRelease: () => readonly unknown[];
    releaseLock: ReturnType<typeof vi.fn>;
  } {
    let observed: readonly unknown[] = [];
    const releaseLock = vi.fn().mockImplementation(() => {
      observed = [...process.listeners('SIGINT')];
      return Promise.resolve(undefined);
    });
    const base = makeCtx(vi.fn().mockResolvedValue(undefined));
    return {
      ctx: {
        ...base.ctx,
        lockManager: {
          acquireLock: vi.fn().mockResolvedValue(true),
          releaseLock,
        } as unknown as LockManager,
      },
      listenersDuringRelease: () => observed,
      releaseLock,
    };
  }

  it('keeps its handler armed for the whole release round-trip', async () => {
    // THE fence. Pre-fix `observed` was empty: the handler was already gone
    // while the lock was still held, which is the window a Ctrl-C force-quit
    // into and stranded the lock.
    const before = process.listeners('SIGINT');
    const { ctx, listenersDuringRelease, releaseLock } = ctxObservingRelease();

    await runDestroyForStack('TestStack', makeState('Table'), ctx);

    expect(releaseLock).toHaveBeenCalledOnce();
    const during = listenersDuringRelease();
    // Exactly one listener MORE than the harness started with — the runner's
    // own graceful handler, still registered.
    expect(during.length).toBe(before.length + 1);
  });

  it('a FAILING release warns instead of failing the destroy (issue #2168)', async () => {
    // Since #2168 `releaseLock` RAISES rather than silently dropping its
    // ownership condition -- a 409 / 503 / throttle now reaches the caller.
    // This site sits in the main `finally`, so an uncaught throw here would
    // replace a real destroy error and, on a successful destroy, abort a
    // `--all` run at the first stack over a lock that lapses on its own.
    const mockProviderDelete = vi.fn().mockResolvedValue(undefined);
    const { ctx, deleteState } = makeCtx(mockProviderDelete);
    const releaseLock = vi.fn().mockRejectedValue(new Error('SlowDown'));
    (ctx.lockManager as unknown as { releaseLock: unknown }).releaseLock = releaseLock;

    const result = await runDestroyForStack('TestStack', makeState('Table'), ctx);

    expect(releaseLock).toHaveBeenCalledOnce();
    // The destroy itself still succeeded and still cleaned up its state.
    expect(result.errorCount).toBe(0);
    expect(result.interrupted).toBe(false);
    expect(mockProviderDelete).toHaveBeenCalledOnce();
    expect(deleteState).toHaveBeenCalled();
  });

  it('...and removes it once the release has resolved', async () => {
    // The other half: keeping it armed must not mean leaking it. One leaked
    // handler per stack would also keep the shared interrupt watch from ever
    // being the last listener, silently disabling its force-quit.
    const before = process.listeners('SIGINT');
    const { ctx } = ctxObservingRelease();

    await runDestroyForStack('TestStack', makeState('Table'), ctx);

    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('removes it even when a RENDERER teardown throws, and still releases', async () => {
    // The nested `try` opens at `renderer.stop()`, not at the release.
    // `stop()` writes to stdout and can throw EPIPE on a closed pipe, and
    // covering only the release produced the exact double-badness the block's
    // own comment argues against: measured `threw=EPIPE releaseLock=0
    // leakedListeners=1` — lock stranded AND handler leaked.
    const before = process.listeners('SIGINT');
    const { ctx, releaseLock } = ctxObservingRelease();
    const renderer = getLiveRenderer() as unknown as { stop: ReturnType<typeof vi.fn> };
    renderer.stop.mockImplementationOnce(() => {
      throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    });

    // The destroy itself SUCCEEDS: a teardown write failing after every delete
    // has landed is not a destroy failure, and turning it into one would fail a
    // run whose resources are all gone.
    await runDestroyForStack('TestStack', makeState('Table'), ctx);

    // Neither half may be sacrificed to the other. The enclosing `finally`
    // protects the listener; only the catch around `stop()` protects the lock.
    expect(releaseLock).toHaveBeenCalledOnce();
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('reports interrupted=true when the Ctrl-C lands DURING the release of a PRESERVED stack', async () => {
    // THE round-4 regression, in the reviewer's own probe shape.
    //
    // `result.interrupted` is assigned once inside the `try`, after the level
    // loop. Keeping `sigintHandler` armed across the renderer teardown, the
    // state flush and the lock release — which is what fixed the stranded lock
    // — moved a whole class of signals to AFTER that read, so
    // `lock.interrupted` flipped too late and the flag stayed false.
    // `destroy.ts` read exactly that flag to decide whether to stop, and
    // registered no SIGINT handler of its own, so `--all` went on to delete
    // the NEXT STACK after the user asked it to stop. The outer `finally`'s
    // `result.interrupted ||= lock.interrupted && statePreserved` re-sync is
    // what covers that window, and it is what this case pins.
    //
    // The ordering pinned elsewhere in this file is still the fix for the
    // STRANDED LOCK, which is what the file is about. The `--all`-kept-going
    // half is now the command handler's (issue #2117): `destroy.ts` /
    // `state.ts` hold one for their whole run, so the loop no longer depends on
    // a flag the runner may have read too early.
    //
    // The stack here PRESERVES its state (the delete fails), and that premise is
    // load-bearing rather than incidental. The re-sync is gated on it: a stack
    // whose state was DELETED completed with nothing left to re-run, so a signal
    // in this same window must NOT mark it interrupted — the caller ORs that
    // flag straight into its terminal verdict, and the ungated form exited 2
    // with "State preserved — re-run 'cdkd destroy' to finish" over a destroy
    // that had fully completed, with the state file already gone. This case used
    // to use a CLEAN destroy and therefore pinned exactly that wrong answer; the
    // deleted-state twin now lives in `destroy-runner-sigint.test.ts`.
    const base = makeCtx(vi.fn().mockRejectedValue(new Error('delete blew up')));
    const ctx = {
      ...base.ctx,
      lockManager: {
        acquireLock: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockImplementation(() => {
          // Fire only the runner's own handler — the one it still has armed at
          // this point — so the harness's SIGINT handling is untouched.
          for (const listener of process.listeners('SIGINT')) {
            (listener as unknown as () => void)();
          }
          return Promise.resolve(undefined);
        }),
      } as unknown as LockManager,
    };

    const result = await runDestroyForStack('TestStack', makeState('Table'), ctx);

    // The premise: state preserved, so there really is work left to re-run.
    expect(result.errorCount).toBe(1);
    expect(base.deleteState).not.toHaveBeenCalled();
    expect(result.interrupted).toBe(true);
  });

  it('INVERTED CONTROL — an uninterrupted destroy still reports interrupted=false', async () => {
    // `||=` only ever turns false into true, and this is what stops the re-sync
    // being a constant. Without it the case above passes with
    // `result.interrupted = true` hard-coded.
    const { ctx } = ctxObservingRelease();

    const result = await runDestroyForStack('TestStack', makeState('Table'), ctx);

    expect(result.interrupted).toBe(false);
  });

  it('removes it even when the release THROWS', async () => {
    // Without the inner `finally` a failing release leaks the handler, and the
    // leak is worse than the failure: it is per stack on a `--all` run.
    //
    // This used to assert that the rejection PROPAGATED. Issue #2168 changed
    // that deliberately -- `releaseLock` now raises on failures it used to
    // absorb, and letting one out of here would replace a real destroy error
    // and abort a `--all` run over a lock that lapses on its own -- so the
    // assertion moves to what this test was written to fence: the handler.
    const before = process.listeners('SIGINT');
    const base = makeCtx(vi.fn().mockResolvedValue(undefined));
    const ctx = {
      ...base.ctx,
      lockManager: {
        acquireLock: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockRejectedValue(new Error('S3 DeleteObject failed')),
      } as unknown as LockManager,
    };

    await expect(runDestroyForStack('TestStack', makeState('Table'), ctx)).resolves.toBeDefined();

    // Assert the failure was OBSERVED. Without this the rejecting-release
    // fixture proves nothing: the inner catch makes the throw invisible, so
    // the test becomes byte-equivalent to its resolved-release sibling and
    // stops discriminating anything -- which is what a review round found it
    // had silently become.
    expect(logs.warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'Failed to release lock'
    );
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('removes it when the LOGGING throws, the one path left that reaches the finally', async () => {
    // Since the release is caught, nothing else in that inner `try` can throw
    // -- which means the inner `finally` had become indistinguishable from
    // code inlined at the end of the try, and every test here passed with it
    // emptied. This is the remaining live path, and it is not hypothetical:
    // this repo has measured `threw=EPIPE releaseLock=0 leakedListeners=1`
    // from stdout under `--verbose | head`.
    const before = process.listeners('SIGINT');
    const { ctx } = makeCtx(vi.fn().mockResolvedValue(undefined));
    logs.debug.mockImplementation((msg: unknown) => {
      if (String(msg).includes('Releasing lock')) throw new Error('EPIPE: broken pipe');
    });

    try {
      await expect(runDestroyForStack('TestStack', makeState('Table'), ctx)).rejects.toThrow(
        /EPIPE/
      );
      expect(process.listeners('SIGINT')).toEqual(before);
    } finally {
      logs.debug.mockReset();
    }
  });
  it('releases the lock when the nested-child secret-principal WARNING throws (EPIPE on stderr)', async () => {
    // The warning is computed from the record the lock now protects, so it
    // runs with the lock HELD; it used to run before the main `try`, where a
    // throw (stderr closed under `2>&1 | head`) stranded the lock for its TTL
    // and leaked the SIGINT listener.
    const before = process.listeners('SIGINT');
    const { ctx, releaseLock } = ctxObservingRelease();
    const child = {
      ...makeState('Q'),
      resources: {
        Q: {
          physicalId: 'p',
          resourceType: 'AWS::IAM::Policy',
          properties: { PolicyName: 'p', Roles: ['{{resolve:secretsmanager:n:SecretString:r::}}'] },
          attributes: {},
          dependencies: [],
        },
      },
      parentStack: 'Parent',
    } as unknown as StackState;
    // Under-lock re-read (#5220): the same child record, so it must not
    // pre-empt the WARNING throw this case is actually about.
    (ctx.stateBackend.getState as ReturnType<typeof vi.fn>).mockResolvedValue({
      state: child,
      etag: 'e',
    });
    logs.warn.mockImplementation((msg: unknown) => {
      if (String(msg).includes('destroy it through its parent stack')) {
        throw new Error('EPIPE: broken pipe');
      }
    });

    try {
      await expect(
        runDestroyForStack('Parent~Child', child, {
          ...ctx,
          resolveSecretDerivedPrincipals: {},
        } as typeof ctx)
      ).rejects.toThrow(/EPIPE/);
      expect(releaseLock).toHaveBeenCalledOnce();
      expect(process.listeners('SIGINT')).toEqual(before);
    } finally {
      logs.warn.mockReset();
    }
  });

  it('drains a pending incremental state write BEFORE releasing, even when the loop throws', async () => {
    // A throw between scheduling a per-resource persist and the in-`try`
    // flush leaves that write pending; the release step must await it, or the
    // write lands after the lock is gone (issue #804's chain).
    const order: string[] = [];
    const base = makeCtx(vi.fn().mockResolvedValue(undefined));
    const ctx = {
      ...base.ctx,
      stateBackend: {
        ...base.ctx.stateBackend,
        saveState: vi.fn(
          () =>
            new Promise((resolve) =>
              setTimeout(() => {
                order.push('save');
                resolve('"etag"');
              }, 20)
            )
        ),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn(async () => {
          order.push('release');
        }),
      } as unknown as LockManager,
    };
    // B (depends on A) is deleted first and schedules a persist; A's delete,
    // dispatched once B's settles, then throws out of the delete walk.
    const state = makeState('A');
    state.resources['B'] = { ...state.resources['A']!, dependencies: ['A'] };
    let armed = false;
    const recordA = state.resources['A']!;
    const deletionPolicyA = recordA.deletionPolicy;
    Object.defineProperty(recordA, 'deletionPolicy', {
      get() {
        if (armed) throw new Error('EPIPE: broken pipe');
        return deletionPolicyA;
      },
    });
    // Under-lock re-read (#5220): the same two-resource record, so it must
    // not pre-empt the mid-loop EPIPE throw this case is actually about.
    (ctx.stateBackend.getState as ReturnType<typeof vi.fn>).mockResolvedValue({
      state,
      etag: 'e',
    });
    // Armed by B's resource line (its delete settled), so only the walk's
    // dispatch of A reads A's policy after it.
    logs.info.mockImplementation((msg: unknown) => {
      const line = String(msg);
      if (/\bB\b/.test(line) && line.includes('AWS::DynamoDB::Table')) armed = true;
    });

    try {
      await expect(runDestroyForStack('TestStack', state, ctx)).rejects.toThrow(/EPIPE/);
    } finally {
      logs.info.mockReset();
    }

    expect(order).toEqual(['save', 'release']);
  });

  /**
   * The strong-ref refusal path (go-to-k/cdkd#2174): a consumer that appears
   * between the pre-flight scan and the under-lock one makes the runner release
   * on its own path, before the main `try` opens. It owes the same ordering.
   */
  function producerState(): StackState {
    return { ...makeState('Table'), outputs: { Out: 'v' } };
  }

  function strongRefRefusalCtx(releaseImpl: () => Promise<undefined>) {
    const base = makeCtx(vi.fn().mockResolvedValue(undefined));
    const releaseLock = vi.fn().mockImplementation(releaseImpl);
    const consumerState = {
      ...makeState('Other'),
      stackName: 'Consumer',
      imports: [{ sourceStack: 'TestStack', sourceRegion: REGION, exportName: 'Out' }],
    };
    return {
      releaseLock,
      ctx: {
        ...base.ctx,
        stateBackend: {
          ...base.ctx.stateBackend,
          // Pre-flight scan: no consumers. Under-lock scan: one.
          listStacks: vi
            .fn()
            .mockResolvedValueOnce([])
            .mockResolvedValue([{ stackName: 'Consumer', region: REGION }]),
          // The producer's OWN under-lock re-read (#5220) must see its own
          // unchanged record; `scanActiveConsumers` separately reads the
          // CONSUMER's record by its own name. Same mock, keyed on which
          // stack is asked for.
          getState: vi.fn(async (name: string) =>
            name === 'Consumer'
              ? { state: consumerState, etag: '"e"' }
              : { state: producerState(), etag: 'e' }
          ),
        } as unknown as S3StateBackend,
        lockManager: {
          acquireLock: vi.fn().mockResolvedValue(true),
          releaseLock,
        } as unknown as LockManager,
      },
    };
  }

  it('the strong-ref REFUSAL keeps the handler armed across its release, then removes it', async () => {
    const before = process.listeners('SIGINT');
    let during = -1;
    const { ctx, releaseLock } = strongRefRefusalCtx(async () => {
      during = process.listeners('SIGINT').length;
      return undefined;
    });

    await expect(runDestroyForStack('TestStack', producerState(), ctx)).rejects.toThrow(
      /Consumer/
    );

    expect(releaseLock).toHaveBeenCalledOnce();
    expect(during).toBe(before.length + 1);
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('a FAILING strong-ref release warns with its own wording and the refusal still surfaces', async () => {
    logs.warn.mockClear();
    const before = process.listeners('SIGINT');
    const { ctx } = strongRefRefusalCtx(async () => {
      throw new Error('SlowDown');
    });

    await expect(runDestroyForStack('TestStack', producerState(), ctx)).rejects.toThrow(
      /Consumer/
    );

    expect(logs.warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'Failed to release lock after strong-ref refusal/failure: '
    );
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('a FAILING main release warns naming the stack', async () => {
    logs.warn.mockClear();
    const { ctx } = makeCtx(vi.fn().mockResolvedValue(undefined));
    (ctx.lockManager as unknown as { releaseLock: unknown }).releaseLock = vi
      .fn()
      .mockRejectedValue(new Error('SlowDown'));

    await runDestroyForStack('TestStack', makeState('Table'), ctx);

    expect(logs.warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'Failed to release lock for stack TestStack: '
    );
  });
});
