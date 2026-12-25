/**
 * go-to-k/cdkd#4705 review CB-14b: what this stack kept before `retained.json`
 * existed -- its earlier records (a Retain policy and a physical id) and its
 * event history (a `RESOURCE_RETAINED` row whose physical id an earlier
 * `RESOURCE_SUCCEEDED` of the same logical id and type recorded). An old-style
 * event history is seeded verbatim in the shape cdkd has written since #820.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  keptInEarlierRecords,
  keptInEventHistory,
  loadEverRecordedPhysicalIds,
  loadKeptInHistory,
  loadRollbackRetainedCopies,
  RETAINED_SURVIVOR_REASON_PREFIX,
  rollbackRetainedInEventHistory,
} from '../../../src/deployment/kept-in-history.js';
import type { DeploymentEvent } from '../../../src/types/deployment-events.js';
import { retainedSurvivorMessages } from '../../../src/deployment/rollback-executor/messages.js';
import { DeploymentEventsReader } from '../../../src/state/deployment-events-store.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const URL = 'https://sqs.us-east-1.amazonaws.com/1/App-Queue';
const LG = '/cdkd/App-Logs';
/** The retained row's timestamp: when the destroy kept the queue. */
const KEPT_AT = Date.parse('2026-09-01T00:00:00.000Z');

describe('earlier records', () => {
  it('names a Retain (or RetainExceptOnCreate) resource with a physical id, nothing else', () => {
    expect(
      keptInEarlierRecords([
        { writtenAt: 1000, resources: {
          Queue: { resourceType: 'AWS::SQS::Queue', physicalId: URL, deletionPolicy: 'Retain' },
          Logs: { resourceType: 'AWS::Logs::LogGroup', physicalId: LG, deletionPolicy: 'RetainExceptOnCreate' },
          Gone: { resourceType: 'AWS::SQS::Queue', physicalId: 'x', deletionPolicy: 'Delete' },
          NoPolicy: { resourceType: 'AWS::SQS::Queue', physicalId: 'y' },
          NoId: { resourceType: 'AWS::SQS::Queue', deletionPolicy: 'Retain' },
          Junk: 'not a record',
        } },
      ])
    ).toEqual([
      { logicalId: 'Queue', resourceType: 'AWS::SQS::Queue', physicalId: URL, keptAt: 1000 },
      { logicalId: 'Logs', resourceType: 'AWS::Logs::LogGroup', physicalId: LG, keptAt: 1000 },
    ]);
  });
});

/** An old-style run, as `DeploymentEventsStore` wrote it. */
const ev = (e: Partial<DeploymentEvent>): DeploymentEvent =>
  ({ timestamp: '2026-09-01T00:00:00.000Z', stackName: 'App', ...e }) as DeploymentEvent;
const deployRun = [
  ev({ eventType: 'RUN_STARTED', command: 'deploy', region: 'us-east-1', cdkdVersion: '0.290.0' }),
  ev({ eventType: 'RESOURCE_SUCCEEDED', operation: 'CREATE', logicalId: 'Queue', resourceType: 'AWS::SQS::Queue', physicalId: URL }),
  ev({ eventType: 'RESOURCE_SUCCEEDED', operation: 'CREATE', logicalId: 'Logs', resourceType: 'AWS::Logs::LogGroup', physicalId: LG }),
  ev({ eventType: 'RUN_FINISHED', result: 'SUCCEEDED' }),
];
const destroyRun = [
  ev({ eventType: 'RUN_STARTED', command: 'destroy', region: 'us-east-1', cdkdVersion: '0.290.0' }),
  ev({ eventType: 'RESOURCE_RETAINED', operation: 'DELETE', logicalId: 'Queue', resourceType: 'AWS::SQS::Queue' }),
  ev({ eventType: 'RESOURCE_SUCCEEDED', operation: 'DELETE', logicalId: 'Logs', resourceType: 'AWS::Logs::LogGroup' }),
  ev({ eventType: 'RUN_FINISHED', result: 'SUCCEEDED' }),
];

