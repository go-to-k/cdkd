import { inspect } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const warn = vi.hoisted(() => vi.fn<(line: string) => void>());
const inTurn = vi.hoisted(() => ({ value: false }));

vi.mock('../../../../src/utils/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/utils/logger.js')>();
  const { currentWarningSink } = await import('../../../../src/utils/log-warning-sink.js');
  const logger = {
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    warn: (line: string) => (currentWarningSink() ?? warn)(line),
    child: () => logger,
  };
  return { ...actual, getLogger: () => logger };
});

vi.mock('../../../../src/cli/commands/drift/read-ahead.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../../src/cli/commands/drift/read-ahead.js')>();
  return {
    ...actual,
    createReadAhead: (...args: Parameters<typeof actual.createReadAhead>) =>
      inTurn.value
        ? {
            read: (_id: string, _type: string, readNow: () => Promise<unknown>) => readNow(),
            compare: (comparison: () => Promise<unknown>) => comparison(),
            idle: async () => {},
          }
        : actual.createReadAhead(...args),
  };
});

import { runDriftForStack } from '../../../../src/cli/commands/drift/detect.js';
import { DRIFT_READS_AT_ONCE } from '../../../../src/cli/commands/drift/read-ahead.js';
import { guardReadRetryDelays } from '../../../../src/deployment/guard-read-retry.js';
import {
  DriftReadRefusedError,
  IncompleteReadError,
  RESOURCE_NOT_FOUND,
  type ReadCurrentStateContext,
} from '../../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../../src/types/state.js';
import { noteAcceptedCall } from '../../../../src/utils/accepted-writes.js';
import { getLogger } from '../../../../src/utils/logger.js';
import { warnOncePerRun } from '../../../../src/utils/log-warning-sink.js';
import { type SharedLookups, sharedLookup } from '../../../../src/provisioning/shared-lookup.js';

guardReadRetryDelays.sleep = async () => {};

type Behavior =
  | 'clean'
  | 'drifted'
  | 'gone'
  | 'unsupported'
  | 'denied'
  | 'noHandler'
  | 'incomplete'
  | 'refused'
  | 'warns'
  | 'throttled'
  | 'busyThrows'
  | 'busySwallows'
  | 'busyCut'
  | 'warnsOnce'
  | 'busyPartly'
  | 'busyPartlyThenThrottled'
  | 'busyCompare'
  | 'busySlow';

const BEHAVIORS: readonly Behavior[] = [
  'clean',
  'drifted',
  'gone',
  'unsupported',
  'denied',
  'noHandler',
  'incomplete',
  'refused',
  'warns',
  'throttled',
  'busyThrows',
  'busySwallows',
  'busyCut',
  'warnsOnce',
  'busyPartly',
  'busyPartlyThenThrottled',
  'busyCompare',
  'busySlow',
];

interface Row {
  type: string;
  behavior: Behavior;
  ms: number;
}

const throttle = (): Error => Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });

const cut = (): Error => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });

