import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
// `typescript-v6`, the alias the repo's other AST fences use: TS7 ships the
// stable compiler API only under `typescript/unstable/*`.
import ts from 'typescript-v6';

/**
 * A concurrent resolution must not surface a part's rejection until every part
 * it started has SETTLED (issue
 * [#2563](https://github.com/go-to-k/cdkd/issues/2563)).
 *
 * Resolving a secret dynamic reference records `plaintext -> expression` into
 * `context.recordedSecretValues` just before its promise settles, and that map
 * is the needle set every masking and redaction site downstream reads. Under a
 * bare `Promise.all` a rejecting part surfaces at once, so a caller's `catch` /
 * `finally` can run while a sibling is still in flight — `DeployEngine`'s
 * `Export.Name` block copied its private map into the pass map in exactly such
 * a `finally`, and a recording that landed afterwards reached nothing (since
 * issue #2814 that block writes each recording through to the pass map).
 *
 * WHY THE SEAM IS THE SDK CLIENT, NOT A FAKE RESOLVER. The property under test
 * is the resolver's own concurrency, so a mocked resolver cannot discriminate:
 * it behaves identically before and after the fix.
 * `deploy-engine-outputs-export-name-collision.test.ts` replaces the resolver
 * wholesale and therefore pins the CONSUMER side only. Here the Secrets Manager
 * client is faked and each lookup is held or failed BY SECRET ID from the test
 * body, so one part can be kept in flight while another rejects — which is what
 * fails on the pre-fix `Promise.all`.
 *
 * Every literal below is invented for this file.
 */

const SLOW_ID = 'cdkd-drain-slow';
const FAIL_ID = 'cdkd-drain-fail';
// Deliberately NOT a superstring of FAIL_ID: `toThrow(string)` matches by
// SUBSTRING, so `cdkd-drain-fail-late` would satisfy an assertion meant for
// `cdkd-drain-fail` and the input-order case below would pass vacuously
// (measured: it did, against an `allSettled` + first-rejected-ENTRY mutant).
const FAIL_LATE_ID = 'cdkd-drain-tardy';
/** The failure that sits one nesting level DOWN, inside a list part. */
const FAIL_DEEP_ID = 'cdkd-drain-inner';
/** One never-settling sibling per nesting level, so every level has a wait. */
const HANG_IDS = ['cdkd-drain-hang-a', 'cdkd-drain-hang-b', 'cdkd-drain-hang-c'];
const ref = (id: string): string => `{{resolve:secretsmanager:${id}:SecretString:password}}`;
const valueOf = (id: string): string => `${id}-plaintext`;
/**
 * `text` assembled so part of it is a VALUE the walk cannot read as template
 * text (an `Fn::Split` of a computed string): it resolves no reference, and
 * is no plain literal. Template text alone (a literal, a join of literals) is
 * kept as written by the persist walk (go-to-k/cdkd#7037), so it would carry
 * no needle.
 */
const literalJoin = (text: string): unknown => ({
  'Fn::Join': [
    '',
    [
      text.slice(0, 4),
      { 'Fn::Select': [0, { 'Fn::Split': ['|', { 'Fn::Join': ['', [text.slice(4)]] }] }] },
    ],
  ],
});

/**
 * Per-secret-id control over the fake client, mutated by each test body.
 * `vi.hoisted` because the `vi.mock` factory below is hoisted above the
 * imports and closes over it.
 */
const control = vi.hoisted(() => ({
  /** Lookups that wait for a gate the test opens: id -> promise to await. */
  holds: new Map<string, Promise<void>>(),
  /** Lookups that reject once they get past any hold. */
  fails: new Set<string>(),
  /** Of those, the ones that reject with `undefined` rather than an Error. */
  rejectsWithUndefined: new Set<string>(),
  /** Of those, the ones that reject with `null`. */
  rejectsWithNull: new Set<string>(),
  /**
   * Of those, the ones that throw the SAME error object on every lookup, the
   * shape of a memoized refusal thrown again by a later resolution.
   */
  reusedErrors: new Map<string, Error>(),
  /** Lookups that answer only after a real timer, so a sibling rejects first. */
  delays: new Map<string, number>(),
  /** Lookups that never settle at all — the hang the cap exists to bound. */
  hangs: new Set<string>(),
  /** What happened, in the order it happened. */
  events: [] as string[],
}));

vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FakeSecretsManagerClient {
    readonly config = { region: () => Promise.resolve('us-east-1') };
    constructor(_config?: unknown) {}
    async send(command: { input?: { SecretId?: string }; constructor: { name: string } }): Promise<unknown> {
      if (command.constructor.name !== 'GetSecretValueCommand') {
        throw new Error(`unexpected Secrets Manager command ${command.constructor.name}`);
      }
      const id = command.input?.SecretId ?? '<none>';
      if (control.hangs.has(id)) await new Promise<never>(() => {});
      const hold = control.holds.get(id);
      if (hold) await hold;
      const delay = control.delays.get(id);
      if (delay !== undefined) await new Promise((resolve) => setTimeout(resolve, delay));
      if (control.fails.has(id)) {
        control.events.push(`reject:${id}`);
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        if (control.rejectsWithUndefined.has(id)) throw undefined;
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        if (control.rejectsWithNull.has(id)) throw null;
        const reused = control.reusedErrors.get(id);
        if (reused) throw reused;
        const error = new Error(`refused ${id}`);
        error.name = 'ResourceNotFoundException';
        throw error;
      }
      control.events.push(`record:${id}`);
      return { SecretString: JSON.stringify({ password: valueOf(id) }) };
    }
    destroy(): void {}
  }
  return { ...actual, SecretsManagerClient: FakeSecretsManagerClient };
});

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));
// The engine case below reaches `getCreateOnlyPropertyPaths`, which fires a
// detached CloudFormation `DescribeType`. It is green today only because the
// case finishes first; on a loaded runner it trips the file's network fence
// and masks the real assertion.
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FakeCloudFormationClient {
    readonly config = { region: () => Promise.resolve('us-east-1') };
    constructor(_config?: unknown) {}
    async send(): Promise<unknown> {
      throw new Error('cloudformation is not modelled in this file');
    }
    destroy(): void {}
  }
  return { ...actual, CloudFormationClient: FakeCloudFormationClient };
});
// Counted by the engine cases: every engine call site imports it.
vi.mock('../../../src/deployment/deploy-engine/masking.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/deploy-engine/masking.js')>();
  return { ...actual, redactOutputs: vi.fn(actual.redactOutputs) };
});

