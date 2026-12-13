import { describe, it, expect, vi } from 'vite-plus/test';
import {
  clearedSiblingPatch,
  provenClearedSiblings,
  resendClearedSiblings,
  settleClearedSiblings,
  clearedSiblingBudgetOf,
  isExplicitRefusal,
  applyClearedSiblings,
} from '../../../src/provisioning/cloud-control/cleared-sibling-resend.js';
import { recordObservedContext } from '../../../src/deployment/deploy-engine/update-in-place/unsettled-marks.js';
import type { ResourceState } from '../../../src/types/state.js';
import { updateLiveModel } from '../../../src/provisioning/cloud-control/update-live-read.js';

// go-to-k/cdkd#8175: an update whose AWS side effect clears a declared key the
// template did not change (a StackSet's Description when ManagedExecution is
// removed). Cloud Control sends that key again ONLY in the proven cell:
// unchanged, not sent, not write-only, not proven omitted by the read model,
// held by the pre-update snapshot, lacked by the read-back. Every other cell
// of the input space must send nothing more.

const DECLARED = 'v0 stackset description';
const OTHER = 'someone else';

type Axis<T> = readonly T[];
const changedAxis: Axis<boolean> = [false, true];
const observedAxis: Axis<'had' | 'lacked' | 'other' | 'no-snapshot'> = [
  'had',
  'lacked',
  'other',
  'no-snapshot',
];
const readBackAxis: Axis<'had' | 'lacked' | 'null' | 'empty' | 'other'> = [
  'had',
  'lacked',
  'null',
  'empty',
  'other',
];
const writeOnlyAxis: Axis<boolean> = [false, true];
const omittedAxis: Axis<boolean> = [false, true];
const sentAxis: Axis<boolean> = [false, true];
const shapeAxis: Axis<'string' | 'object' | 'list'> = ['string', 'object', 'list'];

function shaped(shape: 'string' | 'object' | 'list', text: string): unknown {
  if (shape === 'string') return text;
  if (shape === 'object') return { Value: text };
  return [{ Key: 'k1', Value: text }];
}

describe('provenClearedSiblings — generated invariant over the input space (#8175)', () => {
  const cells: Array<{ proven: boolean; name: string }> = [];
  for (const changed of changedAxis)
    for (const observed of observedAxis)
      for (const readBack of readBackAxis)
        for (const writeOnly of writeOnlyAxis)
          for (const omitted of omittedAxis)
            for (const sent of sentAxis)
              for (const shape of shapeAxis) {
                const declared = shaped(shape, DECLARED);
                const previous = { Key: changed ? shaped(shape, OTHER) : declared, Sibling: 1 };
                const desired = { Key: declared, Sibling: 2 };
                const observedBefore =
                  observed === 'no-snapshot'
                    ? undefined
                    : {
                        Sibling: 1,
                        ...(observed === 'had' && { Key: shaped(shape, DECLARED.toUpperCase()) }),
                        ...(observed === 'other' && { Key: shaped(shape, OTHER) }),
                      };
                const live: Record<string, unknown> = { Sibling: 2 };
                if (readBack === 'had') live['Key'] = declared;
                if (readBack === 'null') live['Key'] = null;
                if (readBack === 'empty') live['Key'] = shape === 'string' ? '' : shape === 'object' ? {} : [];
                if (readBack === 'other') live['Key'] = shaped(shape, OTHER);
                const keys = provenClearedSiblings({
                  previous,
                  desired,
                  observedBefore,
                  live,
                  sent: sent ? ['Sibling', 'Key'] : ['Sibling'],
                  writeOnly: new Set(writeOnly ? ['Key'] : []),
                  readModelOmitted: omitted ? ['Key'] : undefined,
                });
                const expected =
                  !changed &&
                  observed === 'had' &&
                  (readBack === 'lacked' || readBack === 'null' || readBack === 'empty') &&
                  !writeOnly &&
                  !omitted &&
                  !sent;
                const name = JSON.stringify({ changed, observed, readBack, writeOnly, omitted, sent, shape });
                cells.push({ proven: expected, name });
                it(`${expected ? 'sends' : 'sends nothing'}: ${name}`, () => {
                  expect(keys).toEqual(expected ? ['Key'] : []);
                  // The sibling the update DID send is never proven cleared.
                  expect(keys).not.toContain('Sibling');
                });
              }

  it('covers both verdicts (floors)', () => {
    // 3 read-back arms (lacked, null, empty) × 3 shapes in the proven cell.
    expect(cells.filter((c) => c.proven)).toHaveLength(9);
    expect(cells).toHaveLength(960);
  });

  it('never proves an empty declared value, nor a key the previous side lacks', () => {
    for (const declared of ['', [], {}, null]) {
      expect(
        provenClearedSiblings({
          previous: { Key: declared },
          desired: { Key: declared },
          observedBefore: { Key: declared },
          live: {},
          sent: [],
          writeOnly: new Set(),
        })
      ).toEqual([]);
    }
    expect(
      provenClearedSiblings({
        previous: {},
        desired: { Key: DECLARED },
        observedBefore: { Key: DECLARED },
        live: {},
        sent: [],
        writeOnly: new Set(),
      })
    ).toEqual([]);
  });

  it('never proves a key behind a secret reference or a mask', () => {
    for (const declared of ['{{resolve:ssm:/p}}', '{{resolve:secretsmanager:s}}']) {
      expect(
        provenClearedSiblings({
          previous: { Key: declared },
          desired: { Key: declared },
          observedBefore: { Key: declared },
          live: {},
          sent: [],
          writeOnly: new Set(),
        })
      ).toEqual([]);
    }
  });

  it('the proven cell is narrowed by a pre-send read and the create-only set, never widened', () => {
    const cell = {
      previous: { Key: DECLARED },
      desired: { Key: DECLARED },
      observedBefore: { Key: DECLARED },
      live: {},
      sent: [],
      writeOnly: new Set<string>(),
    };
    expect(provenClearedSiblings(cell)).toEqual(['Key']);
    expect(provenClearedSiblings({ ...cell, heldBeforeSend: { Key: DECLARED } })).toEqual(['Key']);
    expect(provenClearedSiblings({ ...cell, heldBeforeSend: {} })).toEqual([]);
    expect(provenClearedSiblings({ ...cell, heldBeforeSend: { Key: null } })).toEqual([]);
    expect(provenClearedSiblings({ ...cell, createOnly: new Set(['Key']) })).toEqual([]);
    expect(provenClearedSiblings({ ...cell, createOnly: new Set(['Other']) })).toEqual(['Key']);
  });

  it('proves nothing without a read-back', () => {
    expect(
      provenClearedSiblings({
        previous: { Key: DECLARED },
        desired: { Key: DECLARED },
        observedBefore: { Key: DECLARED },
        live: undefined,
        sent: [],
        writeOnly: new Set(),
      })
    ).toEqual([]);
  });
});

