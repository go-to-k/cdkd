/**
 * go-to-k/cdkd#9437 class: every provider re-creating inside its own `update()` delete-first tells
 * the engine of its old delete apart from the create, and the engine journals what that delete
 * left, whatever fails after it. The population is every delete-first provider source (the rows
 * `in-update-retain-class-9397.test.ts` fences); the input space is its cases x the policy x the
 * failing write x the rollback driver (the in-memory op, and the op read back from the journal).
 * Each run's reports go to the engine's real run state, and the failed op it journals is
 * classified as both rollback drivers classify it.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OldDeleteEvent, UpdateContext } from '../../../src/types/resource.js';
import { ReplacementRunState } from '../../../src/deployment/deploy-engine/replacement/run-state.js';
import { classifyFailedOp } from '../../../src/deployment/rollback-executor/plan/failed-ops.js';
import {
  partitionDeletedOutsideCdkd,
  removedByOwnUpdate,
} from '../../../src/deployment/deleted-outside-cdkd.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import { parseRollbackJournal, ROLLBACK_JOURNAL_VERSION } from '../../../src/types/rollback-journal.js';
import type { ResourceState } from '../../../src/types/state.js';
import { DELETE_FIRST_ROWS, type DeleteFirstCase } from './_in-update-delete-first-rows.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const root = join(import.meta.dirname, '../../../src/provisioning/providers');
const reporting = readdirSync(root, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.ts'))
  .filter((file) => /\bdeleteOldFirst\(/.test(readFileSync(join(root, file), 'utf8')))
  .sort();

const FAILS = [undefined, 'create', 'delete'] as const;
const DRIVERS = ['automatic rollback', 'cdkd rollback'] as const;

const space = Object.entries(DELETE_FIRST_ROWS).flatMap(([file, cases]) =>
  cases.flatMap((c) =>
    [false, ...(c.underRetain === 'cfn-update' ? [true] : [])].flatMap((retain) =>
      FAILS.flatMap((fails) =>
        DRIVERS.map((driver) => ({ name: `${file}: ${c.name}`, c, retain, fails, driver }))
      )
    )
  )
);

async function drive(c: DeleteFirstCase, retain: boolean, fails: (typeof FAILS)[number]) {
  const order: string[] = [];
  const events: OldDeleteEvent[] = [];
  const provider = await c.provider(order, fails);
  const context: UpdateContext = {
    ...(retain && { retainOldOnReplace: true }),
    beforeReplace: async (o) => {
      order.push(`beforeReplace ${o}`);
    },
    onOldDelete: (event) => {
      order.push(`report ${event.step}`);
      events.push(event);
    },
  };
  let threw = false;
  try {
    await provider.update('Res', c.physicalId, c.type, c.desired, c.previous, context);
  } catch {
    threw = true;
  }
  return { order, events, threw };
}

/** The failed op as `provisionCreateUpdateNode` journals it from the run state. */
function journaled(
  events: readonly OldDeleteEvent[],
  c: DeleteFirstCase,
  driver: (typeof DRIVERS)[number]
): FailedOperation {
  const run = new ReplacementRunState();
  run.sdkUpdates.add('Res');
  for (const event of events) run.noteProviderOldDelete('Res', event);
  const previousState: ResourceState = {
    physicalId: c.physicalId,
    resourceType: c.type,
    properties: c.previous,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  };
  const op: FailedOperation = {
    logicalId: 'Res',
    changeType: 'UPDATE',
    resourceType: c.type,
    provisionedBy: 'sdk',
    previousState,
    physicalId: c.physicalId,
    ...(run.oldDeletedBeforeCreate.has('Res') && { oldDeletedBeforeCreate: true }),
    ...run.updateAttemptFields('Res'),
    attemptedProperties: c.desired,
  };
  if (driver === 'automatic rollback') return op;
  const body = JSON.stringify({
    journalVersion: ROLLBACK_JOURNAL_VERSION,
    segments: [
      {
        timestamp: 1,
        reason: 'no-rollback-failure',
        initialDeploy: false,
        operations: [],
        failedOperations: [op],
      },
    ],
  });
  return parseRollbackJournal(body, 'S').segments[0]!.failedOperations![0]!;
}