import {
  IntrinsicFunctionResolver,
  concurrentDrainCap,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { withSharedDrainBudget } from '../../../src/deployment/drain-budget.js';
import type { ResolverContext } from '../../../src/deployment/intrinsic-function-resolver.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { redactOutputs as redactOutputsFn } from '../../../src/deployment/deploy-engine/masking.js';
import { deployFlowSourceFiles } from './_deploy-flow-source.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import { RESOLVER_FAMILY } from '../_resolver-family.js';
import { exportSourceFiles } from '../cli/_export-source.js';
import { importSourceFiles } from '../cli/_import-source.js';
import { readScrubSource, scrubSourceFiles } from '../cli/_scrub-source.js';

/** A promise the test body opens by hand. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/**
 * Let every already-queued microtask and timer callback run. On the fake
 * clock (below) a 0 ms timer fires only when the clock is ticked, so the
 * helper ticks it by zero there instead of scheduling a real turn that
 * would never come.
 */
const settleTurn = async (): Promise<void> => {
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
  else await new Promise((resolve) => setTimeout(resolve, 0));
};

/**
 * EVERY case below that reads a duration runs on vitest's FAKE clock (issues
 * [#2907](https://github.com/go-to-k/cdkd/issues/2907) and
 * [#3071](https://github.com/go-to-k/cdkd/issues/3071)).
 *
 * The cap is a `setTimeout`, the fake client's delays are `setTimeout`s, and
 * `Date.now()` is what the budget arithmetic and these cases both read. With
 * all three faked, the clock moves only when a timer fires, so the fake time
 * at which a resolution SETTLES is the timer that released it -- for a
 * drain, the cap wait it paid -- and a verdict below is arithmetic over the
 * fixture (`cap`, the delays) rather than a measurement of the host. The
 * helper steps ONE timer at a time and stops at settlement: running every
 * scheduled timer first would count a timer the resolution never waited on
 * (a leaked cap timer moved one reading from 90 to 140 on review, with the
 * resolution released at 90). The two shapes this replaces both lost to
 * scheduling noise: a RATIO of two real durations (`wrapped < bare / 2`,
 * measured 46 % and 86 % over under full-suite load) and an ABSOLUTE
 * ceiling (`< 280`, measured 1898 on a first run in a fresh process).
 * Neither could be widened into safety without losing the regression it
 * pins, since a per-level charge and a shared one differ by ONE cap.
 *
 * What the fake clock does NOT change: the drains still wait on real
 * promises, the mock still holds and rejects by secret id, and the cap is
 * still armed by a rejection -- only the passage of time is driven from the
 * test instead of the host. Each verdict is `toBe` because the clock makes
 * it exact; a `toBeLessThan` here would hide a regression by exactly the
 * margin it allows.
 */
async function runClockUntilSettled(pending: Promise<unknown>): Promise<void> {
  const seen = watch(pending);
  for (let steps = 0; seen.state() === 'pending'; steps += 1) {
    // ONE timer per step (`advanceTimersToNextTimerAsync` yields a real
    // macrotask around each firing, so the continuations the previous step
    // released run before the next timer fires and `seen` can flip) -- the
    // clock stops at the timer
    // that settled `pending`, not at the last timer anyone scheduled. With
    // no timer left the step only yields; a promise still pending then is
    // waiting on something the clock cannot drive, which this file has one
    // of by design (a hung sibling with no cap armed), so the loop is
    // bounded rather than spun. No case here fires more than a handful.
    if (steps >= 50) {
      throw new Error('still pending after 50 timer steps: nothing timer-driven is left, so this is a hang');
    }
    await vi.advanceTimersToNextTimerAsync();
  }
}

/**
 * Fake milliseconds from now until `pending` SETTLES (the clock is left at
 * the timer that settled it), then `pending`'s own outcome so an assertion
 * inside a wrapped callback still propagates. A caller expecting a rejection
 * passes `pending.catch(...)` and asserts the rejection on the original.
 */
async function fakeElapsed(pending: Promise<unknown>): Promise<number> {
  const started = Date.now();
  await runClockUntilSettled(pending);
  await pending;
  return Date.now() - started;
}

function makeContext(): ResolverContext & { recordedSecretValues: Map<string, string> } {
  return {
    template: { Resources: {} },
    resources: {},
    recordedSecretValues: new Map<string, string>(),
  } as unknown as ResolverContext & { recordedSecretValues: Map<string, string> };
}

/** Track settlement without awaiting, so "still pending" is observable. */
function watch<T>(promise: Promise<T>): { state: () => 'pending' | 'fulfilled' | 'rejected'; error: () => unknown } {
  let state: 'pending' | 'fulfilled' | 'rejected' = 'pending';
  let error: unknown;
  promise.then(
    () => {
      state = 'fulfilled';
    },
    (reason: unknown) => {
      state = 'rejected';
      error = reason;
    }
  );
  return { state: () => state, error: () => error };
}

// FILE scope, not inside the first `describe`: with it scoped there, the
// engine describe below inherited whatever the previous case left in
// `control` — measured, a case that fails before opening its gate left the
// engine case waiting on it, so one regression corrupted an unrelated
// verdict.
beforeEach(() => {
  control.holds.clear();
  control.fails.clear();
  control.rejectsWithUndefined.clear();
  control.rejectsWithNull.clear();
  control.reusedErrors.clear();
  control.delays.clear();
  control.hangs.clear();
  control.events.length = 0;
  delete concurrentDrainCap.ms;
});

// ALSO after: `beforeEach` alone leaves the last case's cap set for whatever
// runs next in this worker. The clock too: a timed case installs the fake
// one, and a case that failed before its own cleanup would otherwise hand
// it to the next.
afterEach(() => {
  delete concurrentDrainCap.ms;
  vi.useRealTimers();
});

describe('a concurrent resolution drains every part before a rejection surfaces (issue #2563)', () => {
  it("Fn::Join: a sibling's recording lands before the rejection reaches the caller", async () => {
    const held = gate();
    control.holds.set(SLOW_ID, held.promise);
    control.fails.add(FAIL_ID);
    const context = makeContext();
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    const pending = resolver.resolve({ 'Fn::Join': ['-', [ref(SLOW_ID), ref(FAIL_ID)]] }, context);
    const seen = watch(pending);

    // THE DISCRIMINATOR. The failing part has already rejected by now; under
    // the pre-fix `Promise.all` the join's promise is rejected here and the
    // caller's `catch` / `finally` has run, while the held part has recorded
    // nothing.
    await settleTurn();
    expect(control.events).toContain(`reject:${FAIL_ID}`);
    expect(seen.state(), 'the rejection must not surface while a sibling is in flight').toBe('pending');
    expect(context.recordedSecretValues.size, 'the held part has not recorded yet').toBe(0);

    held.open();
    await expect(pending).rejects.toThrow(`refused ${FAIL_ID}`);

    // ...and by the time it does surface, the sibling's recording is in the
    // map the caller is about to copy or read.
    expect(context.recordedSecretValues.get(valueOf(SLOW_ID))).toBe(ref(SLOW_ID));
    expect(control.events.indexOf(`record:${SLOW_ID}`)).toBeGreaterThan(-1);
  });

  it('Fn::Join: the surfaced error is the one that rejected FIRST IN TIME, not first in input order', async () => {
    // Pins the constraint the drain must not break. A drain built as
    // `Promise.allSettled` plus "the first rejected entry" selects by INPUT
    // order and would report the LATE one here; `Promise.all` and this helper
    // both report the early one.
    const held = gate();
    control.holds.set(FAIL_LATE_ID, held.promise);
    control.fails.add(FAIL_LATE_ID);
    control.fails.add(FAIL_ID);
    const context = makeContext();
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    const pending = resolver.resolve(
      { 'Fn::Join': ['-', [ref(FAIL_LATE_ID), ref(FAIL_ID)]] },
      context
    );
    const seen = watch(pending);
    await settleTurn();
    expect(seen.state(), 'held: the late rejecter has not settled').toBe('pending');
    held.open();

    // The WHOLE message, not a substring: which of the two rejections is
    // reported is the entire point of the case.
    const error = await pending.then(
      () => undefined,
      (reason: unknown) => reason
    );
    expect((error as Error).message).toBe(`refused ${FAIL_ID}`);
    expect(control.events).toEqual([`reject:${FAIL_ID}`, `reject:${FAIL_LATE_ID}`]);
  });

  it('a rejection whose reason is `undefined` still surfaces as a rejection', async () => {
    // The helper captures the reason in a WRAPPER object rather than in the
    // variable itself, which is the only reason an `undefined` reason works:
    // a "simplification" to `rejection ??= error` would treat it as "nothing
    // rejected" and RESOLVE a failed join with a bogus value. Reached through
    // the resolver rather than by calling the helper directly, because the
    // helper is module-private — a join part whose lookup rejects with
    // `undefined`.
    control.rejectsWithUndefined.add(FAIL_ID);
    control.fails.add(FAIL_ID);
    const context = makeContext();
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    const outcome = await resolver
      .resolve({ 'Fn::Join': ['-', [ref(FAIL_ID)]] }, context)
      .then(
        (value: unknown) => ({ settled: 'fulfilled' as const, value }),
        (reason: unknown) => ({ settled: 'rejected' as const, value: reason })
      );

    expect(outcome.settled, 'an undefined reason is still a rejection').toBe('rejected');
    expect(outcome.value).toBeUndefined();
  });

  it('an empty list resolves to an empty list, with nothing to drain', async () => {
    const context = makeContext();
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    expect(await resolver.resolve({ 'Fn::Join': ['-', []] }, context)).toBe('');
    expect(await resolver.resolve([], context)).toEqual([]);
  });

  it('a sibling that never settles does not hold the rejection forever: the cap releases it', async () => {
    // The drain waits for a recording, but `resolveOutputs` runs after every
    // resource exists in AWS, before `saveState`, with the S3 lock held — so
    // an unbounded wait costs a deploy its state. Once a rejection is in hand
    // the remaining settles race the cap, and the recorded rejection is thrown
    // when it expires. Driven through the exported seam rather than a real
    // minute of waiting.
    vi.useFakeTimers();
    const cap = 50;
    concurrentDrainCap.ms = cap;
    control.hangs.add(SLOW_ID);
    control.fails.add(FAIL_ID);
    const context = makeContext();
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    const pending = resolver.resolve({ 'Fn::Join': ['-', [ref(SLOW_ID), ref(FAIL_ID)]] }, context);
    const seen = watch(pending);
    await settleTurn();
    // One turn is not the cap: the rejection is held rather than surfacing at
    // once. (This alone would pass with `ms = 0` — it pins the ordering of a
    // timer against a microtask, not the wait. The elapsed check below is
    // what pins the wait.)
    expect(seen.state(), 'the rejection does not surface on the turn it happened').toBe('pending');

    const elapsed = await fakeElapsed(pending.catch(() => undefined));
    await expect(pending).rejects.toThrow(`refused ${FAIL_ID}`);
    // The only timer that fired was the cap's, so the fake clock moved by
    // exactly the cap; `ms = 0` reads 0 here.
    expect(elapsed, 'the drain waited the cap out').toBe(cap);
    // The hung part never recorded, which is the price the cap accepts.
    expect(context.recordedSecretValues.size).toBe(0);
  });

  it('the cap is one budget for the whole resolution, not one per nesting level', async () => {
    // Each nested drain used to arm its own cap, so an outer drain waited on
    // an inner one that was itself waiting a full cap: measured linear in
    // depth. `resolveOutputs` holds the S3 lock and the state save for that
    // whole time, so depth x 60 s is the wrong bound to offer. The first
    // rejection anywhere opens ONE budget for the resolution and every drain
    // under it spends the same remaining wait.
    vi.useFakeTimers();
    const cap = 60;
    concurrentDrainCap.ms = cap;
    for (const id of HANG_IDS) control.hangs.add(id);
    control.fails.add(FAIL_DEEP_ID);
    const context = makeContext();
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    // A never-settling sibling at EVERY level, so every level has something
    // to wait for: without that the outer drains have nothing pending once
    // the inner one throws, and a per-invocation cap costs nothing extra.
    // Shape: join -> [hangA, [hangB, [hangC, FAIL]]].
    // Depth 1 FIRST, as the control: the same fixture one level deep costs
    // exactly one cap, which is what the three-level shape must also cost.
    const flatRun = resolver.resolve(
      { 'Fn::Join': ['-', [ref(HANG_IDS[0]!), ref(FAIL_DEEP_ID)]] },
      context
    );
    const flat = await fakeElapsed(flatRun.catch(() => undefined));
    await expect(flatRun).rejects.toThrow(`refused ${FAIL_DEEP_ID}`);

    const nestedRun = resolver.resolve(
      {
        'Fn::Join': [
          '-',
          [ref(HANG_IDS[0]!), [ref(HANG_IDS[1]!), [ref(HANG_IDS[2]!), ref(FAIL_DEEP_ID)]]],
        ],
      },
      context
    );
    const elapsed = await fakeElapsed(nestedRun.catch(() => undefined));
    await expect(nestedRun).rejects.toThrow(`refused ${FAIL_DEEP_ID}`);

    expect(flat, 'the control waited exactly the cap').toBe(cap);
    // Three levels of drain: per-invocation caps cost 3 x the cap (the inner
    // one waits it out, then each outer level arms its own); one shared
    // budget costs the cap once, since the outer levels arm against a
    // remainder the inner one already spent.
    expect(elapsed, 'waited it ONCE, not once per level').toBe(cap);
  });

  it('the cap timer is cleared on the way out, and the budget is released with it', async () => {
    // Two leaks a passing suite would not show: a timer nobody clears (the
    // process is held open for the rest of the cap, and vitest's own loop
    // hides it), and a budget left open across resolutions (the NEXT failure
    // would then drain against the FIRST call's remainder instead of its own
    // cap -- longer here, since this first call barely waits at all).
    vi.useFakeTimers();
    const firstCap = 400;
    const secondCap = 40;
    concurrentDrainCap.ms = firstCap;
    const cleared: unknown[] = [];
    // The FAKE clock's `clearTimeout`, installed just above: the spy must
    // forward to it, or the fake timer it clears would stay scheduled.
    const fakeClear = globalThis.clearTimeout;
    const spy = vi
      .spyOn(globalThis, 'clearTimeout')
      .mockImplementation(((id: never) => {
        cleared.push(id);
        return fakeClear(id);
      }) as typeof globalThis.clearTimeout);
    try {
      // The sibling is RELEASED long before the cap, so the timer being
      // cleared is a LIVE one. Asserting the clear after an expiry would hold
      // just as well for code that only ever cleared expired timers, which
      // is the leak worth pinning.
      const held = gate();
      control.holds.set(SLOW_ID, held.promise);
      control.fails.add(FAIL_ID);
      const context = makeContext();
      const resolver = new IntrinsicFunctionResolver('us-east-1');

      const before = cleared.length;
      const started = Date.now();
      const pending = resolver.resolve({ 'Fn::Join': ['-', [ref(SLOW_ID), ref(FAIL_ID)]] }, context);
      void pending.catch(() => undefined);
      await settleTurn();
      held.open();
      // Released by the gate, through microtasks alone: nothing ticks the
      // clock here, so a resolver that waited for the cap instead would HANG
      // this await and the case would fail by its timeout -- that hang is
      // the verdict on "released before the cap", not an elapsed reading,
      // which under an unticked fake clock is 0 whatever the resolver did.
      await expect(pending).rejects.toThrow(`refused ${FAIL_ID}`);
      expect(Date.now() - started, 'the clock never moved: nothing timer-driven released this').toBe(0);

      // The leak itself, stated directly: no timer is left armed after the
      // rejection surfaced (the cap's was live, at 400, and must have been
      // cleared). The spy pins that the clear was a CALL on that live timer.
      expect(vi.getTimerCount(), 'no live cap timer remains after the release').toBe(0);
      expect(cleared.length, 'the live cap timer is cleared on the way out').toBeGreaterThan(before);

      // The SAME context again, and NO sleep between the two calls: the
      // budget holds remaining WAIT rather than an instant, so elapsed time
      // spends nothing and no sleep could make a leaked budget look spent.
      // What discriminates is the SIZE of the second wait. The first call
      // released its sibling at once, so a budget leaked from it -- kept per
      // CONTEXT, or one module-level singleton -- still holds all of
      // `firstCap`; the second drain would then wait that remainder instead
      // of its own much smaller cap. Hence the exact value rather than a
      // lower bound: the lower bound alone passes under both leaks
      // (measured -- the singleton mutant is green against it).
      // A DIFFERENT id for the sibling: the resolver caches a resolved
      // dynamic reference, so reusing `SLOW_ID` here would answer from the
      // cache with nothing left to drain and the case would pin nothing.
      concurrentDrainCap.ms = secondCap;
      control.holds.clear();
      control.hangs.add(HANG_IDS[0]!);
      const second = resolver.resolve(
        { 'Fn::Join': ['-', [ref(HANG_IDS[0]!), ref(FAIL_ID)]] },
        context
      );
      const secondElapsed = await fakeElapsed(second.catch(() => undefined));
      await expect(second).rejects.toThrow(`refused ${FAIL_ID}`);
      expect(
        secondElapsed,
        `the second failure waited its OWN cap, not the ${firstCap} ms remainder a leaked budget would hold`
      ).toBe(secondCap);
    } finally {
      spy.mockRestore();
    }
  });

  it('a SLOW but successful resolution is not on the clock: the cap is armed by a rejection only', async () => {
    // The cap must measure the wait a FAILURE caused. Armed at call time
    // instead, a resolution slower than the cap would win the race with the
    // expiry sentinel while `rejection` is undefined — and the helper would
    // hand that sentinel back as if it were the resolved values.
    concurrentDrainCap.ms = 20;
    control.delays.set(SLOW_ID, 80);
    const context = makeContext();
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    const out = await resolver.resolve({ 'Fn::Join': ['-', [ref(SLOW_ID), 'tail']] }, context);

    expect(out, 'the joined value, not a cap sentinel').toBe(`${valueOf(SLOW_ID)}-tail`);
    expect(context.recordedSecretValues.get(valueOf(SLOW_ID))).toBe(ref(SLOW_ID));
  });

  it('a TOP-LEVEL list drains too, not only one reached through a join', async () => {
    // `resolveValue`'s array arm is drained wherever it is entered. The other
    // list cases reach it through `resolveJoin`; this one calls `resolve`
    // with the array itself, so a drain applied at the join alone would not
    // cover it.
    const held = gate();
    control.holds.set(SLOW_ID, held.promise);
    control.fails.add(FAIL_ID);
    const context = makeContext();
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    const pending = resolver.resolve([ref(SLOW_ID), ref(FAIL_ID)], context);
    const seen = watch(pending);
    await settleTurn();
    expect(seen.state(), 'the rejection waits for the held sibling').toBe('pending');
    held.open();

    await expect(pending).rejects.toThrow(`refused ${FAIL_ID}`);
    expect(
      context.recordedSecretValues?.get(valueOf(SLOW_ID)),
      "the held sibling's recording is in the map by the time the caller is reached",
    ).toBeDefined();
  });

  it('a LOOP of resolutions wrapped in one budget is bounded once, not per iteration', async () => {
    // `resolve` opens a budget per CALL, so a caller resolving in a loop got
    // one cap per iteration: the outputs pass walks `template.Outputs`
    // sequentially, and its worst-case hold before `saveState` with the S3
    // lock held was `#outputs x` the cap. `withSharedDrainBudget` is what the
    // engine wraps that loop in, and this pins that the wrap actually bounds
    // the aggregate rather than reading as though it does.
    vi.useFakeTimers();
    const cap = 60;
    concurrentDrainCap.ms = cap;
    control.hangs.add(HANG_IDS[0]!);
    control.hangs.add(HANG_IDS[1]!);
    control.hangs.add(HANG_IDS[2]!);
    control.fails.add(FAIL_ID);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const context = makeContext();

    // Three "outputs", each a join that fails beside a part that never
    // settles. Unwrapped this is 3 x the cap; wrapped it is one: the first
    // iteration waits the cap out and charges it, and the other two arm
    // against a spent remainder and get a 0 ms wait.
    const wrapped = await fakeElapsed(
      withSharedDrainBudget(async () => {
        for (const hang of HANG_IDS) {
          await resolver
            .resolve({ 'Fn::Join': ['-', [ref(hang), ref(FAIL_ID)]] }, context)
            .catch(() => undefined);
        }
      })
    );

    // The same loop UNWRAPPED, as the control that proves the fixture pays
    // per iteration when nothing shares -- fresh ids so the resolver's cache
    // cannot answer for them.
    const bareContext = makeContext();
    const bare = await fakeElapsed(
      (async () => {
        for (const hang of ['cdkd-drain-bare-a', 'cdkd-drain-bare-b', 'cdkd-drain-bare-c']) {
          control.hangs.add(hang);
          await resolver
            .resolve({ 'Fn::Join': ['-', [ref(hang), ref(FAIL_ID)]] }, bareContext)
            .catch(() => undefined);
        }
      })()
    );

    expect(bare, 'the unwrapped loop pays the cap per iteration').toBe(3 * cap);
    expect(wrapped, 'the wrapped loop paid it once').toBe(cap);
  });

  it('ordinary resolution time between drains does not spend the shared budget', async () => {
    // The budget is REMAINING WAIT, not a deadline. Held as an absolute
    // instant it is spent by wall clock, so a wrapped loop that fails once
    // with a fast sibling and then does ordinary AWS work leaves a later
    // iteration with zero grace -- strictly worse for outputs 2..N than not
    // wrapping at all, in the direction this issue exists to fix.
    // The clean step is LONGER than the whole budget, so a wall-clock
    // deadline is already past when step 3 arms and the two readings sit as
    // far apart as they can: the whole remainder against none of it.
    vi.useFakeTimers();
    const cap = 1_000;
    const siblingWait = 80;
    concurrentDrainCap.ms = cap;
    control.delays.set(SLOW_ID, siblingWait);
    control.fails.add(FAIL_ID);
    control.delays.set('cdkd-drain-clean', 1_200);
    control.hangs.add(HANG_IDS[0]!);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const context = makeContext();

    let lastWait = 0;
    await fakeElapsed(
      withSharedDrainBudget(async () => {
        // 1. A failure whose sibling settles in 80 ms: 80 ms of WAIT spent,
        //    leaving 920 of the 1000.
        await resolver
          .resolve({ 'Fn::Join': ['-', [ref(SLOW_ID), ref(FAIL_ID)]] }, context)
          .catch(() => undefined);
        // 2. Ordinary work, longer than the whole budget, with no rejection:
        //    spends nothing, because nothing drained.
        await resolver.resolve(ref('cdkd-drain-clean'), context);
        // 3. A second failure, this time against a sibling that never settles.
        const started = Date.now();
        await resolver
          .resolve({ 'Fn::Join': ['-', [ref(HANG_IDS[0]!), ref(FAIL_ID)]] }, context)
          .catch(() => undefined);
        lastWait = Date.now() - started;
      })
    );

    // Exactly the remainder: the budget was charged step 1's sibling wait and
    // nothing else. A wall-clock deadline leaves 0 here, since step 2 alone
    // outlasts the cap; charging nothing at all would leave the whole cap.
    expect(lastWait, 'the last drain kept the grace the clean step did not spend').toBe(
      cap - siblingWait
    );
  });

  it('nested drains waiting CONCURRENTLY charge the budget once, not once per level', async () => {
    // The outer drain's wait CONTAINS the inner one's, so charging each level
    // would spend the shared budget once per level and re-create the
    // depth x cap shape one layer down -- the thing the shared budget exists
    // to remove. Only the outermost WAITING drain charges.
    //
    // The shape matters and a first draft of this case did not discriminate:
    // both levels need a failure of their OWN so they arm together and their
    // waits OVERLAP. With the failure only at the bottom, each level arms
    // after the one below it finished, the waits are sequential, and charging
    // once and charging per level cost the same.
    // A 600 ms budget against 200 ms waits, so the three readings the second
    // drain can take are 400 (charged once), 200 (charged per level) and 600
    // (never charged) -- a cap apart from each other.
    vi.useFakeTimers();
    const cap = 600;
    const levelWait = 200;
    concurrentDrainCap.ms = cap;
    control.delays.set('cdkd-charge-outer', levelWait);
    control.delays.set('cdkd-charge-inner', levelWait);
    control.fails.add(FAIL_ID);
    control.fails.add(FAIL_DEEP_ID);
    control.hangs.add('cdkd-charge-hung');
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const context = makeContext();

    await fakeElapsed(
      withSharedDrainBudget(async () => {
        // Outer and inner both reject at once and both wait 200 ms, together.
        const spentStart = Date.now();
        await resolver
          .resolve(
            {
              'Fn::Join': [
                '-',
                [
                  ref(FAIL_ID),
                  ref('cdkd-charge-outer'),
                  [ref(FAIL_DEEP_ID), ref('cdkd-charge-inner')],
                ],
              ],
            },
            context
          )
          .catch(() => undefined);
        const spent = Date.now() - spentStart;

        // What is left decides it: `cap - spent` if that overlapping wait was
        // charged once, `cap - 2 x spent` if each level charged its own, the
        // whole cap if nothing was charged.
        const started = Date.now();
        await resolver
          .resolve({ 'Fn::Join': ['-', [ref('cdkd-charge-hung'), ref(FAIL_ID)]] }, context)
          .catch(() => undefined);
        const left = Date.now() - started;

        // The two levels waited TOGETHER: one nominal wait on the clock, not
        // two in sequence. A fixture where they no longer overlap would read
        // 2 x here, and the case would then discriminate nothing below.
        expect(spent, 'the overlapping wait cost one wait, not one per level').toBe(levelWait);
        expect(left, 'the overlapping wait was charged once, not twice, and not never').toBe(
          cap - spent
        );
      })
    );
  });

  it('two conditions share the CALLER\'s budget when there is one, and not otherwise', async () => {
    // Both halves, because the file had only the first and `cdkd import`
    // made the second reachable by calling `evaluateConditions` inside its
    // own wrap:
    //
    //   no caller budget -> each condition gets its OWN cap. A failed
    //     condition is downgraded and evaluation continues, so one
    //     condition's slow parts must not spend the next one's.
    //   inside a caller's budget -> they SHARE it, so the caller's aggregate
    //     bound holds. `import` runs this with a lock held and `saveState`
    //     downstream.
    //
    // A version of this case that did not wrap measured identically either
    // way, which is why the wrapped half is the discriminating one.
    vi.useFakeTimers();
    const cap = 120;
    concurrentDrainCap.ms = cap;
    control.hangs.add('cdkd-cond-hang-a');
    control.hangs.add('cdkd-cond-hang-b');
    control.fails.add(FAIL_ID);
    const context = makeContext();
    context.template.Conditions = {
      First: {
        'Fn::Equals': [
          { 'Fn::Join': ['-', [ref('cdkd-cond-hang-a'), ref(FAIL_ID)]] },
          'never-equal',
        ],
      },
      Second: {
        'Fn::Equals': [
          { 'Fn::Join': ['-', [ref('cdkd-cond-hang-b'), ref(FAIL_ID)]] },
          'never-equal',
        ],
      },
    };
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    // INSIDE a caller's budget: the two conditions share it, so the total is
    // one cap rather than two -- the first waits it out, the second arms
    // against a spent remainder.
    const wrappedRun = withSharedDrainBudget(() => resolver.evaluateConditions(context));
    const wrappedElapsed = await fakeElapsed(wrappedRun);
    const wrapped = await wrappedRun;

    expect(wrapped['First']).toBe(false);
    expect(wrapped['Second']).toBe(false);
    expect(wrappedElapsed, 'the conditions shared the caller budget').toBe(cap);

    // NO caller budget: each condition opens its own, so the total is two
    // caps. Fresh ids, because the resolver caches a resolved reference.
    control.hangs.add('cdkd-cond-hang-c');
    control.hangs.add('cdkd-cond-hang-d');
    const bare = makeContext();
    bare.template.Conditions = {
      First: {
        'Fn::Equals': [
          { 'Fn::Join': ['-', [ref('cdkd-cond-hang-c'), ref(FAIL_ID)]] },
          'never-equal',
        ],
      },
      Second: {
        'Fn::Equals': [
          { 'Fn::Join': ['-', [ref('cdkd-cond-hang-d'), ref(FAIL_ID)]] },
          'never-equal',
        ],
      },
    };
    const bareElapsed = await fakeElapsed(
      new IntrinsicFunctionResolver('us-east-1').evaluateConditions(bare)
    );
    expect(bareElapsed, 'unwrapped, each condition got its own budget').toBe(2 * cap);
  });

  it('a drain arming while another WAITS gets what is left of the open window', async () => {
    // `remaining` is charged when the last waiter leaves, so a drain arming
    // mid-window must subtract the part of that window already run. Without
    // it, two staggered drains each arm against the full remainder and keep
    // extending the bound: at a 100 ms budget, A at t=0 and B at t=80 were
    // released at 100 and 180 (measured on review).
    vi.useFakeTimers();
    const cap = 200;
    const stagger = 120;
    concurrentDrainCap.ms = cap;
    control.hangs.add('cdkd-stagger-a');
    control.hangs.add('cdkd-stagger-b');
    control.fails.add(FAIL_ID);
    control.fails.add(FAIL_DEEP_ID);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const context = makeContext();

    const total = await fakeElapsed(
      withSharedDrainBudget(async () => {
        const first = resolver
          .resolve({ 'Fn::Join': ['-', [ref('cdkd-stagger-a'), ref(FAIL_ID)]] }, context)
          .catch(() => undefined);
        // Start the second one well into the first's window.
        await new Promise((resolve) => setTimeout(resolve, stagger));
        const second = resolver
          .resolve({ 'Fn::Join': ['-', [ref('cdkd-stagger-b'), ref(FAIL_DEEP_ID)]] }, context)
          .catch(() => undefined);
        await Promise.all([first, second]);
      })
    );

    // Both drains hang, so the budget is spent in full and no further: the
    // second is released together with the first, at the cap. Arming it
    // against the whole remainder instead releases it at `stagger + cap`.
    expect(total, 'the second drain took what was LEFT of the window').toBe(cap);
  });

  it('a re-entrant `resolve` INHERITS the open budget instead of resetting it', async () => {
    // `ResolverContext.conditionResolver` is an optional field on the
    // EXPORTED interface, and `resolveValue` invokes it INSIDE the store
    // `resolve` opened. Nothing in cdkd sets it except `evaluateConditions`,
    // which is what leaves this unreached today — but it is a publicly
    // reachable path, and a caller that sets the hook and re-enters
    // `resolver.resolve(...)` from it lands on the inheritance branch. Without
    // that branch each level opens a FRESH budget and the bound goes back to
    // depth x cap, which is the defect the per-resolution budget removed.
    vi.useFakeTimers();
    const cap = 60;
    concurrentDrainCap.ms = cap;
    for (const id of HANG_IDS) control.hangs.add(id);
    control.fails.add(FAIL_DEEP_ID);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const context = makeContext();

    // Depth 1 through the same path, as the control.
    const flatContext = makeContext();
    flatContext.conditionResolver = async () => true;
    const flatRun = resolver.resolve(
      { 'Fn::Join': ['-', [ref(HANG_IDS[0]!), ref(FAIL_DEEP_ID)]] },
      flatContext
    );
    const flat = await fakeElapsed(flatRun.catch(() => undefined));
    await expect(flatRun).rejects.toThrow(`refused ${FAIL_DEEP_ID}`);

    // Three RE-ENTRANT levels: each hook body calls `resolve` again, so the
    // budget is opened once at the top and inherited twice.
    let depth = 0;
    context.conditionResolver = async (): Promise<boolean> => {
      depth += 1;
      const inner =
        depth < 3
          ? { Condition: 'Deeper' }
          : { 'Fn::Join': ['-', [ref(HANG_IDS[2]!), ref(FAIL_DEEP_ID)]] };
      await resolver.resolve({ 'Fn::Join': ['-', [ref(HANG_IDS[depth - 1]!), inner]] }, context);
      return true;
    };

    const nestedRun = resolver.resolve({ Condition: 'Top' }, context);
    const elapsed = await fakeElapsed(nestedRun.catch(() => undefined));
    await expect(nestedRun).rejects.toThrow(`refused ${FAIL_DEEP_ID}`);

    expect(flat, 'the control waited exactly the cap').toBe(cap);
    // Three nested `resolve` calls. Opening a fresh budget at each costs 3 x
    // the cap; inheriting costs it once.
    expect(elapsed, 'the re-entrant calls shared ONE budget').toBe(cap);
  });

  it('a CONDITION operand gets one budget too, not one per nesting level', async () => {
    // `evaluateConditions` enters the private resolvers directly rather than
    // through `resolve`, so without its own store every nested drain under a
    // condition operand would take a fresh cap. A condition's failure is
    // downgraded to false rather than thrown, so the wait is the observable.
    vi.useFakeTimers();
    const cap = 60;
    concurrentDrainCap.ms = cap;
    for (const id of HANG_IDS) control.hangs.add(id);
    control.fails.add(FAIL_DEEP_ID);
    const context = makeContext();
    context.template.Conditions = {
      Deep: {
        'Fn::Equals': [
          {
            'Fn::Join': [
              '-',
              [ref(HANG_IDS[0]!), [ref(HANG_IDS[1]!), [ref(HANG_IDS[2]!), ref(FAIL_DEEP_ID)]]],
            ],
          },
          'never-equal',
        ],
      },
    };
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    // Depth 1 through the same entry point, as the control.
    context.template.Conditions['Flat'] = {
      'Fn::Equals': [{ 'Fn::Join': ['-', [ref(HANG_IDS[0]!), ref(FAIL_DEEP_ID)]] }, 'never-equal'],
    };
    const flat = await fakeElapsed(
      resolver.evaluateConditions({
        ...context,
        template: { ...context.template, Conditions: { Flat: context.template.Conditions['Flat'] } },
      } as never)
    );
    delete context.template.Conditions['Flat'];

    const deepRun = resolver.evaluateConditions(context);
    const elapsed = await fakeElapsed(deepRun);
    const conditions = await deepRun;

    expect(conditions['Deep'], 'a failed condition is downgraded, not thrown').toBe(false);
    expect(flat, 'the control waited exactly the cap').toBe(cap);
    expect(elapsed, 'waited it ONCE, not once per level').toBe(cap);
  });

  it('two resolutions sharing one context do not share one budget', async () => {
    // A budget keyed by the CONTEXT was the first shape here, and it is
    // wrong: the engine holds one context per pass and can have more than one
    // `resolve` in flight against it. The second call would then inherit the
    // first's budget — measured when this was keyed by context: at an 80 ms
    // cap it waited 19 ms and returned before its own sibling had recorded.
    vi.useFakeTimers();
    const cap = 140;
    const siblingWait = 90;
    const stagger = 80;
    concurrentDrainCap.ms = cap;
    control.hangs.add(HANG_IDS[0]!);
    control.fails.add(FAIL_ID);
    control.delays.set(SLOW_ID, siblingWait);
    const context = makeContext();
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    // First resolution: fails at once and then waits out its whole budget on
    // a part that never settles.
    const first = resolver.resolve(
      { 'Fn::Join': ['-', [ref(HANG_IDS[0]!), ref(FAIL_ID)]] },
      context
    );
    const firstSettled = watch(first);
    void first.catch(() => undefined);
    // Start the second one late enough that a SHARED budget would have only
    // 60 ms left, less than the 90 ms its own sibling needs. The first call
    // is actually WAITING for that whole 80 ms, which is what spends a
    // budget -- unlike the clear-on-the-way-out case above, where the first
    // call barely waits and a leaked budget stays nearly full.
    await vi.advanceTimersByTimeAsync(stagger);
    expect(firstSettled.state(), 'the first is still draining').toBe('pending');

    const second = resolver.resolve({ 'Fn::Join': ['-', [ref(SLOW_ID), ref(FAIL_ID)]] }, context);
    const secondElapsed = await fakeElapsed(second.catch(() => undefined));
    await expect(second).rejects.toThrow(`refused ${FAIL_ID}`);

    // Its own budget waits the sibling out and then stops: 90. A budget
    // shared with the first call has 60 left at this point and releases the
    // rejection at 60, before the sibling recorded.
    expect(secondElapsed, 'the second call got its own budget').toBe(siblingWait);
    expect(
      context.recordedSecretValues.get(valueOf(SLOW_ID)),
      "the second call's own sibling recorded before its rejection surfaced",
    ).toBe(ref(SLOW_ID));
    await expect(first).rejects.toThrow(`refused ${FAIL_ID}`);
  });

  it('the nested rule: an inner drain holds its failure, and the EARLIER, deeper one is still reported (issue #2805)', async () => {
    // The inner list drains around its own held sibling, so its earlier
    // rejection is still in that drain when the outer join's later one
    // arrives. Picking by ARRIVAL reported the later, shallower failure;
    // pre-drain the inner rejected at once and the caller saw the DEEPER one,
    // which is what the capture order restores. The shallower failure is held
    // for a turn: two failures in ONE turn reach their drains in an order set
    // by how many async layers each crosses (measured: ungated, the deeper
    // lookup rejects first and still reaches its drain second), so only
    // failures a turn apart have an order this case can assert.
    const held = gate();
    const shallowGate = gate();
    control.holds.set(SLOW_ID, held.promise);
    control.holds.set(FAIL_ID, shallowGate.promise);
    control.fails.add(FAIL_DEEP_ID);
    control.fails.add(FAIL_ID);
    const context = makeContext();
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    const pending = resolver.resolve(
      { 'Fn::Join': ['-', [[ref(SLOW_ID), ref(FAIL_DEEP_ID)], ref(FAIL_ID)]] },
      context
    );
    const seen = watch(pending);
    await settleTurn();
    shallowGate.open();
    await settleTurn();
    expect(seen.state()).toBe('pending');
    held.open();

    const error = await pending.then(
      () => undefined,
      (reason: unknown) => reason
    );
    expect((error as Error).message, 'the earlier, deeper failure is the one reported').toBe(
      `refused ${FAIL_DEEP_ID}`
    );
    // The whole sequence, not only the two rejections: the deeper one really
    // does happen first, and the held sibling really does record after both —
    // so the outer join RECEIVED the shallower one first, and reporting the
    // deeper one is a selection by capture order rather than by arrival.
    expect(control.events, 'deep rejects, shallow rejects, then the held sibling records').toEqual([
      `reject:${FAIL_DEEP_ID}`,
      `reject:${FAIL_ID}`,
      `record:${SLOW_ID}`,
    ]);
  });

  it('the nested rule selects by TIME, not by depth: a shallower failure that came first still wins (issue #2805)', async () => {
    // The converse of the case above, same shape, opposite order. A rule
    // preferring the DEEPEST failure passes the case above and fails this one.
    const held = gate();
    const deepGate = gate();
    control.holds.set(SLOW_ID, held.promise);
    control.holds.set(FAIL_DEEP_ID, deepGate.promise);
    control.fails.add(FAIL_DEEP_ID);
    control.fails.add(FAIL_ID);
    const context = makeContext();
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    const pending = resolver.resolve(
      { 'Fn::Join': ['-', [[ref(SLOW_ID), ref(FAIL_DEEP_ID)], ref(FAIL_ID)]] },
      context
    );
    const seen = watch(pending);
    await settleTurn();
    deepGate.open();
    await settleTurn();
    expect(seen.state()).toBe('pending');
    held.open();

    await expect(pending).rejects.toThrow(`refused ${FAIL_ID}`);
    expect(control.events, 'shallow rejects, deep rejects, then the held sibling records').toEqual([
      `reject:${FAIL_ID}`,
      `reject:${FAIL_DEEP_ID}`,
      `record:${SLOW_ID}`,
    ]);
  });

  it('the capture order survives TWO nested drains, each holding a later failure of its own (issue #2805)', async () => {
    // `[[[slow, deep], mid], shallow]`: the innermost list holds the earliest
    // failure behind its slow sibling, the middle list receives its own later
    // failure first, and the join receives the latest one first of all. Every
    // drain above the innermost must compare by the order it was CAPTURED in.
    const held = gate();
    const midGate = gate();
    const shallowGate = gate();
    control.holds.set(SLOW_ID, held.promise);
    control.holds.set(FAIL_LATE_ID, midGate.promise);
    control.holds.set(FAIL_ID, shallowGate.promise);
    control.fails.add(FAIL_DEEP_ID);
    control.fails.add(FAIL_LATE_ID);
    control.fails.add(FAIL_ID);
    const context = makeContext();
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    const pending = resolver.resolve(
      { 'Fn::Join': ['-', [[[ref(SLOW_ID), ref(FAIL_DEEP_ID)], ref(FAIL_LATE_ID)], ref(FAIL_ID)]] },
      context
    );
    const seen = watch(pending);
    await settleTurn();
    midGate.open();
    await settleTurn();
    shallowGate.open();
    await settleTurn();
    expect(seen.state()).toBe('pending');
    held.open();

    const error = await pending.then(
      () => undefined,
      (reason: unknown) => reason
    );
    expect((error as Error).message, 'the earliest failure, two levels down').toBe(
      `refused ${FAIL_DEEP_ID}`
    );
    expect(control.events).toEqual([
      `reject:${FAIL_DEEP_ID}`,
      `reject:${FAIL_LATE_ID}`,
      `reject:${FAIL_ID}`,
      `record:${SLOW_ID}`,
    ]);
  });

  it('an error object an EARLIER resolution already threw is ordered by its arrival, not by that old capture (issue #2805)', async () => {
    // A memoized refusal can be thrown again, as the same object, by a later
    // resolution. The order the first resolution recorded for it predates the
    // second one entirely, and honouring it would make that error win every
    // later race it enters.
    const reused = new Error(`refused ${FAIL_DEEP_ID}`);
    control.reusedErrors.set(FAIL_DEEP_ID, reused);
    control.fails.add(FAIL_DEEP_ID);
    control.fails.add(FAIL_ID);

    // NESTED, so the first resolution really records a capture order for the
    // object: a top-level drain has no parent to record it for.
    const first = new IntrinsicFunctionResolver('us-east-1').resolve(
      { 'Fn::Join': ['-', [[ref(FAIL_DEEP_ID)]]] },
      makeContext()
    );
    await expect(first, 'the first resolution throws the reused object').rejects.toBe(reused);

    const deepGate = gate();
    control.holds.set(FAIL_DEEP_ID, deepGate.promise);
    control.events.length = 0;
    const second = new IntrinsicFunctionResolver('us-east-1').resolve(
      { 'Fn::Join': ['-', [ref(FAIL_DEEP_ID), ref(FAIL_ID)]] },
      makeContext()
    );
    await settleTurn();
    deepGate.open();

    await expect(second).rejects.toThrow(`refused ${FAIL_ID}`);
    expect(control.events, 'the fresh failure really did come first').toEqual([
      `reject:${FAIL_ID}`,
      `reject:${FAIL_DEEP_ID}`,
    ]);
  });

  it('two resolutions whose nested drains throw ONE error object at once each keep their own capture order (issue #2805)', async () => {
    // A single record per error object would let the second inner drain's
    // write replace the first's before the first's parent read it: that parent
    // would then order its legitimate early capture by arrival and report its
    // own later failure. Both holds are released in the same turn so both
    // inner drains throw before either parent runs. This pins a SINGLE record
    // per error that names its receiving drain (measured: red against that
    // shape), not one map shared by every drain, which records the same order
    // here and passes; the reused-object and concurrent cases pin that one.
    const shared = new Error(`refused ${FAIL_DEEP_ID}`);
    const deepB = 'cdkd-drain-inner-b';
    const slowB = 'cdkd-drain-slow-b';
    const lateA = 'cdkd-drain-tardy-a';
    const lateB = 'cdkd-drain-tardy-b';
    control.reusedErrors.set(FAIL_DEEP_ID, shared);
    control.reusedErrors.set(deepB, shared);
    for (const id of [FAIL_DEEP_ID, deepB, lateA, lateB]) control.fails.add(id);
    const held = gate();
    const lateGate = gate();
    control.holds.set(SLOW_ID, held.promise);
    control.holds.set(slowB, held.promise);
    control.holds.set(lateA, lateGate.promise);
    control.holds.set(lateB, lateGate.promise);

    const a = new IntrinsicFunctionResolver('us-east-1').resolve(
      { 'Fn::Join': ['-', [[ref(SLOW_ID), ref(FAIL_DEEP_ID)], ref(lateA)]] },
      makeContext()
    );
    const b = new IntrinsicFunctionResolver('us-east-1').resolve(
      { 'Fn::Join': ['-', [[ref(slowB), ref(deepB)], ref(lateB)]] },
      makeContext()
    );
    const aSeen = watch(a);
    const bSeen = watch(b);
    await settleTurn();
    lateGate.open();
    await settleTurn();
    expect([aSeen.state(), bSeen.state()], 'both still held by their slow siblings').toEqual([
      'pending',
      'pending',
    ]);
    held.open();

    await expect(a, 'resolution A reports its earlier, nested failure').rejects.toBe(shared);
    await expect(b, 'resolution B reports its earlier, nested failure').rejects.toBe(shared);
    expect(control.events.slice(0, 4).sort(), 'both deep failures came before both late ones').toEqual(
      [`reject:${FAIL_DEEP_ID}`, `reject:${deepB}`, `reject:${lateA}`, `reject:${lateB}`].sort()
    );
    expect(control.events.slice(0, 2).sort()).toEqual([`reject:${FAIL_DEEP_ID}`, `reject:${deepB}`].sort());
  });

  it.each([
    ['undefined', 'rejectsWithUndefined'],
    ['null', 'rejectsWithNull'],
  ] as const)(
    'a NESTED drain rejecting with `%s` hands it on unchanged, with no capture order to record (issue #2805)',
    async (_label, set) => {
      // A `WeakMap` refuses a primitive key, so the record a nested drain
      // writes for its parent is guarded: without the guard the drain would
      // throw a `TypeError` of its own in place of the reason.
      control[set].add(FAIL_ID);
      control.fails.add(FAIL_ID);

      const outcome = await new IntrinsicFunctionResolver('us-east-1')
        .resolve({ 'Fn::Join': ['-', [[ref(FAIL_ID)]]] }, makeContext())
        .then(
          () => ({ settled: 'fulfilled' as const, value: undefined as unknown }),
          (reason: unknown) => ({ settled: 'rejected' as const, value: reason })
        );

      expect(outcome.settled).toBe('rejected');
      expect(outcome.value).toBe(set === 'rejectsWithNull' ? null : undefined);
    }
  );

  it('two SIBLING drains throwing one error object in the same turn keep the earlier capture (issue #2805)', async () => {
    // `[[slow, shared], other, [slowB, sharedAgain]]`: the first list captures
    // the shared object first, the join then receives `other`, and the second
    // list captures the same object last. Both lists are released in one turn,
    // so the second list's record lands before the join reads the first's.
    const shared = new Error(`refused ${FAIL_DEEP_ID}`);
    const deepB = 'cdkd-drain-inner-b';
    const slowB = 'cdkd-drain-slow-b';
    control.reusedErrors.set(FAIL_DEEP_ID, shared);
    control.reusedErrors.set(deepB, shared);
    for (const id of [FAIL_DEEP_ID, deepB, FAIL_ID]) control.fails.add(id);
    const held = gate();
    const otherGate = gate();
    const deepBGate = gate();
    control.holds.set(SLOW_ID, held.promise);
    control.holds.set(slowB, held.promise);
    control.holds.set(FAIL_ID, otherGate.promise);
    control.holds.set(deepB, deepBGate.promise);

    const pending = new IntrinsicFunctionResolver('us-east-1').resolve(
      {
        'Fn::Join': [
          '-',
          [[ref(SLOW_ID), ref(FAIL_DEEP_ID)], ref(FAIL_ID), [ref(slowB), ref(deepB)]],
        ],
      },
      makeContext()
    );
    const seen = watch(pending);
    await settleTurn();
    otherGate.open();
    await settleTurn();
    deepBGate.open();
    await settleTurn();
    expect(seen.state()).toBe('pending');
    held.open();

    await expect(pending, 'the first capture of the shared object').rejects.toBe(shared);
    expect(control.events.slice(0, 3)).toEqual([
      `reject:${FAIL_DEEP_ID}`,
      `reject:${FAIL_ID}`,
      `reject:${deepB}`,
    ]);
  });

  it('two SIBLING drains throwing one error object: a LATER capture written first does not stand (issue #2805)', async () => {
    // The mirror of the case above: `[[slowB, sharedLater], other, [slow,
    // sharedEarly]]`. The FIRST list captures the shared object last, so when
    // both lists are released in one turn the later capture reaches the
    // join's map first. Keeping whichever order was written first reports
    // `other`.
    const shared = new Error(`refused ${FAIL_DEEP_ID}`);
    const deepB = 'cdkd-drain-inner-b';
    const slowB = 'cdkd-drain-slow-b';
    control.reusedErrors.set(FAIL_DEEP_ID, shared);
    control.reusedErrors.set(deepB, shared);
    for (const id of [FAIL_DEEP_ID, deepB, FAIL_ID]) control.fails.add(id);
    const held = gate();
    const otherGate = gate();
    const deepBGate = gate();
    control.holds.set(SLOW_ID, held.promise);
    control.holds.set(slowB, held.promise);
    control.holds.set(FAIL_ID, otherGate.promise);
    control.holds.set(deepB, deepBGate.promise);

    const pending = new IntrinsicFunctionResolver('us-east-1').resolve(
      {
        'Fn::Join': [
          '-',
          [[ref(slowB), ref(deepB)], ref(FAIL_ID), [ref(SLOW_ID), ref(FAIL_DEEP_ID)]],
        ],
      },
      makeContext()
    );
    const seen = watch(pending);
    await settleTurn();
    otherGate.open();
    await settleTurn();
    deepBGate.open();
    await settleTurn();
    expect(seen.state()).toBe('pending');
    held.open();

    await expect(pending, 'the earlier capture of the shared object').rejects.toBe(shared);
    expect(control.events.slice(0, 3)).toEqual([
      `reject:${FAIL_DEEP_ID}`,
      `reject:${FAIL_ID}`,
      `reject:${deepB}`,
    ]);
  });

  it("the issue's own shape with NO gate on the failures: two failures in one turn are ranked by when they reach a drain (issue #2805)", async () => {
    // `['-', [[SLOW_held, FAIL_deep], FAIL_shallow]]`, only the slow sibling
    // held, exactly as the issue measured it. The deeper lookup rejects FIRST
    // (the event log), but it crosses more async layers than the shallower
    // one before a drain captures it, so it is captured SECOND and the
    // shallower failure is reported. This pins the documented bound — the
    // same-turn order is scheduling, not time — rather than a guarantee: a
    // change in how many layers either path crosses may flip it.
    const held = gate();
    control.holds.set(SLOW_ID, held.promise);
    control.fails.add(FAIL_DEEP_ID);
    control.fails.add(FAIL_ID);

    const pending = new IntrinsicFunctionResolver('us-east-1').resolve(
      { 'Fn::Join': ['-', [[ref(SLOW_ID), ref(FAIL_DEEP_ID)], ref(FAIL_ID)]] },
      makeContext()
    );
    const seen = watch(pending);
    await settleTurn();
    expect(seen.state()).toBe('pending');
    held.open();

    await expect(pending).rejects.toThrow(`refused ${FAIL_ID}`);
    expect(control.events, 'the deeper lookup really does reject first').toEqual([
      `reject:${FAIL_DEEP_ID}`,
      `reject:${FAIL_ID}`,
      `record:${SLOW_ID}`,
    ]);
  });

  it('an order a CONCURRENT resolution recorded for the same error object is not imported (issue #2805)', async () => {
    // Recency is not nesting. The second resolution is OPEN when the first
    // one's nested drain captures the shared object and throws it, so an order
    // compared only against when a drain started would pass, and the shared
    // object would outrank the second resolution's own earlier failure.
    // Two secret ids fail with ONE shared object, the shape of a memoized
    // refusal reached from two resolutions.
    const shared = new Error(`refused ${FAIL_DEEP_ID}`);
    control.reusedErrors.set(FAIL_DEEP_ID, shared);
    control.reusedErrors.set(FAIL_LATE_ID, shared);
    control.fails.add(FAIL_DEEP_ID);
    control.fails.add(FAIL_LATE_ID);
    control.fails.add(FAIL_ID);
    const freshGate = gate();
    const sharedGate = gate();
    control.holds.set(FAIL_ID, freshGate.promise);
    control.holds.set(FAIL_LATE_ID, sharedGate.promise);

    // The second resolution opens FIRST and stays open throughout.
    const second = new IntrinsicFunctionResolver('us-east-1').resolve(
      { 'Fn::Join': ['-', [ref(FAIL_ID), ref(FAIL_LATE_ID)]] },
      makeContext()
    );
    const secondSeen = watch(second);
    // The other resolution throws the shared object out of a NESTED drain.
    const other = new IntrinsicFunctionResolver('us-east-1').resolve(
      { 'Fn::Join': ['-', [[ref(FAIL_DEEP_ID)]]] },
      makeContext()
    );
    await expect(other, 'the other resolution throws the shared object').rejects.toBe(shared);
    expect(secondSeen.state(), 'the second resolution is still open').toBe('pending');

    freshGate.open();
    await settleTurn();
    sharedGate.open();

    await expect(second, "the second resolution's own first failure").rejects.toThrow(
      `refused ${FAIL_ID}`
    );
    expect(control.events).toEqual([
      `reject:${FAIL_DEEP_ID}`,
      `reject:${FAIL_ID}`,
      `reject:${FAIL_LATE_ID}`,
    ]);
  });

  it('a LIST inside a join part drains too, which a join-level drain alone would not do', async () => {
    // `resolveValue`'s array arm is its own concurrent resolution. With only
    // `resolveJoin` drained, the inner list rejects early, the join sees its
    // single part as settled, and the held child inside the list is still in
    // flight when the caller is reached.
    const held = gate();
    control.holds.set(SLOW_ID, held.promise);
    control.fails.add(FAIL_ID);
    const context = makeContext();
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    const pending = resolver.resolve(
      { 'Fn::Join': ['-', [[ref(SLOW_ID), ref(FAIL_ID)]]] },
      context
    );
    const seen = watch(pending);

    await settleTurn();
    expect(control.events).toContain(`reject:${FAIL_ID}`);
    expect(seen.state(), 'the inner list must drain before its rejection surfaces').toBe('pending');

    held.open();
    await expect(pending).rejects.toThrow(`refused ${FAIL_ID}`);
    expect(context.recordedSecretValues.get(valueOf(SLOW_ID))).toBe(ref(SLOW_ID));
  });
});

describe('the drain covers every concurrent site the resolver has (issue #2563)', () => {
  it('every public member that can reach a drain opens a budget store', () => {
    // The concurrency fence below pins WHERE a drain starts. This one pins
    // that every way IN opens a budget first, which is the property the
    // per-resolution cap rests on: a new public method calling
    // `this.resolveValue` directly -- exactly what `evaluateConditions`
    // does -- would take the helper's no-store fallback, and a 4-deep
    // template would hold `saveState` for 4 x the cap with the S3 lock in
    // hand. Every other case in this file would stay green.
    //
    // A SYNTACTIC regression check, not a proof of coverage: it asks whether
    // a public reacher opens a budget somewhere in its body, not whether the
    // resolution runs inside it, so `run(() => undefined)` beside a bare
    // `this.resolveValue(...)` passes. What it catches is the realistic
    // shape -- a new way in that opens no budget at all.
    //
    // Reachability follows exactly TWO edge shapes, transitively to a fixed
    // point: a `this.<identifier>(...)` call (`resolver.<identifier>(...)` in a
    // split-out function), and a call to a split-out function whose FIRST
    // argument is that same receiver (`f(this, ...)` / `f(resolver, ...)`).
    // A split-out function is one taking `IntrinsicFunctionResolver` first
    // (#4337); a call passing ANOTHER resolver (a producer-region guest) is not
    // an edge, as `guest.resolveValue(...)` was not.
    // That is the weak half of this case and it is stated as such -- a first
    // cut that looked one level deep at methods alone stayed green under
    // three real shapes (measured), and the current walk is still green under
    // these, all measured rather than reasoned:
    //
    //   const self = this; self.resolveValue(...)      // aliased receiver
    //   this.resolveValue.bind(this)                   // no call node
    //   this['resolveValue'](...)                      // element access
    //   a public getter returning a closure over it
    //   a static method reaching through a parameter
    //   an exported module-level function calling a private resolver
    //   a second declaration of a public reacher's NAME (the members map is
    //     keyed by bare name file-wide, so the later one wins)
    //   a `#private` hop -- `public -> this.#hop() -> this.resolveValue()` --
    //     since collection requires `ts.isIdentifier(name)` and a
    //     `PrivateIdentifier` member is never collected, so the edge dangles
    //   a `drainDeadlines.run` in a branch that does not cover the call
    //
    // The seeds themselves are seeds rather than exemptions, so making
    // `resolveValue` or `resolveJoin` public (dropping `private` / `@internal`)
    // reds too -- an outside caller of one gets no store. That an `@internal`
    // member has no outside caller is held by
    // `split-host-internal-callers.test.ts`, since the compiler no longer is.
    const file = join(import.meta.dirname, '../../../src/deployment/intrinsic-function-resolver.ts');
    const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);

    // DERIVED from the call sites of `allSettledKeepingFirstRejection`, not
    // named: a new public method that fans out through the blessed helper
    // itself -- the one shape this file's design actively invites -- is a
    // drain neither fence saw while the seeds were a literal pair. The
    // equality assertion below is what makes a third call site announce
    // itself rather than silently widening the seed set.
    const HELPER = 'allSettledKeepingFirstRejection';
    // A split-out function's key, so `evaluateConditions` the class method and
    // `evaluateConditions` the function it delegates to stay two units.
    const fnKey = (name: string): string => `fn:${name}`;
    // The name of a function declaration's resolver parameter: its FIRST
    // parameter, typed `IntrinsicFunctionResolver`.
    const resolverParam = (node: ts.FunctionDeclaration): string | undefined => {
      const first = node.parameters[0];
      if (node.name === undefined || node.body === undefined || first === undefined) return undefined;
      return first.type?.getText() === 'IntrinsicFunctionResolver' && ts.isIdentifier(first.name)
        ? first.name.text
        : undefined;
    };
    const drainSeeds = new Set<string>();
    const unowned: string[] = [];
    const seedWalk = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === HELPER) {
        let owner: string | undefined;
        let inHelper = false;
        // Walk OUT through nested functions rather than stopping at the first
        // one: a call inside a local helper function declared in a method is
        // still that method's call site. Only the helper's OWN declaration is
        // exempt, by name, so its recursive shape is not a seed of itself.
        for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
          if (ts.isFunctionDeclaration(n) && n.name?.text === HELPER) {
            inHelper = true;
            break;
          }
          if (ts.isMethodDeclaration(n) && ts.isIdentifier(n.name)) {
            owner = n.name.text;
            break;
          }
          // A function split out of the class (#4337), keyed apart from the
          // class's members: two of them share a member's name.
          if (ts.isFunctionDeclaration(n) && resolverParam(n) !== undefined) {
            owner = fnKey(n.name!.text);
            break;
          }
          if (ts.isPropertyDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined) {
            owner = n.name.text;
            break;
          }
        }
        // A call at module scope, or anywhere else this walk cannot attribute,
        // must FAIL rather than vanish -- an unattributed site is exactly the
        // silent third site the derivation exists to stop.
        if (!inHelper) {
          if (owner === undefined) unowned.push(node.getText().slice(0, 60));
          else drainSeeds.add(owner);
        }
      }
      ts.forEachChild(node, seedWalk);
    };
    // Every file of the split resolver (#4337): a module-scope call site in a
    // split-out module must still be attributed or refused.
    for (const rel of RESOLVER_FAMILY) {
      const abs = join(import.meta.dirname, '../../..', rel);
      seedWalk(ts.createSourceFile(abs, readFileSync(abs, 'utf8'), ts.ScriptTarget.Latest, true));
    }
    expect(
      unowned,
      `a call to ${HELPER} that this walk cannot attribute to a method or callable field — ` +
        'give it one, or teach the walk the shape',
    ).toEqual([]);
    // Like the sibling `Promise` fence's `const P = Promise` caveat: this
    // finds DIRECT calls only, so `const alias = allSettledKeepingFirstRejection;
    // alias(...)` is a call site it does not see.
    expect(
      [...drainSeeds].map((s) => s.replace(/^fn:/, '')).sort(),
      `a new DIRECT call site of ${HELPER} — fence it, then add it here ` +
        '(an aliased call is not seen; see the comment above)',
    ).toEqual(['resolveJoin', 'resolveValue']);
    const DRAIN_SEEDS = [...drainSeeds];
    interface Member {
      readonly name: string;
      readonly isPublic: boolean;
      readonly calls: Set<string>;
      readonly opensBudget: boolean;
      /** A host method whose whole body is `return f(this, ...)`: `f`'s key. */
      readonly delegatesTo?: string;
    }
    const members = new Map<string, Member>();

    /** Local name -> imported name, for one file's named imports (`a as b`). */
    const importAliases = (file: ts.SourceFile): Map<string, string> => {
      const aliases = new Map<string, string>();
      for (const stmt of file.statements) {
        const bindings = ts.isImportDeclaration(stmt) ? stmt.importClause?.namedBindings : undefined;
        if (bindings !== undefined && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            aliases.set(el.name.text, (el.propertyName ?? el.name).getText());
          }
        }
      }
      return aliases;
    };

    // `receiver` is `this` in a class member and the resolver parameter's name
    // in a split-out function.
    const bodyFacts = (
      node: ts.Node,
      receiver: string,
      aliases: Map<string, string>
    ): { calls: Set<string>; opensBudget: boolean } => {
      const calls = new Set<string>();
      let opensBudget = false;
      const isReceiver = (e: ts.Node): boolean =>
        receiver === 'this'
          ? e.kind === ts.SyntaxKind.ThisKeyword
          : ts.isIdentifier(e) && e.text === receiver;
      const visit = (n: ts.Node): void => {
        // A bare call to the opener imported from `drain-budget.ts` counts,
        // which is how `resolve` opens its budget.
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'withSharedDrainBudget') {
          opensBudget = true;
        }
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
          const target = n.expression.expression;
          const name = n.expression.name.getText();
          if (isReceiver(target)) calls.add(name);
          if (target.getText() === 'drainDeadlines' && name === 'run') opensBudget = true;
        }
        if (
          ts.isCallExpression(n) &&
          ts.isIdentifier(n.expression) &&
          n.arguments[0] !== undefined &&
          isReceiver(n.arguments[0])
        ) {
          calls.add(fnKey(aliases.get(n.expression.text) ?? n.expression.text));
        }
        ts.forEachChild(n, visit);
      };
      visit(node);
      return { calls, opensBudget };
    };

    // A split-out function is a way IN exactly when a module outside the
    // resolver family imports it; inside the family it is the class's own code.
    const familyFiles = new Set(RESOLVER_FAMILY.map((rel) => join(import.meta.dirname, '../../..', rel)));
    const importedOutside = new Set<string>();
    const srcDir = join(import.meta.dirname, '../../../src');
    for (const rel of readdirSync(srcDir, { recursive: true, encoding: 'utf8' })) {
      const abs = join(srcDir, rel);
      if (!abs.endsWith('.ts') || familyFiles.has(abs)) continue;
      const text = readFileSync(abs, 'utf8');
      if (!text.includes('intrinsic-resolver/')) continue;
      const osf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true);
      for (const stmt of osf.statements) {
        const bindings = ts.isImportDeclaration(stmt) ? stmt.importClause?.namedBindings : undefined;
        if (
          bindings !== undefined &&
          ts.isNamedImports(bindings) &&
          ts.isStringLiteral((stmt as ts.ImportDeclaration).moduleSpecifier) &&
          ((stmt as ts.ImportDeclaration).moduleSpecifier as ts.StringLiteral).text.includes(
            'intrinsic-resolver/'
          )
        ) {
          for (const el of bindings.elements) importedOutside.add((el.propertyName ?? el.name).getText());
        }
      }
    }
    expect(importedOutside.size, 'no import of a split-out module parsed outside the family').toBeGreaterThan(0);

    const collect = (node: ts.Node, aliases: Map<string, string>): void => {
      // `@internal` is the split resolver's spelling of `private` (#4337).
      const isHidden = (decl: ts.Node, mods: ts.NodeArray<ts.ModifierLike> | undefined): boolean =>
        mods?.some(
          (m) => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword
        ) === true || ts.getJSDocTags(decl).some((t) => t.tagName.text === 'internal');
      if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
        const { calls, opensBudget } = bodyFacts(node, 'this', aliases);
        // A PURE delegate (`resolveParameters` / `evaluateConditions` keep the
        // class API over their split-out functions) is that function as a way
        // in: one hop, and the only path its body has.
        const only = node.body?.statements.length === 1 ? node.body.statements[0] : undefined;
        const call = only !== undefined && ts.isReturnStatement(only) ? only.expression : undefined;
        const delegatesTo =
          call !== undefined &&
          ts.isCallExpression(call) &&
          ts.isIdentifier(call.expression) &&
          call.arguments[0]?.kind === ts.SyntaxKind.ThisKeyword
            ? fnKey(aliases.get(call.expression.text) ?? call.expression.text)
            : undefined;
        members.set(node.name.text, {
          name: node.name.text,
          isPublic: !isHidden(node, node.modifiers),
          calls,
          opensBudget,
          ...(delegatesTo !== undefined && { delegatesTo }),
        });
      }
      // A function split out of the class (#4337): `export function
      // name(resolver: IntrinsicFunctionResolver, ...)`.
      if (ts.isFunctionDeclaration(node)) {
        const receiver = resolverParam(node);
        if (receiver !== undefined) {
          const { calls, opensBudget } = bodyFacts(node, receiver, aliases);
          members.set(fnKey(node.name!.text), {
            name: fnKey(node.name!.text),
            isPublic: importedOutside.has(node.name!.text),
            calls,
            opensBudget,
          });
        }
      }
      // A callable FIELD is an entry point too: `readonly foo = async () => ...`
      if (
        ts.isPropertyDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer !== undefined &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      ) {
        const { calls, opensBudget } = bodyFacts(node.initializer, 'this', aliases);
        members.set(node.name.text, {
          name: node.name.text,
          isPublic: !isHidden(node, node.modifiers),
          calls,
          opensBudget,
        });
      }
      ts.forEachChild(node, (child) => collect(child, aliases));
    };
    collect(sf, importAliases(sf));
    for (const rel of RESOLVER_FAMILY.slice(1)) {
      const abs = join(import.meta.dirname, '../../..', rel);
      const msf = ts.createSourceFile(abs, readFileSync(abs, 'utf8'), ts.ScriptTarget.Latest, true);
      collect(msf, importAliases(msf));
    }
    // A floor per unit SHAPE the walk claims: host members and split-out
    // functions. A parser that silently stopped seeing either would leave the
    // closure below short and the case green.
    expect(
      [...members.keys()].filter((k) => k.startsWith('fn:')).length,
      'no split-out resolver function parsed'
    ).toBeGreaterThanOrEqual(60);
    expect(
      [...members.values()].filter((m) => m.delegatesTo !== undefined).map((m) => m.name).sort(),
      'the pure delegates the walk credits'
    ).toEqual(['evaluateConditions', 'resolveParameters']);
    // A delegate stands for its target: it opens a budget iff the target does.
    for (const m of [...members.values()]) {
      if (m.delegatesTo === undefined) continue;
      const target = members.get(m.delegatesTo);
      expect(target, `${m.name} delegates to ${m.delegatesTo}, which the walk did not parse`).toBeDefined();
      members.set(m.name, { ...m, opensBudget: target!.opensBudget });
    }

    expect(
      DRAIN_SEEDS.every((seed) => members.has(seed)),
      'the walk found neither drain seed — it is matching nothing and would pass vacuously',
    ).toBe(true);

    // Transitive closure over `this.x(...)` edges, seeded at the two members
    // that own the wrapped concurrent sites.
    const reaches = new Set<string>(DRAIN_SEEDS);
    for (let grew = true; grew; ) {
      grew = false;
      for (const m of members.values()) {
        if (reaches.has(m.name)) continue;
        if ([...m.calls].some((c) => reaches.has(c))) {
          reaches.add(m.name);
          grew = true;
        }
      }
    }

    // Opening a budget counts inline `drainDeadlines.run` and a direct call
    // to the module-level `withSharedDrainBudget`, and nothing else --
    // `resolve` delegates to that helper rather than opening inline, and this
    // case red on exactly that refactor, which is the fence doing its job.
    //
    // Deliberately NOT transitive, unlike reachability. A closure over
    // arbitrary `this.x(...)` edges credits a member for calling an opener on
    // a path the drain never takes: make `resolveJoin` public and change its
    // `values = await this.resolveValue(...)` normalisation to `this.resolve`
    // and the closure marks BOTH seeds guarded, though a literal-array join
    // never runs that line (measured). One hop to a known opener is a claim
    // the walk can actually support.
    const opens = new Set<string>(
      [...members.values()].filter((m) => m.opensBudget).map((m) => m.name)
    );

    // Guarded means: the member opens a budget ITSELF -- inline
    // `drainDeadlines.run`, or a direct call to `withSharedDrainBudget`. Not
    // "or delegates to one that does": `opens` above is direct-only, so a
    // public member that loops over `await this.resolve(...)` is reported
    // unguarded even though every iteration opens a budget. That is a FALSE
    // POSITIVE and it is the price of not being transitive, which is the
    // right trade here (a closure credits a member for calling an opener on
    // a path the drain never takes) but should not be described as something
    // it is not. Lexical containment is
    // the stricter reading and `evaluateConditions` legitimately fails it —
    // it reaches the resolver through a local arrow and opens the store
    // around the CALL to that arrow — so this asks the weaker question, which
    // still reds the shape worth catching: a public way in that opens no
    // budget at all.
    const unguarded = [...members.values()]
      .filter((m) => m.isPublic && reaches.has(m.name) && !opens.has(m.name))
      .map((m) => m.name)
      .sort();

    expect(
      [...reaches],
      'the two known entry points must be among the reachers',
    ).toEqual(expect.arrayContaining(['resolve', 'evaluateConditions']));
    expect(
      unguarded,
      'a public member reaches a drain without opening a budget — wrap it in ' +
        '`withSharedDrainBudget`, or the cap goes back to depth x 60 s for anything reached ' +
        'through it. This fence accepts `drainDeadlines.run` too, since either opens a ' +
        'budget; WHICH one is right is behavioural, and the conditions case is what ' +
        'discriminates it (`run` always installs a FRESH store, so it buys nothing inside a ' +
        'caller that already wrapped a loop)',
    ).toEqual([]);
  });

  it('the resolver starts no concurrent resolution outside the wrapped helper', () => {
    // The engine comments now rest on "these are the only two concurrent
    // sites" in a file of this size. Asserted rather than believed, and by
    // PARSING rather than by counting text: a comment mentioning
    // `Promise.all(` would red a text scan, and `Promise.all<unknown>([])`
    // would escape it. Each call is located by its enclosing function, so a
    // third site added later names itself here instead of silently escaping
    // the drain.
    //
    // What this does NOT catch, stated so the assertion is not read as more
    // than it is, and measured rather than guessed: a combinator reached
    // through an alias (`const P = Promise; P.all(...)`), a qualified
    // spelling (`globalThis.Promise.all`), a computed key that is not a
    // string literal, or a hand-rolled fan-out (`map` + sequential `await`). It fences calls written on an identifier named `Promise`,
    // by property or by string-literal index, which is the spelling a later
    // edit actually reaches for — and the failure message says so rather
    // than claiming to have proved the absence of concurrency.
    const CONCURRENCY_COMBINATORS = new Set(['all', 'allSettled', 'any', 'race']);
    const found: { api: string; inside: string }[] = [];
    const enclosing = (node: ts.Node): string => {
      for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
        if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) return n.name?.getText() ?? '<anonymous>';
      }
      return '<top level>';
    };
    const walk = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        (ts.isPropertyAccessExpression(node.expression) || ts.isElementAccessExpression(node.expression))
      ) {
        const target = node.expression.expression.getText();
        const api = ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.getText()
          : ts.isStringLiteralLike(node.expression.argumentExpression)
            ? node.expression.argumentExpression.text
            : '<computed>';
        // Every combinator that starts work concurrently, not only the two
        // this file uses: `any` and `allSettled` are the two shapes a later
        // edit would most plausibly reach for, and both escape the drain.
        if (target === 'Promise' && CONCURRENCY_COMBINATORS.has(api)) {
          found.push({ api, inside: enclosing(node) });
        }
      }
      ts.forEachChild(node, walk);
    };
    // Every file of the split resolver (#4337), so moving a helper between
    // them never takes a combinator out of the scan.
    for (const rel of RESOLVER_FAMILY) {
      const file = join(import.meta.dirname, '../../..', rel);
      walk(ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true));
    }

    // Sorted, so the assertion pins WHICH calls exist and where, not the
    // order a tree walk happens to reach them (the `race` encloses the
    // `all`, so source order is not alphabetical).
    expect(
      [...found].sort((a, b) => a.api.localeCompare(b.api)),
      'a Promise combinator written directly on `Promise` outside ' +
        'allSettledKeepingFirstRejection escapes the drain — wrap it (aliases and ' +
        'hand-rolled fan-outs are NOT fenced here; see the comment above)',
    ).toEqual([
      { api: 'all', inside: 'allSettledKeepingFirstRejection' },
      { api: 'race', inside: 'allSettledKeepingFirstRejection' },
    ]);
  });
});

