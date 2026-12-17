import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#8464: #8098's confirmation of an unsettled name a Cloud Control
// update re-sends skipped every name the desired side omits, so a REMOVAL was
// proven by the call: a forward write still pending under it (or a read that
// lagged the removal) landed after the deploy or the rollback recorded the
// property gone. A removed unsettled name is now confirmed too: held once the
// read shows the key absent, empty or at its schema default, or (a revert) the
// restored snapshot value a restore helper sent instead.

const mockCcSend = vi.fn();
const mockCfnSend = vi.fn();
const mockWarn = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: mockCfnSend },
  }),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: mockWarn,
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { updateWithRollbackRetry } from '../../../src/deployment/rollback-executor/replay-retry.js';
import { unsettledContextOf } from '../../../src/state/unsettled-properties.js';
import type { ResourceState } from '../../../src/types/state.js';
import {
  LATE_APPLY_STABLE_MS,
  confirmLateApplyRevert,
  confirmableRemovals,
  showsRemoved,
} from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import { CC_TOP_LEVEL_REMOVALS } from '../../../src/provisioning/cc-top-level-removals.js';
import { TOP_LEVEL_DEFAULTS } from '../../../src/provisioning/top-level-required.generated.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors/marks.js';

type Bag = Record<string, unknown>;
const TYPE = 'AWS::Demo::Window';

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Apply a JSON Patch the way Cloud Control's read-modify-write does. */
function applyPatch(model: Bag, ops: Array<{ op: string; path: string; value?: unknown }>): Bag {
  const out = clone(model);
  for (const { op, path, value } of ops) {
    const segments = path.split('/').slice(1);
    let target: Record<string, unknown> = out;
    for (const segment of segments.slice(0, -1)) {
      target[segment] ??= {};
      target = target[segment] as Record<string, unknown>;
    }
    const last = segments.at(-1)!;
    if (op === 'remove') delete target[last];
    else target[last] = clone(value);
  }
  return out;
}

/**
 * A Cloud Control over a service that applies writes late, as measured on SSM
 * (go-to-k/cdkd#8098): `GetResource` reads `visible`. The handler applies the
 * patch to its OWN read of `visible` (which may lag), writes nothing when that
 * changes nothing (CloudTrail showed no `UpdateMaintenanceWindow` for such a
 * revert), and otherwise replaces the whole model (`replace: true`) as
 * `pending`. A lagged write becomes visible `LAND_MS` later on the fake clock,
 * or on `land()`.
 */
const LAND_MS = 30_000;
class EventualAws {
  visible: Bag;
  pending: Bag | undefined;
  pendingAt = 0;
  readonly patches: Array<Array<{ op: string; path: string }>> = [];
  readonly writes: Bag[] = [];
  lag = true;

  constructor(initial: Bag) {
    this.visible = clone(initial);
  }

  land(): void {
    if (this.pending !== undefined) this.visible = clone(this.pending);
    this.pending = undefined;
  }

  private landIfDue(): void {
    if (this.pending !== undefined && Date.now() >= this.pendingAt + LAND_MS) this.land();
  }

  serve(): void {
    mockCcSend.mockImplementation(async (command: { constructor: { name: string }; input: Bag }) => {
      switch (command.constructor.name) {
        case 'UpdateResourceCommand': {
          const ops = JSON.parse(String(command.input['PatchDocument'])) as Array<{
            op: string;
            path: string;
            value?: unknown;
          }>;
          this.patches.push(ops.map(({ op, path }) => ({ op, path })));
          this.landIfDue();
          const next = applyPatch(this.visible, ops);
          if (JSON.stringify(next) !== JSON.stringify(this.visible)) {
            this.writes.push(clone(next));
            this.pending = next;
            this.pendingAt = Date.now();
            if (!this.lag) this.land();
          }
          return { ProgressEvent: { RequestToken: 'tok', OperationStatus: 'IN_PROGRESS' } };
        }
        case 'GetResourceRequestStatusCommand':
          return { ProgressEvent: { OperationStatus: 'SUCCESS' } };
        case 'GetResourceCommand':
          this.landIfDue();
          return { ResourceDescription: { Properties: JSON.stringify({ Id: 'w', ...this.visible }) } };
        default:
          return {};
      }
    });
  }
}