describe("a provider's delete-first old delete is journaled at every failure point (#9437 class)", () => {
  it('covers every delete-first provider source and both delete shapes', () => {
    const files = Object.keys(DELETE_FIRST_ROWS);
    expect(files.length).toBeGreaterThanOrEqual(4);
    const shapes = new Set(
      Object.values(DELETE_FIRST_ROWS)
        .flat()
        .map((c) => c.oldDelete)
    );
    expect([...shapes].sort()).toEqual(['apart', 'with-create']);
    expect(space.length).toBeGreaterThanOrEqual(files.length * FAILS.length * DRIVERS.length);
  });

  it('only delete-first sources report an old delete, and each reporting row says so', () => {
    const apart = Object.entries(DELETE_FIRST_ROWS)
      .filter(([, cases]) => cases.some((c) => c.oldDelete === 'apart'))
      .map(([file]) => file)
      .sort();
    expect(reporting.length).toBeGreaterThanOrEqual(3);
    expect(reporting).toEqual(apart);
  });

  it.each(space)(
    '$name, Retain $retain, $fails fails, $driver',
    async ({ c, retain, fails, driver }) => {
      const { order, events, threw } = await drive(c, retain, fails);
      expect(threw).toBe(fails !== undefined);
      expect(order[0]).toBe('beforeReplace delete-first');
      const deleteAt = order.indexOf('delete');
      if (c.oldDelete === 'with-create') {
        expect(events).toEqual([]);
      } else {
        const end = fails === 'delete' ? 'threw' : 'returned';
        expect(order.slice(deleteAt - 1, deleteAt + 2)).toEqual([
          'report sending',
          'delete',
          `report ${end}`,
        ]);
        expect(events.map((e) => e.step)).toEqual(['sending', end]);
        if (fails === 'delete') expect(order).not.toContain('create');
        else expect(order.indexOf('create')).toBeGreaterThan(deleteAt + 1);
      }
      const op = journaled(events, c, driver);
      const current: ResourceState = { ...op.previousState! };
      const action = classifyFailedOp(op, { Res: current });
      // AWS reads the old resource gone after any delete the provider sent, a failed one included.
      const { gone } = await partitionDeletedOutsideCdkd(
        {
          providerRegistry: {
            getProviderFor: () => ({
              provider: {
                readCurrentState: async () =>
                  c.oldDelete === 'apart' ? RESOURCE_NOT_FOUND : { ...c.previous },
              },
            }),
          } as never,
        },
        [op],
        (o) => o.replacementAttempt === 'old-delete-sent'
      );
      expect(gone).toEqual([]);
      if (c.oldDelete === 'apart' && fails !== 'delete') {
        expect(op.oldDeletedBeforeCreate).toBe(true);
        expect(op.updatedViaSdk).toBeUndefined();
        expect(op.replacementAttempt).toBeUndefined();
        expect(action).toBe('recreate-failed-replaced-deleted');
      } else if (c.oldDelete === 'apart') {
        expect(op.oldDeletedBeforeCreate).toBeUndefined();
        expect(op.replacementAttempt).toBe('old-delete-sent');
        expect(op.updatedViaSdk).toBeUndefined();
        expect(removedByOwnUpdate(op, current)).toBe(true);
        expect(action).toBe('revert-failed-update');
      } else {
        expect(op.oldDeletedBeforeCreate).toBeUndefined();
        expect(op.replacementAttempt).toBeUndefined();
        expect(op.updatedViaSdk).toBe(true);
        expect(action).toBe('revert-failed-update');
      }
    }
  );
});
