/**
 * go-to-k/cdkd#9437 class: every provider re-creating inside its own `update()` delete-first tells
 * the engine of its old delete apart from the create, and the engine journals what that delete
 * left, whatever happens after it. The population is every delete-first provider source (the rows
 * `in-update-retain-class-9397.test.ts` fences); the input space is its cases x the policy x the
 * failing write (none, the create, the delete throwing, the delete skipped) x the journal driver
 * (the automatic rollback's in-memory op, the op `cdkd rollback` reads back, a force-quit's
 * in-flight op). Each run's reports go to the engine's real run state; a failed op is classified
 * as the rollback drivers classify it, a successful update settled as the engine settles it.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  OldDeleteEvent,
  ResourceUpdateResult,
  UpdateContext,
} from '../../../src/types/resource.js';
import { ReplacementRunState } from '../../../src/deployment/deploy-engine/replacement/run-state.js';
import { inFlightOperationsAsFailed } from '../../../src/deployment/deploy-engine/execute/force-quit-flush.js';
import { classifyFailedOp } from '../../../src/deployment/rollback-executor/plan/failed-ops.js';
import {
  partitionDeletedOutsideCdkd,
  removedByOwnUpdate,
} from '../../../src/deployment/deleted-outside-cdkd.js';
import { withStackRecords } from '../../../src/deployment/stack-records-scope.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import { parseRollbackJournal, ROLLBACK_JOURNAL_VERSION } from '../../../src/types/rollback-journal.js';
import type { ResourceState } from '../../../src/types/state.js';
import {
  DELETE_FIRST_ROWS,
  type DeleteFirstCase,
  type DeleteFirstFault,
} from './_in-update-delete-first-rows.js';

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

/** `deleteRoute` returns `void`: it never answers a skip. */
const NEVER_SKIPS = ['AWS::EC2::Route'];

/** Delete and create in one atomic AWS call; a new entry needs that proven, not assumed. */
const WITH_CREATE = [join('route53', 'record-set.ts')];

const FAILS = [undefined, 'create', 'delete', 'skip', 'absent'] as const satisfies readonly (
  | DeleteFirstFault
  | undefined
)[];
const DRIVERS = ['automatic rollback', 'cdkd rollback', 'force-quit journal'] as const;

const space = Object.entries(DELETE_FIRST_ROWS).flatMap(([file, cases]) =>
  cases.flatMap((c) =>
    [false, ...(c.underRetain === 'cfn-update' ? [true] : [])].flatMap((retain) =>
      FAILS.filter(
        (fails) => !((fails === 'skip' || fails === 'absent') && c.oldDelete === 'with-create')
      ).flatMap(
        (fails) =>
          DRIVERS.map((driver) => ({ name: `${file}: ${c.name}`, c, retain, fails, driver }))
      )
    )
  )
);

function previousRecord(c: DeleteFirstCase): ResourceState {
  return {
    physicalId: c.physicalId,
    resourceType: c.type,
    properties: c.previous,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  };
}

async function drive(
  c: DeleteFirstCase,
  retain: boolean,
  fails: (typeof FAILS)[number],
  heldBy?: string,
  realDelete = false
) {
  const order: string[] = [];
  const events: OldDeleteEvent[] = [];
  const provider = await c.provider(order, fails);
  if (realDelete) vi.mocked(provider.delete).mockRestore();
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
  let result: ResourceUpdateResult | undefined;
  const send = () =>
    provider.update('Res', c.physicalId, c.type, c.desired, c.previous, context);
  try {
    result = await (heldBy === undefined
      ? send()
      : withStackRecords(
          {
            live: () => [[heldBy, previousRecord(c)]],
            survivors: () => [[heldBy, previousRecord(c)]],
          },
          send
        ));
  } catch {
    threw = true;
  }
  return { order, events, threw, result };
}

/** The run state after the provider's reports, the SDK route's update having started. */
function runState(events: readonly OldDeleteEvent[]): ReplacementRunState {
  const run = new ReplacementRunState();
  run.sdkUpdates.add('Res');
  for (const event of events) run.noteProviderOldDelete('Res', event);
  return run;
}

