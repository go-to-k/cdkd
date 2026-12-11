import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8098: a Cloud Control update whose read-back still shows the
// previous value keeps that value in the record (go-to-k/cdkd#7099), but AWS
// may apply the sent value after the read. The update now reports those names
// (`leftUnsettled`), every record writer marks them unsettled, and a Cloud
// Control update re-sends an unsettled name whatever its previous side holds:
// a rollback revert built from the record (or from a read that lags the same
// way) otherwise sends nothing, and the failed deploy's value lands after it.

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
import {
  resender,
  unappliedTopLevelNames,
} from '../../../src/provisioning/cloud-control/unapplied-update.js';
import {
  recordAfterRollbackUpdate,
  updateWithRollbackRetry,
} from '../../../src/deployment/rollback-executor/replay-retry.js';
import {
  unsettledContextOf,
  unsettledPropertiesOf,
  withLeftUnsettled,
} from '../../../src/state/unsettled-properties.js';
import type { ResourceState } from '../../../src/types/state.js';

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
 * A Cloud Control whose accepted writes become visible only on `land()`:
 * `GetResource` reads `visible`, while every `UpdateResource` patches
 * `pending` (in order, as SSM applied the measured case).
 */
class EventualAws {
  visible: Bag;
  pending: Bag;
  readonly patches: Array<Array<{ op: string; path: string }>> = [];
  lag = true;

  constructor(initial: Bag) {
    this.visible = clone(initial);
    this.pending = clone(initial);
  }

