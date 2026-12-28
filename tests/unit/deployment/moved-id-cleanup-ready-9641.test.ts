/** #9641: which queued moved-off ids `runReadyMovedIdCleanups` sends ahead of the replay's end. */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  newMovedIdCleanupQueue,
  runReadyMovedIdCleanups,
  type UnreplayedRecord,
} from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import type { ResourceState, SupersededResourceRecord } from '../../../src/types/state.js';

const CR = 'Custom::Reader';
const rec = (physicalId: string, props: Record<string, unknown> = {}, deps: string[] = []): ResourceState => ({
  physicalId,
  resourceType: CR,
  properties: { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:h', ...props },
  attributes: {},
  dependencies: deps,
  provisionedBy: 'sdk',
});

interface Setup {
  state?: Record<string, ResourceState>;
  listed?: SupersededResourceRecord[];
  unreplayed?: UnreplayedRecord[];
  others?: Array<{ logicalId: string; sent: ResourceState }>;
  interrupted?: boolean;
}

async function run(setup: Setup): Promise<string[]> {
  return (await runFull(setup)).deleted;
}

async function runFull(setup: Setup): Promise<{ deleted: string[]; pending: string[] }> {
  const deleted: string[] = [];
  const provider = {
    delete: vi.fn(async (logicalId: string, physicalId: string) => {
      deleted.push(`${logicalId}:${physicalId}`);
    }),
  };
  const queue = newMovedIdCleanupQueue({ listedCopies: () => setup.listed ?? [] });
  const entry = (logicalId: string, sent: ResourceState) => ({
    logicalId,
    sent,
    provider: provider as never,
    provisionedBy: 'sdk' as const,
    superseded: undefined,
    secrets: new Map(),
    mask: (t: string) => t,
  });
  queue.pending.push(entry('R', rec('r-fwd')));
  for (const other of setup.others ?? []) queue.pending.push(entry(other.logicalId, other.sent));
  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
  await runReadyMovedIdCleanups(queue, {
    stateResources: setup.state ?? { R: rec('r-new') },
    stackName: 'S',
    ctx: { region: 'us-east-1', logger } as never,
    result: { warnings: 0, failures: 0 } as never,
    afterOp: undefined,
    isInterrupted: () => setup.interrupted === true,
    unreplayed: setup.unreplayed ?? [],
  });
  return { deleted, pending: queue.pending.map((p) => p.logicalId) };
}

describe('the moved-id cleanup ahead of the replay end (#9641)', () => {
  it('sends an id nothing holds or reads', async () => {
    expect(await run({})).toEqual(['R:r-fwd']);
  });

  it.each<[string, Setup]>([
    ['a Ctrl-C', { interrupted: true }],
    ['a record holding the id', { state: { R: rec('r-new'), Y: rec('r-fwd') } }],
    ['a record reading the id', { state: { R: rec('r-new'), Q: rec('q', { T: 'r-fwd' }, ['R']) } }],
    [
      'a listed copy reading the id',
      { listed: [{ logicalId: 'Q', supersededAt: 0, state: rec('q-old', { T: 'r-fwd' }, ['R']) }] },
    ],
    ['an unreplayed record holding the id', { unreplayed: [{ logicalId: 'Y', record: rec('r-fwd') }] }],
    [
      'an unreplayed record reading the id',
      { unreplayed: [{ logicalId: 'Q', record: rec('q', { T: 'r-fwd' }, ['R']) }] },
    ],
    ['a queued copy under the same id', { others: [{ logicalId: 'S', sent: rec('r-fwd') }] }],
  ])('leaves it to the end under %s', async (_, setup) => {
    const { deleted, pending } = await runFull(setup);
    expect(deleted).not.toContain('R:r-fwd');
    expect(pending).toContain('R');
  });

  it('sends a queued copy reading the id first, then the id', async () => {
    expect(await run({ others: [{ logicalId: 'S', sent: rec('s-fwd', { T: 'r-fwd' }, ['R']) }] })).toEqual([
      'S:s-fwd',
      'R:r-fwd',
    ]);
  });

  it("an unreplayed record of the id's own logical id that only reads it does not hold it", async () => {
    expect(await run({ unreplayed: [{ logicalId: 'R', record: rec('r-new', { T: 'r-fwd' }, ['R']) }] })).toEqual([
      'R:r-fwd',
    ]);
  });
});