describe('the callers that must wrap a resolve LOOP do (issue #2563)', () => {
  it.each([
    // The deploy flow is `deploy-flow.ts` plus `deploy-flow/**/*.ts`
    // (go-to-k/cdkd#5835); the whole set is scanned.
    ['src/deployment/deploy-engine/deploy-flow{,/**}.ts', 'resolveOutputs', 1],
    ['src/deployment/deploy-engine/execute.ts', 'resolveOutputs', 1],
    // `cdkd import` and `cdkd export` are `<name>.ts` plus `<name>/**/*.ts`;
    // the whole set is scanned.
    ['src/cli/commands/import{,/**}.ts', 'resolveImportedProperties', 2],
    ['src/cli/commands/export{,/**}.ts', 'buildResolvedParametersPerStack', 1],
    // `cdkd scrub` is `scrub.ts` plus `scrub/**/*.ts`; the whole set is scanned.
    ['src/cli/commands/scrub{,/**}.ts', 'resolveCrossStackReads', 3],
  ])('every %s call to %s is inside a shared drain budget', (file, callee, atLeast) => {
    // The wraps are this round's whole deliverable and nothing held them:
    // deleting either engine one left `tests/unit/deployment` and then the
    // full unit suite green, because the aggregate case above calls
    // `withSharedDrainBudget` from the TEST body -- it pins the helper, never
    // the caller. A new unwrapped call site would be invisible the same way.
    //
    // Every callee here is a resolve LOOP entered with a lock held.
    // `deploy-engine` and `import` also write state downstream; `export`
    // does not -- its justification is the lock plus the CFn import
    // parameters it builds.
    //
    // `scrub.ts` wraps its three resolve LOOPS with ONE INLINE budget rather
    // than at a callee, so THOSE do not fit this callee-keyed table -- they
    // get the OWNER-KEYED case below instead. Calling it "not expressible"
    // here was wrong, and that sentence is what let a third, unwrapped loop
    // sit in that file for a round while both narratives said it was done.
    //
    // Its cross-stack pre-pass DOES fit, and is the last row (issue
    // go-to-k/cdkd#2895). `resolveCrossStackReads` is built by
    // `makeCrossStackPrePass` at module scope and returned as a closure, so
    // its own per-leaf `resolver.resolve` sits OUTSIDE `scrubStack`'s subtree
    // and the owner-keyed case below cannot see it -- while its CALL SITES
    // are inside `scrubStack` and are the property worth holding. Correct
    // today because `withSharedDrainBudget` INHERITS, so a call already
    // inside the hoisted budget spends that one. Before this row a fourth
    // call site added above the wrap would have opened a budget per leaf with
    // nothing reddening; that mutation is what this row now catches (measured:
    // it reports the added line).
    //
    // The row is NAME-KEYED, and the claim is bounded to match (issue
    // go-to-k/cdkd#2895's own "state the limit in the fix rather than discover
    // it after"): it holds every call SPELLED `resolveCrossStackReads`. A
    // differently named binding for the factory's return value --
    // `const alias = resolveCrossStackReads; await alias(...)` above the wrap
    // -- passes, measured. Tracking the binding needs symbol resolution, the
    // same instrument the wrapper-shadow KNOWN LIMIT below declines, so the
    // sentence is narrowed instead of the fence widened.
    //
    // Syntactic, like the fences above, and with the same limits: it asks
    // whether the call sits lexically inside a `withSharedDrainBudget(...)`
    // argument, not whether it runs inside one.
    const files = file.startsWith('src/deployment/deploy-engine/deploy-flow{')
      ? deployFlowSourceFiles().map((rel) => join(import.meta.dirname, '../../..', rel))
      : file.startsWith('src/cli/commands/export{')
        ? exportSourceFiles()
        : file.startsWith('src/cli/commands/import{')
          ? importSourceFiles().map((rel) => join(import.meta.dirname, '../../..', rel))
          : file.startsWith('src/cli/commands/scrub{')
            ? scrubSourceFiles()
            : [join(import.meta.dirname, '../../..', file)];

    const calls: { line: string; wrapped: boolean }[] = [];
    for (const abs of files) {
      const sf = ts.createSourceFile(abs, readFileSync(abs, 'utf8'), ts.ScriptTarget.Latest, true);
      const walk = (node: ts.Node): void => {
        const isTarget =
          ts.isCallExpression(node) &&
          ((ts.isIdentifier(node.expression) && node.expression.text === callee) ||
            (ts.isPropertyAccessExpression(node.expression) &&
              node.expression.name.getText() === callee));
        if (isTarget) {
          let wrapped = false;
          for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
            if (
              ts.isCallExpression(n) &&
              ts.isIdentifier(n.expression) &&
              n.expression.text === 'withSharedDrainBudget'
            ) {
              wrapped = true;
              break;
            }
          }
          calls.push({
            line: `${abs.slice(abs.lastIndexOf('/src/') + 1)}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`,
            wrapped,
          });
        }
        ts.forEachChild(node, walk);
      };
      walk(sf);
    }

    // A floor per file, so a walk that matched nothing fails here rather than
    // leaving the verdict below vacuously true over an empty list.
    expect(calls.length, `no call to ${callee} found in ${file}`).toBeGreaterThanOrEqual(atLeast);
    expect(
      calls.filter((c) => !c.wrapped).map((c) => c.line),
      `a ${callee} call outside \`withSharedDrainBudget\` in ${file} — that loop then spends ` +
        'one cap PER ITERATION with a lock held and a state write downstream',
    ).toEqual([]);
  });
});

