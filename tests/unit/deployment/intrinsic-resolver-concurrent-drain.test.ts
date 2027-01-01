import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
// `typescript-v6` because TS7 ships the stable compiler API only under `typescript/unstable/*`.
import ts from 'typescript-v6';

/**
 * Fake the SDK client, not the resolver: a mocked resolver cannot exercise the resolver's own
 * concurrency.
 */

const SLOW_ID = 'cdkd-drain-slow';
const FAIL_ID = 'cdkd-drain-fail';
// Must not contain FAIL_ID: `toThrow(string)` matches substrings, so the input-order case would
// pass vacuously.
const FAIL_LATE_ID = 'cdkd-drain-tardy';
const FAIL_DEEP_ID = 'cdkd-drain-inner';
/** One never-settling sibling per nesting level, so every level has a wait. */
const HANG_IDS = ['cdkd-drain-hang-a', 'cdkd-drain-hang-b', 'cdkd-drain-hang-c'];
const ref = (id: string): string => `{{resolve:secretsmanager:${id}:SecretString:password}}`;
const valueOf = (id: string): string => `${id}-plaintext`;
/**
 * Plain template text is persisted as written and carries no needle, so part of it must be
 * unreadable to the walk (`Fn::Split`).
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

const control = vi.hoisted(() => ({
  holds: new Map<string, Promise<void>>(),
  fails: new Set<string>(),
  rejectsWithUndefined: new Set<string>(),
  rejectsWithNull: new Set<string>(),
  reusedErrors: new Map<string, Error>(),
  delays: new Map<string, number>(),
  hangs: new Set<string>(),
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
// Keeps the engine case's detached CloudFormation `DescribeType` from tripping the network fence
// on a slow runner.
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

function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

const settleTurn = async (): Promise<void> => {
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
  else await new Promise((resolve) => setTimeout(resolve, 0));
};

/**
 * Timed cases use the fake clock and exact `toBe`: real durations are noisy, and a bound can hide
 * a one-cap regression.
 */
async function runClockUntilSettled(pending: Promise<unknown>): Promise<void> {
  const seen = watch(pending);
  for (let steps = 0; seen.state() === 'pending'; steps += 1) {
    // One timer per step, stopping at settlement: running all timers would count ones the
    // resolution never waited on.
    if (steps >= 50) {
      throw new Error('still pending after 50 timer steps: nothing timer-driven is left, so this is a hang');
    }
    await vi.advanceTimersToNextTimerAsync();
  }
}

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

