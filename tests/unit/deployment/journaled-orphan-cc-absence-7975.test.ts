/**
 * go-to-k/cdkd#7975: a journaled Cloud Control orphan whose identifier is not
 * provably unique (a name) has no identity token to compare: Cloud Control
 * has no `resourceIdentity`. Its absence is read instead, through Cloud
 * Control `GetResource` in the stack's region, so an orphan AWS no longer
 * holds settles with no delete and no "left in AWS" warning. A resource found
 * there, any failed read and a client in another region stay unproven.
 *
 * The provider is the real `CloudControlProvider` over a fake Cloud Control
 * client, so the region guard and the error mapping in
 * `cloud-control/read.ts` are the code under test, not a stand-in.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { GetResourceCommand } from '@aws-sdk/client-cloudcontrol';

const cc = vi.hoisted(() => ({
  send: undefined as unknown as (command: unknown) => Promise<unknown>,
  region: 'us-east-1' as string | Error,
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: (command: unknown) => cc.send(command),
      config: {
        region: () => (cc.region instanceof Error ? Promise.reject(cc.region) : Promise.resolve(cc.region)),
      },
    },
  }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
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

const REGION = 'us-east-1';
const TYPE = 'AWS::AutoScaling::WarmPool';
const ASG_NAME = 'Stack-GroupASG3C6DFE3B-b97385d8eb17';

const awsError = (name: string, message = name) => Object.assign(new Error(message), { name });
const NOT_FOUND = awsError(
  'ResourceNotFoundException',
  `Resource of type '${TYPE}' with identifier '${ASG_NAME}' was not found.`
);

const warmPool = (over: Partial<FailedOperation> = {}): FailedOperation => ({
  logicalId: 'Warm',
  changeType: 'CREATE',
  resourceType: TYPE,
  physicalId: ASG_NAME,
  provisionedBy: 'cc-api',
  physicalIdRecoveredFromError: true,
  attemptedProperties: {},
  ...over,
});

let send: ReturnType<typeof vi.fn>;
let del: ReturnType<typeof vi.fn>;

function registry(provisionedBy: 'cc-api' | 'sdk' = 'cc-api') {
  const provider = new CloudControlProvider();
  provider.delete = del as never;
  return {
    getProviderFor: vi.fn(() => ({ provider, provisionedBy })),
    getProvider: vi.fn(() => provider),
  };
}

function ctxOf(over: { provisionedBy?: 'cc-api' | 'sdk'; region?: string } = {}) {
  const warn = vi.fn();
  const info = vi.fn();
  const events: Array<Record<string, unknown>> = [];
  const ctx = {
    region: over.region ?? REGION,
    logger: { debug: vi.fn(), info, warn, error: vi.fn() },
    providerRegistry: registry(over.provisionedBy),
    recordEvent: (e: Record<string, unknown>) => void events.push(e),
    foreignHolder: vi.fn(async () => undefined),
  } as unknown as RollbackExecutorContext;
  const warned = (): string => warn.mock.calls.map((c) => String(c[0])).join('\n');
  const informed = (): string => info.mock.calls.map((c) => String(c[0])).join('\n');
  return { ctx, warned, informed, events };
}

const getResourceCalls = () =>
  send.mock.calls.filter(([c]) => c instanceof GetResourceCommand).map(([c]) => (c as GetResourceCommand).input);

beforeEach(() => {
  send = vi.fn();
  cc.send = send as never;
  cc.region = REGION;
  del = vi.fn().mockResolvedValue(undefined);
  guardReadRetryDelays.sleep = async () => {};
});

afterEach(() => {
  delete guardReadRetryDelays.sleep;
});

describe('createdResourceStillThere reads a Cloud Control orphan’s absence (go-to-k/cdkd#7975)', () => {
  it('gone: GetResource answers ResourceNotFoundException in the stack’s region', async () => {
    send.mockRejectedValue(NOT_FOUND);
    expect(await createdResourceStillThere(warmPool(), ctxOf().ctx)).toBe('gone');
    // go-to-k/cdkd#7977: the not-found is confirmed by a second read.
    expect(getResourceCalls()).toEqual([
      { TypeName: TYPE, Identifier: ASG_NAME },
      { TypeName: TYPE, Identifier: ASG_NAME },
    ]);
  });

  it('gone after a throttle: the read is asked again', async () => {
    send.mockRejectedValueOnce(awsError('ThrottlingException')).mockRejectedValue(NOT_FOUND);
    expect(await createdResourceStillThere(warmPool(), ctxOf().ctx)).toBe('gone');
    expect(getResourceCalls()).toHaveLength(3);
  });

  it('unproven when the confirming read finds the resource (go-to-k/cdkd#7977)', async () => {
    send
      .mockRejectedValueOnce(NOT_FOUND)
      .mockResolvedValue({ ResourceDescription: { Identifier: ASG_NAME, Properties: '{}' } });
    expect(await createdResourceStillThere(warmPool(), ctxOf().ctx)).toBe('unproven');
    expect(getResourceCalls()).toHaveLength(2);
  });

  it('unproven when the resource is there: existence is not identity', async () => {
    send.mockResolvedValue({ ResourceDescription: { Identifier: ASG_NAME, Properties: '{}' } });
    expect(await createdResourceStillThere(warmPool(), ctxOf().ctx)).toBe('unproven');
    expect(getResourceCalls()).toHaveLength(1);
  });

  it.each([
    ['access denied', awsError('AccessDeniedException')],
    ['a handler failure', awsError('GeneralServiceException')],
    ['an unsupported type', awsError('UnsupportedActionException')],
    ['a throttle that never clears', awsError('ThrottlingException')],
  ])('unproven on %s', async (_label, error) => {
    send.mockRejectedValue(error);
    expect(await createdResourceStillThere(warmPool(), ctxOf().ctx)).toBe('unproven');
  });

  it('unproven, asking nothing, when the Cloud Control client is in another region', async () => {
    cc.region = 'us-west-2';
    send.mockRejectedValue(NOT_FOUND);
    expect(await createdResourceStillThere(warmPool(), ctxOf().ctx)).toBe('unproven');
    expect(send).not.toHaveBeenCalled();
  });

  it('unproven, asking nothing, when the client region cannot be read or the stack names none', async () => {
    send.mockRejectedValue(NOT_FOUND);
    cc.region = new Error('Region is missing');
    expect(await createdResourceStillThere(warmPool(), ctxOf().ctx)).toBe('unproven');
    cc.region = REGION;
    expect(await createdResourceStillThere(warmPool(), ctxOf({ region: '' }).ctx)).toBe('unproven');
    expect(send).not.toHaveBeenCalled();
  });

  it('asks nothing when the record no longer routes to Cloud Control', async () => {
    send.mockRejectedValue(NOT_FOUND);
    expect(await createdResourceStillThere(warmPool(), ctxOf({ provisionedBy: 'sdk' }).ctx)).toBe('unproven');
    expect(send).not.toHaveBeenCalled();
  });

  it('asks Cloud Control nothing for an SDK-routed orphan (its id is not a Cloud Control identifier), nor for a unique one', async () => {
    send.mockRejectedValue(NOT_FOUND);
    const sdkOp = warmPool({ provisionedBy: 'sdk', resourceType: 'AWS::SQS::Queue' });
    expect(await createdResourceStillThere(sdkOp, ctxOf().ctx)).toBe('unproven');
    expect(await createdResourceStillThere(warmPool({ createdIdentifierUnique: true }), ctxOf().ctx)).toBe(
      'proven'
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('gives no answer for a read that does not answer within its bound', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      send.mockImplementation(() => new Promise<never>(() => {}));
      const pending = readOrphanAbsence(
        ctxOf().ctx.providerRegistry,
        { resourceType: TYPE, physicalId: ASG_NAME, provisionedBy: 'cc-api' },
        REGION
      );
      await vi.advanceTimersByTimeAsync(RESOURCE_IDENTITY_TIMEOUT_MS);
      expect(await pending).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers RESOURCE_NOT_FOUND directly for a gone identifier', async () => {
    send.mockRejectedValue(NOT_FOUND);
    expect(
      await readOrphanAbsence(ctxOf().ctx.providerRegistry, { resourceType: TYPE, physicalId: ASG_NAME, provisionedBy: 'cc-api' }, REGION)
    ).toBe(RESOURCE_NOT_FOUND);
  });
});

describe('the destroy / rollback replay settles a gone Cloud Control orphan (go-to-k/cdkd#7975)', () => {
  it('no delete, no "left in AWS" warning, nothing kept', async () => {
    send.mockRejectedValue(NOT_FOUND);
    const h = ctxOf();
    const result = await replayFailedOperations([warmPool()], {}, 'S', h.ctx, {});
    expect(del).not.toHaveBeenCalled();
    expect(h.warned()).toBe('');
    expect(h.informed()).toContain(`Warm (${TYPE}) is already gone`);
    expect(result).toMatchObject({ skipped: 0, warnings: 0, failures: 0, remainingFailedOps: [] });
    expect(h.events.map((e) => e['eventType'])).toEqual(['ROLLBACK_RESOURCE_SUCCEEDED']);
  });

  it('control: one Cloud Control still holds is kept with the warning, as before', async () => {
    send.mockResolvedValue({ ResourceDescription: { Identifier: ASG_NAME, Properties: '{}' } });
    const h = ctxOf();
    const result = await replayFailedOperations([warmPool()], {}, 'S', h.ctx, {});
    expect(del).not.toHaveBeenCalled();
    expect(h.warned()).toContain('Skipping failed CREATE of Warm');
    expect(h.warned()).toContain('nothing proves the resource now under that id');
    expect(result.skipped).toBe(1);
  });
});

describe('the success settle drops a gone Cloud Control orphan (go-to-k/cdkd#7975)', () => {
  async function settle() {
    const h = ctxOf();
    const journal = {
      journalVersion: 1,
      stackName: 'S',
      region: REGION,
      segments: [
        { timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [], failedOperations: [warmPool()] },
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
    send.mockRejectedValue(NOT_FOUND);
    const r = await settle();
    expect(del).not.toHaveBeenCalled();
    expect(r.warned).toBe('');
    expect(r.informed).toContain('is already gone: nothing to delete');
    expect(r.out.unaddressed).toBe(0);
  });

  it('control: still there, kept and warned about', async () => {
    send.mockResolvedValue({ ResourceDescription: { Identifier: ASG_NAME, Properties: '{}' } });
    const r = await settle();
    expect(del).not.toHaveBeenCalled();
    expect(r.warned).toContain('nothing proves the resource now under its physical');
    expect(r.out.unaddressed).toBe(1);
  });
});