/**
 * The owner-keyed walk, extracted so its CLAUSES can be pinned against
 * synthetic sources as well as against the real `scrub.ts`.
 *
 * Every clause here is invisible to a real-tree-only case, which is the same
 * shape as the hole issue go-to-k/cdkd#2894 reports: today's `scrubStack` is a
 * function declaration with no iteration or function boundary between the
 * wrapper and itself, so deleting EITHER barrier clause, stopping the barrier
 * walk at the owner's DECLARATION, or narrowing the receiver match left the
 * whole repository green while the cases below did not exist. Those cases
 * carry the shapes that tell the mutants apart, and the real-tree case stays
 * GREEN under every one of them — which is the point.
 */
function analyseSharedBudget(
  sourceText: string,
  owner: string
): {
  resolveCount: number;
  unwrappedLines: number[];
  distinctWrappers: number;
  perCallBarriers: string[];
  ownerFound: boolean;
} {
  const sf = ts.createSourceFile('probe.ts', sourceText, ts.ScriptTarget.Latest, true);

  // Find the OWNER's declaration and walk its whole subtree, rather than
  // asking each call which function encloses it: the innermost-enclosing
  // reading assigns a nested arrow's calls to the arrow, so an unwrapped
  // `const fourth = async () => { await resolver.resolve(...) }` inside
  // `scrubStack` walked straight past the first cut of this case
  // (measured). `makeCrossStackPrePass` is a separate top-level function,
  // so it stays out for free.
  // The BODY test is what makes this find the IMPLEMENTATION: without it a
  // `declare function scrubStack(...)`, or an overload signature sitting
  // above its implementation, matches first, the walk covers an empty
  // subtree, and the result reads "owner found, no resolve calls" (issue
  // go-to-k/cdkd#2915 review, m1). For the `declare` shape the `>= 3` floor
  // reds either way and only the report was a lie; for the OVERLOAD shape the
  // floor reds a tree that is perfectly correct, which is the worse half.
  //
  // The name must be an IDENTIFIER: a `PropertyName` can be a string literal
  // or computed, and `"scrubStack"() {}` carries `.text === 'scrubStack'`
  // without being a declaration this fence understands.
  let ownerDecl: ts.Node | undefined;
  const findOwner = (node: ts.Node): void => {
    if (ownerDecl !== undefined) return;
    const named =
      ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
        node.name !== undefined &&
        ts.isIdentifier(node.name) &&
        node.name.text === owner &&
        node.body !== undefined) ||
      ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) &&
        ts.isIdentifier(node.name) &&
        node.name.text === owner &&
        node.initializer !== undefined &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)));
    if (named) {
      ownerDecl = node;
      return;
    }
    ts.forEachChild(node, findOwner);
  };
  findOwner(sf);
  if (ownerDecl === undefined) {
    return {
      resolveCount: 0,
      unwrappedLines: [],
      distinctWrappers: 0,
      perCallBarriers: [],
      ownerFound: false,
    };
  }

  // The barrier walk below stops at the owner's FUNCTION node, not at its
  // declaration: for `const scrubStack = async () => {...}` the arrow sits
  // BETWEEN the wrapper and the VariableDeclaration, so stopping at the
  // declaration would count the owner itself as a callback barrier and red a
  // correct tree. Today `scrubStack` is a function declaration and the two
  // coincide; the `const` arm of the const-arrow case below is what keeps this
  // honest, because the real tree cannot exercise it.
  const ownerFn: ts.Node =
    (ts.isVariableDeclaration(ownerDecl) || ts.isPropertyDeclaration(ownerDecl)) &&
    ownerDecl.initializer !== undefined
      ? ownerDecl.initializer
      : ownerDecl;

  const owned: { line: number; wrapped: boolean; wrapper: ts.Node | undefined }[] = [];
  const walk = (node: ts.Node): void => {
    // Any receiver spelling, deliberately: `const r = resolver; r.resolve()`
    // and `resolver['resolve']()` both escaped a receiver-name filter
    // (measured). Inside this subtree a `.resolve(` call is the resolver's
    // until shown otherwise, and a false positive here is a loud test
    // rather than a silent hole.
    if (
      ts.isCallExpression(node) &&
      ((ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.getText() === 'resolve') ||
        (ts.isElementAccessExpression(node.expression) &&
          ts.isStringLiteralLike(node.expression.argumentExpression) &&
          node.expression.argumentExpression.text === 'resolve'))
    ) {
      // KNOWN LIMIT, and deliberate (issue go-to-k/cdkd#2894): the wrapper
      // is matched by identifier TEXT, so a local
      // `const withSharedDrainBudget = async (fn) => await fn()` shadowing
      // the import would satisfy this walk while opening nothing. Closing it
      // means introducing symbol resolution, which this fence does not use
      // anywhere -- a new instrument for a shape nobody writes by accident.
      // Named here rather than chased.
      let wrapper: ts.Node | undefined;
      for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
        if (
          ts.isCallExpression(n) &&
          ts.isIdentifier(n.expression) &&
          n.expression.text === 'withSharedDrainBudget'
        ) {
          wrapper = n;
          break;
        }
      }
      owned.push({
        line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        wrapped: wrapper !== undefined,
        wrapper,
      });
    }
    ts.forEachChild(node, walk);
  };
  walk(ownerDecl);

  // An iteration statement is only ONE way to lose "opened once per call of
  // the owner". A wrapper inside a CALLBACK --
  // `await Promise.all(xs.map(async () => withSharedDrainBudget(...)))` --
  // opens one budget per element while matching no `ts.isIterationStatement`,
  // and the earlier version of this clause passed it (issue
  // go-to-k/cdkd#2894). Both clauses are needed and neither subsumes the
  // other: a `for` written directly in the owner has the owner as its
  // enclosing function, so the boundary test alone goes green on it.
  //
  // KNOWN LIMIT, and deliberate: this is an OVER-approximation. A wrapper
  // inside a helper arrow the owner calls exactly once -- or an IIFE -- opens
  // the budget once per owner call and is still reported, because from the
  // syntax alone the fence can no longer tell how many times it is opened, so
  // it reds. In the shape `scrub.ts` actually has, the wrapper reaches the
  // owner with no iteration or function boundary between the two (a `try` is
  // neither), and that is the property held here.
  //
  // Driven by the ONE shared wrapper rather than by `owned[0]`: with the
  // distinct-wrapper count asserted at 1, source order is irrelevant, and an
  // unwrapped FIRST call no longer makes this walk vacuous by starting it at
  // `undefined` (issue go-to-k/cdkd#2915 review, m3).
  const wrapperNodes = owned.map((c) => c.wrapper).filter((w): w is ts.Node => w !== undefined);
  const sharedWrapper: ts.Node | undefined = wrapperNodes[0];
  const perCallBarriers: string[] = [];
  for (let n: ts.Node | undefined = sharedWrapper?.parent; n && n !== ownerFn; n = n.parent) {
    if (ts.isIterationStatement(n, false) || ts.isFunctionLike(n)) {
      perCallBarriers.push(ts.SyntaxKind[n.kind]);
    }
  }

  return {
    resolveCount: owned.length,
    unwrappedLines: owned.filter((c) => !c.wrapped).map((c) => c.line),
    // UNWRAPPED calls do not contribute: counting `undefined` as a member
    // reported `1` for an owner with no wrapper at all, which reads as "one
    // shared wrapper" (issue go-to-k/cdkd#2915 review, m2). Masked today by
    // `unwrappedLines` asserting first; a count should not need a bodyguard.
    distinctWrappers: new Set(wrapperNodes.map((w) => w.getStart(sf))).size,
    perCallBarriers,
    ownerFound: true,
  };
}

