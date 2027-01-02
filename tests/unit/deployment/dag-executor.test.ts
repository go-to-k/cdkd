import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  }),
}));

import { DagExecutor, markStoppedBySibling, type DagNode } from '../../../src/deployment/dag-executor.js';

function node(id: string, deps: string[] = []): DagNode<null> {
  return {
    id,
    dependencies: new Set(deps),
    state: 'pending',
    data: null,
  };
}

describe('DagExecutor', () => {
  it('executes a single node', async () => {
    const exec = new DagExecutor<null>();
    exec.add(node('A'));

    const ran: string[] = [];
    await exec.execute(4, async (n) => {
      ran.push(n.id);
    });

    expect(ran).toEqual(['A']);
  });

  it('respects dependency order', async () => {
    const exec = new DagExecutor<null>();
    exec.add(node('A'));
    exec.add(node('B', ['A']));

    const ran: string[] = [];
    await exec.execute(4, async (n) => {
      ran.push(n.id);
    });

    expect(ran).toEqual(['A', 'B']);
  });

  it('starts a downstream node as soon as its only dependency completes (not waiting for siblings)', async () => {
    // A is fast (10ms), B/C are slow (100ms). X depends only on A.
    // Event-driven dispatch: X must start once A completes, NOT wait for B/C.
    //
    // Fake timers (PR #3134): the verdict used to compare two `Date.now()`
    // readings taken under real timers, so a consumer starved for ~90 ms
    // between A's completion and X's dispatch — ordinary under a loaded
    // full-suite run — read as a level barrier. On the fake clock A's 10 ms
    // timer fires before either 100 ms timer by construction, and the verdict
    // is the ORDER of the recorded events, which no scheduling delay can move.
    const exec = new DagExecutor<null>();
    exec.add(node('A'));
    exec.add(node('B'));
    exec.add(node('C'));
    exec.add(node('X', ['A']));

    const events: string[] = [];
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    vi.useFakeTimers();
    try {
      const run = exec.execute(4, async (n) => {
        events.push(`${n.id}:start`);
        const ms = n.id === 'A' ? 10 : n.id === 'X' ? 10 : 100;
        await sleep(ms);
        events.push(`${n.id}:end`);
      });
      await vi.advanceTimersByTimeAsync(500);
      await run;
    } finally {
      vi.useRealTimers();
    }

    // X must start before B/C finish (proves no level barrier)
    expect(events.indexOf('X:start')).toBeGreaterThan(events.indexOf('A:end'));
    expect(events.indexOf('X:start')).toBeLessThan(events.indexOf('B:end'));
    expect(events.indexOf('X:start')).toBeLessThan(events.indexOf('C:end'));
    expect(events).toHaveLength(8);
  });

  it('runs independent nodes in parallel', async () => {
    const exec = new DagExecutor<null>();
    exec.add(node('A'));
    exec.add(node('B'));
    exec.add(node('C'));

    const events: string[] = [];
    await exec.execute(4, async (n) => {
      events.push(`start:${n.id}`);
      await new Promise((r) => setTimeout(r, 10));
      events.push(`end:${n.id}`);
    });

    const firstEnd = events.findIndex((e) => e.startsWith('end:'));
    const startsBeforeFirstEnd = events.slice(0, firstEnd).filter((e) => e.startsWith('start:'));
    expect(startsBeforeFirstEnd).toHaveLength(3);
  });

  it('respects concurrency limit', async () => {
    const exec = new DagExecutor<null>();
    for (let i = 0; i < 5; i++) exec.add(node(`N${i}`));

    let active = 0;
    let peak = 0;
    await exec.execute(2, async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
    });

    expect(peak).toBe(2);
  });

  it('skips downstream when dependency fails and rejects with the original error', async () => {
    const exec = new DagExecutor<null>();
    exec.add(node('A'));
    exec.add(node('B', ['A']));
    exec.add(node('C', ['B']));

    const ran: string[] = [];
    const failure = new Error('A boom');
    await expect(
      exec.execute(4, async (n) => {
        ran.push(n.id);
        if (n.id === 'A') throw failure;
      })
    ).rejects.toBe(failure);

    expect(ran).toEqual(['A']);
    expect([...exec.values()].find((n) => n.id === 'B')?.state).toBe('skipped');
    expect([...exec.values()].find((n) => n.id === 'C')?.state).toBe('skipped');
  });

  it('propagates skip transitively regardless of node insertion order', async () => {
    // Insert leaf-first so that a single-pass skip-marking would leave
    // descendants in 'pending' state. The fixed-point loop must catch them.
    const exec = new DagExecutor<null>();
    exec.add(node('D', ['C']));
    exec.add(node('C', ['B']));
    exec.add(node('B', ['A']));
    exec.add(node('A'));

    await expect(
      exec.execute(4, async (n) => {
        if (n.id === 'A') throw new Error('A boom');
      })
    ).rejects.toThrow('A boom');

    const stateOf = (id: string) => [...exec.values()].find((n) => n.id === id)?.state;
    expect(stateOf('A')).toBe('failed');
    expect(stateOf('B')).toBe('skipped');
    expect(stateOf('C')).toBe('skipped');
    expect(stateOf('D')).toBe('skipped');
  });

  it('does not reject until ALL in-flight nodes have observably finished their work', async () => {
    // Drain-before-reject guarantee: a sibling that started before another
    // node failed must finish its full fn() body — including any state
    // mutations the deploy-engine relies on (completedOperations.push,
    // saveStateAfterResource) — before execute() rejects. Otherwise the
    // outer catch could observe inconsistent state and rollback would miss
    // resources that already succeeded in AWS.
    const exec = new DagExecutor<null>();
    exec.add(node('A'));
    exec.add(node('B'));
    exec.add(node('C'));

    // Logical clock (millisecond timestamps coarsen too much under setTimeout).
    let tick = 0;
    const observedAt: Record<string, number> = {};

    const failure = new Error('B failed first');
    await expect(
      exec.execute(8, async (n) => {
        // B fails FAST so its rejection is queued before A/C finish.
        await new Promise((r) => setTimeout(r, n.id === 'B' ? 5 : 50));
        if (n.id === 'B') throw failure;
        observedAt[n.id] = ++tick;
      })
    ).rejects.toBe(failure);
    const rejectedAt = ++tick;

    // Both surviving siblings ran their body to completion BEFORE reject fired.
    expect(observedAt['A']).toBeDefined();
    expect(observedAt['C']).toBeDefined();
    expect(observedAt['A']).toBeLessThan(rejectedAt);
    expect(observedAt['C']).toBeLessThan(rejectedAt);
  });

  it('collects multiple concurrent failures but rejects with the FIRST one (rest are silent)', async () => {
    // Matches the prior level-sync behavior of `Promise.allSettled` then
    // `throw failures[0]!.reason`. The other errors don't disappear from
    // node state — each failed node has state === 'failed' — they're just
    // not surfaced through the rejection.
    const exec = new DagExecutor<null>();
    exec.add(node('A'));
    exec.add(node('B'));
    exec.add(node('C'));

    const errA = new Error('A boom');
    const errC = new Error('C boom');

    await expect(
      exec.execute(8, async (n) => {
        // A fails first, C fails later (still concurrently with B's success).
        await new Promise((r) => setTimeout(r, n.id === 'A' ? 5 : 30));
        if (n.id === 'A') throw errA;
        if (n.id === 'C') throw errC;
      })
    ).rejects.toBe(errA); // FIRST error wins

    expect([...exec.values()].find((n) => n.id === 'A')?.state).toBe('failed');
    expect([...exec.values()].find((n) => n.id === 'B')?.state).toBe('completed');
    expect([...exec.values()].find((n) => n.id === 'C')?.state).toBe('failed');
  });

  it('drains in-flight independent nodes when one fails (does not rollback their state)', async () => {
    const exec = new DagExecutor<null>();
    exec.add(node('A'));
    exec.add(node('B'));
    exec.add(node('C'));

    const completed: string[] = [];
    const failure = new Error('B boom');
    await expect(
      exec.execute(4, async (n) => {
        await new Promise((r) => setTimeout(r, n.id === 'B' ? 5 : 30));
        if (n.id === 'B') throw failure;
        completed.push(n.id);
      })
    ).rejects.toBe(failure);

    // A and C ran in parallel with B and completed normally
    expect(completed.sort()).toEqual(['A', 'C']);
    expect([...exec.values()].find((n) => n.id === 'B')?.state).toBe('failed');
  });

  it('starts no new node after a rejection that never turned cancelled() true (#7540)', async () => {
    // A rejects while cancelled() stays false (a throw that sets no
    // engine.interrupted, e.g. one after completedOperations.push). Queued
    // waits for a slot and AfterS for the slow S: both become startable only
    // after A failed.
    const exec = new DagExecutor<null>();
    exec.add(node('S'));
    exec.add(node('A'));
    exec.add(node('AfterS', ['S']));
    exec.add(node('Queued'));

    const ran: string[] = [];
    const failure = new Error('A boom after its record');
    await expect(
      exec.execute(
        2,
        async (n) => {
          ran.push(n.id);
          if (n.id === 'A') throw failure;
          if (n.id === 'S') await new Promise((r) => setTimeout(r, 20));
        },
        () => false
      )
    ).rejects.toBe(failure);

    // S and A took both slots; after A failed, neither the slot it freed
    // (Queued) nor S's dependent (AfterS) may start.
    expect(ran.sort()).toEqual(['A', 'S']);
    const stateOf = (id: string) => [...exec.values()].find((n) => n.id === id)?.state;
    expect(stateOf('S')).toBe('completed');
    expect(stateOf('AfterS')).toBe('pending');
    expect(stateOf('Queued')).toBe('pending');
  });

  it('continueAfterFailure keeps starting what the failure does not reach', async () => {
    const exec = new DagExecutor<null>();
    exec.add(node('S'));
    exec.add(node('A'));
    exec.add(node('AfterA', ['A']));
    exec.add(node('AfterS', ['S']));
    exec.add(node('Queued'));

    const ran: string[] = [];
    const failure = new Error('A boom');
    await expect(
      exec.execute(
        2,
        async (n) => {
          ran.push(n.id);
          if (n.id === 'A') throw failure;
          if (n.id === 'S') await new Promise((r) => setTimeout(r, 20));
        },
        () => false,
        { continueAfterFailure: true }
      )
    ).rejects.toBe(failure);

    expect(ran.sort()).toEqual(['A', 'AfterS', 'Queued', 'S']);
    expect([...exec.values()].find((n) => n.id === 'AfterA')?.state).toBe('skipped');
  });

  it('treats deps outside the registered set as already-completed', async () => {
    // X depends on Y which is NOT in the executor (simulates NO_CHANGE resources
    // referenced via Ref/GetAtt but excluded from the provisioning DAG).
    const exec = new DagExecutor<null>();
    exec.add(node('X', ['Y']));

    const ran: string[] = [];
    await exec.execute(4, async (n) => {
      ran.push(n.id);
    });
    expect(ran).toEqual(['X']);
  });

  it('leaves no pending nodes when cancellation lands AFTER all nodes already completed', async () => {
    // Simulates SIGINT firing right at the end of a deploy: every node already
    // completed, then cancelled() flips. The executor must resolve cleanly with
    // no nodes left pending — caller can use values() to detect that nothing
    // was actually interrupted.
    const exec = new DagExecutor<null>();
    exec.add(node('A'));
    exec.add(node('B', ['A']));

    let cancelledFlag = false;
    const ran: string[] = [];
    await exec.execute(
      4,
      async (n) => {
        ran.push(n.id);
        if (n.id === 'B') cancelledFlag = true; // last node — flip after it runs
      },
      () => cancelledFlag
    );

    expect(ran).toEqual(['A', 'B']);
    expect([...exec.values()].every((n) => n.state === 'completed')).toBe(true);
    expect([...exec.values()].some((n) => n.state === 'pending')).toBe(false);
  });

  it('stops dispatching when cancelled() returns true and resolves cleanly after drain', async () => {
    const exec = new DagExecutor<null>();
    exec.add(node('A'));
    exec.add(node('B', ['A']));
    exec.add(node('C', ['B']));

    let cancelled = false;
    const ran: string[] = [];

    await exec.execute(
      4,
      async (n) => {
        ran.push(n.id);
        if (n.id === 'A') cancelled = true;
      },
      () => cancelled
    );

    // Only A should have started — cancellation halts further dispatch
    expect(ran).toEqual(['A']);
    expect([...exec.values()].find((n) => n.id === 'B')?.state).toBe('pending');
    expect([...exec.values()].find((n) => n.id === 'C')?.state).toBe('pending');
  });

  it('handles empty graph', async () => {
    const exec = new DagExecutor<null>();
    await exec.execute(4, async () => {
      throw new Error('should not run');
    });
  });

  it('fails on deadlock (dep cycle)', async () => {
    // A depends on B, B depends on A — neither becomes ready.
    const exec = new DagExecutor<null>();
    exec.add(node('A', ['B']));
    exec.add(node('B', ['A']));

    await expect(exec.execute(4, async () => {})).rejects.toThrow(/Deadlock/);
  });

  it('dispatches longest-pole nodes first (more transitive dependents win)', async () => {
    // Ready set is {Leaf1, Leaf2, Feeder} — all zero-dependency. Feeder is
    // inserted LAST but has a dependent (Consumer), so it has 1 transitive
    // dependent vs 0 for the leaves. With concurrency 1, Feeder must be
    // dispatched before the earlier-inserted leaves so its downstream chain
    // starts as early as possible (the EIP -> NAT scheduling fix).
    const exec = new DagExecutor<null>();
    exec.add(node('Leaf1'));
    exec.add(node('Leaf2'));
    exec.add(node('Feeder'));
    exec.add(node('Consumer', ['Feeder']));

    const ran: string[] = [];
    await exec.execute(1, async (n) => {
      ran.push(n.id);
    });

    expect(ran[0]).toBe('Feeder');
    expect(ran.indexOf('Consumer')).toBeGreaterThan(ran.indexOf('Feeder'));
    expect(ran).toContain('Leaf1');
    expect(ran).toContain('Leaf2');
  });

  it('orders a longer dependent chain ahead of a shorter one', async () => {
    // Deep has a 2-node transitive tail (Mid -> Tail); Shallow has 1 (One).
    // Both are zero-dependency and ready at t0; Deep must go first.
    const exec = new DagExecutor<null>();
    exec.add(node('Shallow'));
    exec.add(node('One', ['Shallow']));
    exec.add(node('Deep'));
    exec.add(node('Mid', ['Deep']));
    exec.add(node('Tail', ['Mid']));

    const ran: string[] = [];
    await exec.execute(1, async (n) => {
      ran.push(n.id);
    });

    expect(ran[0]).toBe('Deep');
  });

  it('preserves insertion order among equal-priority ready nodes (stable sort)', async () => {
    const exec = new DagExecutor<null>();
    exec.add(node('A'));
    exec.add(node('B'));
    exec.add(node('C'));

    const ran: string[] = [];
    await exec.execute(1, async (n) => {
      ran.push(n.id);
    });

    expect(ran).toEqual(['A', 'B', 'C']);
  });

  it('dedups a diamond dependent reachable via two paths (Set union, not sum)', async () => {
    // Diamond: Root -> {A, B}; A -> Sink; B -> Sink. Root's transitive
    // dependents are {A, B, Sink} = 3 (Sink counted ONCE despite two paths).
    // Wide: Wide -> {C1, C2, C3, C4} = 4 distinct dependents. Wide is inserted
    // AFTER Root, so only a correct dedup (Root=3 < Wide=4) puts Wide first; a
    // naive sum would double-count Sink (Root=4 == Wide=4) and, being a tie,
    // dispatch the earlier-inserted Root first. Asserting Wide-first pins the
    // Set-union semantics against a sum regression.
    const exec = new DagExecutor<null>();
    exec.add(node('Root'));
    exec.add(node('A', ['Root']));
    exec.add(node('B', ['Root']));
    exec.add(node('Sink', ['A', 'B']));
    exec.add(node('Wide'));
    exec.add(node('C1', ['Wide']));
    exec.add(node('C2', ['Wide']));
    exec.add(node('C3', ['Wide']));
    exec.add(node('C4', ['Wide']));

    const ran: string[] = [];
    await exec.execute(1, async (n) => {
      ran.push(n.id);
    });

    // At t=0 the only zero-dependency ready nodes are Root and Wide.
    expect(ran[0]).toBe('Wide');
  });
});