describe('event history', () => {
  it('a retained row licenses the physical id an earlier create of that logical id and type recorded', () => {
    expect(keptInEventHistory([deployRun, destroyRun], 'App')).toEqual([
      { logicalId: 'Queue', resourceType: 'AWS::SQS::Queue', physicalId: URL, keptAt: KEPT_AT },
    ]);
  });

  it('a retained row alone (its create pruned from the history) proves nothing', () => {
    expect(keptInEventHistory([destroyRun], 'App')).toEqual([]);
  });

  it("D-13: a nested child's rows, in its top-level stack's runs under its own name, license the child", async () => {
    const child = [...deployRun, ...destroyRun].map((e) => ({ ...e, stackName: 'App~Child' }));
    const listRuns = vi.fn(async () => [{ runId: 'r2' }, { runId: 'r1' }]);
    const readRunEvents = vi.fn(async (_s: string, _r: string, runId: string) =>
      runId === 'r1' ? child.slice(0, deployRun.length) : child.slice(deployRun.length)
    );
    const kept = await loadKeptInHistory(
      { earlierStateResources: async () => [], listRuns, readRunEvents },
      'App~Child',
      'us-east-1'
    );
    expect(listRuns).toHaveBeenCalledWith('App', 'us-east-1');
    expect(kept).toEqual([{ logicalId: 'Queue', resourceType: 'AWS::SQS::Queue', physicalId: URL, keptAt: KEPT_AT }]);
  });

  it("another stack's rows (a nested child in the parent's stream) and another type prove nothing", () => {
    const child = deployRun.map((e) => ({ ...e, stackName: 'App~Child' }));
    expect(keptInEventHistory([child, destroyRun], 'App')).toEqual([]);
    const otherType = destroyRun.map((e) =>
      e.eventType === 'RESOURCE_RETAINED' ? { ...e, resourceType: 'AWS::SNS::Topic' } : e
    );
    expect(keptInEventHistory([deployRun, otherType], 'App')).toEqual([]);
  });
});

describe('loadKeptInHistory', () => {
  it('reads at most the 20 newest runs, oldest first, and both sources best-effort', async () => {
    const runs = Array.from({ length: 25 }, (_, i) => ({ runId: `r${String(24 - i).padStart(2, '0')}` }));
    const readRunEvents = vi.fn(async (_s: string, _r: string, runId: string) =>
      runId === 'r23' ? deployRun : runId === 'r24' ? destroyRun : []
    );
    const kept = await loadKeptInHistory(
      {
        earlierStateResources: vi.fn(async () => {
          throw new Error('versions not granted');
        }),
        listRuns: vi.fn(async () => runs),
        readRunEvents,
      },
      'App',
      'us-east-1'
    );
    expect(kept).toEqual([{ logicalId: 'Queue', resourceType: 'AWS::SQS::Queue', physicalId: URL, keptAt: KEPT_AT }]);
    expect(readRunEvents).toHaveBeenCalledTimes(20);
  });

  it('an earlier record licenses even when the history kept nothing', async () => {
    const kept = await loadKeptInHistory(
      {
        earlierStateResources: async () => [
          { resources: { Logs: { resourceType: 'AWS::Logs::LogGroup', physicalId: LG, deletionPolicy: 'Retain' } } },
        ],
        listRuns: async () => {
          throw new Error('no history');
        },
        readRunEvents: async () => null,
      },
      'App',
      'us-east-1'
    );
    expect(kept).toEqual([{ logicalId: 'Logs', resourceType: 'AWS::Logs::LogGroup', physicalId: LG }]);
  });
});

describe('rollbackRetainedInEventHistory (go-to-k/cdkd#5143)', () => {
  const survivorReason = retainedSurvivorMessages('Logs', 'AWS::Logs::LogGroup', '/aws/lambda/new', '').reason;
  const ev = (over: Record<string, unknown>): DeploymentEvent =>
    ({
      eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
      stackName: 'S',
      operation: 'UPDATE',
      logicalId: 'Logs',
      resourceType: 'AWS::Logs::LogGroup',
      physicalId: '/aws/lambda/new',
      reason: survivorReason,
      timestamp: '2026-10-21T00:00:00.000Z',
      ...over,
    }) as unknown as DeploymentEvent;

  it('reads the survivor the rollback message writes, whatever follows its reason', () => {
    expect(survivorReason.startsWith(RETAINED_SURVIVOR_REASON_PREFIX)).toBe(true);
    expect(
      rollbackRetainedInEventHistory([[ev({}), ev({ reason: `${survivorReason}; and more` })]], 'S')
    ).toEqual([
      { logicalId: 'Logs', resourceType: 'AWS::Logs::LogGroup', physicalId: '/aws/lambda/new' },
      { logicalId: 'Logs', resourceType: 'AWS::Logs::LogGroup', physicalId: '/aws/lambda/new' },
    ]);
  });

  it.each([
    ['another stack', { stackName: 'T' }],
    ['another event type', { eventType: 'RESOURCE_SUCCEEDED' }],
    ['no survivor id', { physicalId: undefined }],
    ['another reason', { reason: 'The re-create returned the live new resource' }],
  ])('ignores %s', (_n, over) => {
    expect(rollbackRetainedInEventHistory([[ev(over)]], 'S')).toEqual([]);
  });

  it("reads a nested child's survivors from its top-level stack's runs", async () => {
    const listRuns = vi.fn().mockResolvedValue([{ runId: 'r1' }]);
    const readRunEvents = vi
      .fn()
      .mockResolvedValue([ev({ stackName: 'P~C' }), ev({ stackName: 'P' })]);

    const copies = await loadRollbackRetainedCopies({ listRuns, readRunEvents }, 'P~C', 'us-east-1');

    expect(listRuns).toHaveBeenCalledWith('P', 'us-east-1');
    expect(readRunEvents).toHaveBeenCalledWith('P', 'us-east-1', 'r1');
    expect(copies).toHaveLength(1);
  });

  it('answers none when the history cannot be listed', async () => {
    const listRuns = vi.fn().mockRejectedValue(new Error('AccessDenied'));
    expect(await loadRollbackRetainedCopies({ listRuns, readRunEvents: vi.fn() }, 'S', 'us-east-1')).toEqual([]);
  });
});