/** `busy*` rows answer only while no other read of their service runs, as a low rate limit does. */
function world(rows: readonly Row[]) {
  const started: string[] = [];
  const perService = new Map<string, number>();
  const warnedOnce = new Set<string>();
  const cutOnce = new Set<string>();
  let slow = 0;
  let running = 0;
  let most = 0;
  const read = async (
    _physicalId: string,
    logicalId: string,
    resourceType: string,
    _properties: unknown,
    context?: ReadCurrentStateContext
  ): Promise<unknown> => {
    const row = rows[Number(logicalId.slice(1))]!;
    const service = resourceType.split('::')[1]!;
    started.push(logicalId);
    const others = perService.get(service) ?? 0;
    perService.set(service, others + 1);
    most = Math.max(most, ++running);
    try {
      await new Promise((resolve) => setTimeout(resolve, row.ms));
      const answer = { Size: 1, Mode: 'on' };
      switch (row.behavior) {
        case 'clean':
        case 'busyCompare':
          return answer;
        case 'drifted':
          return { ...answer, Size: 2 };
        case 'gone':
          return RESOURCE_NOT_FOUND;
        case 'unsupported':
          return undefined;
        case 'denied':
          throw Object.assign(new Error(`denied ${logicalId}`), { name: 'AccessDenied' });
        case 'noHandler':
          throw Object.assign(new Error('no'), { name: 'UnsupportedActionException' });
        case 'incomplete':
          throw new IncompleteReadError(resourceType, ['Size']);
        case 'refused':
          throw new DriftReadRefusedError(`refused ${logicalId}`);
        case 'warns':
          getLogger().warn(`provider line of ${logicalId}`);
          return answer;
        case 'throttled':
          throw throttle();
        case 'busyThrows':
          if (others > 0) throw throttle();
          return answer;
        case 'busyPartly':
          // Partly read beside others, refused in turn: the partial value must not count.
          if (others > 0) {
            noteAcceptedCall({ clientName: 'X', commandName: 'DescribeX', error: throttle() });
            return { Size: 1 };
          }
          throw cut();
        case 'busyPartlyThenThrottled':
          if (others > 0) {
            noteAcceptedCall({ clientName: 'X', commandName: 'DescribeX', error: throttle() });
            context?.unreadKeys?.add('Mode');
            cutOnce.add(logicalId);
            return { Size: 1 };
          }
          if (cutOnce.delete(logicalId)) throw throttle();
          return answer;
        case 'busySlow':
          if (others > 0) {
            slow++;
            noteAcceptedCall({ clientName: 'X', commandName: 'GetX', metadata: { attempts: 3 } });
          }
          return answer;
        case 'busyCut':
          if (others > 0) throw cut();
          return answer;
        case 'warnsOnce':
          noteAcceptedCall({ clientName: 'X', commandName: 'DescribeX', error: throttle() });
          if (!warnedOnce.has(logicalId)) getLogger().warn(`not read: ${logicalId}`);
          warnedOnce.add(logicalId);
          context?.unreadKeys?.add('Mode');
          return { Size: 1 };
        case 'busySwallows':
          if (others > 0) {
            noteAcceptedCall({ clientName: 'X', commandName: 'DescribeX', error: throttle() });
            context?.unreadKeys?.add('Mode');
            return { Size: 1 };
          }
          return answer;
      }
    } finally {
      running--;
      perService.set(service, perService.get(service)! - 1);
    }
  };
  return { read, started, most: () => most, slow: () => slow, running: () => running };
}