function schema(): void {
  mockCfnSend.mockResolvedValue({
    Schema: JSON.stringify({
      properties: {},
      createOnlyProperties: [],
      writeOnlyProperties: [],
      readOnlyProperties: ['/properties/Id'],
      primaryIdentifier: ['/properties/Id'],
    }),
  });
}

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

/** The revert's own entry point: the engine's convergence step, then `update()`. */
async function revert(
  provider: CloudControlProvider,
  desired: Bag,
  record: ResourceState,
  restored: ResourceState
) {
  return updateWithRollbackRetry(
    provider,
    [
      'Mw',
      'w',
      TYPE,
      desired,
      record.properties ?? {},
      { replayingState: true, ...unsettledContextOf(record, restored) },
    ],
    'Mw',
    logger,
    undefined,
    new Map(),
    (text) => text
  );
}

const recordOf = (properties: Bag, extra: Partial<ResourceState> = {}): ResourceState =>
  ({
    physicalId: 'w',
    resourceType: TYPE,
    properties,
    attributes: {},
    dependencies: [],
    provisionedBy: 'cc-api',
    ...extra,
  }) as ResourceState;

/** A provider whose waits advance the fake clock instead of sleeping. */
function newProvider(): CloudControlProvider {
  const provider = new CloudControlProvider();
  provider.sleep = async (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
  };
  return provider;
}

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  mockCcSend.mockReset();
  mockCfnSend.mockReset();
  mockWarn.mockReset();
  clearCreateOnlyPropertiesCache();
  schema();
});

const BASE = { Name: 'mw', Schedule: 'cron(0 2 ? * SAT *)' };
const WITH = { ...BASE, Extra: 'x' };
const unsettled = new Set(['Extra']);

