/**
 * go-to-k/cdkd#9651 class: a provider that replaces inside its own `update()` deletes the record's
 * copy itself, so a rollback revert's replace hooks (`replayInUpdateRepoint`) ask the delete gate
 * first. The population is every create-first provider (`_in-update-replace-rows.ts`) and every
 * delete-first one (`_in-update-delete-first-rows.ts`), each source-derived; a copy this run left
 * live that reads the record's copy keeps it, and nothing holds it otherwise.
 *
 * NoDeleteUnderReader, RegistryRead (CdkdMovedIdCleanup.tla, `InUpdateRead`) -> every row.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript-v6';
import type { ResourceProvider, UpdateContext } from '../../../src/types/resource.js';
import type { ResourceState, SupersededResourceRecord } from '../../../src/types/state.js';
import { replayInUpdateRepoint } from '../../../src/deployment/rollback-executor/in-update-repoint.js';
import {
  newMovedIdCleanupQueue,
  type MovedIdCleanupQueue,
} from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import type { RollbackExecutorContext } from '../../../src/deployment/rollback-executor.js';
import { createFirst, deleteFirst, ROWS } from './_in-update-replace-rows.js';
import { DELETE_FIRST_ROWS } from './_in-update-delete-first-rows.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const ctx = {
  region: 'us-east-1',
  deleteMarks: undefined,
  providerRegistry: {} as RollbackExecutorContext['providerRegistry'],
} as Pick<RollbackExecutorContext, 'deleteMarks' | 'providerRegistry' | 'region'>;

/** The rollback's hooks for a revert of `Res` off `physicalId`, with `reader` in the registry. */
function hooksFor(
  type: string,
  physicalId: string,
  previous: Record<string, unknown>,
  desired: Record<string, unknown>,
  reader: 'none' | 'left-live' | 'queued' | 'unrelated' | 'policy' | 'listed'
): { context: UpdateContext; queue: MovedIdCleanupQueue } {
  const listed: SupersededResourceRecord[] = [];
  const queue = newMovedIdCleanupQueue({ listedCopies: () => listed });
  const reads: ResourceState = {
    physicalId: 'l-1',
    resourceType: 'Custom::Thing',
    properties: { Up: physicalId },
    attributes: {},
    dependencies: reader === 'unrelated' ? [] : ['Res'],
  };
  if (reader === 'left-live' || reader === 'unrelated') {
    queue.leftLiveReaders.push({ logicalId: 'L', record: reads });
  }
  // A copy listed for the next deploy (its delete failed) is live: it holds as well.
  if (reader === 'listed') listed.push({ logicalId: 'L', supersededAt: 0, state: reads });
  // CloudFormation deletes the copy under a reader a Retain policy left.
  if (reader === 'policy') queue.leftLiveReaders.push({ logicalId: 'L', record: reads, byPolicy: true });
  if (reader === 'queued') {
    queue.pending.push({ logicalId: 'K', sent: reads, superseded: undefined } as never);
  }
  const current: ResourceState = {
    physicalId,
    resourceType: type,
    properties: previous,
    attributes: {},
    dependencies: [],
  };
  const { hooks } = replayInUpdateRepoint({
    logicalId: 'Res',
    stateResources: { Res: current },
    current,
    restored: () => ({ ...current, properties: desired }),
    ctx,
    hooks: queue,
    afterOp: undefined,
    secrets: new Map() as never,
    stackName: 'S',
    inlinePolicyClaimed: undefined,
  });
  return { context: hooks, queue };
}

const providersRoot = join(import.meta.dirname, '../../../src/provisioning');

