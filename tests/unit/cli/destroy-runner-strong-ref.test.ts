import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { scanActiveConsumers as scanReportingUnreadable } from '../../../src/cli/commands/destroy-runner.js';
import { refuseDestroyOfImportedProducer } from '../../../src/state/active-import-consumers.js';
import { StackHasActiveImportsError } from '../../../src/utils/error-handler.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { StackState, StateImportEntry } from '../../../src/types/state.js';

let unreadable: Array<[string, string]> = [];
const scanActiveConsumers = (
  producer: string,
  region: string,
  ctx: Parameters<typeof scanReportingUnreadable>[2]
) =>
  scanReportingUnreadable(producer, region, ctx, (stackName, at) =>
    unreadable.push([stackName, at])
  );
beforeEach(() => {
  unreadable = [];
});

/**
 * Helper: produce a fake state-backend with `listStacks` / `getState`
 * answering canned StackState payloads keyed by `(stackName, region)`.
 */
function mockBackend(
  records: Array<{ stackName: string; region: string; imports?: StateImportEntry[] }>
): S3StateBackend {
  return {
    listStacks: vi.fn(async () =>
      records.map((r) => ({ stackName: r.stackName, region: r.region }))
    ),
    getState: vi.fn(async (stackName: string, region: string) => {
      const found = records.find((r) => r.stackName === stackName && r.region === region);
      if (!found) return null;
      const state: StackState = {
        version: 4,
        stackName: found.stackName,
        region: found.region,
        resources: { Held: { physicalId: 'held', resourceType: 'AWS::SQS::Queue', properties: {} } },
        outputs: {},
        ...(found.imports && { imports: found.imports }),
        lastModified: 1,
      };
      return { state, etag: 'e' };
    }),
  } as unknown as S3StateBackend;
}