describe('an INLINE budget is fenced by its OWNER, not by a callee (issue #2563)', () => {
  it('every `resolver.resolve` inside the `scrubStack` family is under ONE shared drain budget', () => {
    // `cdkd scrub` hoists ONE budget over its three resolve loops rather than
    // wrapping a callee, so the table above cannot key on it. Keying on the
    // ENCLOSING FUNCTION can, and this is the case that would have caught
    // what a review round had to: with only the two output loops wrapped,
    // the `resolver.resolve` in the resources loop sits in `scrubStack` and
    // outside the wrap, and every other test in the repo stayed green.
    //
    // `makeCrossStackPrePass` is deliberately out of scope HERE: its own
    // `resolver.resolve` inherits the budget at RUNTIME from whichever loop
    // called it, which is not a lexical property and not this walk's
    // business. Its CALL SITES are held by the callee-keyed table above
    // instead (issue go-to-k/cdkd#2895).
    //
    // `scrubStack` is cut into THREE functions (go-to-k/cdkd#5835):
    // `scrubStack` itself, `scrubStackResolvePass` (the three resolve loops
    // and their budget) and `scrubStackRewritePass`. Every one of them is
    // walked, across every `cdkd scrub` module, and the budget count is taken
    // over the WHOLE family: a second wrapper in any of the three is a second
    // cap.
    const source = readScrubSource();
    const OWNERS = ['scrubStack', 'scrubStackResolvePass', 'scrubStackRewritePass'] as const;
    const family = OWNERS.map((owner) => ({ owner, found: analyseSharedBudget(source, owner) }));

    for (const { owner, found } of family) {
      expect(found.ownerFound, `${owner} not found — this case is asserting nothing`).toBe(true);
      expect(
        found.unwrappedLines,
        `a \`.resolve(\` call in ${owner} outside withSharedDrainBudget — that loop then spends ` +
          'one cap per iteration with the scrub lock held and `saveState` downstream. This walk ' +
          'matches ANY receiver by design, so an unrelated `.resolve(` in this function — a plain ' +
          '`Promise.resolve()`, say — reds here too: a loud false positive chosen over a silent ' +
          'hole, not a claim that the line is a resolver call (issue go-to-k/cdkd#2894)',
      ).toEqual([]);
      expect(
        found.perCallBarriers,
        `a loop or a function boundary sits between the shared budget and ${owner}, so how ` +
          'many times the budget is opened is no longer readable from the syntax — a loop ' +
          'spelling opens one per iteration, and a helper called once does not, but this fence ' +
          'refuses both rather than guessing',
      ).toEqual([]);
    }
    const resolveCount = family.reduce((sum, { found }) => sum + found.resolveCount, 0);
    expect(
      resolveCount,
      'fewer than three resolve calls found in the scrubStack family — the walk is matching nothing',
    ).toBeGreaterThanOrEqual(3);
    // "Each call wrapped" is NOT the property: wrapping every `resolve`
    // individually passes the assertions above and restores exactly the
    // per-iteration budget the hoist removed (measured). What must hold is
    // ONE wrapper shared by all of them, with no loop or callback between it
    // and its owner.
    expect(
      family.reduce((sum, { found }) => sum + found.distinctWrappers, 0),
      'the resolve calls sit under DIFFERENT budgets — one wrapper each is one cap each',
    ).toBe(1);

    // ...and the pass that opens it is entered ONCE per `scrubStack` call:
    // one call site, directly in `scrubStack`, with no loop or function
    // boundary between the two. A call inside a loop opens one budget per
    // iteration again, from one level up.
    const sf = ts.createSourceFile('scrub-family.ts', source, ts.ScriptTarget.Latest, true);
    const passCalls: string[][] = [];
    const walk = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'scrubStackResolvePass'
      ) {
        const barriers: string[] = [];
        let owner = '';
        for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
          if (ts.isFunctionDeclaration(n) && n.name !== undefined) {
            owner = n.name.text;
            break;
          }
          if (ts.isIterationStatement(n, false) || ts.isFunctionLike(n)) {
            barriers.push(ts.SyntaxKind[n.kind]);
          }
        }
        passCalls.push([owner, ...barriers]);
      }
      ts.forEachChild(node, walk);
    };
    walk(sf);
    expect(
      passCalls,
      '`scrubStackResolvePass` must be called exactly once, directly in `scrubStack`',
    ).toEqual([['scrubStack']]);
  });

  // The cases below pin the CLAUSES the case above cannot: the real tree has
  // none of these shapes, so every mutant stays green against IT. Measured on
  // the tree WITHOUT them, each mutant left the full suite green; with them,
  // of 30 cases in this file — deleting `ts.isFunctionLike` from the barrier
  // reds the callback case alone; stopping the barrier walk at the owner's
  // DECLARATION reds both arrow-owner cases; dropping
  // `ts.isPropertyDeclaration` from the normalisation reds the class-field
  // case alone. The real-tree case above survives all three.
  it('a wrapper opened inside a CALLBACK is a per-invocation budget, not a shared one', () => {
    const source = `
      async function scrubStack(ids: string[]) {
        await Promise.all(
          ids.map(async (id) =>
            withSharedDrainBudget(async () => {
              await resolver.resolve(id);
            })
          )
        );
      }
    `;
    const found = analyseSharedBudget(source, 'scrubStack');
    expect(found.ownerFound).toBe(true);
    expect(found.resolveCount).toBe(1);
    // Syntactically ONE wrapper and no iteration statement, which is why the
    // pre-go-to-k/cdkd#2894 clause passed this shape.
    expect(found.unwrappedLines).toEqual([]);
    expect(found.distinctWrappers).toBe(1);
    expect(found.perCallBarriers).toContain('ArrowFunction');
  });

  it('a const-arrow owner whose wrapper sits in its own body reports NO barrier', () => {
    // The negative control for the clause above, and one of the two shapes
    // that exercise the owner-FUNCTION normalisation (the class-field case
    // below carries the other arm): stop the barrier walk at the declaration
    // instead and the owner's own arrow is counted as a callback barrier,
    // reddening a correct shape.
    const source = `
      const scrubStack = async (ids: string[]) => {
        await withSharedDrainBudget(async () => {
          for (const id of ids) {
            await resolver.resolve(id);
          }
        });
      };
    `;
    const found = analyseSharedBudget(source, 'scrubStack');
    expect(found.ownerFound).toBe(true);
    expect(found.resolveCount).toBe(1);
    expect(found.unwrappedLines).toEqual([]);
    expect(found.perCallBarriers).toEqual([]);
  });

  it('a class-FIELD arrow owner reports NO barrier either', () => {
    // The owner finder accepts a `PropertyDeclaration` as well as a
    // `VariableDeclaration`, so the normalisation above has two arms and the
    // case before this one pins only one of them: drop
    // `ts.isPropertyDeclaration` from it and a class-field owner reports
    // `['ArrowFunction']` for a correct shape — measured: that mutant reds
    // this case alone, 1 failed of 30.
    const source = `
      class Scrubber {
        scrubStack = async (ids: string[]) => {
          await withSharedDrainBudget(async () => {
            for (const id of ids) {
              await resolver.resolve(id);
            }
          });
        };
      }
    `;
    const found = analyseSharedBudget(source, 'scrubStack');
    expect(found.ownerFound).toBe(true);
    expect(found.resolveCount).toBe(1);
    expect(found.unwrappedLines).toEqual([]);
    expect(found.perCallBarriers).toEqual([]);
  });

  it('a method owner is accepted like the other three declaration shapes', () => {
    // Symmetry, not a shape `scrub.ts` has: once a class-FIELD arrow owner is
    // accepted, a method of the same name reporting `ownerFound: false` makes
    // the finder's coverage look arbitrary (issue go-to-k/cdkd#2915 review,
    // m6). It reds loudly on the first assertion either way, so this pins the
    // report rather than closing a hole.
    const source = `
      class Scrubber {
        async scrubStack(ids: string[]) {
          await withSharedDrainBudget(async () => {
            for (const id of ids) {
              await resolver.resolve(id);
            }
          });
        }
      }
    `;
    const found = analyseSharedBudget(source, 'scrubStack');
    expect(found.ownerFound).toBe(true);
    expect(found.resolveCount).toBe(1);
    expect(found.unwrappedLines).toEqual([]);
    expect(found.perCallBarriers).toEqual([]);
  });

  it('a wrapper inside a LOOP written directly in the owner is still per-iteration', () => {
    // The clause the boundary check does NOT subsume, and the probe issue
    // go-to-k/cdkd#2894's Proposed fix asked for by name: here the wrapper's
    // enclosing function IS the owner, so `ts.isFunctionLike` never fires on
    // the upward path and only `ts.isIterationStatement` reports. Measured on
    // the tree BEFORE this case existed, deleting
    // `ts.isIterationStatement(n, false) ||` left all 30 cases green — the
    // clause was unpinned entirely. With this case and the source-order one
    // below, that mutant reds the two of them and nothing else.
    const source = `
      async function scrubStack(ids: string[]) {
        for (const id of ids) {
          await withSharedDrainBudget(async () => {
            await resolver.resolve(id);
          });
        }
      }
    `;
    const found = analyseSharedBudget(source, 'scrubStack');
    expect(found.ownerFound).toBe(true);
    expect(found.resolveCount).toBe(1);
    expect(found.unwrappedLines).toEqual([]);
    expect(found.perCallBarriers).toContain('ForOfStatement');
  });

  it('an unrelated `.resolve(` OUTSIDE the wrapper reds, and INSIDE it does not', () => {
    // The any-receiver match is deliberate and the failure message now says
    // so; both arms of that sentence are pinned here (issue go-to-k/cdkd#2894
    // item 3, and its verification plan's fifth bullet). Measured: narrowing
    // the matcher to `resolver.resolve` — which also drops the element-access
    // arm — left every case green before this one and the element-access case
    // below existed, since every other source under test spells it that way;
    // with them, that mutant reds exactly those two.
    const outside = `
      async function scrubStack(ids: string[]) {
        await Promise.resolve();
        await withSharedDrainBudget(async () => {
          for (const id of ids) {
            await resolver.resolve(id);
          }
        });
      }
    `;
    const outsideFound = analyseSharedBudget(outside, 'scrubStack');
    expect(outsideFound.resolveCount).toBe(2);
    expect(outsideFound.unwrappedLines).toHaveLength(1);

    const inside = `
      async function scrubStack(ids: string[]) {
        await withSharedDrainBudget(async () => {
          await Promise.resolve();
          for (const id of ids) {
            await resolver.resolve(id);
          }
        });
      }
    `;
    const insideFound = analyseSharedBudget(inside, 'scrubStack');
    expect(insideFound.resolveCount).toBe(2);
    expect(insideFound.unwrappedLines).toEqual([]);
  });

  it('an ELEMENT-ACCESS resolve call outside the wrapper reds too', () => {
    // The second half of the any-receiver match, and the arm a narrowing
    // mutant removes wholesale: `resolver['resolve']()` escaped a
    // receiver-name filter during go-to-k/cdkd#2797's review, and nothing
    // pinned it until here.
    const source = `
      async function scrubStack(ids: string[]) {
        await resolver['resolve'](ids[0]);
        await withSharedDrainBudget(async () => {
          for (const id of ids) {
            await resolver.resolve(id);
          }
        });
      }
    `;
    const found = analyseSharedBudget(source, 'scrubStack');
    expect(found.resolveCount).toBe(2);
    expect(found.unwrappedLines).toHaveLength(1);
  });

  it('a bodyless owner declaration is not reported as the owner', () => {
    // `ownerFound` must describe what was found, not what was named (issue
    // go-to-k/cdkd#2915 review, m1): an overload signature or a `declare`
    // used to match, giving `{ownerFound: true, resolveCount: 0}` — the floor
    // reds either way, but the report was a lie about which case it was.
    const source = `
      declare function scrubStack(ids: string[]): Promise<void>;
    `;
    const found = analyseSharedBudget(source, 'scrubStack');
    expect(found.ownerFound).toBe(false);
    expect(found.resolveCount).toBe(0);
  });

  it('an owner with no wrapper at all reports ZERO shared wrappers', () => {
    // `distinctWrappers` counted `undefined` as a member, so "no wrapper
    // anywhere" reported 1 — indistinguishable from "one shared wrapper"
    // (issue go-to-k/cdkd#2915 review, m2).
    const source = `
      async function scrubStack(ids: string[]) {
        for (const id of ids) {
          await resolver.resolve(id);
        }
      }
    `;
    const found = analyseSharedBudget(source, 'scrubStack');
    expect(found.resolveCount).toBe(1);
    expect(found.distinctWrappers).toBe(0);
    expect(found.unwrappedLines).toHaveLength(1);
  });

  it('an OVERLOAD signature does not capture the owner from its implementation', () => {
    // The half of the body test that matters: a `declare` only made the report
    // lie, but an overload sitting above its implementation makes the finder
    // stop at the signature and red a tree that is entirely correct (issue
    // go-to-k/cdkd#2915 review). Pinning "reject `declare`" alone would leave
    // this shape broken, which is why the test is written against the
    // invariant — the owner is the declaration that HAS a body.
    const source = `
      async function scrubStack(ids: string[]): Promise<void>;
      async function scrubStack(ids: string[]) {
        await withSharedDrainBudget(async () => {
          for (const id of ids) {
            await resolver.resolve(id);
          }
        });
      }
    `;
    const found = analyseSharedBudget(source, 'scrubStack');
    expect(found.ownerFound).toBe(true);
    expect(found.resolveCount).toBe(1);
    expect(found.unwrappedLines).toEqual([]);
    expect(found.perCallBarriers).toEqual([]);
  });

  it('an ANONYMOUS function declaration in the same file does not break the walk', () => {
    // The name-PRESENCE half of the guard, which the quoted-name case does not
    // reach: `FunctionDeclaration.name` is optional, so `export default
    // function () {}` gives `node.name === undefined` and an unguarded
    // `ts.isIdentifier(node.name)` throws on it before the real owner is ever
    // seen (issue go-to-k/cdkd#2915 review). A negative control: the owner
    // below must still be found, with the anonymous declaration walked past.
    const source = `
      export default function () {
        return 1;
      }
      async function scrubStack(ids: string[]) {
        await withSharedDrainBudget(async () => {
          for (const id of ids) {
            await resolver.resolve(id);
          }
        });
      }
    `;
    const found = analyseSharedBudget(source, 'scrubStack');
    expect(found.ownerFound).toBe(true);
    expect(found.resolveCount).toBe(1);
    expect(found.unwrappedLines).toEqual([]);
    expect(found.perCallBarriers).toEqual([]);
  });

  it('a QUOTED method name is not the owner', () => {
    // `PropertyName` covers string literals and computed names, and
    // `"scrubStack"() {}` carries `.text === 'scrubStack'`. Accepting it would
    // widen the finder past the declaration shapes this fence understands, so
    // the identifier test is what this pins (issue go-to-k/cdkd#2915 review).
    const source = `
      class Scrubber {
        async "scrubStack"(ids: string[]) {
          await withSharedDrainBudget(async () => {
            for (const id of ids) {
              await resolver.resolve(id);
            }
          });
        }
      }
    `;
    const found = analyseSharedBudget(source, 'scrubStack');
    expect(found.ownerFound).toBe(false);
    expect(found.resolveCount).toBe(0);
  });

  it('the barrier walk does not depend on which resolve comes FIRST in source order', () => {
    // Driving the walk from `owned[0]` made it vacuous whenever the first
    // `.resolve(` in source order was unwrapped: the start point is
    // `undefined`, so no barrier is ever reported, and the loop below goes
    // unseen (issue go-to-k/cdkd#2915 review, m3). Safe in practice only
    // because `unwrappedLines` reds first — a check that needs a bodyguard is
    // not a check.
    const source = `
      async function scrubStack(ids: string[]) {
        await resolver.resolve(ids[0]);
        for (const id of ids) {
          await withSharedDrainBudget(async () => {
            await resolver.resolve(id);
          });
        }
      }
    `;
    const found = analyseSharedBudget(source, 'scrubStack');
    expect(found.resolveCount).toBe(2);
    expect(found.unwrappedLines).toHaveLength(1);
    expect(found.perCallBarriers).toContain('ForOfStatement');
  });
});

