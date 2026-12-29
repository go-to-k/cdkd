/**
 * go-to-k/cdkd#8642, the generated invariant over the failed-UPDATE revert's
 * gone-resource class: when the revert of a failed UPDATE throws and AWS
 * reports the resource gone, who removed it decides the outcome, by
 * provenance (the record's own `unsettledProperties`: a cdkd update reached
 * AWS and did not settle), never by type:
 *
 *  - removed by that update's own handler (the record names an unsettled key
 *    the pre-deploy record did not; an earlier deploy's name is no evidence)
 *    -> re-created from the pre-deploy record, as CloudFormation's rollback
 *    re-runs the handler with the previous model; no failure, no skip, and the
 *    re-created record names nothing unsettled. A re-create that fails is a
 *    failure kept for a re-run, never "deleted outside cdkd".
 *  - otherwise -> skipped as deleted outside cdkd (go-to-k/cdkd#6106); a
 *    destroy's replay skips its own removal without that label (it drops the
 *    records, so nothing is re-created).
 *  - a resource that still exists, or a record moved to another id, keeps the
 *    revert's failure.
 *
 * Every entry point that reaches the arm is driven: the automatic rollback
 * (`previousFromRecord`, this run's own marks), `cdkd rollback
 * --revert-failed` over a journal carrying `ownUpdateMarked` (go-to-k/cdkd#8662:
 * the run's marks, journaled; it decides as the automatic rollback does), and
 * over an older journal without the field (the record's marks). The
 * settle-side twin, `partitionDeletedOutsideCdkd` with the current records,
 * is driven over the same space.
 *
 * The property twin of `specs/tla/failed-update-revert`'s `RollbackTruthful`
 * ("deleted outside cdkd" only when something else removed it),
 * `RevertFailedTruthful` (the same for a later `--revert-failed`) and
 * `RevertsOwnFailure` (a removed resource comes back when its re-create works).
 *
 * CDKD_PBT_SEED explores another seed and CDKD_PBT_RUNS sets the run count.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import {
  replayFailedOperations,
  type FailedOperation,
  type OwnUnsettled,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { partitionDeletedOutsideCdkd } from '../../../src/deployment/deleted-outside-cdkd.js';
import { CcCreateKeys } from '../../../src/deployment/cc-create-keys.js';
import {
  declaredCreateKey,
  refuseHeldCreateKey,
} from '../../../src/provisioning/cloud-control/create-held-key.js';
import type { DeploymentEvent } from '../../../src/types/deployment-events.js';
import type { ResourceState } from '../../../src/types/state.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ tag: 'process-global' }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const seed = process.env['CDKD_PBT_SEED'] ? Number(process.env['CDKD_PBT_SEED']) : undefined;
const numRuns = process.env['CDKD_PBT_RUNS'] ? Number(process.env['CDKD_PBT_RUNS']) : 150;

const TYPE = 'AWS::ApiGateway::Method';
const PID = 'api|res|GET';
const PREVIOUS = { RestApiId: 'api', ResourceId: 'res', HttpMethod: 'GET', AuthorizerId: 'auth1' };

interface Case {
  /** `revert-failed`: an older journal, without `ownUpdateMarked`. */
  entry: 'automatic' | 'revert-failed-journaled' | 'revert-failed';
  unsettled: string[];
  gone: boolean;
  moved: boolean;
  forDestroy: boolean;
  recreateFails: boolean;
  /** Another logical id's record holds the same identifier (a real holder). */
  siblingHolds: boolean;
  /** The pre-deploy record already names an earlier deploy's unsettled key. */
  earlierUnsettled: boolean;
  /** An SDK provider made the update; it never removes its resource (go-to-k/cdkd#9318). */
  viaSdk: boolean;
}

