/**
 * go-to-k/cdkd#9425 class: a re-create inside `update()` that CloudFormation applies as an in-place
 * update is reversed as one by both rollback drivers, whatever `UpdateReplacePolicy` the new copy's
 * record carries: the automatic rollback (the in-memory op) and `cdkd rollback` (the op read back
 * from the journal). The population is every provider source passing `CFN_UPDATES_IN_PLACE`; the
 * input space is its resource type x the record's policy x the verdict x the delete order x the
 * driver, and the `cdkd rollback` preview's plan and the listed-reader warning's new-copy set
 * (#9433) say what the replay does. SNS mints a new ARN, so
 * its op is a replacement; Route and SG ingress reach this arm only under an id that names other
 * keys than the template's (otherwise they keep their id and take the in-place revert). Create-first
 * rows have no provider today: they pin that the verdict, not the delete order, decides.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { planRollback } from '../../../src/deployment/rollback-executor/plan.js';
import { replacementNewCopies } from '../../../src/deployment/rollback-executor/listed-copy-readers.js';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { parseRollbackJournal, ROLLBACK_JOURNAL_VERSION } from '../../../src/types/rollback-journal.js';
import type { ResourceState } from '../../../src/types/state.js';
import { DELETE_FIRST_ROWS } from './_in-update-delete-first-rows.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const root = join(import.meta.dirname, '../../../src/provisioning/providers');
const passingInPlace = readdirSync(root, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.ts'))
  .filter((file) => /\bCFN_UPDATES_IN_PLACE\b/.test(readFileSync(join(root, file), 'utf8')))
  .sort();

const inPlaceRows = Object.entries(DELETE_FIRST_ROWS).filter(([, cases]) =>
  cases.some((c) => c.underRetain === 'cfn-update')
);
const inPlaceTypes = [
  ...new Set(
    inPlaceRows.flatMap(([, cases]) =>
      cases.filter((c) => c.underRetain === 'cfn-update').map((c) => c.type)
    )
  ),
].sort();

type Driver = 'automatic rollback' | 'cdkd rollback';
const POLICIES = [undefined, 'Delete', 'Retain', 'Snapshot', 'RetainExceptOnCreate'] as const;

function journalRoundTrip(op: CompletedOperation): CompletedOperation {
  const body = JSON.stringify({
    journalVersion: ROLLBACK_JOURNAL_VERSION,
    segments: [{ timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [op] }],
  });
  return parseRollbackJournal(body, 'S').segments[0]!.operations[0]!;
}

async function reverse(c: {
  type: string;
  policy: (typeof POLICIES)[number];
  inPlace: boolean;
  deleteFirst: boolean;
  driver: Driver;
}) {
  const props = { Side: 'b' };
  const oldProps = { Side: 'a' };
  const live = new Set(['new-1']);
  const calls: string[] = [];
  let made = 0;
  const provider = {
    create: vi.fn(async () => {
      const id = `old-${++made}`;
      calls.push(`create ${id}`);
      live.add(id);
      return { physicalId: id, attributes: {} };
    }),
    delete: vi.fn(async (_logicalId: string, physicalId: string) => {
      calls.push(`delete ${physicalId}`);
      live.delete(physicalId);
    }),
  };
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
  const record = (physicalId: string, properties: Record<string, unknown>): ResourceState => ({
    physicalId,
    resourceType: c.type,
    properties,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  });
  const forward: CompletedOperation = {
    logicalId: 'Res',
    changeType: 'UPDATE',
    resourceType: c.type,
    provisionedBy: 'sdk',
    physicalId: 'new-1',
    properties: props,
    previousState: record('old-0', oldProps),
    oldResourceRetained: false,
    oldDeletedBeforeCreate: c.deleteFirst,
    ...(c.inPlace && { cfnUpdatesInPlace: true as const }),
  };
  const op = c.driver === 'cdkd rollback' ? journalRoundTrip(forward) : forward;
  const state: Record<string, ResourceState> = {
    Res: { ...record('new-1', props), ...(c.policy !== undefined && { updateReplacePolicy: c.policy }) },
  };
  const planned = planRollback([op], structuredClone(state))[0]!;
  const listedFor = replacementNewCopies([op], structuredClone(state), new Set());
  const result = await replayRollback([op], state, 'S', ctx);
  return { calls, live, state, result, planned, listedFor };
}

describe('an in-place re-create is reversed as an update by both rollback drivers (#9425 class)', () => {
  it('every provider passing CFN_UPDATES_IN_PLACE has a cfn-update row, and only those', () => {
    expect(passingInPlace.length).toBeGreaterThanOrEqual(3);
    expect(inPlaceRows.map(([file]) => file).sort()).toEqual(passingInPlace);
    expect(inPlaceTypes.length).toBeGreaterThanOrEqual(3);
  });

  const space = inPlaceTypes.flatMap((type) =>
    POLICIES.flatMap((policy) =>
      [true, false].flatMap((inPlace) =>
        [true, false].flatMap((deleteFirst) =>
          (['automatic rollback', 'cdkd rollback'] as const).map((driver) => ({
            type,
            policy,
            inPlace,
            deleteFirst,
            driver,
          }))
        )
      )
    )
  );

  it('covers the whole input space', () => {
    expect(space.length).toBe(inPlaceTypes.length * POLICIES.length * 2 * 2 * 2);
  });

  it.each(space)(
    '$type, policy $policy, in place $inPlace, delete-first $deleteFirst, $driver',
    async (c) => {
      const { calls, live, state, result, planned, listedFor } = await reverse(c);
      expect(result.failures).toBe(0);
      expect(state['Res']!.physicalId).toBe('old-1');
      const keepsNew = c.policy === 'Retain' && !c.inPlace;
      expect(planned.action).toBe('reverse-replacement');
      expect(planned.retainsNewResource).toBe(keepsNew);
      // The end-of-replay warning about listed readers of a deleted new copy reads the same verdict.
      expect(listedFor.has('Res')).toBe(!keepsNew);
      expect(live.has('new-1')).toBe(keepsNew);
      expect(live.has('old-1')).toBe(true);
      if (keepsNew) {
        expect(calls).toEqual(['create old-1']);
      } else if (c.deleteFirst) {
        expect(calls).toEqual(['delete new-1', 'create old-1']);
      } else {
        expect(calls).toEqual(['create old-1', 'delete new-1']);
      }
    }
  );

  it.each([false, 'yes', 1, null])('a journal whose cfnUpdatesInPlace is %j is refused', (value) => {
    const body = JSON.stringify({
      journalVersion: ROLLBACK_JOURNAL_VERSION,
      segments: [
        {
          timestamp: 1,
          reason: 'no-rollback-failure',
          initialDeploy: false,
          operations: [
            { logicalId: 'Res', changeType: 'UPDATE', resourceType: 'T', cfnUpdatesInPlace: value },
          ],
        },
      ],
    });
    expect(() => parseRollbackJournal(body, 'S')).toThrow(/cfnUpdatesInPlace must be true when present/);
  });
});