/**
 * The engine-level consequence, on the path the issue actually reports: an
 * `Export.Name` built by `Fn::Join` from a secret reference and a sibling that
 * THROWS. The engine resolved that name into a PRIVATE `nameSecrets` map and
 * copied it into the pass map in a `finally`; pre-drain the sibling's
 * recording landed after that copy and the pass map never learned the
 * plaintext. (Since issue #2814 the map writes through instead, so this case
 * pins the drain's ORDER; the #2814 describe below pins the write-through.)
 *
 * THE DISCRIMINATOR IS A LATER EXPORT NAME, not the failing one. A name whose
 * literal text carries a plaintext the pass knows is REFUSED and not keyed
 * (the exposure guard); one whose plaintext the pass does NOT know is
 * published, putting the secret in the export key space and in state. So the
 * drain is observable as "the later name was refused", which is exactly what
 * the missing needle would have allowed through.
 *
 * Uses the REAL resolver — `deploy-engine-outputs-export-name-collision.test.ts`
 * replaces it wholesale and so pins the copy's SEQUENTIAL shape only.
 */
describe('the engine Export.Name copy sees a concurrent sibling record (issue #2563)', () => {
  const stackName = 'drain-export-name-stack';

  it('a later export name carrying the plaintext is refused, not published', async () => {
    // The failing sibling rejects in a microtask; the secret part answers a
    // timer later, so pre-drain the name's block ended first.
    control.delays.set(SLOW_ID, 1);
    control.fails.add(FAIL_ID);

    const provider = {
      create: vi.fn().mockResolvedValue({ physicalId: 'res-phys' }),
      update: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn().mockResolvedValue(undefined),
    };
    const stateBackend = {
      getState: vi.fn().mockResolvedValue({ state: null, etag: undefined }),
      saveState: vi.fn().mockResolvedValue('etag-new'),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
      popRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    };
    const engine = new DeployEngine(
      stateBackend as never,
      { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn().mockResolvedValue(undefined) } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([['Res']]),
        getDirectDependencies: vi.fn().mockReturnValue([]),
      } as never,
      {
        calculateDiff: vi.fn().mockResolvedValue(
          new Map<string, ResourceChange>([
            [
              'Res',
              {
                logicalId: 'Res',
                changeType: 'CREATE',
                resourceType: 'AWS::SQS::Queue',
                desiredProperties: { QueueName: 'q' },
              },
            ],
          ])
        ),
        hasChanges: vi.fn().mockReturnValue(true),
        filterByType: vi
          .fn()
          .mockImplementation((changes: Map<string, ResourceChange>, type: string) =>
            Array.from(changes.values()).filter((c) => c.changeType === type)
          ),
      } as never,
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      { dryRun: false },
      'us-east-1',
      {
        updateForStack: vi.fn().mockResolvedValue(undefined),
        prefetch: vi.fn().mockResolvedValue(undefined),
        lookup: vi.fn().mockResolvedValue(null),
        patchEntry: vi.fn().mockResolvedValue(undefined),
      } as never
    );

    const laterName = `prod-${valueOf(SLOW_ID)}-endpoint`;
    const template: CloudFormationTemplate = {
      Resources: { Res: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } } },
      Outputs: {
        Exporter: {
          Value: 'public-a',
          Export: { Name: { 'Fn::Join': ['', [ref(SLOW_ID), ref(FAIL_ID)]] } as never },
        },
        LaterExporter: { Value: 'public-b', Export: { Name: laterName } },
        // The positive control. Both assertions below are NEGATIVES, so
        // without a name that MUST be published they hold just as well when
        // the outputs pass never ran at all — measured: a `continue` as the
        // first statement of pass 2 leaves them green.
        PublicExporter: { Value: 'public-c', Export: { Name: 'prod-public-endpoint' } },
      },
    };

    await engine.deploy(stackName, template);

    const saved = stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(
      saved.exportNames ?? [],
      'the pass must have PUBLISHED — otherwise the two negatives below are vacuous',
    ).toContain('prod-public-endpoint');
    expect(saved.exportNames ?? [], 'the later name must be REFUSED, not keyed').not.toContain(laterName);
    expect(JSON.stringify(saved), 'the plaintext must not reach state').not.toContain(valueOf(SLOW_ID));
  });
});