describe('DagExecutor slot-wait timing (go-to-k/cdkd#5209)', () => {
  const ENV = 'CDKD_PHASE_TIMINGS';
  let saved: string | undefined;
  beforeEach(async () => {
    saved = process.env[ENV];
    (await import('../../../src/utils/phase-timings.js')).resetPhaseTimings();
  });
  afterEach(async () => {
    if (saved === undefined) delete process.env[ENV];
    else process.env[ENV] = saved;
    (await import('../../../src/utils/phase-timings.js')).resetPhaseTimings();
  });

  const independent = (scope?: string): DagExecutor<null> => {
    const executor = new DagExecutor<null>(scope);
    for (const id of ['A', 'B', 'C']) {
      executor.add({ id, dependencies: new Set(), state: 'pending', data: null });
    }
    return executor;
  };
  const run = (executor: DagExecutor<null>): Promise<void> =>
    executor.execute(1, () => new Promise((r) => setTimeout(r, 20)));

  it('records how long each ready node waited for a slot', async () => {
    process.env[ENV] = '1';
    await run(independent('stack S (us-east-1)'));
    const { renderPhaseTimings } = await import('../../../src/utils/phase-timings.js');
    const line = renderPhaseTimings().find((l) => l.includes('waiting for a --concurrency slot'));
    // Three nodes, one slot: the first waits ~0, the others ~20ms and ~40ms.
    expect(line).toMatch(/x3, max \d+ms \([ABC]\)/);
    const total = Number(/slot\s+(\d+)ms/.exec(line ?? '')?.[1]);
    expect(total).toBeGreaterThanOrEqual(50);
  });

  it('records nothing without a scope, or with the report off', async () => {
    process.env[ENV] = '1';
    await run(independent());
    delete process.env[ENV];
    await run(independent('stack S (us-east-1)'));
    const { renderPhaseTimings } = await import('../../../src/utils/phase-timings.js');
    expect(renderPhaseTimings()).toEqual([]);
  });
});