/** The failed op each driver journals from the run state. */
function journaled(
  run: ReplacementRunState,
  c: DeleteFirstCase,
  driver: (typeof DRIVERS)[number]
): FailedOperation {
  const previousState = previousRecord(c);
  if (driver === 'force-quit journal') {
    const ops = inFlightOperationsAsFailed(
      {
        engine: { replacementRun: run, attemptedResolvedProps: new Map([['Res', c.desired]]) },
        currentState: { resources: { Res: previousState } },
        newResources: {},
        completedOperations: [],
        failedOperations: [],
      } as never,
      [
        {
          values: () => [
            {
              id: 'Res',
              state: 'running',
              data: { logicalId: 'Res', changeType: 'UPDATE', resourceType: c.type },
            },
          ],
        } as never,
      ]
    );
    return ops[0]!;
  }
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
    const rowsOf = (shape: DeleteFirstCase['oldDelete']) =>
      Object.entries(DELETE_FIRST_ROWS)
        .filter(([, cases]) => cases.some((c) => c.oldDelete === shape))
        .map(([file]) => file)
        .sort();
    expect(reporting.length).toBeGreaterThanOrEqual(3);
    expect(reporting).toEqual(rowsOf('apart'));
    expect(rowsOf('with-create')).toEqual(WITH_CREATE);
  });

  it.each(space)(
    '$name, Retain $retain, $fails fails, $driver',
    async ({ c, retain, fails, driver }) => {
      const { order, events, threw, result } = await drive(c, retain, fails);
      if (fails === 'skip' && !NEVER_SKIPS.includes(c.type)) {
        // A delete-first update aborts on a skipped delete: the old resource may still be live.
        expect(threw).toBe(true);
        expect(order).not.toContain('create');
      } else if (fails !== 'skip') {
        expect(threw).toBe(fails !== undefined);
      }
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
        else if (order.includes('create')) {
          expect(order.indexOf('create')).toBeGreaterThan(deleteAt + 1);
        }
      }
      const run = runState(events);
      if (result !== undefined && driver !== 'force-quit journal') {
        // The update succeeded: the completed op takes the verdict its result names.
        // As update-in-place.ts does: the settle, then the result's own verdict.
        run.settleProviderOldDelete('Res', result);
        run.noteInPlaceUpdate('Res', result);
        expect(run.oldDeletedBeforeCreate.has('Res')).toBe(result.oldDeletedBeforeCreate === true);
        return;
      }
      const op = journaled(run, c, driver);
      const current: ResourceState = { ...op.previousState! };
      const action = classifyFailedOp(op, { Res: current });
      // Gone before this update: the fault says so, or the row's provider read it gone first.
      const goneBefore =
        fails === 'absent' || (c.oldAlreadyGone === true && fails !== 'skip');
      const deleteSent = c.oldDelete === 'apart' && fails !== 'skip' && !goneBefore;
      // AWS reads the old resource gone after any delete the provider sent, a failed one included.
      const awsGone = deleteSent || goneBefore;
      const { gone } = await partitionDeletedOutsideCdkd(
        {
          providerRegistry: {
            getProviderFor: () => ({
              provider: {
                readCurrentState: async () => (awsGone ? RESOURCE_NOT_FOUND : { ...c.previous }),
              },
            }),
          } as never,
        },
        [op],
        (o) => o.replacementAttempt === 'old-delete-sent'
      );
      // Only a resource gone before this update's delete reads as deleted outside cdkd.
      expect(gone).toEqual(goneBefore ? [op] : []);
      if (deleteSent && fails !== 'delete') {
        expect(op.oldDeletedBeforeCreate).toBe(true);
        expect(op.updatedViaSdk).toBeUndefined();
        expect(op.replacementAttempt).toBeUndefined();
        expect(action).toBe('recreate-failed-replaced-deleted');
      } else if (deleteSent) {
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

  const snsCases = DELETE_FIRST_ROWS['sns-subscription-provider.ts'] ?? [];
  it.each(snsCases.map((c) => [c.name, c] as const))(
    'SNS, %s: a subscription another record holds is left in place, and its delete removed nothing',
    async (_name, c) => {
      const { order, events } = await drive(c, false, 'create', 'Twin', true);
      expect(order).not.toContain('delete');
      expect(events).toEqual([
        { step: 'sending' },
        { step: 'returned', result: undefined, removedNothing: true },
      ]);
      const op = journaled(runState(events), c, 'cdkd rollback');
      expect(op.updatedViaSdk).toBe(true);
      expect(op.oldDeletedBeforeCreate).toBeUndefined();
    }
  );
});

describe('the run state across the update attempts withRetry sends (#9437)', () => {
  const refused = () => Object.assign(new Error('in use'), { name: 'DependencyViolation' });
  const unproven = () => Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });
  const fieldsAfter = (events: readonly OldDeleteEvent[]) => {
    const run = runState(events);
    return {
      gone: run.oldDeletedBeforeCreate.has('Res'),
      ...run.updateAttemptFields('Res'),
    };
  };

  it.each([
    [
      'deleted, then a retry refused before changing anything',
      [
        { step: 'sending' },
        { step: 'returned', result: undefined },
        { step: 'sending' },
        { step: 'threw', error: refused() },
      ],
      { gone: true },
    ],
    [
      'an unproven failure, then a retry refused before changing anything',
      [
        { step: 'sending' },
        { step: 'threw', error: unproven() },
        { step: 'sending' },
        { step: 'threw', error: refused() },
      ],
      { gone: false, replacementAttempt: 'old-delete-sent' },
    ],
    [
      'refused before changing anything, then a retry deleted it',
      [
        { step: 'sending' },
        { step: 'threw', error: refused() },
        { step: 'sending' },
        { step: 'returned', result: undefined },
      ],
      { gone: true },
    ],
    [
      'a resend missed, then the fallback skipped',
      [
        { step: 'sending' },
        { step: 'returned', result: { outcome: 'skipped', reason: 'x' }, mayHaveRemoved: true },
      ],
      { gone: false, replacementAttempt: 'old-delete-sent' },
    ],
    [
      'a resend missed, then the fallback found nothing',
      [
        { step: 'sending' },
        { step: 'returned', result: undefined, removedNothing: true, mayHaveRemoved: true },
      ],
      { gone: true },
    ],
    [
      'read gone before the delete, which then threw',
      [{ step: 'sending' }, { step: 'threw', error: unproven(), removedNothing: true }],
      { gone: false, updatedViaSdk: true },
    ],
    [
      'refused twice before changing anything',
      [
        { step: 'sending' },
        { step: 'threw', error: refused() },
        { step: 'sending' },
        { step: 'threw', error: refused() },
      ],
      { gone: false, updatedViaSdk: true },
    ],
  ] as const)('%s', (_name, events, expected) => {
    expect(fieldsAfter(events as readonly OldDeleteEvent[])).toEqual(expected);
  });
});