const caseArb: fc.Arbitrary<Case> = fc.record({
  entry: fc.constantFrom(
    'automatic' as const,
    'revert-failed-journaled' as const,
    'revert-failed' as const
  ),
  unsettled: fc.subarray(['AuthorizerId', 'AuthorizationType', 'ApiKeyRequired']),
  gone: fc.boolean(),
  moved: fc.boolean(),
  forDestroy: fc.boolean(),
  recreateFails: fc.boolean(),
  siblingHolds: fc.boolean(),
  earlierUnsettled: fc.boolean(),
  viaSdk: fc.boolean(),
});

/** The unsettled names the current record carries: this run's and an earlier deploy's. */
function recordNames(c: Case): string[] {
  return [...new Set([...c.unsettled, ...(c.earlierUnsettled ? ['ApiKeyRequired'] : [])])].sort();
}

/** Always run: this run re-marked only the earlier deploy's name, and its handler removed the resource. */
const REMARKED_EXAMPLE: Case = {
  entry: 'automatic',
  unsettled: ['ApiKeyRequired'],
  gone: true,
  moved: false,
  forDestroy: false,
  recreateFails: false,
  siblingHolds: false,
  earlierUnsettled: true,
  viaSdk: false,
};

/** go-to-k/cdkd#8662: the same, re-created by a later `--revert-failed` that failed automatically. */
const REMARKED_JOURNALED_EXAMPLE: Case = {
  ...REMARKED_EXAMPLE,
  entry: 'revert-failed-journaled',
};

/** Always run: one case per expected outcome, which a random sample can miss. */
const OUTCOME_EXAMPLES: Case[] = [
  REMARKED_EXAMPLE,
  REMARKED_JOURNALED_EXAMPLE,
  { ...REMARKED_EXAMPLE, recreateFails: true },
  { ...REMARKED_EXAMPLE, siblingHolds: true },
  { ...REMARKED_EXAMPLE, forDestroy: true },
  { ...REMARKED_EXAMPLE, viaSdk: true },
  { ...REMARKED_EXAMPLE, gone: false },
];

type Expected = 'recreated' | 'recreate-failed' | 'deleted-outside' | 'destroy-dropped' | 'failed';

/**
 * This failed update's own provenance: the record names an unsettled key the
 * pre-deploy record did not (an earlier deploy's name is no evidence).
 */
function ownUpdate(c: Case): boolean {
  if (c.viaSdk) return false;
  // The automatic rollback knows this run's own marks, a name the earlier
  // deploy left and this update marked again included.
  // go-to-k/cdkd#8662: a later `--revert-failed` reads those marks from the journal.
  if (c.entry !== 'revert-failed') return c.unsettled.length > 0;
  // Over an older journal it reads the record: only a name the pre-deploy
  // record lacked is evidence (the safe side of a re-marked earlier name).
  return c.unsettled.some((name) => !(c.earlierUnsettled && name === 'ApiKeyRequired'));
}

/** The oracle: written from the issue's rule, not from the code. */
function expectedOf(c: Case): Expected {
  if (!c.gone || c.moved) return 'failed';
  if (!ownUpdate(c)) return 'deleted-outside';
  if (c.forDestroy) return 'destroy-dropped';
  // The real held-key guard still refuses a create another record holds the key of.
  return c.recreateFails || c.siblingHolds ? 'recreate-failed' : 'recreated';
}