async function drift(rows: readonly Row[], readInTurn: boolean) {
  inTurn.value = readInTurn;
  warn.mockClear();
  const { read, started, most, slow, running } = world(rows);
  const resources: Record<string, ResourceState> = {};
  rows.forEach((row, i) => {
    resources[`R${String(i).padStart(3, '0')}`] = {
      physicalId: `p${i}`,
      resourceType: row.type,
      properties: { Size: 1, Mode: 'on' },
      observedProperties: { Size: 1, Mode: 'on' },
      attributes: {},
      dependencies: [],
      provisionedBy: 'sdk',
    } as unknown as ResourceState;
  });
  const state = {
    version: 1,
    stackName: 'S',
    region: 'us-east-1',
    resources,
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const lookups: SharedLookups<string> = new Map();
  let said = false;
  const provider = {
    readCurrentState: read,
    // A comparison's own lookup, which misreads the resource when it is throttled.
    canonicalizeDriftPair: async (
      _type: string,
      baseline: Record<string, unknown>,
      aws: Record<string, unknown>,
      _properties: unknown,
      resource: ResourceState
    ) => {
      const row = rows[Number(resource.physicalId.slice(1))];
      if (row?.behavior !== 'busyCompare') return { baseline, aws };
      if (!said) warnOncePerRun(getLogger(), 'another lookup is denied');
      said = true;
      const found = await sharedLookup(
        lookups,
        resource.physicalId,
        async () => {
          if (running() === 0) return 'found';
          noteAcceptedCall({ clientName: 'X', commandName: 'GetX', error: throttle() });
          throw throttle();
        },
        () => 'unknown'
      );
      return found === 'found' ? { baseline, aws } : { baseline, aws: { ...aws, Size: 9 } };
    },
  };
  const report = await runDriftForStack(
    'S',
    'us-east-1',
    { getState: async () => ({ state, etag: '"e"' }), loadJournal: async () => null } as never,
    {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      shouldSkipResource: () => false,
    } as never,
    provider as never,
    (async () => undefined) as never,
    'repair',
    () => 'missing',
    {} as never,
    (async () => ({ siblings: {}, unreadableWriterStacks: [] })) as never
  );
  return {
    outcomes: report.outcomes,
    warnings: warn.mock.calls.map(([line]) => line),
    started,
    most: most(),
    slow: slow(),
    left: running(),
  };
}

const random = (seed: number): (() => number) => {
  let s = seed;
  return () => {
    s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
};

const rowsOf = (n: number, behavior: Behavior, type = 'AWS::Test::Thing'): Row[] =>
  Array.from({ length: n }, () => ({ type, behavior, ms: 2 }));

beforeEach(() => {
  warn.mockClear();
});

describe('drift reads ahead (#10020)', () => {
  it('reports what reading one at a time reports, on random stacks', async () => {
    for (let seed = 1; seed <= 40; seed++) {
      const next = random(seed * 7919);
      const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
      const mostlyClean = next() < 0.5;
      const rows = Array.from(
        { length: 1 + Math.floor(next() * 30) },
        (): Row => ({
          type: pick(['AWS::IAM::ManagedPolicy', 'AWS::A::X', 'AWS::A::Y', 'AWS::B::X']),
          behavior: mostlyClean && next() < 0.7 ? 'clean' : pick(BEHAVIORS),
          ms: Math.floor(next() * 4),
        })
      );
      const ahead = await drift(rows, false);
      const oneByOne = await drift(rows, true);
      expect(inspect(ahead.outcomes, { depth: null }), `seed ${seed}`).toBe(
        inspect(oneByOne.outcomes, { depth: null })
      );
      expect(ahead.warnings, `seed ${seed}`).toEqual(oneByOne.warnings);
    }
  }, 30_000);

  it('reads several at once, never more than the limit, each once', async () => {
    const run = await drift(rowsOf(60, 'clean'), false);
    expect(run.most).toBe(DRIFT_READS_AT_ONCE);
    expect(run.started).toHaveLength(60);
    expect(new Set(run.started).size).toBe(60);
  });

  it.each(['busyThrows', 'busySwallows', 'busyPartlyThenThrottled', 'busyCompare'] as const)(
    'compares every resource of a service that throttles parallel reads (%s)',
    async (behavior) => {
      const run = await drift(rowsOf(40, behavior), false);
      expect(run.outcomes.map((o) => o.kind)).toEqual(Array(40).fill('clean'));
      expect(run.started.length).toBeLessThan(40 + 3 * DRIFT_READS_AT_ONCE);
    }
  );

  it('starts nothing ahead while the first reads of a stack all fail', async () => {
    const run = await drift(rowsOf(40, 'denied'), false);
    expect(run.started).toHaveLength(5);
  });

  it('sends a throttled read no more often than reading one at a time does', async () => {
    const rows = rowsOf(12, 'throttled');
    const ahead = await drift(rows, false);
    const oneByOne = await drift(rows, true);
    expect(ahead.started).toEqual(oneByOne.started);
    expect(ahead.warnings).toEqual(oneByOne.warnings);
  });

  it('prints a provider warning once, at the turn of its resource', async () => {
    const run = await drift(rowsOf(12, 'warns'), false);
    expect(run.warnings).toEqual(
      Array.from({ length: 12 }, (_, i) => `provider line of R${String(i).padStart(3, '0')}`)
    );
  });

  it('counts the early reads the walk skips against the limit until they end', async () => {
    const rows = [
      ...rowsOf(5, 'clean'),
      ...rowsOf(5, 'denied'),
      ...rowsOf(10, 'clean').map((row) => ({ ...row, ms: 60 })),
      ...rowsOf(30, 'clean', 'AWS::Other::Thing'),
    ];
    const run = await drift(rows, false);
    expect(run.most).toBeLessThanOrEqual(DRIFT_READS_AT_ONCE);
    expect(run.left).toBe(0);
  });

  it('leaves no read running behind a stack whose reads all stopped', async () => {
    const rows = [
      ...rowsOf(5, 'clean'),
      ...rowsOf(5, 'denied'),
      ...rowsOf(10, 'clean').map((row) => ({ ...row, ms: 60 })),
    ];
    expect((await drift(rows, false)).left).toBe(0);
  });

  it('reads a service less at once as soon as its calls need a second attempt', async () => {
    const run = await drift(rowsOf(100, 'busySlow'), false);
    expect(run.started).toHaveLength(100);
    expect(run.slow).toBeLessThan(3 * DRIFT_READS_AT_ONCE);
  });
});