  land(): void {
    this.visible = clone(this.pending);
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
          this.pending = applyPatch(this.pending, ops);
          if (!this.lag) this.land();
          return { ProgressEvent: { RequestToken: 'tok', OperationStatus: 'IN_PROGRESS' } };
        }
        case 'GetResourceRequestStatusCommand':
          return { ProgressEvent: { OperationStatus: 'SUCCESS' } };
        case 'GetResourceCommand':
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

beforeEach(() => {
  mockCcSend.mockReset();
  mockCfnSend.mockReset();
  mockWarn.mockReset();
  clearCreateOnlyPropertiesCache();
  schema();
});

const BEFORE = { Name: 'mw', Schedule: 'cron(0 2 ? * SAT *)', Duration: 2, Description: 'mw base' };
const FAILED = { Name: 'mw', Schedule: 'cron(0 3 ? * SUN *)', Duration: 3, Description: 'mw changed' };

describe('a lagging read-back leaves the sent names unsettled (go-to-k/cdkd#8098)', () => {
  it('the update reports the flagged top-level names and keeps the previous values', async () => {
    const aws = new EventualAws(BEFORE);
    aws.serve();
    const result = await new CloudControlProvider().update('Mw', 'w', TYPE, FAILED, BEFORE);
    expect(result.leftUnsettled).toEqual(['Description', 'Duration', 'Schedule']);
    expect(result.effectiveProperties).toEqual(BEFORE);
  });

  it('a member path names its top-level key, once', () => {
    expect(unappliedTopLevelNames([['B', 'x'], ['A'], ['B', 'y']])).toEqual(['A', 'B']);
  });

  it('an update whose read-back shows the change reports none', async () => {
    const aws = new EventualAws(BEFORE);
    aws.lag = false;
    aws.serve();
    const result = await new CloudControlProvider().update('Mw', 'w', TYPE, FAILED, BEFORE);
    expect(result.leftUnsettled).toBeUndefined();
  });

  it('the issue: the revert re-sends every flagged member, and the window ends on the previous values', async () => {
    const aws = new EventualAws(BEFORE);
    aws.serve();
    const provider = new CloudControlProvider();
    const forward = await provider.update('Mw', 'w', TYPE, FAILED, BEFORE);
    const record = recordAfterRollbackUpdate(recordOf(FAILED), forward);
    expect(unsettledPropertiesOf(record)).toEqual(
      new Set(['Description', 'Duration', 'Schedule'])
    );
    // AWS still shows the old values when the rollback reads it.
    await revert(provider, BEFORE, record, recordOf(BEFORE));
    expect(aws.patches.at(-1)).toEqual(
      expect.arrayContaining([
        { op: 'add', path: '/Description' },
        { op: 'add', path: '/Duration' },
        { op: 'add', path: '/Schedule' },
      ])
    );
    aws.land();
    expect(aws.visible).toEqual(BEFORE);
  });
});

describe('the detector still sees a re-sent name (go-to-k/cdkd#8098)', () => {
  it('a re-send whose read-back lags again is flagged and named again', async () => {
    const aws = new EventualAws(FAILED);
    aws.serve();
    // The record kept BEFORE (unsettled) while AWS shows FAILED; the template
    // is BEFORE again, and AWS shows the re-send late too.
    const result = await new CloudControlProvider().update('Mw', 'w', TYPE, BEFORE, FAILED, {
      unsettledProperties: new Set(['Description', 'Duration', 'Schedule']),
    });
    expect(aws.patches.at(-1)).toEqual(
      expect.arrayContaining([
        { op: 'add', path: '/Description' },
        { op: 'add', path: '/Duration' },
        { op: 'add', path: '/Schedule' },
      ])
    );
    expect(result.leftUnsettled).toEqual(['Description', 'Duration', 'Schedule']);
    aws.land();
    expect(aws.visible).toEqual(BEFORE);
  });

  it('one object member lagging while its sibling applied names the top-level key (go-to-k/cdkd#7504)', async () => {
    const before = { Name: 'n', O: { a: 'a0', b: 'b0' } };
    const failed = { Name: 'n', O: { a: 'a1', b: 'b1' } };
    const aws = new EventualAws(before);
    aws.serve();
    const provider = new CloudControlProvider();
    // AWS shows the new `a` but not yet the new `b`.
    mockCcSend.mockImplementationOnce(async () => {
      aws.pending = clone(failed);
      aws.visible = { Name: 'n', O: { a: 'a1', b: 'b0' } };
      return { ProgressEvent: { RequestToken: 'tok', OperationStatus: 'IN_PROGRESS' } };
    });
    const forward = await provider.update('R', 'w', TYPE, failed, before);
    expect(forward.leftUnsettled).toEqual(['O']);
    const record = recordAfterRollbackUpdate(recordOf(failed), forward);
    await revert(provider, before, record, recordOf(before));
    aws.land();
    expect(aws.visible).toEqual(before);
  });
});

describe('resender', () => {
  const generator = {
    generatePatch: (previous: Bag, desired: Bag) =>
      Object.keys(desired)
        .filter((k) => JSON.stringify(previous[k]) !== JSON.stringify(desired[k]))
        .map((k) => ({ op: 'add' as const, path: `/${k}`, value: desired[k] })),
  };

  it('appends an add of each declared unsettled name; skips an undeclared one and leaves the previous bag', () => {
    const previous: Bag = { A: 1, B: 2, C: 3 };
    const patch = resender(generator, { A: 1, C: 3 }, new Set(['A', 'B']))(previous);
    expect(patch).toEqual([{ op: 'add', path: '/A', value: 1 }]);
    expect(previous).toEqual({ A: 1, B: 2, C: 3 });
  });

  it('adds nothing for a name an op already writes, or under it; escapes a pointer segment', () => {
    const patch = resender(generator, { A: { x: 2 }, 'a/b~c': 1 }, new Set(['A', 'a/b~c']))({
      A: { x: 1 },
      'a/b~c': 1,
    });
    expect(patch).toEqual([
      { op: 'add', path: '/A', value: { x: 2 } },
      { op: 'add', path: '/a~1b~0c', value: 1 },
    ]);
  });

  it('no names: the generator\'s patch as it is', () => {
    expect(resender(generator, { A: 1 }, undefined)({ A: 1 })).toEqual([]);
    expect(resender(generator, { A: 1 }, new Set())({ A: 1 })).toEqual([]);
  });

  it('an ordinary update (no unsettled names) sends the same patch and no extra call', async () => {
    const aws = new EventualAws(BEFORE);
    aws.lag = false;
    aws.serve();
    await new CloudControlProvider().update('Mw', 'w', TYPE, { ...BEFORE, Duration: 4 }, BEFORE);
    expect(aws.patches).toEqual([[{ op: 'add', path: '/Duration' }]]);
    const names = mockCcSend.mock.calls.map((c) => (c[0] as { constructor: { name: string } }).constructor.name);
    expect(names.filter((n) => n === 'GetResourceCommand')).toHaveLength(1);
  });

  it('an unsettled name the desired side removes is still sent as a removal', async () => {
    const aws = new EventualAws({ ...BEFORE, Extra: 'x' });
    aws.lag = false;
    aws.serve();
    await new CloudControlProvider().update(
      'Mw',
      'w',
      TYPE,
      BEFORE,
      { ...BEFORE, Extra: 'x' },
      { unsettledProperties: new Set(['Extra']) }
    );
    expect(aws.patches.at(-1)).toEqual([{ op: 'remove', path: '/Extra' }]);
  });
});

describe('every record writer carries leftUnsettled', () => {
  it('withLeftUnsettled unions, sorts and drops a replacement or malformed entry', () => {
    expect(withLeftUnsettled(['B'], { wasReplaced: false, leftUnsettled: ['A', 'B'] })).toEqual([
      'A',
      'B',
    ]);
    expect(withLeftUnsettled(['B'], { wasReplaced: true, leftUnsettled: ['A'] })).toEqual(['B']);
    expect(withLeftUnsettled([], undefined)).toEqual([]);
    expect(
      withLeftUnsettled([], { leftUnsettled: ['', 7 as unknown as string, 'A'] })
    ).toEqual(['A']);
  });

  it("a rollback revert's record carries the names its own read-back left unsettled", () => {
    const record = recordAfterRollbackUpdate(recordOf(BEFORE, { unsettledProperties: ['Z'] }), {
      physicalId: 'w',
      wasReplaced: false,
      leftUnsettled: ['Schedule'],
    });
    expect(record.unsettledProperties).toEqual(['Schedule']);
    const clean = recordAfterRollbackUpdate(recordOf(BEFORE, { unsettledProperties: ['Z'] }), {
      physicalId: 'w',
      wasReplaced: false,
    });
    expect(clean.unsettledProperties).toBeUndefined();
  });
});

/**
 * The class's input space: which members the failed deploy changed (a
 * scalar, a number, each member of an object, a list), whether the forward
 * read-back lagged, and whether AWS had applied the forward write before the
 * rollback read it. Whatever the shape, once every accepted write lands the
 * resource holds the pre-deploy values: the property twin of
 * `RollbackRestores` and `RecordTruthful` (specs/tla/late-apply/CdkdLateApply.tla).
 */
describe('generated: a rolled-back Cloud Control update ends on the pre-deploy values', () => {
  const base: Bag = {
    Name: 'n',
    S: 'base',
    N: 1,
    O: { a: 'a0', b: 'b0' },
    L: ['x', 'y'],
  };
  const changes: Array<[string, (bag: Bag) => void]> = [
    ['S', (bag) => (bag['S'] = 'changed')],
    ['N', (bag) => (bag['N'] = 2)],
    ['O.a', (bag) => ((bag['O'] as Bag)['a'] = 'a1')],
    ['O.b', (bag) => ((bag['O'] as Bag)['b'] = 'b1')],
    ['L', (bag) => (bag['L'] = ['x', 'z'])],
  ];
  const cases: Array<{ name: string; failed: Bag; forwardLags: boolean; landedFirst: boolean }> =
    [];
  for (let mask = 1; mask < 1 << changes.length; mask++) {
    const failed = clone(base);
    const names: string[] = [];
    changes.forEach(([name, apply], index) => {
      if (mask & (1 << index)) {
        apply(failed);
        names.push(name);
      }
    });
    for (const forwardLags of [true, false]) {
      for (const landedFirst of [false, true]) {
        cases.push({
          name: `${names.join('+')} lag=${forwardLags} landedFirst=${landedFirst}`,
          failed,
          forwardLags,
          landedFirst,
        });
      }
    }
  }

  it('enumerates the whole space', () => {
    expect(cases).toHaveLength(31 * 4);
  });

  it.each(cases)('$name', async ({ failed, forwardLags, landedFirst }) => {
    const aws = new EventualAws(base);
    aws.lag = forwardLags;
    aws.serve();
    const provider = new CloudControlProvider();
    const forward = await provider.update('Mw', 'w', TYPE, failed, base);
    // The forward record, as the engine writes it (`update-in-place.ts`).
    const recorded = recordOf((forward.effectiveProperties as Bag | undefined) ?? failed, {
      ...(withLeftUnsettled([], forward).length > 0 && {
        unsettledProperties: withLeftUnsettled([], forward),
      }),
    });
    if (forwardLags) expect(unsettledPropertiesOf(recorded).size).toBeGreaterThan(0);
    if (landedFirst) aws.land();
    aws.lag = true;
    const reverted = await revert(provider, base, recorded, recordOf(base));
    aws.land();
    expect(aws.visible).toEqual(base);
    // RecordTruthful's twin: the restored record holds what AWS holds, or
    // names what it cannot vouch for unsettled.
    const restored = recordAfterRollbackUpdate(recordOf(base), reverted);
    const named = unsettledPropertiesOf(restored);
    for (const key of Object.keys(base)) {
      if (!named.has(key)) expect(restored.properties?.[key]).toEqual(aws.visible[key]);
    }
  });
});