// File scope so no describe inherits `control` state left by a failed case.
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

    await settleTurn();
    expect(control.events).toContain(`reject:${FAIL_ID}`);
    expect(seen.state(), 'the rejection must not surface while a sibling is in flight').toBe('pending');
    expect(context.recordedSecretValues.size, 'the held part has not recorded yet').toBe(0);

    held.open();
    await expect(pending).rejects.toThrow(`refused ${FAIL_ID}`);

    expect(context.recordedSecretValues.get(valueOf(SLOW_ID))).toBe(ref(SLOW_ID));
    expect(control.events.indexOf(`record:${SLOW_ID}`)).toBeGreaterThan(-1);
  });

  it('Fn::Join: the surfaced error is the one that rejected FIRST IN TIME, not first in input order', async () => {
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

    const error = await pending.then(
      () => undefined,
      (reason: unknown) => reason
    );
    expect((error as Error).message).toContain(`refused ${FAIL_ID}`);
    expect(control.events).toEqual([`reject:${FAIL_ID}`, `reject:${FAIL_LATE_ID}`]);
  });

  it('a rejection whose reason is `undefined` still surfaces as a rejection', async () => {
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
    expect(seen.state(), 'the rejection does not surface on the turn it happened').toBe('pending');

    const elapsed = await fakeElapsed(pending.catch(() => undefined));
    await expect(pending).rejects.toThrow(`refused ${FAIL_ID}`);
    expect(elapsed, 'the drain waited the cap out').toBe(cap);
    expect(context.recordedSecretValues.size).toBe(0);
  });

  it('the cap is one budget for the whole resolution, not one per nesting level', async () => {
    vi.useFakeTimers();
    const cap = 60;
    concurrentDrainCap.ms = cap;
    for (const id of HANG_IDS) control.hangs.add(id);
    control.fails.add(FAIL_DEEP_ID);
    const context = makeContext();
    const resolver = new IntrinsicFunctionResolver('us-east-1');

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
    expect(elapsed, 'waited it ONCE, not once per level').toBe(cap);
  });

  it('the cap timer is cleared on the way out, and the budget is released with it', async () => {
    vi.useFakeTimers();
    const firstCap = 400;
    const secondCap = 40;
    concurrentDrainCap.ms = firstCap;
    const cleared: unknown[] = [];
    // The spy must forward to the fake `clearTimeout`, or the cleared fake timer stays scheduled.
    const fakeClear = globalThis.clearTimeout;
    const spy = vi
      .spyOn(globalThis, 'clearTimeout')
      .mockImplementation(((id: never) => {
        cleared.push(id);
        return fakeClear(id);
      }) as typeof globalThis.clearTimeout);
    try {
      // Release the sibling before the cap so the timer being cleared is a live one.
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
      await expect(pending).rejects.toThrow(`refused ${FAIL_ID}`);
      expect(Date.now() - started, 'the clock never moved: nothing timer-driven released this').toBe(0);

      expect(vi.getTimerCount(), 'no live cap timer remains after the release').toBe(0);
      expect(cleared.length, 'the live cap timer is cleared on the way out').toBeGreaterThan(before);

      // A different sibling id: the resolver caches resolved references, so reusing `SLOW_ID`
      // leaves nothing to drain.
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
    concurrentDrainCap.ms = 20;
    control.delays.set(SLOW_ID, 80);
    const context = makeContext();
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    const out = await resolver.resolve({ 'Fn::Join': ['-', [ref(SLOW_ID), 'tail']] }, context);

    expect(out, 'the joined value, not a cap sentinel').toBe(`${valueOf(SLOW_ID)}-tail`);
    expect(context.recordedSecretValues.get(valueOf(SLOW_ID))).toBe(ref(SLOW_ID));
  });

  it('a TOP-LEVEL list drains too, not only one reached through a join', async () => {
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
    vi.useFakeTimers();
    const cap = 60;
    concurrentDrainCap.ms = cap;
    control.hangs.add(HANG_IDS[0]!);
    control.hangs.add(HANG_IDS[1]!);
    control.hangs.add(HANG_IDS[2]!);
    control.fails.add(FAIL_ID);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const context = makeContext();

    const wrapped = await fakeElapsed(
      withSharedDrainBudget(async () => {
        for (const hang of HANG_IDS) {
          await resolver
            .resolve({ 'Fn::Join': ['-', [ref(hang), ref(FAIL_ID)]] }, context)
            .catch(() => undefined);
        }
      })
    );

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
    // The clean step must outlast the whole cap, so a wall-clock deadline would be spent by the
    // time step 3 arms.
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
        await resolver
          .resolve({ 'Fn::Join': ['-', [ref(SLOW_ID), ref(FAIL_ID)]] }, context)
          .catch(() => undefined);
        await resolver.resolve(ref('cdkd-drain-clean'), context);
        const started = Date.now();
        await resolver
          .resolve({ 'Fn::Join': ['-', [ref(HANG_IDS[0]!), ref(FAIL_ID)]] }, context)
          .catch(() => undefined);
        lastWait = Date.now() - started;
      })
    );

    expect(lastWait, 'the last drain kept the grace the clean step did not spend').toBe(
      cap - siblingWait
    );
  });

  it('nested drains waiting CONCURRENTLY charge the budget once, not once per level', async () => {
    // Both levels need their own failure so their waits overlap; sequential waits cannot tell one
    // charge from two.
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

        const started = Date.now();
        await resolver
          .resolve({ 'Fn::Join': ['-', [ref('cdkd-charge-hung'), ref(FAIL_ID)]] }, context)
          .catch(() => undefined);
        const left = Date.now() - started;

        expect(spent, 'the overlapping wait cost one wait, not one per level').toBe(levelWait);
        expect(left, 'the overlapping wait was charged once, not twice, and not never').toBe(
          cap - spent
        );
      })
    );
  });

  it('two conditions share the CALLER\'s budget when there is one, and not otherwise', async () => {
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

    const wrappedRun = withSharedDrainBudget(() => resolver.evaluateConditions(context));
    const wrappedElapsed = await fakeElapsed(wrappedRun);
    const wrapped = await wrappedRun;

    expect(wrapped['First']).toBe(false);
    expect(wrapped['Second']).toBe(false);
    expect(wrappedElapsed, 'the conditions shared the caller budget').toBe(cap);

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
        await new Promise((resolve) => setTimeout(resolve, stagger));
        const second = resolver
          .resolve({ 'Fn::Join': ['-', [ref('cdkd-stagger-b'), ref(FAIL_DEEP_ID)]] }, context)
          .catch(() => undefined);
        await Promise.all([first, second]);
      })
    );

    expect(total, 'the second drain took what was LEFT of the window').toBe(cap);
  });

  it('a re-entrant `resolve` INHERITS the open budget instead of resetting it', async () => {
    vi.useFakeTimers();
    const cap = 60;
    concurrentDrainCap.ms = cap;
    for (const id of HANG_IDS) control.hangs.add(id);
    control.fails.add(FAIL_DEEP_ID);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const context = makeContext();

    const flatContext = makeContext();
    flatContext.conditionResolver = async () => true;
    const flatRun = resolver.resolve(
      { 'Fn::Join': ['-', [ref(HANG_IDS[0]!), ref(FAIL_DEEP_ID)]] },
      flatContext
    );
    const flat = await fakeElapsed(flatRun.catch(() => undefined));
    await expect(flatRun).rejects.toThrow(`refused ${FAIL_DEEP_ID}`);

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
    expect(elapsed, 'the re-entrant calls shared ONE budget').toBe(cap);
  });

  it('a CONDITION operand gets one budget too, not one per nesting level', async () => {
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

    const first = resolver.resolve(
      { 'Fn::Join': ['-', [ref(HANG_IDS[0]!), ref(FAIL_ID)]] },
      context
    );
    const firstSettled = watch(first);
    void first.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(stagger);
    expect(firstSettled.state(), 'the first is still draining').toBe('pending');

    const second = resolver.resolve({ 'Fn::Join': ['-', [ref(SLOW_ID), ref(FAIL_ID)]] }, context);
    const secondElapsed = await fakeElapsed(second.catch(() => undefined));
    await expect(second).rejects.toThrow(`refused ${FAIL_ID}`);

    expect(secondElapsed, 'the second call got its own budget').toBe(siblingWait);
    expect(
      context.recordedSecretValues.get(valueOf(SLOW_ID)),
      "the second call's own sibling recorded before its rejection surfaced",
    ).toBe(ref(SLOW_ID));
    await expect(first).rejects.toThrow(`refused ${FAIL_ID}`);
  });

  it('the nested rule: an inner drain holds its failure, and the EARLIER, deeper one is still reported (issue #2805)', async () => {
    // Hold the shallow failure a turn: same-turn failures reach their drains in an order set by
    // async depth, not time.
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
    expect((error as Error).message, 'the earlier, deeper failure is the one reported').toContain(
      `refused ${FAIL_DEEP_ID}`
    );
    expect(control.events, 'deep rejects, shallow rejects, then the held sibling records').toEqual([
      `reject:${FAIL_DEEP_ID}`,
      `reject:${FAIL_ID}`,
      `record:${SLOW_ID}`,
    ]);
  });

  it('the nested rule selects by TIME, not by depth: a shallower failure that came first still wins (issue #2805)', async () => {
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
    expect((error as Error).message, 'the earliest failure, two levels down').toContain(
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
    const reused = new Error(`refused ${FAIL_DEEP_ID}`);
    control.reusedErrors.set(FAIL_DEEP_ID, reused);
    control.fails.add(FAIL_DEEP_ID);
    control.fails.add(FAIL_ID);

    // Nested so a capture order is really recorded: a top-level drain has no parent to record it
    // for.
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
    // Release both holds in one turn so both inner drains throw before either parent runs.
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
    // Pins current scheduling, not a guarantee: a change in either path's async depth may flip
    // which failure wins.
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

    // The second resolution must open first and stay open throughout.
    const second = new IntrinsicFunctionResolver('us-east-1').resolve(
      { 'Fn::Join': ['-', [ref(FAIL_ID), ref(FAIL_LATE_ID)]] },
      makeContext()
    );
    const secondSeen = watch(second);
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
    // `resolveValue` or `resolveJoin` public (dropping `private` / `@internal`)
    // reds too -- an outside caller of one gets no store. That an `@internal`
    const file = join(import.meta.dirname, '../../../src/deployment/intrinsic-function-resolver.ts');
    const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);

    const HELPER = 'allSettledKeepingFirstRejection';
    const fnKey = (name: string): string => `fn:${name}`;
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
        for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
          if (ts.isFunctionDeclaration(n) && n.name?.text === HELPER) {
            inHelper = true;
            break;
          }
          if (ts.isMethodDeclaration(n) && ts.isIdentifier(n.name)) {
            owner = n.name.text;
            break;
          }
          if (ts.isFunctionDeclaration(n) && resolverParam(n) !== undefined) {
            owner = fnKey(n.name!.text);
            break;
          }
          if (ts.isPropertyDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined) {
            owner = n.name.text;
            break;
          }
        }
        if (!inHelper) {
          if (owner === undefined) unowned.push(node.getText().slice(0, 60));
          else drainSeeds.add(owner);
        }
      }
      ts.forEachChild(node, seedWalk);
    };
    for (const rel of RESOLVER_FAMILY) {
      const abs = join(import.meta.dirname, '../../..', rel);
      seedWalk(ts.createSourceFile(abs, readFileSync(abs, 'utf8'), ts.ScriptTarget.Latest, true));
    }
    expect(
      unowned,
      `a call to ${HELPER} that this walk cannot attribute to a method or callable field — ` +
        'give it one, or teach the walk the shape',
    ).toEqual([]);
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
      readonly delegatesTo?: string;
    }
    const members = new Map<string, Member>();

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
    expect(
      [...members.keys()].filter((k) => k.startsWith('fn:')).length,
      'no split-out resolver function parsed'
    ).toBeGreaterThanOrEqual(60);
    expect(
      [...members.values()].filter((m) => m.delegatesTo !== undefined).map((m) => m.name).sort(),
      'the pure delegates the walk credits'
    ).toEqual(['evaluateConditions', 'resolveParameters']);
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

    // Deliberately not transitive: a closure would credit a member for an opener on a path the
    // drain never takes.
    const opens = new Set<string>(
      [...members.values()].filter((m) => m.opensBudget).map((m) => m.name)
    );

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
        if (target === 'Promise' && CONCURRENCY_COMBINATORS.has(api)) {
          found.push({ api, inside: enclosing(node) });
        }
      }
      ts.forEachChild(node, walk);
    };
    for (const rel of RESOLVER_FAMILY) {
      const file = join(import.meta.dirname, '../../..', rel);
      walk(ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true));
    }

    expect(
      [...found].sort((a, b) => a.api.localeCompare(b.api)),
      'a Promise combinator written directly on `Promise` outside ' +
        'allSettledKeepingFirstRejection escapes the drain — wrap it (aliases and ' +
        'hand-rolled fan-outs are NOT fenced here; see the comment above)',
    ).toEqual([
      { api: 'all', inside: 'allSettledKeepingFirstRejection' },
      // Its workers never reject, so none is left running behind a refusal.
      { api: 'all', inside: 'readSsmBatches' },
      { api: 'race', inside: 'allSettledKeepingFirstRejection' },
    ]);
  });
});