/**
 * Poll, one macrotask at a time, until `condition` holds. The cases below
 * order events by what they OBSERVE rather than by racing timers against each
 * other, so a loaded runner changes how long they take, not what they assert.
 */
async function until(condition: () => boolean, what: string): Promise<void> {
  for (let turn = 0; turn < 500; turn += 1) {
    if (condition()) return;
    await settleTurn();
  }
  throw new Error(`timed out waiting for: ${what}`);
}

type WarnSpy = ReturnType<typeof vi.fn<(message: string) => void>>;

/** The resolver's own logger, whose `warn` carries the abandoned-drain report. */
function spyResolverWarn(resolver: unknown): WarnSpy {
  const logger = (resolver as { logger: { warn: (message: string) => void } }).logger;
  return vi.spyOn(logger, 'warn').mockImplementation(() => {}) as unknown as WarnSpy;
}

const abandonedReports = (warn: WarnSpy): string[] =>
  warn.mock.calls.map(([message]) => String(message)).filter((m) => m.includes('cdkd stopped waiting'));

describe('a drain the cap releases reports the parts it stopped waiting for (issue #2814)', () => {
  it('warns once, with the count, and the late recording still lands in the map', async () => {
    concurrentDrainCap.ms = 20;
    const slow = gate();
    control.holds.set(SLOW_ID, slow.promise);
    control.fails.add(FAIL_ID);
    const context = makeContext();
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const warn = spyResolverWarn(resolver);

    await expect(
      resolver.resolve({ 'Fn::Join': ['-', [ref(SLOW_ID), ref(FAIL_ID)]] }, context)
    ).rejects.toThrow(`refused ${FAIL_ID}`);

    // The premise: the cap released the rejection BEFORE the held part
    // recorded. Without it the report below would describe nothing.
    expect(context.recordedSecretValues.has(valueOf(SLOW_ID))).toBe(false);
    const reports = abandonedReports(warn);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain('1 concurrent part was still running');
    expect(reports[0]).toContain('capped at 0.02s');

    // Late, not lost: the part keeps running and records into the same map.
    slow.open();
    await until(() => control.events.includes(`record:${SLOW_ID}`), 'the held part to record');
    await settleTurn();
    expect(context.recordedSecretValues.get(valueOf(SLOW_ID))).toBe(ref(SLOW_ID));
  });

  it('counts every part still running when the cap fires', async () => {
    concurrentDrainCap.ms = 20;
    control.hangs.add(HANG_IDS[0]!);
    control.hangs.add(HANG_IDS[1]!);
    control.fails.add(FAIL_ID);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const warn = spyResolverWarn(resolver);

    await expect(
      resolver.resolve(
        { 'Fn::Join': ['-', [ref(HANG_IDS[0]!), ref(HANG_IDS[1]!), ref(FAIL_ID)]] },
        makeContext()
      )
    ).rejects.toThrow(`refused ${FAIL_ID}`);

    const reports = abandonedReports(warn);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain('2 concurrent parts were still running');
  });

  it('a LIST drain reports too, not only a join', async () => {
    // The helper's other call site: a list resolves its elements through the
    // same drain, and wires its own report.
    concurrentDrainCap.ms = 20;
    control.hangs.add(HANG_IDS[0]!);
    control.fails.add(FAIL_ID);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const warn = spyResolverWarn(resolver);

    await expect(
      resolver.resolve([ref(HANG_IDS[0]!), ref(FAIL_ID)], makeContext())
    ).rejects.toThrow(`refused ${FAIL_ID}`);

    const reports = abandonedReports(warn);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain('1 concurrent part was still running');
  });

  it('warns once per budget when one failure releases nested drains', async () => {
    // The inner join spends the budget waiting on its hung part and throws;
    // the outer join then arms on the spent budget and releases at once,
    // abandoning ITS hung part too. Two drains abandoned work, one report.
    concurrentDrainCap.ms = 20;
    control.hangs.add(HANG_IDS[0]!);
    control.hangs.add(HANG_IDS[1]!);
    control.fails.add(FAIL_DEEP_ID);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const warn = spyResolverWarn(resolver);

    await expect(
      resolver.resolve(
        {
          'Fn::Join': [
            '-',
            [{ 'Fn::Join': ['-', [ref(HANG_IDS[0]!), ref(FAIL_DEEP_ID)]] }, ref(HANG_IDS[1]!)],
          ],
        },
        makeContext()
      )
    ).rejects.toThrow(`refused ${FAIL_DEEP_ID}`);

    expect(abandonedReports(warn)).toHaveLength(1);
  });

  it('reports again for an independent resolution: once per budget, not per resolver', async () => {
    concurrentDrainCap.ms = 20;
    control.hangs.add(HANG_IDS[0]!);
    control.fails.add(FAIL_ID);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const warn = spyResolverWarn(resolver);
    const join = { 'Fn::Join': ['-', [ref(HANG_IDS[0]!), ref(FAIL_ID)]] };

    await expect(resolver.resolve(join, makeContext())).rejects.toThrow(`refused ${FAIL_ID}`);
    await expect(resolver.resolve(join, makeContext())).rejects.toThrow(`refused ${FAIL_ID}`);

    expect(abandonedReports(warn)).toHaveLength(2);
  });

  it('reports once for two resolutions sharing one budget', async () => {
    // The outputs pass wraps its loop this way, so one report per pass.
    concurrentDrainCap.ms = 20;
    control.hangs.add(HANG_IDS[0]!);
    control.hangs.add(HANG_IDS[1]!);
    control.fails.add(FAIL_ID);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const warn = spyResolverWarn(resolver);

    await withSharedDrainBudget(async () => {
      for (const hung of [HANG_IDS[0]!, HANG_IDS[1]!]) {
        await expect(
          resolver.resolve({ 'Fn::Join': ['-', [ref(hung), ref(FAIL_ID)]] }, makeContext())
        ).rejects.toThrow(`refused ${FAIL_ID}`);
      }
    });

    expect(abandonedReports(warn)).toHaveLength(1);
  });

  it('names the DEFAULT cap when no test seam is set', async () => {
    // Every case here that RENDERS a warning shrinks the cap through
    // `concurrentDrainCap.ms`, so the 60 s the shipped binary reports is
    // never rendered by them. Calling the reporter directly is the only way
    // to see that arm without waiting a real minute for a drain to release.
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const warn = spyResolverWarn(resolver);

    (resolver as unknown as { warnAbandonedParts: (pending: number) => void }).warnAbandonedParts(2);

    const reports = abandonedReports(warn);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain('2 concurrent parts were still running');
    expect(reports[0]).toContain('capped at 60s');
  });

  it('does not warn when every part settled inside the cap', async () => {
    control.delays.set(SLOW_ID, 1);
    control.fails.add(FAIL_ID);
    const context = makeContext();
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const warn = spyResolverWarn(resolver);

    await expect(
      resolver.resolve({ 'Fn::Join': ['-', [ref(SLOW_ID), ref(FAIL_ID)]] }, context)
    ).rejects.toThrow(`refused ${FAIL_ID}`);

    // The positive half: the drain DID wait for the slow part, so the absent
    // report is about a drain that had nothing to abandon.
    expect(context.recordedSecretValues.has(valueOf(SLOW_ID))).toBe(true);
    expect(abandonedReports(warn)).toEqual([]);
  });
});

