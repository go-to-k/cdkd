/**
 * go-to-k/cdkd#7687: a record rewritten in memory before the diff (a heal, a
 * backfill, an adoption, a stamp) reaches `state.json` when the plan is
 * NO_CHANGE, whatever rewrote it.
 *
 * The no-change save used to be gated on a hand-written list of per-heal
 * flags, and the first heal not added to it was lost (go-to-k/cdkd#7303):
 * every later deploy diffed NO_CHANGE over the old value. The save now
 * compares the record with the one the deploy loaded, so this file does not
 * list the heals. It generates the rewrites instead: every leaf of a loaded
 * record, edited, deleted, and the shapes a heal takes (a record object
 * replaced, the `resources` map replaced, a key added), each injected at the
 * first and at the last point of the pre-diff phase, through the real
 * `DeployEngine` / `DiffCalculator`. A rewrite the save does not carry fails
 * here, and so does an extra save of a record nothing rewrote.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn(async () => ({ Account: '123456789012' })) },
  }),
}));
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: () => Promise.reject(new Error('DescribeType unavailable in this test')),
    })),
  };
});
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { StackState } from '../../../src/types/state.js';
import { stateBodyText } from '../../../src/state/state-body-text.js';

const TEMPLATE = {
  Resources: {
    Queue: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q-7687', DelaySeconds: 5 } },
    Topic: {
      Type: 'AWS::SNS::Topic',
      Properties: { TopicName: 't-7687', Tags: [{ Key: 'team', Value: 'a' }] },
    },
  },
};

/** A record the template above diffs NO_CHANGE against. */
function loadedRecord(): StackState {
  return {
    version: 18,
    stackName: 's',
    region: 'us-east-1',
    resources: {
      Queue: {
        physicalId: 'https://sqs.us-east-1.amazonaws.com/123456789012/q-7687',
        resourceType: 'AWS::SQS::Queue',
        properties: { QueueName: 'q-7687', DelaySeconds: 5 },
        attributes: { Arn: 'arn:aws:sqs:us-east-1:123456789012:q-7687', QueueName: 'q-7687' },
        observedProperties: { QueueName: 'q-7687', DelaySeconds: 5 },
        dependencies: [],
      },
      Topic: {
        physicalId: 'arn:aws:sns:us-east-1:123456789012:t-7687',
        resourceType: 'AWS::SNS::Topic',
        properties: { TopicName: 't-7687', Tags: [{ Key: 'team', Value: 'a' }] },
        attributes: { TopicArn: 'arn:aws:sns:us-east-1:123456789012:t-7687' },
        observedProperties: { TopicName: 't-7687', Tags: [{ Key: 'team', Value: 'a' }] },
        dependencies: [],
      },
    },
    outputs: {},
    exportNames: [],
    lastModified: 0,
  } as unknown as StackState;
}

type Rewrite = (state: StackState) => void;
type Point = 'first' | 'last';

interface Run {
  thrown: unknown;
  calls: string[];
  saved: StackState[];
  /** The in-memory record as the deploy left it. */
  state: StackState;
  getStateCalls: unknown[][];
}

/**
 * How the engine learns what it loaded: `body`, as the S3 backend hands it
 * (`retainBodyText`), in cdkd's own serialization or `compact` (a body cdkd did
 * not write); `serialized`, a backend that returns none (a test double, the
 * legacy key), so the record is serialized at load.
 */
type Load = 'body' | 'compact' | 'serialized';
const LOADS: readonly Load[] = ['body', 'compact', 'serialized'];