describe('the callers that must wrap a resolve LOOP do (issue #2563)', () => {
  it.each([
    ['src/deployment/deploy-engine/deploy-flow{,/**}.ts', 'resolveOutputs', 1],
    ['src/deployment/deploy-engine/execute.ts', 'resolveOutputs', 1],
    ['src/cli/commands/import{,/**}.ts', 'resolveImportedProperties', 2],
    ['src/cli/commands/export{,/**}.ts', 'buildResolvedParametersPerStack', 1],
    ['src/cli/commands/scrub{,/**}.ts', 'resolveCrossStackReads', 3],
  ])('every %s call to %s is inside a shared drain budget', (file, callee, atLeast) => {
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

    expect(calls.length, `no call to ${callee} found in ${file}`).toBeGreaterThanOrEqual(atLeast);
    expect(
      calls.filter((c) => !c.wrapped).map((c) => c.line),
      `a ${callee} call outside \`withSharedDrainBudget\` in ${file} — that loop then spends ` +
        'one cap PER ITERATION with a lock held and a state write downstream',
    ).toEqual([]);
  });
});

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

  // Stop the barrier walk at the owner's function node, not its declaration, or a const-arrow
  // owner counts itself.
  const ownerFn: ts.Node =
    (ts.isVariableDeclaration(ownerDecl) || ts.isPropertyDeclaration(ownerDecl)) &&
    ownerDecl.initializer !== undefined
      ? ownerDecl.initializer
      : ownerDecl;

  const owned: { line: number; wrapped: boolean; wrapper: ts.Node | undefined }[] = [];
  const walk = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ((ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.getText() === 'resolve') ||
        (ts.isElementAccessExpression(node.expression) &&
          ts.isStringLiteralLike(node.expression.argumentExpression) &&
          node.expression.argumentExpression.text === 'resolve'))
    ) {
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
    distinctWrappers: new Set(wrapperNodes.map((w) => w.getStart(sf))).size,
    perCallBarriers,
    ownerFound: true,
  };
}