describe('scanActiveConsumers (strong-reference check)', () => {
  it('returns empty when no consumer references the producer', async () => {
    const backend = mockBackend([
      { stackName: 'Producer', region: 'us-east-1' },
      { stackName: 'Unrelated', region: 'us-east-1' },
    ]);
    const consumers = await scanActiveConsumers('Producer', 'us-east-1', {
      stateBackend: backend,
      baseRegion: 'us-east-1',
    });
    expect(consumers).toEqual([]);
    // Every record read of the scan is read-only (older-reader tolerance, #6440).
    expect(backend.getState).toHaveBeenCalledWith('Unrelated', 'us-east-1', { readOnly: true });
  });

  it('detects a single consumer importing one export', async () => {
    const backend = mockBackend([
      { stackName: 'Producer', region: 'us-east-1' },
      {
        stackName: 'Consumer',
        region: 'us-east-1',
        imports: [
          { sourceStack: 'Producer', sourceRegion: 'us-east-1', exportName: 'BucketArn' },
        ],
      },
    ]);
    const consumers = await scanActiveConsumers('Producer', 'us-east-1', {
      stateBackend: backend,
      baseRegion: 'us-east-1',
    });
    expect(consumers).toEqual([
      { consumerStack: 'Consumer', consumerRegion: 'us-east-1', exportName: 'BucketArn' },
    ]);
  });

  it('detects multiple consumers importing the same export', async () => {
    const importRef: StateImportEntry = {
      sourceStack: 'Producer',
      sourceRegion: 'us-east-1',
      exportName: 'BucketArn',
    };
    const backend = mockBackend([
      { stackName: 'Producer', region: 'us-east-1' },
      { stackName: 'C1', region: 'us-east-1', imports: [importRef] },
      { stackName: 'C2', region: 'us-east-1', imports: [importRef] },
    ]);
    const consumers = await scanActiveConsumers('Producer', 'us-east-1', {
      stateBackend: backend,
      baseRegion: 'us-east-1',
    });
    expect(consumers.map((c) => c.consumerStack).sort()).toEqual(['C1', 'C2']);
  });

  it('detects multiple imports from one consumer', async () => {
    const backend = mockBackend([
      { stackName: 'Producer', region: 'us-east-1' },
      {
        stackName: 'C1',
        region: 'us-east-1',
        imports: [
          { sourceStack: 'Producer', sourceRegion: 'us-east-1', exportName: 'BucketArn' },
          { sourceStack: 'Producer', sourceRegion: 'us-east-1', exportName: 'TopicArn' },
        ],
      },
    ]);
    const consumers = await scanActiveConsumers('Producer', 'us-east-1', {
      stateBackend: backend,
      baseRegion: 'us-east-1',
    });
    expect(consumers).toEqual([
      { consumerStack: 'C1', consumerRegion: 'us-east-1', exportName: 'BucketArn' },
      { consumerStack: 'C1', consumerRegion: 'us-east-1', exportName: 'TopicArn' },
    ]);
  });

  it('matches an import whose region is recorded in another CASE (go-to-k/cdkd#3746)', async () => {
    // The deploy side compares regions canonicalized and keeps the first-seen
    // spelling, so a hand-edited or legacy `US-EAST-1` entry is the same
    // strong reference. A strict comparison here let the destroy through.
    const backend = mockBackend([
      { stackName: 'Producer', region: 'us-east-1' },
      {
        stackName: 'Consumer',
        region: 'us-east-1',
        imports: [
          { sourceStack: 'Producer', sourceRegion: 'US-EAST-1', exportName: 'BucketArn' },
        ],
      },
    ]);
    const consumers = await scanActiveConsumers('Producer', 'us-east-1', {
      stateBackend: backend,
      baseRegion: 'us-east-1',
    });
    expect(consumers).toEqual([
      { consumerStack: 'Consumer', consumerRegion: 'us-east-1', exportName: 'BucketArn' },
    ]);
  });

  it('ignores imports from a different region (no cross-region collision)', async () => {
    const backend = mockBackend([
      { stackName: 'Producer', region: 'us-east-1' },
      {
        stackName: 'WrongRegionConsumer',
        region: 'us-east-1',
        imports: [
          {
            sourceStack: 'Producer',
            sourceRegion: 'us-west-2', // different region
            exportName: 'BucketArn',
          },
        ],
      },
    ]);
    const consumers = await scanActiveConsumers('Producer', 'us-east-1', {
      stateBackend: backend,
      baseRegion: 'us-east-1',
    });
    expect(consumers).toEqual([]);
  });

  it('skips the producer’s own state (self-reference protection)', async () => {
    const backend = mockBackend([
      {
        stackName: 'Producer',
        region: 'us-east-1',
        imports: [
          // pathological: a stack importing its own export. Self-skip
          // must apply regardless of the recorded reference.
          { sourceStack: 'Producer', sourceRegion: 'us-east-1', exportName: 'X' },
        ],
      },
    ]);
    const consumers = await scanActiveConsumers('Producer', 'us-east-1', {
      stateBackend: backend,
      baseRegion: 'us-east-1',
    });
    expect(consumers).toEqual([]);
  });

  it('does NOT self-skip same-named stack in a different region', async () => {
    // Reviewer code-minor #4: the v2 layout supports the same stackName
    // deployed to multiple regions. Destroying the us-east-1 instance
    // must still see the us-west-2 instance as a regular consumer if
    // it imports from us-east-1's producer.
    const backend = mockBackend([
      // Self: us-east-1 (destroying this one).
      { stackName: 'Shared', region: 'us-east-1' },
      // Same name, different region — must be treated as a consumer,
      // not self-skipped. Its imports[] references the us-east-1 self.
      {
        stackName: 'Shared',
        region: 'us-west-2',
        imports: [
          { sourceStack: 'Shared', sourceRegion: 'us-east-1', exportName: 'X' },
        ],
      },
    ]);
    const consumers = await scanActiveConsumers('Shared', 'us-east-1', {
      stateBackend: backend,
      baseRegion: 'us-east-1',
    });
    expect(consumers).toEqual([
      { consumerStack: 'Shared', consumerRegion: 'us-west-2', exportName: 'X' },
    ]);
  });

  it('reports an unreadable state file and still scans the rest', async () => {
    const backend: S3StateBackend = {
      listStacks: vi.fn(async () => [
        { stackName: 'Producer', region: 'us-east-1' },
        { stackName: 'Good', region: 'us-east-1' },
        { stackName: 'Bad', region: 'us-east-1' },
      ]),
      getState: vi.fn(async (stackName: string, _region: string) => {
        if (stackName === 'Bad') throw new Error('S3 read failed');
        if (stackName === 'Good') {
          return {
            state: {
              version: 4,
              stackName: 'Good',
              region: 'us-east-1',
              resources: { Held: { physicalId: 'held', resourceType: 'AWS::SQS::Queue', properties: {} } },
              outputs: {},
              imports: [
                {
                  sourceStack: 'Producer',
                  sourceRegion: 'us-east-1',
                  exportName: 'BucketArn',
                },
              ],
              lastModified: 1,
            } as StackState,
            etag: 'e',
          };
        }
        return null;
      }),
    } as unknown as S3StateBackend;

    const consumers = await scanActiveConsumers('Producer', 'us-east-1', {
      stateBackend: backend,
      baseRegion: 'us-east-1',
    });

    expect(consumers).toEqual([
      { consumerStack: 'Good', consumerRegion: 'us-east-1', exportName: 'BucketArn' },
    ]);
    expect(unreadable).toEqual([['Bad', 'us-east-1']]);

    const refusal = await refuseDestroyOfImportedProducer('Producer', 'us-east-1', {
      stateBackend: backend,
      baseRegion: 'us-east-1',
    }).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(StackHasActiveImportsError);
    expect((refusal as StackHasActiveImportsError).consumers).toEqual(consumers);
    expect((refusal as StackHasActiveImportsError).unreadable).toEqual([
      { stackName: 'Bad', region: 'us-east-1' },
    ]);
  });

  it('treats legacy (region=undefined) state as the caller’s baseRegion', async () => {
    // version 1 state never recorded region. We pass baseRegion as the
    // fallback so destroy-time checks remain consistent with deploy-side
    // resolver semantics.
    const backend: S3StateBackend = {
      listStacks: vi.fn(async () => [
        { stackName: 'Producer', region: 'us-east-1' },
        { stackName: 'LegacyC', region: undefined as unknown as string },
      ]),
      getState: vi.fn(async (stackName: string, _region: string) => {
        if (stackName === 'LegacyC') {
          return {
            state: {
              version: 1,
              stackName: 'LegacyC',
              resources: { Held: { physicalId: 'held', resourceType: 'AWS::SQS::Queue', properties: {} } },
              outputs: {},
              imports: [
                {
                  sourceStack: 'Producer',
                  sourceRegion: 'us-east-1',
                  exportName: 'BucketArn',
                },
              ],
              lastModified: 1,
            } as StackState,
            etag: 'e',
          };
        }
        return null;
      }),
    } as unknown as S3StateBackend;

    const consumers = await scanActiveConsumers('Producer', 'us-east-1', {
      stateBackend: backend,
      baseRegion: 'us-east-1',
    });
    expect(consumers).toEqual([
      { consumerStack: 'LegacyC', consumerRegion: 'us-east-1', exportName: 'BucketArn' },
    ]);
  });
});
