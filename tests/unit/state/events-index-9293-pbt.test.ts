import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import {
  DeploymentEventsReader,
  DeploymentEventsStore,
  deploymentEventsIndexKey,
} from '../../../src/state/deployment-events-store.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { DeploymentRunResult } from '../../../src/types/deployment-events.js';

const DIR = 'cdkd/S/us-east-1/deployments/';
const INDEX = deploymentEventsIndexKey('cdkd', 'S', 'us-east-1');
/** The writer flushes at once at this many buffered events; a killed run stops after that flush. */
const FLUSH_EVENT_THRESHOLD = 50;

type Run = { killed: boolean; result: DeploymentRunResult };
type IndexAfter = 'kept' | 'deleted' | 'corrupt' | 'no-runs-array';

function fakeBackend(objects: Map<string, string>): S3StateBackend {
  return {
    prefix: 'cdkd',
    putRawObject: vi.fn(async (key: string, body: string) => {
      objects.set(key, body);
    }),
    getRawObject: vi.fn(async (key: string) => objects.get(key) ?? null),
    listRawKeys: vi.fn(async (p: string) => [...objects.keys()].filter((k) => k.startsWith(p))),
    deleteRawObjects: vi.fn(async (keys: string[]) => {
      for (const k of keys) objects.delete(k);
    }),
    purgeNoncurrentVersions: vi.fn(async () => {}),
    purgeNoncurrentVersionsUnderPrefix: vi.fn(async () => {}),
  } as unknown as S3StateBackend;
}

async function play(runs: Run[], indexAfter: IndexAfter): Promise<Map<string, string>> {
  const objects = new Map<string, string>();
  const backend = fakeBackend(objects);
  for (const [i, run] of runs.entries()) {
    const store = new DeploymentEventsStore(backend, {
      stackName: 'S',
      region: 'us-east-1',
      command: 'deploy',
      runId: `20260101T000000${String(i).padStart(3, '0')}Z-aa`,
      cdkdVersion: '1',
    });
    store.record({ eventType: 'RUN_STARTED', stackName: 'S', command: 'deploy' });
    for (let n = 1; n < FLUSH_EVENT_THRESHOLD; n++) {
      store.record({ eventType: 'RESOURCE_STARTED', stackName: 'S', logicalId: `R${n}` });
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    await store.drain();
    if (run.killed) continue;
    store.record({ eventType: 'RUN_FINISHED', stackName: 'S', result: run.result });
    await store.finalize(run.result);
  }
  if (indexAfter === 'deleted') objects.delete(INDEX);
  if (indexAfter === 'corrupt' && objects.has(INDEX)) objects.set(INDEX, '{ torn');
  if (indexAfter === 'no-runs-array' && objects.has(INDEX)) objects.set(INDEX, '{}');
  return objects;
}

describe('DeploymentEventsReader.listRuns over interrupted and finished runs', () => {
  it('lists every stored run exactly once, newest first, an unfinished one as UNKNOWN', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            killed: fc.boolean(),
            result: fc.constantFrom<DeploymentRunResult>('SUCCEEDED', 'FAILED'),
          }),
          { minLength: 1, maxLength: 24 }
        ),
        fc.constantFrom<IndexAfter>('kept', 'deleted', 'corrupt', 'no-runs-array'),
        async (runs, indexAfter) => {
          const objects = await play(runs, indexAfter);
          const stored = [...objects.keys()]
            .filter((k) => k.startsWith(DIR) && k.endsWith('.jsonl'))
            .map((k) => k.slice(DIR.length, -'.jsonl'.length))
            .sort()
            .reverse();
          expect(stored.length).toBeGreaterThan(0);

          const listed = await new DeploymentEventsReader(fakeBackend(objects)).listRuns(
            'S',
            'us-east-1'
          );

          expect(listed.map((r) => r.runId)).toEqual(stored);
          for (const summary of listed) {
            const run = runs[Number(summary.runId.slice(15, 18))]!;
            expect(summary.result).toBe(run.killed ? 'UNKNOWN' : run.result);
          }
        }
      ),
      { numRuns: 60 }
    );
  });

  it('is exercised on histories holding both an index and a killed run', async () => {
    const objects = await play(
      [
        { killed: false, result: 'SUCCEEDED' },
        { killed: true, result: 'SUCCEEDED' },
        { killed: false, result: 'FAILED' },
      ],
      'kept'
    );
    expect(JSON.parse(objects.get(INDEX)!).runs).toHaveLength(2);
    const listed = await new DeploymentEventsReader(fakeBackend(objects)).listRuns(
      'S',
      'us-east-1'
    );
    expect(listed.map((r) => r.result)).toEqual(['FAILED', 'UNKNOWN', 'SUCCEEDED']);
  });
});