function harness(c: Case) {
  const events: Array<Omit<DeploymentEvent, 'timestamp'>> = [];
  const warns: string[] = [];
  const infos: string[] = [];
  const update = vi.fn().mockRejectedValue(new Error('NotFoundException: Invalid Method identifier'));
  const readCurrentState = vi.fn().mockResolvedValue(c.gone ? RESOURCE_NOT_FOUND : { ...PREVIOUS });
  const create = vi.fn(async (id: string, type: string, props: Record<string, unknown>) => {
    // The Cloud Control create's own pre-send guard, against the replay's
    // real stack records (the integ's refusal: the own record held the key).
    refuseHeldCreateKey(id, type, declaredCreateKey(type, props), 'before');
    if (c.recreateFails) throw new Error('LimitExceededException');
    return { physicalId: PID, attributes: {} };
  });
  const provider = { update, readCurrentState, create };
  const logger = {
    debug: vi.fn(),
    info: vi.fn((m: string) => infos.push(m)),
    warn: vi.fn((m: string) => warns.push(m)),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: (e) => events.push(e),
  };
  const previousState: ResourceState = {
    physicalId: PID,
    resourceType: TYPE,
    provisionedBy: 'cc-api',
    properties: { ...PREVIOUS },
    attributes: {},
    dependencies: [],
    ...(c.earlierUnsettled && { unsettledProperties: ['ApiKeyRequired'] }),
  };
  const current: ResourceState = {
    ...previousState,
    physicalId: c.moved ? 'api|res2|GET' : PID,
    ...(recordNames(c).length > 0 && { unsettledProperties: recordNames(c) }),
  };
  const op: FailedOperation = {
    logicalId: 'M',
    changeType: 'UPDATE',
    resourceType: TYPE,
    provisionedBy: 'cc-api',
    physicalId: PID,
    previousState,
    attemptedProperties: { RestApiId: 'api', ResourceId: 'res', HttpMethod: 'GET' },
    // What the deploy engine journals from its run's marks (go-to-k/cdkd#8662).
    ...(c.entry === 'revert-failed-journaled' &&
      c.unsettled.length > 0 && { ownUpdateMarked: true as const }),
    ...(c.viaSdk && { updatedViaSdk: true as const }),
  };
  return { events, warns, infos, update, create, readCurrentState, ctx, current, op };
}

async function replay(c: Case) {
  const h = harness(c);
  const state: Record<string, ResourceState> = {
    M: h.current,
    ...(c.siblingHolds && { M2: { ...h.op.previousState!, unsettledProperties: undefined } }),
  };
  const own: Map<string, OwnUnsettled> | undefined =
    c.entry === 'automatic'
      ? new Map([['M', { names: new Set(c.unsettled), items: new Map(), lateSuccess: false }]])
      : undefined;
  const result = await replayFailedOperations([h.op], state, 'S', h.ctx, {
    ...(own !== undefined && { previousFromRecord: own }),
    ...(c.forDestroy && { forDestroy: true }),
  });
  return { ...h, result, state };
}