async function deploy(
  rewrite: Rewrite | undefined,
  point: Point,
  load: Load = 'body'
): Promise<Run> {
  const bodyText =
    load === 'body'
      ? stateBodyText(loadedRecord())
      : load === 'compact'
        ? JSON.stringify(loadedRecord())
        : undefined;
  const state = bodyText === undefined ? loadedRecord() : (JSON.parse(bodyText) as StackState);
  const calls: string[] = [];
  const provider = {
    create: vi.fn(async (id: string) => {
      calls.push('create:' + id);
      return { physicalId: 'new', attributes: {} };
    }),
    update: vi.fn(async (id: string) => {
      calls.push('update:' + id);
      return { physicalId: 'same', wasReplaced: false, attributes: {} };
    }),
    delete: vi.fn(async (id: string) => {
      calls.push('delete:' + id);
    }),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn(async () => undefined),
  };
  const saveState = vi.fn(async () => 'etag');
  const getState = vi.fn(async (..._args: unknown[]) => ({
    state,
    etag: 'e0',
    ...(bodyText !== undefined && { bodyText }),
  }));
  const diffCalculator = new DiffCalculator();
  const engine = new DeployEngine(
    {
      getState,
      saveState,
      loadRollbackJournal: vi.fn(async () => null),
      purgeRollbackJournalVersions: vi.fn(async () => undefined),
      rollbackJournalReadAbsent: vi.fn(() => false),
      warmConnections: vi.fn(async () => undefined),
      appendRollbackJournalSegment: vi.fn(),
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: vi.fn(),
    } as never,
    { acquireLockWithRetry: vi.fn(async () => true), releaseLock: vi.fn(), listRetiringExports: vi.fn().mockResolvedValue(undefined) } as never,
    {
      buildGraph: vi.fn(() => ({})),
      getExecutionLevels: vi.fn(() => [['Queue', 'Topic']]),
      getDirectDependencies: vi.fn(() => []),
    } as never,
    diffCalculator,
    {
      getProvider: vi.fn(() => provider),
      getProviderFor: vi.fn(() => ({ provider, provisionedBy: 'sdk' })),
      getRegisteredTypes: vi.fn(() => []),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { dryRun: false },
    'us-east-1'
  );
  if (rewrite !== undefined) {
    if (point === 'first') {
      // An early reader of the loaded record (`engine.rebaseline`, handed its
      // `resources`), before the pre-diff heals. The engine also calls it with
      // an empty map before the load, which is not the record.
      const rebaseline = engine.rebaseline.bind(engine);
      vi.spyOn(engine, 'rebaseline').mockImplementation((resources) => {
        if (resources === state.resources) rewrite(state);
        return rebaseline(resources);
      });
    } else {
      // After the diff, as the masked-fingerprint re-baseline does: the plan is
      // already NO_CHANGE, and only the no-change branch is left.
      const hasChanges = diffCalculator.hasChanges.bind(diffCalculator);
      vi.spyOn(diffCalculator, 'hasChanges').mockImplementation((changes) => {
        rewrite(state);
        return hasChanges(changes);
      });
    }
  }
  let thrown: unknown;
  await engine.deploy('s', structuredClone(TEMPLATE) as never).catch((e: unknown) => {
    thrown = e;
  });
  const saved = (saveState.mock.calls as unknown[][])
    .flat()
    .filter(
      (a): a is StackState => typeof a === 'object' && a !== null && 'resources' in (a as object)
    );
  return { thrown, calls, saved, state, getStateCalls: getState.mock.calls };
}

/** Every leaf path under `resources` of the loaded record. */
function leafPaths(value: unknown, path: (string | number)[] = []): (string | number)[][] {
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => leafPaths(item, [...path, i]));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([k, v]) => leafPaths(v, [...path, k]));
  }
  return [path];
}

function parentOf(state: StackState, path: (string | number)[]): Record<string | number, unknown> {
  let node: unknown = state.resources;
  for (const key of path.slice(0, -1)) node = (node as Record<string | number, unknown>)[key];
  return node as Record<string | number, unknown>;
}

function edited(value: unknown): unknown {
  if (typeof value === 'string') return `${value}-rewritten`;
  if (typeof value === 'number') return value + 1;
  if (typeof value === 'boolean') return !value;
  return 'rewritten';
}

const PATHS = leafPaths(loadedRecord().resources);

/**
 * The rewrites a pre-diff phase can make, generated over the loaded record.
 * `first` takes only those the diff does not read (a changed property there is
 * an UPDATE, not this path).
 */