describe('loadEverRecordedPhysicalIds over a killed run (go-to-k/cdkd#9293)', () => {
  it("skips the unfinished run's creates and still reads the 20 newest finished runs", async () => {
    const dir = 'cdkd/App/us-east-1/deployments/';
    const id = (i: number) => `20260901T000000${String(i).padStart(3, '0')}Z-aa`;
    const objects = new Map<string, string>();
    const line = (e: Partial<DeploymentEvent>) => JSON.stringify(ev(e));
    const finished = Array.from({ length: 20 }, (_, i) => id(i));
    for (const runId of finished) {
      objects.set(
        `${dir}${runId}.jsonl`,
        [
          line({ eventType: 'RUN_STARTED', command: 'deploy' }),
          line({ eventType: 'RESOURCE_SUCCEEDED', operation: 'CREATE', logicalId: 'Q', resourceType: 'AWS::SQS::Queue', physicalId: `kept-${runId}` }),
          line({ eventType: 'RUN_FINISHED', result: 'SUCCEEDED' }),
        ].join('\n') + '\n'
      );
    }
    objects.set(
      `${dir}index.json`,
      JSON.stringify({
        indexVersion: 1,
        stackName: 'App',
        region: 'us-east-1',
        runs: [...finished].reverse().map((runId) => ({
          runId, command: 'deploy', cdkdVersion: '1', startedAt: '', finishedAt: '', result: 'SUCCEEDED', eventCount: 3,
        })),
        lastModified: 1,
      })
    );
    objects.set(
      `${dir}${id(20)}.jsonl`,
      [
        line({ eventType: 'RUN_STARTED', command: 'deploy' }),
        line({ eventType: 'RESOURCE_SUCCEEDED', operation: 'CREATE', logicalId: 'Q2', resourceType: 'AWS::SQS::Queue', physicalId: 'killed-create' }),
      ].join('\n') + '\n'
    );
    const backend = {
      prefix: 'cdkd',
      getRawObject: async (key: string) => objects.get(key) ?? null,
      listRawKeys: async (p: string) => [...objects.keys()].filter((k) => k.startsWith(p)),
    } as unknown as S3StateBackend;
    const reader = new DeploymentEventsReader(backend);
    const ids = await loadEverRecordedPhysicalIds(
      {
        earlierStateResources: async () => [],
        listRuns: (s, r) => reader.listRuns(s, r),
        readRunEvents: (s, r, runId) => reader.readRunEvents(s, r, runId),
      },
      'App',
      'us-east-1'
    );
    expect(ids.has('killed-create')).toBe(false);
    expect(ids.has(`kept-${id(0)}`)).toBe(true);
    expect(ids.size).toBe(20);
  });

  it('rejects when an unindexed run file cannot be read, rather than skipping it as unfinished', async () => {
    const dir = 'cdkd/App/us-east-1/deployments/';
    const backend = {
      prefix: 'cdkd',
      getRawObject: async (key: string) => {
        if (key === `${dir}r1.jsonl`) throw new Error('SlowDown: please reduce your request rate');
        return null;
      },
      listRawKeys: async () => [`${dir}r1.jsonl`],
    } as unknown as S3StateBackend;
    const reader = new DeploymentEventsReader(backend);
    const runs = await reader.listRuns('App', 'us-east-1');
    expect(runs.map((r) => r.result)).toEqual(['UNKNOWN']);
    await expect(
      loadEverRecordedPhysicalIds(
        {
          earlierStateResources: async () => [],
          listRuns: (s, r) => reader.listRuns(s, r),
          readRunEvents: (s, r, runId) => reader.readRunEvents(s, r, runId),
        },
        'App',
        'us-east-1'
      )
    ).rejects.toThrow('SlowDown');
  });
});