describe('a removed unsettled name is confirmed against AWS (go-to-k/cdkd#8464)', () => {
  it('the issue: a forward write pending under the removal lands, and the confirmation removes it again', async () => {
    const aws = new EventualAws(BASE);
    aws.serve();
    const provider = newProvider();
    // The forward update's write of Extra lags; the deploy then failed after
    // its call, so the engine marked Extra unsettled and the record kept BASE.
    await provider.update('Mw', 'w', TYPE, WITH, BASE);
    expect(aws.pending).toEqual(WITH);
    // The template now removes Extra. The record and the read agree (no
    // Extra), so the patch is empty; the pending write lands under it.
    const result = await provider.update('Mw', 'w', TYPE, BASE, BASE, {
      unsettledProperties: unsettled,
    });
    aws.land();
    expect(aws.visible).toEqual(BASE);
    expect(aws.patches.at(-1)).toEqual([{ op: 'remove', path: '/Extra' }]);
    expect(result.leftUnsettled).toBeUndefined();
  });

  it('a rollback revert of an added property is confirmed the same way, past the stable window', async () => {
    const aws = new EventualAws(BASE);
    aws.serve();
    const provider = newProvider();
    await provider.update('Mw', 'w', TYPE, WITH, BASE);
    const record = recordOf(BASE, { unsettledProperties: ['Extra'] });
    const started = Date.now();
    const result = await revert(provider, BASE, record, recordOf(BASE));
    expect(Date.now() - started).toBeGreaterThanOrEqual(LATE_APPLY_STABLE_MS);
    aws.land();
    expect(aws.visible).toEqual(BASE);
    expect(result?.leftUnsettled).toBeUndefined();
  });

  it('AWS that keeps showing the removed value fails the revert, naming it', async () => {
    const aws = new EventualAws(WITH);
    aws.serve();
    const send = mockCcSend.getMockImplementation()!;
    mockCcSend.mockImplementation(async (command: { constructor: { name: string } }) =>
      command.constructor.name === 'UpdateResourceCommand'
        ? { ProgressEvent: { RequestToken: 'tok', OperationStatus: 'IN_PROGRESS' } }
        : send(command)
    );
    const failure = await newProvider()
      .update('Mw', 'w', TYPE, BASE, WITH, { replayingState: true, unsettledProperties: unsettled })
      .then(
        () => undefined,
        (error: unknown) => error
      );
    expect(String(failure)).toMatch(/Failed to restore Mw: .*did not hold the sent Extra/);
    expect(String(failure)).toMatch(/AWS still holds the removed Extra.*cdkd drift.*--accept/);
    expect(String(failure)).not.toMatch(/use AWS's spelling/);
  });

  it('a deploy whose removal never shows warns and keeps the name unsettled', async () => {
    const aws = new EventualAws(WITH);
    aws.serve();
    const send = mockCcSend.getMockImplementation()!;
    mockCcSend.mockImplementation(async (command: { constructor: { name: string } }) =>
      command.constructor.name === 'UpdateResourceCommand'
        ? { ProgressEvent: { RequestToken: 'tok', OperationStatus: 'IN_PROGRESS' } }
        : send(command)
    );
    const result = await newProvider().update('Mw', 'w', TYPE, BASE, WITH, {
      unsettledProperties: unsettled,
    });
    expect(result.leftUnsettled).toEqual(['Extra']);
    const warned = mockWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toMatch(/AWS still holds the removed Extra.*cdkd drift.*--accept/);
    expect(warned).not.toMatch(/use AWS's spelling/);
  });
});

describe('confirmLateApplyRevert over a removal, branch by branch (go-to-k/cdkd#8464)', () => {
  const base = (over: Partial<Parameters<typeof confirmLateApplyRevert>[0]>) => {
    let clock = 0;
    return {
      logicalId: 'Mw',
      resourceType: TYPE,
      physicalId: 'w',
      desired: BASE,
      previous: WITH,
      context: { unsettledProperties: unsettled },
      first: { physicalId: 'w', wasReplaced: false },
      read: async () => ({ ...BASE }),
      resend: vi.fn(async () => ({ physicalId: 'w', wasReplaced: false })),
      sleep: async () => undefined,
      pause: async (ms: number) => {
        clock += ms;
        return true;
      },
      now: () => clock,
      debug: vi.fn(),
      warn: vi.fn(),
      ...over,
    } as Parameters<typeof confirmLateApplyRevert>[0];
  };

  it('a confirmed removal leaves the key out of the effective properties and off leftUnsettled', async () => {
    const result = await confirmLateApplyRevert(
      base({
        first: {
          physicalId: 'w',
          wasReplaced: false,
          leftUnsettled: ['Extra'],
          effectiveProperties: { ...WITH },
        },
      })
    );
    expect(result.leftUnsettled).toBeUndefined();
    expect(result.effectiveProperties).toEqual(BASE);
    expect(Object.hasOwn(result.effectiveProperties ?? {}, 'Extra')).toBe(false);
  });

  it('a re-send carries the live value on its previous side, so the patch removes it again', async () => {
    let reads = 0;
    const input = base({
      previous: BASE,
      read: async () => (++reads < 20 ? { ...WITH, Extra: 'late' } : { ...BASE }),
    });
    await confirmLateApplyRevert(input);
    expect(input.resend).toHaveBeenCalledWith({ ...BASE, Extra: 'late' });
  });

  it('a re-send for another name leaves a removal the read already shows off the previous side', async () => {
    let reads = 0;
    const input = base({
      desired: { ...BASE, Schedule: 's1' },
      context: { unsettledProperties: new Set(['Extra', 'Schedule']) },
      read: async () => (++reads < 20 ? { ...BASE } : { ...BASE, Schedule: 's1' }),
    });
    await confirmLateApplyRevert(input);
    const sent = (input.resend as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Bag;
    expect(sent).toBeDefined();
    expect(Object.hasOwn(sent, 'Extra')).toBe(false);
  });

  it('a bound over a removal and a sent value gives both pieces of advice', async () => {
    const input = base({
      desired: { ...BASE, Schedule: 's1' },
      context: { replayingState: true, unsettledProperties: new Set(['Extra', 'Schedule']) },
      read: async () => ({ ...WITH }),
    });
    const failure = await confirmLateApplyRevert(input).then(
      () => undefined,
      (error: unknown) => String(error)
    );
    expect(failure).toMatch(/AWS still holds the removed Extra/);
    expect(failure).toMatch(/use AWS's spelling/);
  });

  it('a revert counts a read equal to the restored snapshot as shown, a respelled value included', async () => {
    const input = base({
      desired: { ...BASE, Extra: 'a: 1' },
      context: {
        replayingState: true,
        unsettledProperties: new Set(['Extra']),
        restoredObservedProperties: { Extra: { a: 1 } },
        restoredReadModelKeys: new Set(['Extra']),
      },
      read: async () => ({ ...BASE, Extra: { a: 1 } }),
    });
    const result = await confirmLateApplyRevert(input);
    expect(result.leftUnsettled).toBeUndefined();
    expect(input.resend).not.toHaveBeenCalled();
  });

  it('an untrusted snapshot key is not taken as shown on equality', async () => {
    const input = base({
      desired: { ...BASE, Extra: 'a: 1' },
      context: {
        replayingState: true,
        unsettledProperties: new Set(['Extra']),
        restoredObservedProperties: { Extra: { a: 1 } },
      },
      read: async () => ({ ...BASE, Extra: { a: 1 } }),
    });
    await expect(confirmLateApplyRevert(input)).rejects.toThrow(/did not hold the sent Extra/);
  });

  it('a missing key a read-model key proves is not held on a revert, unless the sent value is empty', async () => {
    const context = (sent: unknown) =>
      base({
        desired: { ...BASE, Extra: sent },
        context: {
          replayingState: true,
          unsettledProperties: new Set(['Extra']),
          restoredReadModelKeys: new Set(['Extra']),
        },
        read: async () => ({ ...BASE }),
      });
    await expect(confirmLateApplyRevert(context('x'))).rejects.toThrow(/did not hold the sent Extra/);
    await expect(confirmLateApplyRevert(context([]))).resolves.toBeDefined();
  });

  it('a deploy re-adding a key the snapshot proves reads it missing as not held (#8509), and warns at the bound', async () => {
    const input = base({
      desired: { ...BASE, Extra: 'x' },
      context: { unsettledProperties: new Set(['Extra']), restoredReadModelKeys: new Set(['Extra']) },
      read: async () => ({ ...BASE }),
    });
    const result = await confirmLateApplyRevert(input);
    expect(result.leftUnsettled).toEqual(['Extra']);
  });

  it('a deploy never takes a read equal to the snapshot as shown: its snapshot is the value before it', async () => {
    const input = base({
      desired: { ...BASE, Extra: 'new' },
      context: {
        unsettledProperties: new Set(['Extra']),
        restoredReadModelKeys: new Set(['Extra']),
        restoredObservedProperties: { Extra: 'old' },
      },
      read: async () => ({ ...BASE, Extra: 'old' }),
    });
    const result = await confirmLateApplyRevert(input);
    expect(result.leftUnsettled).toEqual(['Extra']);
  });

  it('a deploy with no snapshot-proven key still reads a missing key as shown (#8098)', async () => {
    const input = base({
      desired: { ...BASE, Extra: 'x' },
      context: { unsettledProperties: new Set(['Extra']) },
      read: async () => ({ ...BASE }),
    });
    const result = await confirmLateApplyRevert(input);
    expect(result.leftUnsettled).toBeUndefined();
  });

  it('a failed read never confirms a removal', async () => {
    const input = base({ context: { replayingState: true, unsettledProperties: unsettled }, read: async () => undefined });
    await expect(confirmLateApplyRevert(input)).rejects.toThrow(/did not hold the sent Extra/);
  });
});

describe('which removals are confirmed, and what shows one (go-to-k/cdkd#8464)', () => {
  it('a measured kept-cfn-parity removal is never confirmed: AWS keeps it by design', () => {
    const [type, property] = [...CC_TOP_LEVEL_REMOVALS].flatMap(([t, rows]) =>
      Object.entries(rows)
        .filter(([, row]) => row.verdict === 'kept-cfn-parity')
        .map(([p]) => [t, p] as const)
    )[0]!;
    expect(confirmableRemovals(type, {}, new Set([property]))).toEqual([]);
    expect(confirmableRemovals(TYPE, {}, new Set([property]))).toEqual([property]);
  });

  it('a declared name, and Tags, are not removals', () => {
    expect(confirmableRemovals(TYPE, { A: 1 }, new Set(['A', 'Tags', 'B']))).toEqual(['B']);
  });

  it('absent and empty values show a removal; a held value does not', () => {
    for (const live of [undefined, null, '', [], {}]) {
      expect(showsRemoved(TYPE, 'Extra', live, undefined)).toBe(true);
    }
    expect(showsRemoved(TYPE, 'Extra', 'x', undefined)).toBe(false);
    expect(showsRemoved(TYPE, 'Extra', [1], undefined)).toBe(false);
  });

  it("the type's schema default shows a removal", () => {
    const [type, defaults] = [...TOP_LEVEL_DEFAULTS].find(([, d]) => d['Enabled'] === false)!;
    expect(defaults['Enabled']).toBe(false);
    expect(showsRemoved(type, 'Enabled', false, undefined)).toBe(true);
    expect(showsRemoved(type, 'Enabled', true, undefined)).toBe(false);
  });

  it('on a revert, the restored snapshot value shows it; not off a revert, nor a redacted one', () => {
    const replay = { replayingState: true, restoredObservedProperties: { Extra: 'kept' } };
    expect(showsRemoved(TYPE, 'Extra', 'kept', replay)).toBe(true);
    expect(showsRemoved(TYPE, 'Extra', 'forward', replay)).toBe(false);
    expect(
      showsRemoved(TYPE, 'Extra', 'kept', { restoredObservedProperties: { Extra: 'kept' } })
    ).toBe(false);
    expect(
      showsRemoved(TYPE, 'Extra', '***', {
        replayingState: true,
        restoredObservedProperties: { Extra: '***' },
      })
    ).toBe(false);
  });
});

describe('a revert re-adding a property the forward update removed (go-to-k/cdkd#8493)', () => {
  /** The revert as `replay-revert.ts` sends it: the restored snapshot, plus the names. */
  const revertWith = (provider: CloudControlProvider, names: string[], observed?: Bag) =>
    updateWithRollbackRetry(
      provider,
      [
        'Mw',
        'w',
        TYPE,
        WITH,
        BASE,
        {
          replayingState: true,
          ...(names.length > 0 && { unsettledProperties: new Set(names) }),
          ...(observed !== undefined && {
            restoredObservedProperties: observed,
            restoredReadModelKeys: new Set(Object.keys(observed).filter((k) => observed[k] !== '')),
          }),
        },
      ],
      'Mw',
      logger,
      undefined,
      new Map(),
      (text) => text
    );

  /** The forward update removes Extra; its write lags and #7099's detector leaves a removal out. */
  async function removeLagging(): Promise<{ aws: EventualAws; provider: CloudControlProvider }> {
    const aws = new EventualAws(WITH);
    aws.serve();
    const provider = newProvider();
    await provider.update('Mw', 'w', TYPE, BASE, WITH);
    expect(aws.pending).toEqual(BASE);
    return { aws, provider };
  }

  it('named unsettled for the revert, the re-add is confirmed past the late removal', async () => {
    const { aws, provider } = await removeLagging();
    await revertWith(provider, ['Extra'], { ...WITH });
    aws.land();
    expect(aws.visible).toEqual(WITH);
  });

  it('witness: not named unsettled, the re-add is a handler no-op and the removal lands after it', async () => {
    const { aws, provider } = await removeLagging();
    await revertWith(provider, [], { ...WITH });
    aws.land();
    expect(aws.visible).toEqual(BASE);
  });

  it('an empty snapshot value is one a read model may omit: a missing key still reads as shown', async () => {
    const { aws, provider } = await removeLagging();
    await revertWith(provider, ['Extra'], { ...WITH, Extra: '' });
    aws.land();
    expect(aws.visible).toEqual(BASE);
  });

  it('witness: with no snapshot holding the key, a missing key still reads as shown (#8098)', async () => {
    const { aws, provider } = await removeLagging();
    await revertWith(provider, ['Extra']);
    aws.land();
    expect(aws.visible).toEqual(BASE);
  });
});

describe('a deploy re-adding a property an earlier removal may still undo (go-to-k/cdkd#8509)', () => {
  /** The earlier deploy removes Extra; its write lags and #7099's detector leaves a removal out. */
  async function removeLagging(): Promise<{ aws: EventualAws; provider: CloudControlProvider }> {
    const aws = new EventualAws(WITH);
    aws.serve();
    const provider = newProvider();
    await provider.update('Mw', 'w', TYPE, BASE, WITH);
    expect(aws.pending).toEqual(BASE);
    return { aws, provider };
  }

  it('named unsettled with its absence not held, the re-add is confirmed past the late removal', async () => {
    const { aws, provider } = await removeLagging();
    const result = await provider.update('Mw', 'w', TYPE, WITH, BASE, {
      unsettledProperties: new Set(['Extra']),
      restoredReadModelKeys: new Set(['Extra']),
    });
    aws.land();
    expect(aws.visible).toEqual(WITH);
    expect(result.leftUnsettled).toBeUndefined();
  });

  it('witness: an ordinary re-add is a handler no-op, and the removal lands after it', async () => {
    const { aws, provider } = await removeLagging();
    await provider.update('Mw', 'w', TYPE, WITH, BASE);
    aws.land();
    expect(aws.visible).toEqual(BASE);
  });
});