/** Provider sources whose `update()` can answer `wasReplaced` other than a literal `false`. */
function replacingSources(): string[] {
  const out: string[] = [];
  for (const file of readdirSync(providersRoot, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts')) continue;
    const text = readFileSync(join(providersRoot, file), 'utf8');
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    let found = false;
    const visit = (n: ts.Node): void => {
      const init =
        (ts.isPropertyAssignment(n) || ts.isVariableDeclaration(n) || ts.isParameter(n)) &&
        n.name.getText(source) === 'wasReplaced'
          ? n.initializer
          : undefined;
      if (init !== undefined && init.kind !== ts.SyntaxKind.FalseKeyword) found = true;
      if (ts.isShorthandPropertyAssignment(n) && n.name.text === 'wasReplaced') found = true;
      ts.forEachChild(n, visit);
    };
    visit(source);
    if (found) out.push(file.replace(/^providers[\\/]/, ''));
  }
  return out.sort();
}

/** Replacing sources that never delete the old copy themselves, and why. */
const NO_OWN_OLD_DELETE: Record<string, string> = {
  [join('custom-resource', 'create-update.ts')]:
    'the handler moves the id; the replay queues the id moved off for the gated cleanup',
  'wait-condition-handle-provider.ts': 'replaces a placeholder id no resource stands behind',
};

const READERS = ['left-live', 'queued', 'listed', 'none', 'unrelated', 'policy'] as const;
const holds = (reader: (typeof READERS)[number]): boolean =>
  reader === 'left-live' || reader === 'queued' || reader === 'listed';

describe("a revert's in-update replacement asks the delete gate before the provider deletes (#9651 class)", () => {
  it('sees every replacing provider', () => {
    expect(createFirst.length).toBeGreaterThanOrEqual(4);
    expect(deleteFirst.length).toBeGreaterThanOrEqual(4);
  });

  it('every provider that replaces inside update() asks a replace hook, or deletes nothing itself', () => {
    const sources = replacingSources();
    expect(sources.length).toBeGreaterThanOrEqual(10);
    const hooked = new Set([...createFirst, ...deleteFirst]);
    expect(sources.filter((f) => !hooked.has(f) && !(f in NO_OWN_OLD_DELETE))).toEqual([]);
    expect(Object.keys(NO_OWN_OLD_DELETE).filter((f) => !sources.includes(f))).toEqual([]);
  });

  describe.each(createFirst)('create-first %s', (file) => {
    it.each(READERS)('reader %s', async (reader) => {
      const row = ROWS[file]!;
      const provider = (await row.provider()) as unknown as Record<string, (...a: unknown[]) => unknown>;
      const order: string[] = [];
      vi.spyOn(provider, row.create).mockImplementation(async () => {
        order.push('create');
        return { physicalId: 'copy-id', attributes: { Arn: 'copy-arn' } };
      });
      vi.spyOn(provider, row.delete).mockImplementation(async () => {
        order.push('delete');
        return undefined;
      });
      const { context } = hooksFor(row.type, row.physicalId, row.previous, row.desired, reader);
      const result = await (provider as unknown as ResourceProvider).update(
        'Res',
        row.physicalId,
        row.type,
        row.desired,
        row.previous,
        context
      );
      expect(order).toEqual(holds(reader) ? ['create'] : ['create', 'delete']);
      if (holds(reader)) {
        // The provider keeps the record's copy and says so: the revert notes it left live.
        expect(result).toMatchObject({ wasReplaced: true, outcome: 'partial' });
        expect(String((result as { reason?: string }).reason)).toContain('did not send the Delete of Res');
      }
    });
  });

  describe.each(deleteFirst)('delete-first %s', (file) => {
    for (const c of DELETE_FIRST_ROWS[file] ?? []) {
      it.each(READERS)(`${c.name}: reader %s`, async (reader) => {
        const order: string[] = [];
        const provider = await c.provider(order);
        const { context } = hooksFor(c.type, c.physicalId, c.previous, c.desired, reader);
        const sent = provider.update('Res', c.physicalId, c.type, c.desired, c.previous, context);
        if (holds(reader)) {
          await expect(sent).rejects.toThrow(/did not send the Delete of Res/);
          expect(order).toEqual([]);
        } else {
          await sent;
          expect(order).toContain('delete');
        }
      });
    }
  });
});