describe('a failed update whose resource is gone after it (go-to-k/cdkd#8642)', () => {
  it('re-creates exactly what its own update removed, over every entry point (generated)', async () => {
    const seen = new Set<Expected>();
    const remarkedRecreated = { automatic: 0, 'revert-failed-journaled': 0 };
    await fc.assert(
      fc.asyncProperty(caseArb, async (c) => {
        const expected = expectedOf(c);
        seen.add(expected);
        // This run re-marked only the name the earlier deploy left (#8642 review).
        if (
          c.entry !== 'revert-failed' &&
          c.earlierUnsettled &&
          c.unsettled.length === 1 &&
          c.unsettled[0] === 'ApiKeyRequired' &&
          expected === 'recreated'
        ) {
          remarkedRecreated[c.entry]++;
        }
        const r = await replay(c);
        const failedEvents = r.events.filter((e) => e.eventType === 'ROLLBACK_RESOURCE_FAILED');
        const skipped = r.events.filter((e) => e.eventType === 'ROLLBACK_RESOURCE_SKIPPED');
        const outside = r.warns.some((w) => w.includes('deleted outside cdkd'));
        switch (expected) {
          case 'recreated':
            expect(r.create).toHaveBeenCalledTimes(1);
            expect(r.create.mock.calls[0]![2]).toEqual(PREVIOUS);
            expect(r.result).toMatchObject({ failures: 0, skipped: 0 });
            expect(r.result.remainingFailedOps).toEqual([]);
            expect(outside).toBe(false);
            expect(r.state['M']!.physicalId).toBe(PID);
            expect(r.state['M']).not.toHaveProperty('unsettledProperties');
            expect(r.infos.some((m) => m.includes('the failed update removed it'))).toBe(true);
            break;
          case 'recreate-failed':
            expect(r.create).toHaveBeenCalled();
            expect(r.result.failures).toBe(1);
            expect(r.result.remainingFailedOps).toEqual([r.op]);
            expect(failedEvents).toHaveLength(1);
            expect(outside).toBe(false);
            // The record keeps the unsettled names: a re-run re-creates it.
            expect(r.state['M']!.unsettledProperties).toEqual(recordNames(c));
            // Only a genuinely different holder is refused by the guard.
            if (c.siblingHolds) {
              expect(r.warns.some((w) => w.includes('M2 holds the same identifier'))).toBe(true);
            }
            expect(r.warns.some((w) => w.includes('because M holds the same identifier'))).toBe(false);
            break;
          case 'deleted-outside':
            expect(r.create).not.toHaveBeenCalled();
            expect(r.result).toMatchObject({ failures: 0, skipped: 1 });
            expect(r.result.deletedOutsideOps).toEqual([r.op]);
            expect(skipped).toHaveLength(1);
            expect(outside).toBe(true);
            break;
          case 'destroy-dropped':
            expect(r.create).not.toHaveBeenCalled();
            expect(r.result).toMatchObject({ failures: 0, skipped: 1 });
            expect(skipped).toHaveLength(1);
            expect(outside).toBe(false);
            expect(r.warns.some((w) => w.includes('after its failed update removed it'))).toBe(true);
            break;
          case 'failed':
            expect(r.create).not.toHaveBeenCalled();
            expect(r.result.failures).toBe(1);
            expect(r.result.remainingFailedOps).toEqual([r.op]);
            expect(outside).toBe(false);
            break;
        }
      }),
      { numRuns, ...(seed !== undefined && { seed }), examples: OUTCOME_EXAMPLES.map((c): [Case] => [c]) }
    );
    expect(remarkedRecreated.automatic).toBeGreaterThan(0);
    expect(remarkedRecreated['revert-failed-journaled']).toBeGreaterThan(0);
    expect(seen).toEqual(
      new Set(['recreated', 'recreate-failed', 'deleted-outside', 'destroy-dropped', 'failed'])
    );
  });

  it('the settle partition keeps, unread, a gone resource its own update left unsettled (generated)', async () => {
    await fc.assert(
      fc.asyncProperty(caseArb, async (c) => {
        const h = harness(c);
        const deps = { providerRegistry: h.ctx.providerRegistry };
        // The deploy's settle passes this run's own marks.
        const ranOwn = c.unsettled.length > 0;
        const { gone, kept } = await partitionDeletedOutsideCdkd(deps, [h.op], () => ranOwn);
        const outside = c.gone && !ranOwn;
        expect(gone).toEqual(outside ? [h.op] : []);
        expect(kept).toEqual(outside ? [] : [h.op]);
        if (ranOwn) expect(h.readCurrentState).not.toHaveBeenCalled();
      }),
      { numRuns, ...(seed !== undefined && { seed }) }
    );
  });
});

describe('CcCreateKeys own-removal release (go-to-k/cdkd#8642)', () => {
  const method = (): ResourceState => ({
    physicalId: PID,
    resourceType: TYPE,
    provisionedBy: 'cc-api',
    properties: { ...PREVIOUS },
    attributes: {},
    dependencies: [],
  });

  it('releases only the own record, and only until the re-create ends', () => {
    const keys = new CcCreateKeys({ M: method() });
    expect(keys.holder(TYPE, PID, 'M')).toBe('M');
    keys.confirmOwnRemoval('M');
    expect(keys.holder(TYPE, PID, 'M')).toBeUndefined();
    keys.endOwnRemoval('M');
    expect(keys.holder(TYPE, PID, 'M')).toBe('M');
  });

  it('never releases another logical id\'s record', () => {
    const keys = new CcCreateKeys({ M: method(), M2: method() });
    keys.confirmOwnRemoval('M');
    expect(keys.holder(TYPE, PID, 'M')).toBe('M2');
  });
});