describe('DagExecutor hold (go-to-k/cdkd#7312)', () => {
  const isGate = (n: DagNode<null>) => n.id.startsWith('Gate');

  it('starts a held node only once the gate node releases it', async () => {
    const executor = new DagExecutor<null>();
    executor.add(node('Held'));
    executor.add(node('Gate'));
    executor.add(node('AfterHeld', ['Held']));
    executor.holdUntilReleased(isGate);
    const order: string[] = [];
    await executor.execute(4, async (n) => {
      order.push(`start ${n.id}`);
      if (n.id === 'Gate') {
        await new Promise((resolve) => setTimeout(resolve, 5));
        executor.releaseGate('Gate');
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push('end Gate');
      }
    });
    expect(order).toEqual(['start Gate', 'start Held', 'start AfterHeld', 'end Gate']);
  });

  it('lets a gate node\'s dependencies through, and holds a node added during the run', async () => {
    const executor = new DagExecutor<null>();
    executor.add(node('Input'));
    executor.add(node('Gate', ['Input']));
    executor.holdUntilReleased(isGate);
    const order: string[] = [];
    await expect(
      executor.execute(4, async (n) => {
        order.push(n.id);
        if (n.id === 'Input') executor.add(node('Late'));
        if (n.id === 'Gate') throw new Error('declined');
      })
    ).rejects.toThrow('declined');
    expect(order).toEqual(['Input', 'Gate']);
    expect([...executor.values()].find((n) => n.id === 'Late')?.state).toBe('skipped');
  });

  it('a node added during the run that the gate waits on is not held', async () => {
    const executor = new DagExecutor<null>();
    const gate = node('Gate');
    executor.add(gate);
    executor.add(node('First'));
    executor.holdUntilReleased(isGate);
    const order: string[] = [];
    await executor.execute(1, async (n) => {
      order.push(n.id);
      if (n.id === 'Gate') executor.releaseGate('Gate');
    });
    expect(order).toEqual(['Gate', 'First']);

    const second = new DagExecutor<null>();
    second.add(node('Seed'));
    second.add(node('Gate', ['Seed', 'Promoted']));
    second.holdUntilReleased(isGate);
    const ran: string[] = [];
    await second.execute(4, async (n) => {
      ran.push(n.id);
      if (n.id === 'Seed') second.add(node('Promoted'));
    });
    expect(ran).toEqual(['Seed', 'Promoted', 'Gate']);
  });

  it('opens when a gate node completes without releasing', async () => {
    const executor = new DagExecutor<null>();
    executor.add(node('Held'));
    executor.add(node('Gate'));
    executor.holdUntilReleased(isGate);
    const order: string[] = [];
    await executor.execute(1, async (n) => {
      order.push(n.id);
    });
    expect(order).toEqual(['Gate', 'Held']);
    await expect(executor.holdOpened()).resolves.toBeUndefined();
  });

  it('skips held nodes and their dependents when a gate node fails unreleased', async () => {
    const executor = new DagExecutor<null>();
    executor.add(node('Held'));
    executor.add(node('AfterHeld', ['Held']));
    executor.add(node('Gate'));
    executor.holdUntilReleased(isGate);
    const ran: string[] = [];
    await expect(
      executor.execute(4, async (n) => {
        ran.push(n.id);
        if (n.id === 'Gate') throw new Error('declined');
      })
    ).rejects.toThrow('declined');
    expect(ran).toEqual(['Gate']);
    const states = Object.fromEntries([...executor.values()].map((n) => [n.id, n.state]));
    expect(states).toEqual({ Held: 'skipped', AfterHeld: 'skipped', Gate: 'failed' });
  });

  it('after one gate fails, another gate\'s dependencies still pass, whatever the insertion order', async () => {
    const executor = new DagExecutor<null>();
    executor.add(node('Gate1'));
    executor.add(node('Slow'));
    executor.add(node('Dep2', ['Slow']));
    executor.add(node('Gate2', ['Dep2']));
    executor.add(node('Held'));
    executor.holdUntilReleased(isGate);
    const ran: string[] = [];
    // go-to-k/cdkd#7540: Dep2 is ready only after Gate1 failed, so the run
    // must continue past failures for the hold's verdict to be visible.
    await expect(
      executor.execute(
        4,
        async (n) => {
          ran.push(n.id);
          if (n.id === 'Gate1') throw new Error('declined');
          if (n.id === 'Slow') await new Promise((resolve) => setTimeout(resolve, 5));
        },
        undefined,
        { continueAfterFailure: true }
      )
    ).rejects.toThrow('declined');
    expect(ran.sort()).toEqual(['Dep2', 'Gate1', 'Gate2', 'Slow']);
  });

  it('by default (as deploy runs it), a gate failure starts nothing more, and skips only the held nodes (#7540)', async () => {
    const executor = new DagExecutor<null>();
    executor.add(node('Gate1'));
    executor.add(node('Slow'));
    executor.add(node('Dep2', ['Slow']));
    executor.add(node('Gate2', ['Dep2']));
    executor.add(node('Held'));
    executor.holdUntilReleased(isGate);
    const ran: string[] = [];
    await expect(
      executor.execute(4, async (n) => {
        ran.push(n.id);
        if (n.id === 'Gate1') throw new Error('declined');
        if (n.id === 'Slow') await new Promise((resolve) => setTimeout(resolve, 5));
      })
    ).rejects.toThrow('declined');
    expect(ran.sort()).toEqual(['Gate1', 'Slow']);
    const states = Object.fromEntries([...executor.values()].map((n) => [n.id, n.state]));
    expect(states).toEqual({
      Gate1: 'failed',
      Slow: 'completed',
      Dep2: 'pending',
      Gate2: 'pending',
      Held: 'skipped',
    });
  });

  it('a release of a non-gate node, or after the gate failed, changes nothing', async () => {
    const executor = new DagExecutor<null>();
    executor.add(node('Held'));
    executor.add(node('Gate'));
    executor.holdUntilReleased(isGate);
    executor.releaseGate('Held');
    const ran: string[] = [];
    await expect(
      executor.execute(4, async (n) => {
        ran.push(n.id);
        if (n.id === 'Gate') throw new Error('declined');
      })
    ).rejects.toThrow('declined');
    executor.releaseGate('Gate');
    expect(ran).toEqual(['Gate']);
  });

  it('starts the released nodes in execute\'s own async context, not the releaser\'s', async () => {
    const { AsyncLocalStorage } = await import('node:async_hooks');
    const scope = new AsyncLocalStorage<string>();
    const executor = new DagExecutor<null>();
    executor.add(node('Held'));
    executor.add(node('Gate'));
    executor.holdUntilReleased(isGate);
    const seen: Record<string, string | undefined> = {};
    await scope.run('parent', () =>
      executor.execute(4, async (n) => {
        seen[n.id] = scope.getStore();
        if (n.id === 'Gate') {
          // The child engine releases from inside its own scope.
          await scope.run('child', async () => {
            executor.releaseGate('Gate');
          });
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      })
    );
    expect(seen).toEqual({ Gate: 'parent', Held: 'parent' });
  });

  it('holds nothing and opens at once without a hold', async () => {
    const executor = new DagExecutor<null>();
    executor.add(node('A'));
    await expect(executor.holdOpened()).resolves.toBeUndefined();
    await executor.execute(1, async () => {});
  });
});

describe('the reported failure', () => {
  const run = (stop: Error) => {
    const dag = new DagExecutor<null>();
    dag.add(node('stopped'));
    dag.add(node('cause'));
    return dag.execute(2, async (n) => {
      if (n.id === 'stopped') throw stop;
      await new Promise((resolve) => setImmediate(resolve));
      throw new Error('REAL CAUSE');
    });
  };

  it('is the cause, not an earlier error of a node that stopped because of it', async () => {
    const wrapped = new Error('Failed to create', { cause: markStoppedBySibling(new Error('stop')) });
    await expect(run(wrapped)).rejects.toThrow('REAL CAUSE');
  });

  it('is otherwise the first error', async () => {
    await expect(run(new Error('first'))).rejects.toThrow('first');
  });
});
