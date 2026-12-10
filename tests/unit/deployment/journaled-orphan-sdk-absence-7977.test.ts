/**
 * go-to-k/cdkd#7977: a journaled SDK-route orphan whose provider has no
 * `resourceIdentity` is settled through the provider's `readResourceAbsence`:
 * an orphan AWS no longer holds settles with no delete and no "left in AWS"
 * warning, on the destroy / rollback replay and on the success settle. A
 * resource found there, any failed read, a route other than the orphan's and
 * a provider without the read stay unproven.
 *
 * The provider here is a stand-in exposing only the method, so the wiring in
 * `orphan-identity.ts` is the subject; each provider's own read (and its region
 * guard) is tested in `tests/unit/provisioning/orphan-absence-*-7977.test.ts`,
 * and `orphan-absence-population-7977.test.ts` checks every population type has
 * one or a recorded reason.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  ORPHAN_ABSENCE_CONFIRM_MS,
  RESOURCE_IDENTITY_TIMEOUT_MS,
  createdResourceStillThere,
  readOrphanAbsence,
} from '../../../src/deployment/rollback-executor/orphan-identity.js';
import {
  replayFailedOperations,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { settleJournaledOrphansOnSuccess } from '../../../src/deployment/rollback-executor/journaled-orphans.js';
import { guardReadRetryDelays } from '../../../src/deployment/guard-read-retry.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import {
  clientRegionOf,
  readAbsenceInRegion,
  readGlobalAbsence,
} from '../../../src/provisioning/resource-absence.js';

const REGION = 'us-east-1';
const TYPE = 'AWS::SQS::Queue';
const QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/S-Queue4A7E3555-abc';

const awsError = (name: string) => Object.assign(new Error(name), { name });

const queue = (over: Partial<FailedOperation> = {}): FailedOperation => ({
  logicalId: 'Queue',
  changeType: 'CREATE',
  resourceType: TYPE,
  physicalId: QUEUE_URL,
  provisionedBy: 'sdk',
  physicalIdRecoveredFromError: true,
  attemptedProperties: {},
  ...over,
});

let absence: ReturnType<typeof vi.fn>;
let del: ReturnType<typeof vi.fn>;
let sleeps: number[];

function registry(
  provisionedBy: 'cc-api' | 'sdk' = 'sdk',
  provider: Record<string, unknown> = { readResourceAbsence: absence, delete: del }
) {
  return {
    getProviderFor: vi.fn(() => ({ provider, provisionedBy })),
    getProvider: vi.fn(() => provider),
  };
}

function ctxOf(over: { routed?: 'cc-api' | 'sdk'; region?: string; provider?: Record<string, unknown> } = {}) {
  const warn = vi.fn();
  const info = vi.fn();
  const events: Array<Record<string, unknown>> = [];
  const providerRegistry = registry(over.routed, over.provider);
  const ctx = {
    region: over.region ?? REGION,
    logger: { debug: vi.fn(), info, warn, error: vi.fn() },
    providerRegistry,
    recordEvent: (e: Record<string, unknown>) => void events.push(e),
    foreignHolder: vi.fn(async () => undefined),
  } as unknown as RollbackExecutorContext;
  const warned = (): string => warn.mock.calls.map((c) => String(c[0])).join('\n');
  const informed = (): string => info.mock.calls.map((c) => String(c[0])).join('\n');
  return { ctx, warned, informed, events, providerRegistry };
}

beforeEach(() => {
  absence = vi.fn();
  del = vi.fn().mockResolvedValue(undefined);
  sleeps = [];
  guardReadRetryDelays.sleep = async (ms: number) => void sleeps.push(ms);
});

afterEach(() => {
  delete guardReadRetryDelays.sleep;
});

describe('createdResourceStillThere reads an SDK orphan’s absence (go-to-k/cdkd#7977)', () => {
  it('gone: the provider reports nothing under the id, asked in the stack’s region', async () => {
    absence.mockResolvedValue(true);
    const h = ctxOf();
    expect(await createdResourceStillThere(queue(), h.ctx)).toBe('gone');
    // Asked twice: the not-found is confirmed after ORPHAN_ABSENCE_CONFIRM_MS.
    expect(absence.mock.calls).toEqual([
      [QUEUE_URL, TYPE, { expectedRegion: REGION }],
      [QUEUE_URL, TYPE, { expectedRegion: REGION }],
    ]);
    expect(sleeps).toEqual([ORPHAN_ABSENCE_CONFIRM_MS]);
    // The absence read's own routing call (the identity read asks first).
    expect(h.providerRegistry.getProviderFor.mock.calls.at(-1)).toEqual([
      { resourceType: TYPE, provisionedBy: 'sdk' },
    ]);
  });

  it('unproven when the confirming read finds it again (a describe lagging its create)', async () => {
    absence.mockResolvedValueOnce(true).mockResolvedValue(false);
    expect(await createdResourceStillThere(queue(), ctxOf().ctx)).toBe('unproven');
    expect(absence).toHaveBeenCalledTimes(2);
    absence.mockReset();
    absence.mockResolvedValueOnce(true).mockRejectedValue(awsError('InternalFailure'));
    expect(await createdResourceStillThere(queue(), ctxOf().ctx)).toBe('unproven');
  });

  it('a throttled confirming read is asked again', async () => {
    absence
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(awsError('ThrottlingException'))
      .mockResolvedValue(true);
    expect(await createdResourceStillThere(queue(), ctxOf().ctx)).toBe('gone');
    expect(absence).toHaveBeenCalledTimes(3);
  });

  it('asks no confirming read once its bound ran out during the wait', async () => {
    delete guardReadRetryDelays.sleep;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      absence.mockResolvedValue(true);
      const pending = readOrphanAbsence(
        ctxOf().ctx.providerRegistry,
        { resourceType: TYPE, physicalId: QUEUE_URL, provisionedBy: 'sdk' },
        REGION,
        ORPHAN_ABSENCE_CONFIRM_MS / 2
      );
      await vi.advanceTimersByTimeAsync(ORPHAN_ABSENCE_CONFIRM_MS);
      expect(await pending).toBeUndefined();
      expect(absence).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks no confirming read once the first one is not a not-found', async () => {
    absence.mockResolvedValue(false);
    expect(await createdResourceStillThere(queue(), ctxOf().ctx)).toBe('unproven');
    expect(absence).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it('gone for a legacy record with no provisionedBy (an SDK record)', async () => {
    absence.mockResolvedValue(true);
    expect(await createdResourceStillThere(queue({ provisionedBy: undefined }), ctxOf().ctx)).toBe('gone');
  });

  it('gone after a throttle: the read is asked again', async () => {
    absence.mockRejectedValueOnce(awsError('ThrottlingException')).mockResolvedValue(true);
    expect(await createdResourceStillThere(queue(), ctxOf().ctx)).toBe('gone');
    expect(absence).toHaveBeenCalledTimes(3);
  });

  it('unproven: found, no answer, or any other error', async () => {
    for (const answer of [false, undefined]) {
      absence.mockReset();
      absence.mockResolvedValue(answer);
      expect(await createdResourceStillThere(queue(), ctxOf().ctx)).toBe('unproven');
    }
    for (const error of [awsError('AccessDenied'), awsError('InternalFailure'), new Error('boom')]) {
      absence.mockReset();
      absence.mockRejectedValue(error);
      expect(await createdResourceStillThere(queue(), ctxOf().ctx)).toBe('unproven');
    }
  });

  it('unproven: a truthy answer that is not exactly `true`', async () => {
    absence.mockResolvedValue('true');
    expect(await createdResourceStillThere(queue(), ctxOf().ctx)).toBe('unproven');
  });

  it('asks nothing when the registry routes the SDK orphan to Cloud Control (its id is not a Cloud Control identifier)', async () => {
    absence.mockResolvedValue(true);
    expect(await createdResourceStillThere(queue(), ctxOf({ routed: 'cc-api' }).ctx)).toBe('unproven');
    expect(absence).not.toHaveBeenCalled();
  });

  it('asks nothing for a provider without the read, a Retain orphan or a type that needs no identity', async () => {
    absence.mockResolvedValue(true);
    expect(await createdResourceStillThere(queue(), ctxOf({ provider: { delete: del } }).ctx)).toBe('unproven');
    expect(await createdResourceStillThere(queue({ deletionPolicy: 'Retain' }), ctxOf().ctx)).toBe('proven');
    expect(await createdResourceStillThere(queue({ resourceType: 'AWS::EC2::VPC', physicalId: 'vpc-1' }), ctxOf().ctx)).toBe(
      'proven'
    );
    expect(absence).not.toHaveBeenCalled();
  });

  it('an identity token, when the provider has one, is still read first and its not-found wins', async () => {
    const identity = vi.fn().mockResolvedValue(RESOURCE_NOT_FOUND);
    absence.mockResolvedValue(false);
    const h = ctxOf({ provider: { resourceIdentity: identity, readResourceAbsence: absence, delete: del } });
    expect(await createdResourceStillThere(queue(), h.ctx)).toBe('gone');
    expect(absence).not.toHaveBeenCalled();
  });

  it('gives no answer for a read that does not answer within its bound', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      absence.mockImplementation(() => new Promise<never>(() => {}));
      const pending = readOrphanAbsence(
        ctxOf().ctx.providerRegistry,
        { resourceType: TYPE, physicalId: QUEUE_URL, provisionedBy: 'sdk' },
        REGION
      );
      await vi.advanceTimersByTimeAsync(RESOURCE_IDENTITY_TIMEOUT_MS);
      expect(await pending).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the destroy / rollback replay settles a gone SDK orphan (go-to-k/cdkd#7977)', () => {
  it('no delete, no "left in AWS" warning, nothing kept', async () => {
    absence.mockResolvedValue(true);
    const h = ctxOf();
    const result = await replayFailedOperations([queue()], {}, 'S', h.ctx, {});
    expect(del).not.toHaveBeenCalled();
    expect(h.warned()).toBe('');
    expect(h.informed()).toContain(`Queue (${TYPE}) is already gone`);
    expect(result).toMatchObject({ skipped: 0, warnings: 0, failures: 0, remainingFailedOps: [] });
    expect(h.events.map((e) => e['eventType'])).toEqual(['ROLLBACK_RESOURCE_SUCCEEDED']);
  });

  it('control: one the provider still finds is kept with the warning, as before', async () => {
    absence.mockResolvedValue(false);
    const h = ctxOf();
    const result = await replayFailedOperations([queue()], {}, 'S', h.ctx, {});
    expect(del).not.toHaveBeenCalled();
    expect(h.warned()).toContain('Skipping failed CREATE of Queue');
    expect(h.warned()).toContain('nothing proves the resource now under that id');
    expect(result.skipped).toBe(1);
  });
});

describe('the success settle drops a gone SDK orphan (go-to-k/cdkd#7977)', () => {
  async function settle() {
    const h = ctxOf();
    const journal = {
      journalVersion: 1,
      stackName: 'S',
      region: REGION,
      segments: [
        { timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [], failedOperations: [queue()] },
      ],
    };
    const stateBackend = {
      loadRollbackJournal: vi.fn(async () => structuredClone(journal)),
      reduceRollbackJournalToFailedOperations: vi.fn().mockResolvedValue(1),
      markRollbackJournalSuperseded: vi.fn().mockResolvedValue(undefined),
      dropRollbackJournalFailedOperations: vi.fn().mockResolvedValue(1),
    };
    const logger = h.ctx.logger as unknown as { warn: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn> };
    const out = await settleJournaledOrphansOnSuccess({
      stackInstanceId: undefined,
      stateBackend: stateBackend as never,
      stackName: 'S',
      region: REGION,
      stateResources: {} as never,
      rollbackOrphans: undefined,
      newerOperations: [],
      foreignHolder: vi.fn(async () => undefined),
      ctx: h.ctx,
      logger: logger as never,
    });
    return { out, warned: h.warned(), informed: h.informed() };
  }

  it('gone: settled with no delete and no warning', async () => {
    absence.mockResolvedValue(true);
    const r = await settle();
    expect(del).not.toHaveBeenCalled();
    expect(r.warned).toBe('');
    expect(r.informed).toContain('is already gone: nothing to delete');
    expect(r.out.unaddressed).toBe(0);
  });

  it('control: still there, kept and warned about', async () => {
    absence.mockResolvedValue(false);
    const r = await settle();
    expect(del).not.toHaveBeenCalled();
    expect(r.warned).toContain('nothing proves the resource now under its physical');
    expect(r.out.unaddressed).toBe(1);
  });
});

describe('the shared region guard (src/provisioning/resource-absence.ts)', () => {
  const client = (region: unknown) => ({ config: { region } });
  const notFound = (e: unknown) => (e as { name?: string }).name === 'NotFound';

  it('asks only through a client in the expected region', async () => {
    const probe = vi.fn().mockRejectedValue(awsError('NotFound'));
    expect(await readAbsenceInRegion(client(async () => 'us-east-1'), 'us-east-1', probe, notFound)).toBe(true);
    expect(await readAbsenceInRegion(client(async () => 'US-EAST-1'), ' us-east-1 ', probe, notFound)).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('no call: another region, an unreadable region, a region-less client, an empty expected region', async () => {
    const probe = vi.fn().mockRejectedValue(awsError('NotFound'));
    expect(await readAbsenceInRegion(client(async () => 'eu-west-1'), 'us-east-1', probe, notFound)).toBeUndefined();
    expect(
      await readAbsenceInRegion(client(async () => Promise.reject(new Error('Region is missing'))), 'us-east-1', probe, notFound)
    ).toBeUndefined();
    expect(await readAbsenceInRegion(client(undefined), 'us-east-1', probe, notFound)).toBeUndefined();
    expect(await readAbsenceInRegion(client(async () => 'us-east-1'), '', probe, notFound)).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
  });

  it('found is false, an empty exact-key answer is true, anything else is undefined; other errors throw', async () => {
    const c = client(async () => 'us-east-1');
    expect(await readAbsenceInRegion(c, 'us-east-1', async () => false, notFound)).toBe(false);
    expect(await readAbsenceInRegion(c, 'us-east-1', async () => true, notFound)).toBe(true);
    expect(await readAbsenceInRegion(c, 'us-east-1', async () => undefined, notFound)).toBeUndefined();
    await expect(
      readAbsenceInRegion(c, 'us-east-1', () => Promise.reject(awsError('AccessDenied')), notFound)
    ).rejects.toThrow('AccessDenied');
    await expect(readGlobalAbsence(() => Promise.reject(awsError('Throttling')), notFound)).rejects.toThrow(
      'Throttling'
    );
    expect(await readGlobalAbsence(() => Promise.reject(awsError('NotFound')), notFound)).toBe(true);
  });

  it('clientRegionOf reads a plain string region too and never throws', async () => {
    expect(await clientRegionOf(client('AP-NORTHEAST-1'))).toBe('ap-northeast-1');
    expect(await clientRegionOf(client(''))).toBeUndefined();
    expect(await clientRegionOf(client(() => { throw new Error('x'); }))).toBeUndefined();
  });
});