describe('an INLINE budget is fenced by its OWNER, not by a callee (issue #2563)', () => {
  it('every `resolver.resolve` inside the `scrubStack` family is under ONE shared drain budget', () => {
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
    expect(
      family.reduce((sum, { found }) => sum + found.distinctWrappers, 0),
      'the resolve calls sit under DIFFERENT budgets — one wrapper each is one cap each',
    ).toBe(1);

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
    expect(found.unwrappedLines).toEqual([]);
    expect(found.distinctWrappers).toBe(1);
    expect(found.perCallBarriers).toContain('ArrowFunction');
  });

  it('a const-arrow owner whose wrapper sits in its own body reports NO barrier', () => {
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
    const source = `
      declare function scrubStack(ids: string[]): Promise<void>;
    `;
    const found = analyseSharedBudget(source, 'scrubStack');
    expect(found.ownerFound).toBe(false);
    expect(found.resolveCount).toBe(0);
  });

  it('an owner with no wrapper at all reports ZERO shared wrappers', () => {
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

describe('the engine Export.Name copy sees a concurrent sibling record (issue #2563)', () => {
  const stackName = 'drain-export-name-stack';

  it('a later export name carrying the plaintext is refused, not published', async () => {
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
      { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn().mockResolvedValue(undefined), listRetiringExports: vi.fn(async () => undefined) } as never,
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
        loadCount: 1,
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
        // Positive control: the negative assertions also pass if the outputs pass never runs.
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

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let turn = 0; turn < 500; turn += 1) {
    if (condition()) return;
    await settleTurn();
  }
  throw new Error(`timed out waiting for: ${what}`);
}

type WarnSpy = ReturnType<typeof vi.fn<(message: string) => void>>;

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

    expect(context.recordedSecretValues.has(valueOf(SLOW_ID))).toBe(false);
    const reports = abandonedReports(warn);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain('1 concurrent part was still running');
    expect(reports[0]).toContain('capped at 0.02s');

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

    expect(context.recordedSecretValues.has(valueOf(SLOW_ID))).toBe(true);
    expect(abandonedReports(warn)).toEqual([]);
  });
});

describe('a record the drain cap stopped waiting for still reaches the engine readers after it (issue #2814)', () => {
  const stackName = 'drain-late-record-stack';
  const SPACER_ID = 'cdkd-drain-spacer';
  const CLEAN_ID = 'cdkd-drain-clean';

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
      loadCount: 1,
      patchEntry: vi.fn().mockResolvedValue(undefined),
    };
    const engine = new DeployEngine(
      stateBackend as never,
      { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn().mockResolvedValue(undefined), listRetiringExports: vi.fn(async () => undefined) } as never,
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
    const engineWarn = vi
      .spyOn((engine as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn')
      .mockImplementation(() => {}) as unknown as WarnSpy;
    return { engine, provider, stateBackend, exportIndex, warn, engineWarn };
  }

  it('a later export name carrying a plaintext recorded after the drain released is refused', async () => {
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
        // Holds the pass so the late recording lands before the next export name is judged.
        Spacer: {
          Value: 'public-s',
          Export: { Name: { 'Fn::Join': ['-', ['spacer', ref(SPACER_ID)]] } as never },
        },
        LaterExporter: { Value: 'public-b', Export: { Name: laterName } },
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
    // A first deploy's per-resource save also redacts outputs; clear so only the outputs pass's
    // calls are counted.
    stateBackend.saveState.mockImplementationOnce(async () => {
      redactOutputs.mockClear();
      return 'etag-new';
    });

    const literal = `lit-${valueOf(SLOW_ID)}-tail`;
    const template: CloudFormationTemplate = {
      Resources: { Res: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } } },
      Outputs: {
        Failing: { Value: { 'Fn::Join': ['', [ref(SLOW_ID), ref(FAIL_ID)]] } },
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
    // The clean secret output must fill the bag first, so the late needle can only arrive through
    // a second fold.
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
    stateBackend.saveState.mockImplementationOnce(async () => {
      redactOutputs.mockClear();
      return 'etag-new';
    });
    const needleBag = (): Map<string, string> => engine.outputsRun.outputSecrets;

    const literal = `lit-${valueOf(SLOW_ID)}-tail`;
    const template: CloudFormationTemplate = {
      Resources: { Res: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } } },
      Outputs: {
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
    stateBackend.saveState.mockImplementationOnce(async () => {
      redactOutputs.mockClear();
      return 'etag-new';
    });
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
    // Plaintext in state is the expected residual: the save copied its data before the late
    // recording arrived.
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
