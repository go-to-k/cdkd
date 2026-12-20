/**
 * go-to-k/cdkd#8695: a rollback revert of a Cloud Control update that moved a
 * record set's identifier moves it back; the proof read of what the record
 * names unsettled must address the id the revert left, not the forward one
 * (which no longer exists).
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayFailedOperations,
  replayRollback,
  type FailedOperation,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import { markMovedIdentifier } from '../../../src/provisioning/cloud-control/moved-identifier.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TYPE = 'AWS::Route53::RecordSet';
const ZONE = 'Z0000000000000000001';
const NAME = 'w.rb8695.example.com.';
const SIMPLE = { HostedZoneId: ZONE, Name: NAME, Type: 'A', TTL: '60', ResourceRecords: ['192.0.2.1'] };
const WEIGHTED = { ...SIMPLE, SetIdentifier: 'w1', Weight: 10 };
const OLD_ID = `${NAME}|${ZONE}|A|w1`;
const MOVED_ID = `${NAME}|${ZONE}|A|`;

const warnings: string[] = [];
const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn((m: string) => warnings.push(m)),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

const record = (physicalId: string, properties: Record<string, unknown>, extra = {}) =>
  ({
    physicalId,
    resourceType: TYPE,
    provisionedBy: 'cc-api',
    properties,
    attributes: {},
    dependencies: [],
    ...extra,
  }) as ResourceState;

describe('rollback revert of a moved Cloud Control identifier (#8695)', () => {
  it('reads the unsettled proof at the id the revert moved back to', async () => {
    // AWS: the record lives at the forward-moved id until the revert moves it back.
    const live = new Map<string, Record<string, unknown>>([[MOVED_ID, { ...SIMPLE }]]);
    const readsAfterRevert: string[] = [];
    let reverted = false;
    const provider = {
      update: vi.fn(async (_l: string, id: string, _t: string, desired: Record<string, unknown>) => {
        const model = live.get(id);
        if (model === undefined) throw new Error(`NotFound: ${id}`);
        live.delete(id);
        live.set(OLD_ID, { ...desired });
        reverted = true;
        return { physicalId: OLD_ID, wasReplaced: false };
      }),
      readCurrentState: vi.fn(async (id: string) => {
        if (reverted) readsAfterRevert.push(id);
        return live.get(id);
      }),
    };
    const ctx: RollbackExecutorContext = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
      recordEvent: vi.fn(),
    };
    const ops = [
      {
        logicalId: 'RW',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: MOVED_ID,
        provisionedBy: 'cc-api',
        // As the engine journals an in-place update (#4615).
        wasReplaced: false,
        previousState: record(OLD_ID, WEIGHTED, { unsettledProperties: ['SetIdentifier'] }),
      } as unknown as CompletedOperation,
    ];
    const state = { RW: record(MOVED_ID, SIMPLE) };
    const result = await replayRollback(ops, state, 'stack', ctx);
    expect(result.failures).toBe(0);
    expect(provider.update.mock.calls[0]![1]).toBe(MOVED_ID);
    expect(readsAfterRevert.length).toBeGreaterThan(0);
    expect(readsAfterRevert.filter((id) => id === MOVED_ID)).toEqual([]);
    expect(state.RW.physicalId).toBe(OLD_ID);
    expect(state.RW).not.toHaveProperty('unsettledProperties');
    expect(warnings.filter((m) => m.includes('does not yet show'))).toEqual([]);
  });
});

/** A revert whose send moved the identifier, then failed (#8701). */
function movingFailure(): Error {
  return markMovedIdentifier(new Error('the #8098 bound gave up'), 'RW', TYPE, OLD_ID);
}

function ctxOf(provider: Record<string, unknown>): RollbackExecutorContext {
  return {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: vi.fn(),
  };
}

describe('a rollback revert that moved the identifier and then failed (#8701)', () => {
  it('the completed-op revert records the id it moved to', async () => {
    const provider = {
      update: vi.fn(async () => {
        throw movingFailure();
      }),
      readCurrentState: vi.fn(async () => ({ ...SIMPLE })),
    };
    const ops = [
      {
        logicalId: 'RW',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: MOVED_ID,
        provisionedBy: 'cc-api',
        wasReplaced: false,
        previousState: record(OLD_ID, WEIGHTED),
      } as unknown as CompletedOperation,
    ];
    const state = { RW: record(MOVED_ID, SIMPLE) };
    const result = await replayRollback(ops, state, 'stack', ctxOf(provider));
    expect(result.failures).toBe(1);
    expect(state.RW.physicalId).toBe(OLD_ID);
    expect(state.RW.properties?.['SetIdentifier']).toBe('w1');
  });

  it('the --revert-failed revert records the id it moved to', async () => {
    const provider = {
      update: vi.fn(async () => {
        throw movingFailure();
      }),
      readCurrentState: vi.fn(async () => ({ ...SIMPLE })),
    };
    const failed = [
      {
        logicalId: 'RW',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: MOVED_ID,
        provisionedBy: 'cc-api',
        previousState: record(OLD_ID, WEIGHTED),
        attemptedProperties: SIMPLE,
      } as unknown as FailedOperation,
    ];
    const state = { RW: record(MOVED_ID, SIMPLE) };
    await replayFailedOperations(failed, state, 'stack', ctxOf(provider));
    expect(provider.update).toHaveBeenCalled();
    expect(state.RW.physicalId).toBe(OLD_ID);
  });
});