describe('resendClearedSiblings (#8175)', () => {
  it('sends nothing for no proven key', async () => {
    const send = vi.fn();
    expect(await resendClearedSiblings([], { Key: DECLARED }, send)).toEqual({
      stillLost: [],
      live: undefined,
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('sends every proven key in ONE add patch and reports what the read model still lacks', async () => {
    const send = vi.fn().mockResolvedValue({ A: 'a' });
    const result = await resendClearedSiblings(['A', 'B/c'], { A: 'a', 'B/c': ['x'] }, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith([
      { op: 'add', path: '/A', value: 'a' },
      { op: 'add', path: '/B~1c', value: ['x'] },
    ]);
    expect(result.stillLost).toEqual(['B/c']);
  });

  it('counts every key still lost when nothing could be read', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    expect((await resendClearedSiblings(['A'], { A: 'a' }, send)).stillLost).toEqual(['A']);
  });

  it('escapes JSON Pointer segments', () => {
    expect(clearedSiblingPatch(['a~b'], { 'a~b': 1 })).toEqual([
      { op: 'add', path: '/a~0b', value: 1 },
    ]);
  });
});

describe('settleClearedSiblings (#8175)', () => {
  const LOST = { ManagedExecution: { Active: false } };
  const base = {
    logicalId: 'SS',
    resourceType: 'AWS::CloudFormation::StackSet',
    previous: { Description: DECLARED, ManagedExecution: { Active: true } },
    desired: { Description: DECLARED },
    observedBefore: { Description: DECLARED, ManagedExecution: { Active: true } },
    live: LOST,
    sent: ['ManagedExecution'],
    writeOnly: new Set<string>(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  };
  const run = (over: Record<string, unknown> = {}) =>
    settleClearedSiblings({
      ...base,
      budget: { used: false, restored: [] },
      reread: vi.fn().mockResolvedValue(LOST),
      send: vi.fn().mockResolvedValue({ Description: DECLARED }),
      ...over,
    } as Parameters<typeof settleClearedSiblings>[0]);

  it('sends the measured StackSet case back once, and reports it restored', async () => {
    const send = vi.fn().mockResolvedValue({ Description: DECLARED });
    const info = vi.fn();
    const warn = vi.fn();
    const out = await run({ send, info, warn });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith([{ op: 'add', path: '/Description', value: DECLARED }]);
    expect(out).toMatchObject({ resent: ['Description'], stillLost: [] });
    expect(warn).not.toHaveBeenCalled();
    expect(info.mock.calls[0]?.[0]).toContain('[cc-cleared-sibling]');
  });

  it('carries #8181’s learned ops beside its own add, never over it', async () => {
    const send = vi.fn().mockResolvedValue({ Description: DECLARED });
    await run({
      send,
      carried: [
        { op: 'add', path: '/Users', value: ['u'] },
        { op: 'add', path: '/Description', value: 'stale' },
      ],
    });
    expect(send).toHaveBeenCalledWith([
      { op: 'add', path: '/Description', value: DECLARED },
      { op: 'add', path: '/Users', value: ['u'] },
    ]);
  });

  it('sends nothing when the fresh read fails or still holds the key (a partial or empty update model)', async () => {
    for (const fresh of [undefined, { Description: DECLARED }]) {
      const send = vi.fn();
      const out = await run({ send, reread: vi.fn().mockResolvedValue(fresh) });
      expect(send).not.toHaveBeenCalled();
      expect(out.resent).toEqual([]);
    }
  });

  it('never rereads when the update model proves nothing', async () => {
    const reread = vi.fn();
    await run({ reread, live: { Description: DECLARED } });
    expect(reread).not.toHaveBeenCalled();
  });

  it('sends nothing for a key a read before the send already lacked (lost out of band)', async () => {
    const send = vi.fn();
    await run({ send, heldBeforeSend: { ManagedExecution: { Active: true } } });
    expect(send).not.toHaveBeenCalled();
  });

  it('sends nothing for a create-only key', async () => {
    const send = vi.fn();
    await run({ send, createOnlyKeys: () => Promise.resolve(new Set(['Description'])) });
    expect(send).not.toHaveBeenCalled();
  });

  it('a refused extra send never fails the update and never leaves the key unsettled', async () => {
    const warn = vi.fn();
    const out = await run({
      warn,
      send: vi.fn().mockRejectedValue(Object.assign(new Error('refused'), { name: 'ValidationException' })),
    });
    // Reported with the cause, never left unsettled (the next deploy would fail on it).
    expect(out.stillLost).toEqual([]);
    expect(out.resent).toEqual([]);
    expect(warn.mock.calls[0]?.[0]).toContain('ValidationException');
  });

  it('warns and returns a key still lost, for leftUnsettled', async () => {
    const warn = vi.fn();
    const out = await run({ warn, send: vi.fn().mockResolvedValue({}) });
    expect(out.stillLost).toEqual(['Description']);
    expect(warn.mock.calls[0]?.[0]).toContain('unsettled');
  });

  it('sends at most once per update() call: a spent budget reports the key still lost', async () => {
    const owner = {};
    const first = vi.fn().mockResolvedValue({});
    await run({ budget: clearedSiblingBudgetOf(owner), send: first });
    const second = vi.fn();
    const warn = vi.fn();
    const out = await run({ budget: clearedSiblingBudgetOf(owner), send: second, warn });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    expect(out.stillLost).toEqual(['Description']);
    // The first run already warned.
    expect(warn).not.toHaveBeenCalled();
    // Another update() call has its own budget.
    expect(clearedSiblingBudgetOf({}).used).toBe(false);
  });

  it('sends only a key BOTH reads lack (C1): the fresh read lacking another key proves nothing', async () => {
    const send = vi.fn();
    const out = await run({
      send,
      previous: { Description: DECLARED, Other: 'o', ManagedExecution: { Active: true } },
      desired: { Description: DECLARED, Other: 'o' },
      observedBefore: { Description: DECLARED, Other: 'o' },
      // The update's read-back lacks Description only; the fresh read lacks Other only.
      live: { Other: 'o' },
      reread: vi.fn().mockResolvedValue({ Description: DECLARED }),
    });
    expect(send).not.toHaveBeenCalled();
    expect(out.resent).toEqual([]);
  });

  it('a failed confirming read sends nothing and says so (K1)', async () => {
    const send = vi.fn();
    const warn = vi.fn();
    await run({ send, warn, reread: vi.fn().mockResolvedValue(undefined) });
    expect(send).not.toHaveBeenCalled();
    expect(warn.mock.calls[0]?.[0]).toContain('the confirming read failed');
  });

  it('an interrupted extra send (abandoned wait, throttle, conflict) keeps the key unsettled (C2)', async () => {
    const interrupted = [
      Object.assign(new Error('abandoned'), { name: 'CloudControlWaitAbandonedError' }),
      Object.assign(new Error('slow down'), { name: 'ThrottlingException' }),
      Object.assign(new Error('busy'), { name: 'ConcurrentModificationException' }),
      Object.assign(new Error('failed'), {
        name: 'CloudControlOperationFailedError',
        ccErrorCode: 'ResourceConflict',
      }),
    ];
    for (const error of interrupted) {
      const warn = vi.fn();
      const out = await run({ warn, send: vi.fn().mockRejectedValue(error) });
      expect(out.stillLost).toEqual(['Description']);
      expect(out.unwritten).toEqual(['Description']);
      expect(warn.mock.calls[0]?.[0]).toContain('may still be running');
    }
  });

  it('an explicit refusal is reported, never left unsettled (C2)', async () => {
    const refusals = [
      Object.assign(new Error('bad'), { name: 'ValidationException' }),
      Object.assign(new Error('failed'), {
        name: 'CloudControlOperationFailedError',
        ccErrorCode: 'InvalidRequest',
      }),
    ];
    for (const error of refusals) {
      const warn = vi.fn();
      const out = await run({ warn, send: vi.fn().mockRejectedValue(error) });
      expect(out.stillLost).toEqual([]);
      expect(warn.mock.calls[0]?.[0]).toContain(error.name);
    }
  });

  it('isExplicitRefusal classifies by class and Cloud Control error code', () => {
    const failed = (code?: string) =>
      Object.assign(new Error('x'), { name: 'CloudControlOperationFailedError', ccErrorCode: code });
    expect(isExplicitRefusal(failed('NotUpdatable'))).toBe(true);
    expect(isExplicitRefusal(failed('InvalidRequest'))).toBe(true);
    // Unknown outcome: no code, or the handler's catch-all (C2).
    expect(isExplicitRefusal(failed(undefined))).toBe(false);
    expect(isExplicitRefusal(failed('GeneralServiceException'))).toBe(false);
    expect(
      isExplicitRefusal(Object.assign(new Error('x'), { name: 'GeneralServiceException' }))
    ).toBe(false);
    expect(isExplicitRefusal(failed('Throttling'))).toBe(false);
    expect(isExplicitRefusal(failed('NotStabilized'))).toBe(false);
    expect(isExplicitRefusal(Object.assign(new Error('x'), { name: 'TimeoutError' }))).toBe(false);
    expect(isExplicitRefusal('text')).toBe(false);
  });

  it('a #8098 re-run that finds a key this budget restored lost again warns (K-N1)', async () => {
    const budget = { used: true, restored: ['Description'] };
    const warn = vi.fn();
    const send = vi.fn();
    const out = await run({ budget, warn, send });
    expect(send).not.toHaveBeenCalled();
    expect(out.stillLost).toEqual(['Description']);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('keeps a re-sent unsettled key unsettled when AWS still lacks it (C4)', async () => {
    const warn = vi.fn();
    const send = vi.fn();
    const out = await run({
      warn,
      send,
      // The next deploy: settleUnsettledPrevious removed it from the previous side,
      // the resender sent it, and AWS still lacks it.
      previous: { ManagedExecution: { Active: false } },
      desired: { Description: DECLARED },
      observedBefore: { ManagedExecution: { Active: false } },
      sent: ['Description'],
      resentUnsettled: new Set(['Description']),
    });
    expect(send).not.toHaveBeenCalled();
    expect(out.stillLost).toEqual(['Description']);
    expect(out.unwritten).toEqual(['Description']);
    expect(warn.mock.calls[0]?.[0]).toContain('still lacks');
    // Held by the fresh read: settled as before.
    const held = await run({
      previous: {},
      sent: ['Description'],
      resentUnsettled: new Set(['Description']),
      reread: vi.fn().mockResolvedValue({ Description: DECLARED }),
    });
    expect(held.stillLost).toEqual([]);
  });

  it('never sends on a drift --revert or a rollback replay', async () => {
    for (const flag of [{ desiredFromAwsReadback: true }, { replayingState: true }]) {
      const send = vi.fn();
      const reread = vi.fn();
      const out = await run({ ...flag, send, reread });
      expect(send).not.toHaveBeenCalled();
      expect(reread).not.toHaveBeenCalled();
      expect(out.resent).toEqual([]);
    }
  });
});

describe('applyClearedSiblings (#8175)', () => {
  it('replaces attributes with the newest read, adds restored keys to sent, removes unwritten ones', () => {
    const result = { physicalId: 'p', wasReplaced: false, attributes: { Stale: 1 } } as never as {
      physicalId: string;
      wasReplaced: boolean;
      attributes: Record<string, unknown>;
      leftUnsettled?: string[];
    };
    const sent = ['ManagedExecution', 'Lost'];
    applyClearedSiblings(result as never, sent, {
      resent: ['Description'],
      stillLost: ['Lost'],
      unwritten: ['Lost'],
      live: { Description: DECLARED },
    });
    expect(result.attributes).toEqual({ Description: DECLARED });
    expect(sent).toEqual(['ManagedExecution', 'Description']);
    expect(result.leftUnsettled).toEqual(['Lost']);
  });
});

describe('recordObservedContext (#8175)', () => {
  const record = (over: Partial<ResourceState>): ResourceState =>
    ({
      resourceType: 'AWS::CloudFormation::StackSet',
      physicalId: 'p',
      properties: { Description: DECLARED },
      ...over,
    }) as ResourceState;

  it('hands a cc-api record’s snapshot and omitted keys whatever is unsettled', () => {
    const ctx = recordObservedContext(
      new Set(),
      record({
        provisionedBy: 'cc-api',
        observedProperties: { Description: DECLARED },
        ccReadModelOmittedKeys: ['TemplateURL'],
      })
    );
    expect(ctx).toEqual({
      observedBeforeUpdate: { Description: DECLARED },
      readModelOmittedKeys: ['TemplateURL'],
    });
  });

  it('hands nothing for an SDK record, nor a record without a snapshot', () => {
    expect(
      recordObservedContext(
        new Set(),
        record({ provisionedBy: 'sdk', observedProperties: { Description: DECLARED } })
      )
    ).toEqual({});
    expect(recordObservedContext(new Set(), record({ provisionedBy: 'cc-api' }))).toEqual({});
  });

  it('names the unsettled keys the record holds at the template value, never a #7099 one (C4)', () => {
    const ctx = recordObservedContext(
      new Set(['Description', 'Changed', 'Empty']),
      record({
        provisionedBy: 'cc-api',
        properties: { Description: DECLARED, Changed: 'previous', Empty: '' },
      }),
      { Description: DECLARED, Changed: 'attempted', Empty: '' }
    );
    expect([...(ctx.unsettledHeldByRecord ?? [])]).toEqual(['Description']);
    expect(
      recordObservedContext(
        new Set(['Description']),
        record({ provisionedBy: 'sdk', properties: { Description: DECLARED } }),
        { Description: DECLARED }
      )
    ).toEqual({});
  });

  it('keeps #7538’s unsettled field beside it', () => {
    const ctx = recordObservedContext(
      new Set(['Description']),
      record({ provisionedBy: 'cc-api', observedProperties: { Description: DECLARED } })
    );
    expect(ctx.currentRecordObservedProperties).toEqual({ Description: DECLARED });
    expect(ctx.observedBeforeUpdate).toEqual({ Description: DECLARED });
  });
});

describe('UpdateLiveModel.peek (#8175): only a COMPLETED read, never one in flight', () => {
  const ids = { logicalId: 'SS', physicalId: 'p', resourceType: 'AWS::CloudFormation::StackSet' };

  it('is undefined before any read, while one is in flight, and after invalidate', async () => {
    let resolve!: (v: { model: Record<string, unknown> }) => void;
    const live = updateLiveModel(
      () => new Promise((r) => (resolve = r)),
      ids
    );
    expect(live.peek?.()).toBeUndefined();
    const reading = live.read();
    expect(live.peek?.()).toBeUndefined();
    resolve({ model: { Description: DECLARED } });
    await reading;
    expect(live.peek?.()).toEqual({ Description: DECLARED });
    live.invalidate();
    expect(live.peek?.()).toBeUndefined();
  });

  it('is undefined after a failed read, and never starts one', async () => {
    const readOutcome = vi.fn().mockResolvedValue({ failure: 'AccessDenied', transient: false });
    const live = updateLiveModel(readOutcome, ids);
    expect(live.peek?.()).toBeUndefined();
    expect(readOutcome).not.toHaveBeenCalled();
    await live.read();
    expect(live.peek?.()).toBeUndefined();
  });

  it('a read invalidated while in flight never becomes the peeked model', async () => {
    let resolve!: (v: { model: Record<string, unknown> }) => void;
    const live = updateLiveModel(() => new Promise((r) => (resolve = r)), ids);
    const reading = live.read();
    live.invalidate();
    resolve({ model: { Description: DECLARED } });
    await reading;
    expect(live.peek?.()).toBeUndefined();
  });
});