describe('a record the drain cap stopped waiting for still reaches the engine readers after it (issue #2814)', () => {
  const stackName = 'drain-late-record-stack';
  const SPACER_ID = 'cdkd-drain-spacer';
  /** Resolves CLEANLY during the outputs pass, so the needle bag is not empty. */
  const CLEAN_ID = 'cdkd-drain-clean';

  /**
   * `existing` switches the engine onto the NO-CHANGE path: the stack is
   * already in state, and the diff reports its one resource unchanged.
   */
  function buildEngine(readCurrentState: () => Promise<unknown>, existing?: StackState) {
    const provider = {
      create: vi.fn().mockResolvedValue({ physicalId: 'res-phys' }),
      update: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn(readCurrentState),
    };
    const stateBackend = {
      getState: vi
        .fn()
        .mockResolvedValue(existing ? { state: existing, etag: 'etag-0' } : { state: null, etag: undefined }),
      saveState: vi.fn().mockResolvedValue('etag-new'),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
      popRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    };
    const exportIndex = {
      updateForStack: vi.fn().mockResolvedValue(undefined),
      prefetch: vi.fn().mockResolvedValue(undefined),
      lookup: vi.fn().mockResolvedValue(null),
      patchEntry: vi.fn().mockResolvedValue(undefined),
    };
    const engine = new DeployEngine(
      stateBackend as never,
      { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn().mockResolvedValue(undefined) } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([['Res']]),
        getDirectDependencies: vi.fn().mockReturnValue([]),
      } as never,
      {
        calculateDiff: vi.fn().mockResolvedValue(
          new Map<string, ResourceChange>([
            [
              'Res',
              {
                logicalId: 'Res',
                changeType: existing ? 'NO_CHANGE' : 'CREATE',
                resourceType: 'AWS::SQS::Queue',
                desiredProperties: { QueueName: 'q' },
              },
            ],
          ])
        ),
        hasChanges: vi.fn().mockReturnValue(existing === undefined),
        filterByType: vi
          .fn()
          .mockImplementation((changes: Map<string, ResourceChange>, type: string) =>
            Array.from(changes.values()).filter((c) => c.changeType === type)
          ),
      } as never,
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      { dryRun: false },
      'us-east-1',
      exportIndex as never
    );
    const warn = spyResolverWarn((engine as unknown as { resolver: unknown }).resolver);
    // The ENGINE's own logger, a separate object: the refused-name and
    // failed-output warnings go through it, and a plaintext check that read
    // the resolver's stream alone could not see them.
    const engineWarn = vi
      .spyOn((engine as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn')
      .mockImplementation(() => {}) as unknown as WarnSpy;
    return { engine, provider, stateBackend, exportIndex, warn, engineWarn };
  }

  it('a later export name carrying a plaintext recorded after the drain released is refused', async () => {
    // Pre-fix, the Export.Name block resolved into a local map and copied it
    // into the pass map in a `finally`: a part the cap stopped waiting for
    // recorded into that local AFTER the copy, and the entry was dropped.
    concurrentDrainCap.ms = 20;
    const slow = gate();
    const spacer = gate();
    control.holds.set(SLOW_ID, slow.promise);
    control.holds.set(SPACER_ID, spacer.promise);
    control.fails.add(FAIL_ID);
    const { engine, stateBackend, warn, engineWarn } = buildEngine(() => Promise.resolve(undefined));

    const laterName = `prod-${valueOf(SLOW_ID)}-endpoint`;
    const template: CloudFormationTemplate = {
      Resources: { Res: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } } },
      Outputs: {
        Exporter: {
          Value: 'public-a',
          Export: { Name: { 'Fn::Join': ['', [ref(SLOW_ID), ref(FAIL_ID)]] } as never },
        },
        // Holds the pass between the release above and the name below, so
        // the late recording has somewhere to land before that name is judged.
        Spacer: {
          Value: 'public-s',
          Export: { Name: { 'Fn::Join': ['-', ['spacer', ref(SPACER_ID)]] } as never },
        },
        LaterExporter: { Value: 'public-b', Export: { Name: laterName } },
        // The positive control: without a name that MUST be published, the
        // negatives below hold just as well when the pass never ran.
        PublicExporter: { Value: 'public-c', Export: { Name: 'prod-public-endpoint' } },
      },
    };

    const run = engine.deploy(stackName, template);
    await until(() => abandonedReports(warn).length > 0, 'the cap to release the Exporter name');
    expect(control.events, 'the held part must not have recorded yet').not.toContain(
      `record:${SLOW_ID}`
    );
    slow.open();
    await until(() => control.events.includes(`record:${SLOW_ID}`), 'the late recording');
    await settleTurn();
    spacer.open();
    await run;

    const saved = stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(
      saved.exportNames ?? [],
      'the pass must have PUBLISHED — otherwise the two negatives below are vacuous'
    ).toContain('prod-public-endpoint');
    expect(saved.exportNames ?? [], 'the later name must be REFUSED, not keyed').not.toContain(laterName);
    expect(JSON.stringify(saved), 'the plaintext must not reach state').not.toContain(valueOf(SLOW_ID));
    // The refusal is announced on the ENGINE's logger, naming the output;
    // that warning is the one place the refused name could leak.
    const engineWarnings = engineWarn.mock.calls.map(([message]) => String(message));
    expect(
      engineWarnings.some((message) => message.includes('LaterExporter')),
      'the refusal must have been warned — otherwise the negative below is vacuous'
    ).toBe(true);
    expect(engineWarnings.join('\n'), 'no engine warning carries the plaintext').not.toContain(
      valueOf(SLOW_ID)
    );
  });

  it('a plaintext recorded after the outputs pass is redacted from the save, the exports index and the summary', async () => {
    // The outputs pass redacts its bag when it ends; a part the cap stopped
    // waiting for records after that. The observed-capture drain before the
    // final save is the window, held here so the recording lands inside it.
    concurrentDrainCap.ms = 20;
    const slow = gate();
    const capture = gate();
    control.holds.set(SLOW_ID, slow.promise);
    control.fails.add(FAIL_ID);
    const { engine, provider, stateBackend, exportIndex, warn, engineWarn } = buildEngine(() =>
      capture.promise.then(() => undefined)
    );
    const redactOutputs = vi.mocked(redactOutputsFn);
    redactOutputs.mockClear();
    // go-to-k/cdkd#7421: a first deploy's per-resource save (Res's) redacts
    // the outputs too, and always before the outputs pass, which waits for it:
    // forget that call so what follows counts the PASS's alone.
    stateBackend.saveState.mockImplementationOnce(async () => {
      redactOutputs.mockClear();
      return 'etag-new';
    });

    const literal = `lit-${valueOf(SLOW_ID)}-tail`;
    const template: CloudFormationTemplate = {
      Resources: { Res: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } } },
      Outputs: {
        Failing: { Value: { 'Fn::Join': ['', [ref(SLOW_ID), ref(FAIL_ID)]] } },
        // Carries the plaintext by a route that resolves nothing, so only a
        // needle the late part recorded can redact it. An `Fn::Join` of
        // literals, not a bare literal: a template's plain literal is public
        // text and stays as written (go-to-k/cdkd#6303).
        Literal: { Value: literalJoin(literal), Export: { Name: 'lit-export' } },
      },
    };

    const run = engine.deploy(stackName, template);
    await until(() => redactOutputs.mock.calls.length > 0, 'the outputs pass to redact its bag');
    expect(abandonedReports(warn), 'the cap must have released the Failing output').toHaveLength(1);
    expect(control.events, 'the held part must not have recorded yet').not.toContain(
      `record:${SLOW_ID}`
    );
    expect(provider.readCurrentState, 'the capture drain must be what holds the save').toHaveBeenCalled();
    expect(
      stateBackend.saveState.mock.calls.some(
        (call) => (call[2] as StackState).outputs?.['Literal'] !== undefined
      ),
      'the final save must not have run yet'
    ).toBe(false);
    slow.open();
    await until(() => control.events.includes(`record:${SLOW_ID}`), 'the late recording');
    await settleTurn();
    capture.open();
    const result = await run;

    const saved = stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.outputs['Literal'], 'the literal is PUBLISHED, and redacted').toBe(
      `lit-${ref(SLOW_ID)}-tail`
    );
    expect(JSON.stringify(saved), 'the plaintext must not reach state').not.toContain(valueOf(SLOW_ID));
    const indexed = exportIndex.updateForStack.mock.calls.at(-1)![2] as Record<string, unknown>;
    expect(indexed['lit-export'], 'the export is INDEXED, and redacted').toBe(`lit-${ref(SLOW_ID)}-tail`);
    expect(result.outputs, 'the summary prints the redacted literal').toEqual({
      Literal: `lit-${ref(SLOW_ID)}-tail`,
    });
    expect(
      [...warn.mock.calls, ...engineWarn.mock.calls].flat().join('\n'),
      'no warning, resolver or engine, carries the plaintext'
    ).not.toContain(valueOf(SLOW_ID));
  });

  it('folds the pass map in AGAIN when the needle bag is already non-empty', async () => {
    // The REFOLD, not the first fold, and no other case here can see it —
    // for two different reasons, neither of which is "the fold never runs".
    // The late-record cases resolve no secret SUCCESSFULLY, so their bag is
    // empty until the late needle arrives and the first fold carries it; the
    // export-name case above does record (the `Spacer` output's EXPORT NAME
    // resolves `SPACER_ID` cleanly, while the failing name records only
    // `SLOW_ID` — its `FAIL_ID` part rejects), but those recordings land BEFORE the first
    // fold. That case is in fact insensitive to the fold ALTOGETHER, measured:
    // it passes with `absorbOutputsPassSecrets` deleted outright, because it
    // asserts a REFUSED export name rather than a redacted bag. Either
    // way a `redactOutputs` folding only on an empty bag serves them all
    // (measured by the maintainer on PR 3044: 6414 tests, zero new
    // failures). Here a clean secret output fills the bag DURING the pass and
    // the late needle arrives after the first fold, so it can reach the save,
    // the index and the summary only through a LATER one.
    concurrentDrainCap.ms = 20;
    const slow = gate();
    const capture = gate();
    control.holds.set(SLOW_ID, slow.promise);
    control.fails.add(FAIL_ID);
    const { engine, provider, stateBackend, exportIndex, warn, engineWarn } = buildEngine(() =>
      capture.promise.then(() => undefined)
    );
    const redactOutputs = vi.mocked(redactOutputsFn);
    redactOutputs.mockClear();
    // go-to-k/cdkd#7421: a first deploy's per-resource save (Res's) redacts
    // the outputs too, and always before the outputs pass, which waits for it:
    // forget that call so what follows counts the PASS's alone.
    stateBackend.saveState.mockImplementationOnce(async () => {
      redactOutputs.mockClear();
      return 'etag-new';
    });
    const needleBag = (): Map<string, string> => engine.outputsRun.outputSecrets;

    const literal = `lit-${valueOf(SLOW_ID)}-tail`;
    const template: CloudFormationTemplate = {
      Resources: { Res: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } } },
      Outputs: {
        // Resolves cleanly, so its plaintext is a needle before the drain
        // releases — this is what makes the fold below a REfold.
        Clean: { Value: ref(CLEAN_ID) },
        Failing: { Value: { 'Fn::Join': ['', [ref(SLOW_ID), ref(FAIL_ID)]] } },
        Literal: { Value: literalJoin(literal), Export: { Name: 'lit-export' } },
      },
    };

    const run = engine.deploy(stackName, template);
    await until(() => redactOutputs.mock.calls.length > 0, 'the outputs pass to redact its bag');
    expect(
      needleBag().get(valueOf(CLEAN_ID)),
      'the clean secret must already be a needle — otherwise the first fold is the only fold and this case proves nothing'
    ).toBe(ref(CLEAN_ID));
    expect(abandonedReports(warn), 'the cap must have released the Failing output').toHaveLength(1);
    expect(control.events, 'the held part must not have recorded yet').not.toContain(
      `record:${SLOW_ID}`
    );
    expect(provider.readCurrentState, 'the capture drain must be what holds the save').toHaveBeenCalled();
    slow.open();
    await until(() => control.events.includes(`record:${SLOW_ID}`), 'the late recording');
    await settleTurn();
    capture.open();
    const result = await run;

    const saved = stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.outputs['Clean'], 'the clean secret persists as its expression').toBe(ref(CLEAN_ID));
    expect(saved.outputs['Literal'], 'the LATE needle redacted the literal too').toBe(
      `lit-${ref(SLOW_ID)}-tail`
    );
    const indexed = exportIndex.updateForStack.mock.calls.at(-1)![2] as Record<string, unknown>;
    expect(indexed['lit-export'], 'the export is INDEXED, and redacted').toBe(`lit-${ref(SLOW_ID)}-tail`);
    expect(result.outputs, 'the summary prints both, redacted').toEqual({
      Clean: ref(CLEAN_ID),
      Literal: `lit-${ref(SLOW_ID)}-tail`,
    });
    expect(
      [...warn.mock.calls, ...engineWarn.mock.calls].flat().join('\n'),
      'no warning, resolver or engine, carries the plaintext'
    ).not.toContain(valueOf(SLOW_ID));
  });

  it('a plaintext recorded while the final save is in flight is still redacted from the exports index and the summary', async () => {
    // Each reader after the pass redacts at the moment it reads, so the index
    // and the summary, which run after the save's await, see a needle that
    // arrived during it. The save itself took its copy before, which is the
    // residual this issue documents -- asserted below as the premise that
    // the recording really arrived after that copy.
    concurrentDrainCap.ms = 20;
    const slow = gate();
    const save = gate();
    control.holds.set(SLOW_ID, slow.promise);
    control.fails.add(FAIL_ID);
    const { engine, stateBackend, exportIndex, warn, engineWarn } = buildEngine(() =>
      Promise.resolve(undefined)
    );
    const redactOutputs = vi.mocked(redactOutputsFn);
    redactOutputs.mockClear();
    // go-to-k/cdkd#7421: a first deploy's per-resource save (Res's) redacts
    // the outputs too, and always before the outputs pass, which waits for it:
    // forget that call so what follows counts the PASS's alone.
    stateBackend.saveState.mockImplementationOnce(async () => {
      redactOutputs.mockClear();
      return 'etag-new';
    });
    // Only a save AFTER the outputs pass is held: the per-resource saves
    // during provisioning run before it.
    let finalSaveEntered = false;
    stateBackend.saveState.mockImplementation(async () => {
      if (redactOutputs.mock.calls.length > 0) {
        finalSaveEntered = true;
        await save.promise;
      }
      return 'etag-new';
    });

    const template: CloudFormationTemplate = {
      Resources: { Res: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } } },
      Outputs: {
        Failing: { Value: { 'Fn::Join': ['', [ref(SLOW_ID), ref(FAIL_ID)]] } },
        Literal: { Value: literalJoin(`lit-${valueOf(SLOW_ID)}-tail`), Export: { Name: 'lit-export' } },
      },
    };

    const run = engine.deploy(stackName, template);
    await until(() => finalSaveEntered, 'the final save to be in flight');
    expect(abandonedReports(warn), 'the cap must have released the Failing output').toHaveLength(1);
    expect(control.events, 'the held part must not have recorded yet').not.toContain(
      `record:${SLOW_ID}`
    );
    slow.open();
    await until(() => control.events.includes(`record:${SLOW_ID}`), 'the late recording');
    await settleTurn();
    save.open();
    const result = await run;

    const saved = stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    // Asserting a plaintext IN state deliberately: it is the residual this
    // issue documents, not a regression — the save had already taken its copy
    // when the recording arrived, which no bounded wait can change. The
    // assertions after it are what the fix buys: the index and the summary,
    // both written later, carry the expression instead.
    expect(saved.outputs['Literal'], 'the save took its copy before the recording (the residual)').toBe(
      `lit-${valueOf(SLOW_ID)}-tail`
    );
    const indexed = exportIndex.updateForStack.mock.calls.at(-1)![2] as Record<string, unknown>;
    expect(indexed['lit-export'], 'the export is INDEXED, and redacted').toBe(`lit-${ref(SLOW_ID)}-tail`);
    expect(result.outputs, 'the summary prints the redacted literal').toEqual({
      Literal: `lit-${ref(SLOW_ID)}-tail`,
    });
    expect(
      [...warn.mock.calls, ...engineWarn.mock.calls].flat().join('\n'),
      'no warning, resolver or engine, carries the plaintext'
    ).not.toContain(valueOf(SLOW_ID));
  });

  it('the no-change path prints its kept bag redacted, as its save writes it', async () => {
    // A released drain leaves an output unresolved, so this path keeps the
    // PREVIOUS deploy's bag -- which here holds a literal nothing resolved
    // then. The auto-refresh capture is the wait the late recording lands in.
    concurrentDrainCap.ms = 20;
    const slow = gate();
    const capture = gate();
    control.holds.set(SLOW_ID, slow.promise);
    control.fails.add(FAIL_ID);
    const literal = `lit-${valueOf(SLOW_ID)}-tail`;
    const existing = {
      version: 10,
      stackName,
      region: 'us-east-1',
      resources: {
        Res: { physicalId: 'res-phys', resourceType: 'AWS::SQS::Queue', properties: { QueueName: 'q' } },
      },
      outputs: { Literal: literal },
      exportNames: [],
      lastModified: 0,
    } as unknown as StackState;
    const { engine, provider, stateBackend, warn } = buildEngine(
      () => capture.promise.then(() => undefined),
      existing
    );
    const template: CloudFormationTemplate = {
      Resources: { Res: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } } },
      Outputs: {
        Failing: { Value: { 'Fn::Join': ['', [ref(SLOW_ID), ref(FAIL_ID)]] } },
        Literal: { Value: literalJoin(literal) },
      },
    };

    const run = engine.deploy(stackName, template);
    await until(() => abandonedReports(warn).length > 0, 'the cap to release the Failing output');
    expect(provider.readCurrentState, 'the auto-refresh capture must be what holds the save').toHaveBeenCalled();
    expect(stateBackend.saveState, 'the save must not have run yet').not.toHaveBeenCalled();
    expect(control.events, 'the held part must not have recorded yet').not.toContain(
      `record:${SLOW_ID}`
    );
    slow.open();
    await until(() => control.events.includes(`record:${SLOW_ID}`), 'the late recording');
    await settleTurn();
    capture.open();
    const result = await run;

    const saved = stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.outputs['Literal'], 'the save re-redacts the kept bag').toBe(`lit-${ref(SLOW_ID)}-tail`);
    expect(result.outputs, 'the summary prints what the save wrote').toEqual({
      Literal: `lit-${ref(SLOW_ID)}-tail`,
    });
  });

  it("a reused engine does not carry the previous deploy's outputs-pass secrets into the next", async () => {
    // Every redaction re-reads the pass maps, so the list of them must start
    // empty per deploy like the bag it feeds: otherwise a literal output that
    // merely equals a secret an EARLIER deploy resolved would be rewritten,
    // which the outputs redaction deliberately never does.
    const { engine, stateBackend } = buildEngine(() => Promise.resolve(undefined));
    const resources = { Res: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } } };

    await engine.deploy(stackName, { Resources: resources, Outputs: { Secret: { Value: ref(SLOW_ID) } } });
    const first = stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(first.outputs['Secret'], 'the first deploy must have RECORDED the secret').toBe(ref(SLOW_ID));

    const literal = `lit-${valueOf(SLOW_ID)}-tail`;
    await engine.deploy(stackName, { Resources: resources, Outputs: { Literal: { Value: literalJoin(literal) } } });
    const second = stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(second.outputs['Literal'], 'nothing THIS deploy resolved recorded it').toBe(literal);
  });
});