describe('a successful --revert-failed of a moved failure (#8701 review)', () => {
  it('records the id the revert moved the record back to', async () => {
    const live = new Map<string, Record<string, unknown>>([[MOVED_ID, { ...SIMPLE }]]);
    const reads: string[] = [];
    const provider = {
      update: vi.fn(async (_l: string, id: string, _t: string, desired: Record<string, unknown>) => {
        if (!live.delete(id)) throw new Error(`NotFound: ${id}`);
        live.set(OLD_ID, { ...desired });
        return { physicalId: OLD_ID, wasReplaced: false };
      }),
      readCurrentState: vi.fn(async (id: string) => {
        reads.push(id);
        return live.get(id);
      }),
    };
    const failed = [
      {
        logicalId: 'RW',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: MOVED_ID,
        provisionedBy: 'cc-api',
        previousState: record(OLD_ID, WEIGHTED),
        attemptedProperties: SIMPLE,
      } as unknown as FailedOperation,
    ];
    const state = {
      RW: record(MOVED_ID, SIMPLE, { unsettledProperties: ['SetIdentifier', 'Weight'] }),
    };
    warnings.length = 0;
    const result = await replayFailedOperations(failed, state, 'stack', ctxOf(provider));
    expect(result.failures).toBe(0);
    expect(provider.update.mock.calls[0]![1]).toBe(MOVED_ID);
    expect(state.RW.physicalId).toBe(OLD_ID);
    expect(warnings.filter((m) => m.includes('does not yet show'))).toEqual([]);
  });
});

describe('an SDK record reverted through Cloud Control (#6976) keeps its SDK id (#8701 review)', () => {
  it('records no Cloud Control identifier on an SDK record', async () => {
    const SDK_ID = `${ZONE}|${NAME}|A`;
    const provider = {
      update: vi.fn(async () => ({ physicalId: OLD_ID, wasReplaced: false })),
      readCurrentState: vi.fn(async () => ({ ...WEIGHTED })),
    };
    const ops = [
      {
        logicalId: 'RW',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: SDK_ID,
        provisionedBy: 'sdk',
        wasReplaced: false,
        previousState: record(SDK_ID, { ...WEIGHTED, TTL: '300' }, { provisionedBy: 'sdk' }),
      } as unknown as CompletedOperation,
    ];
    const state = { RW: record(SDK_ID, WEIGHTED, { provisionedBy: 'sdk' }) };
    await replayRollback(ops, state, 'stack', ctxOf(provider));
    expect(provider.update).toHaveBeenCalled();
    expect(state.RW.physicalId).toBe(SDK_ID);
  });
});

describe('a revert of an SDK record through Cloud Control that moved it, then failed (go-to-k/cdkd#8704)', () => {
  // The forward update renamed the record; the revert renames it back.
  const RENAMED = 'w2.rb8695.example.com.';
  const SDK_OLD = `${ZONE}|${NAME}|A`;
  const SDK_RENAMED = `${ZONE}|${RENAMED}|A`;
  const RENAMED_PROPS = { ...WEIGHTED, Name: RENAMED };
  const sdkRecord = (physicalId: string, properties: Record<string, unknown>) =>
    record(physicalId, properties, { provisionedBy: 'sdk' });
  const failingRevert = () => ({
    update: vi.fn(async (_l: string, _id: string) => {
      throw markMovedIdentifier(new Error('the #8098 bound gave up'), 'RW', TYPE, OLD_ID);
    }),
    readCurrentState: vi.fn(async () => ({ ...WEIGHTED })),
  });

  it('the completed-op revert records the SDK id at the values it moved back to', async () => {
    const provider = failingRevert();
    const ops = [
      {
        logicalId: 'RW',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: SDK_RENAMED,
        provisionedBy: 'sdk',
        wasReplaced: false,
        previousState: sdkRecord(SDK_OLD, WEIGHTED),
      } as unknown as CompletedOperation,
    ];
    const state = { RW: sdkRecord(SDK_RENAMED, RENAMED_PROPS) };
    const result = await replayRollback(ops, state, 'stack', ctxOf(provider));
    expect(provider.update.mock.calls[0]?.[1]).toBe(`${RENAMED}|${ZONE}|A|w1`);
    expect(result.failures).toBe(1);
    expect(state.RW.provisionedBy).toBe('sdk');
    expect(state.RW.physicalId).toBe(SDK_OLD);
    expect(state.RW.properties?.['Name']).toBe(NAME);
  });

  it('--revert-failed of the failed move addresses the live record through its SDK provider', async () => {
    // The record the forward failure left (#8704): the SDK id at the moved values.
    const provider = {
      update: vi.fn(async () => ({ physicalId: SDK_OLD, wasReplaced: true })),
      readCurrentState: vi.fn(async () => ({ ...WEIGHTED })),
    };
    const failed = [
      {
        logicalId: 'RW',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: SDK_RENAMED,
        provisionedBy: 'sdk',
        previousState: sdkRecord(SDK_OLD, WEIGHTED),
        attemptedProperties: RENAMED_PROPS,
      } as unknown as FailedOperation,
    ];
    const state = { RW: sdkRecord(SDK_RENAMED, RENAMED_PROPS) };
    const ctx = {
      ...ctxOf(provider),
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
    const result = await replayFailedOperations(failed, state, 'stack', ctx);
    expect(result.failures).toBe(0);
    expect((provider.update.mock.calls[0] as unknown[] | undefined)?.[1]).toBe(SDK_RENAMED);
    expect(state.RW.provisionedBy).toBe('sdk');
    expect(state.RW.physicalId).toBe(SDK_OLD);
  });
});