function rewrites(point: Point): [string, Rewrite][] {
  const out: [string, Rewrite][] = [];
  for (const path of PATHS) {
    const name = path.join('.');
    const readByDiff = path[1] === 'properties' || path[1] === 'resourceType';
    if (point === 'first' && readByDiff) continue;
    out.push([
      `edit ${name}`,
      (s) => {
        const parent = parentOf(s, path);
        const key = path[path.length - 1]!;
        parent[key] = edited(parent[key]);
      },
    ]);
    // An array element cannot be deleted without leaving a hole JSON spells `null`.
    if (typeof path[path.length - 1] !== 'number') {
      out.push([
        `delete ${name}`,
        (s) => {
          const parent = parentOf(s, path);
          Reflect.deleteProperty(parent, path[path.length - 1]!);
        },
      ]);
    }
  }
  for (const id of Object.keys(loadedRecord().resources)) {
    // `stampReasonlessParameterRefusals`' shape: the record object replaced.
    out.push([
      `replace record ${id} with a stamped copy`,
      (s) => {
        s.resources[id] = { ...s.resources[id]!, observedBaselineRefusalReason: 'stamped-7687' } as never;
      },
    ]);
  }
  // `healSlashedSsmParameterNames`' shape: the whole map replaced.
  out.push([
    'replace the resources map',
    (s) => {
      s.resources = {
        ...s.resources,
        Queue: { ...s.resources['Queue']!, attributes: { Arn: 'arn:healed-7687' } },
      };
    },
  ]);
  // A top-level member of the record (an adoption's `orphans`, a mark).
  out.push([
    'add a top-level record member',
    (s) => {
      (s as unknown as Record<string, unknown>)['nestedSsmNamesChecked'] = true;
    },
  ]);
  return out;
}

describe('a pre-diff rewrite of the loaded record reaches the no-change save (#7687)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('control: an unchanged record diffs NO_CHANGE and is not saved', async () => {
    for (const load of LOADS) {
      const run = await deploy(undefined, 'last', load);
      expect(run.thrown).toBeUndefined();
      expect(run.calls).toEqual([]);
      expect(run.saved, `${load}: no rewrite, no S3 write`).toEqual([]);
    }
  });

  it('the engine asks the backend for the body it loaded', async () => {
    const run = await deploy(undefined, 'last');
    expect(run.getStateCalls[0]).toEqual(['s', 'us-east-1', { retainBodyText: true }]);
  });

  it('control: a rewrite that leaves the record equal is no rewrite', async () => {
    const run = await deploy((s) => {
      s.resources = structuredClone(s.resources);
      // A key set to `undefined` is what the save drops: no record change.
      (s.resources['Queue'] as unknown as Record<string, unknown>)['unset'] = undefined;
    }, 'last');
    expect(run.thrown).toBeUndefined();
    expect(run.saved).toEqual([]);
  });

  // A floor per shape, so a walk that found nothing is not a green run.
  it('generates the population', () => {
    expect(PATHS.length).toBeGreaterThanOrEqual(15);
    expect(rewrites('first').length).toBeGreaterThanOrEqual(10);
    expect(rewrites('last').length).toBeGreaterThan(rewrites('first').length);
  });

  for (const load of LOADS) {
  for (const point of ['first', 'last'] as const) {
    for (const [name, rewrite] of rewrites(point)) {
      it(`${load} load, ${point} point: ${name} is saved, and nothing is provisioned`, async () => {
        const run = await deploy(rewrite, point, load);
        expect(run.thrown).toBeUndefined();
        expect(run.calls).toEqual([]);
        expect(run.saved.length, 'the no-change path saved once').toBe(1);
        // The save carries the record as the deploy rewrote it.
        expect(JSON.parse(JSON.stringify(run.saved[0]!.resources))).toEqual(
          JSON.parse(JSON.stringify(run.state.resources))
        );
        if (name.startsWith('add a top-level')) {
          expect(run.saved[0]!.nestedSsmNamesChecked).toBe(true);
        }
      });
    }
  }
  }
});
