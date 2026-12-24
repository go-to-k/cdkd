/**
 * go-to-k/cdkd#8464: a rollback revert restoring a record that OMITS a name
 * an earlier failed update left unsettled. A keep-on-removal restore sends the
 * value AWS held after that record's deploy (`restoredObservedProperties`,
 * `s3-bucket/accelerate-restore.ts`), yet the settle proof treated the revert
 * as a removal and proved it by the call, so a read still showing the forward
 * value settled. The proof now compares the read with that snapshot, on both
 * revert arms; the shared proof's own cases follow.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  unsettledAfterUpdate,
  withUnprovenUnsettled,
} from '../../../src/deployment/unsettled-convergence.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { ResourceState } from '../../../src/types/state.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const ENC = 'DeliveryStreamEncryptionConfigurationInput';

function res(overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys',
    resourceType: TYPE,
    properties: { DeliveryStreamName: 'phys' },
    attributes: {},
    dependencies: [],
    ...overrides,
  };
}

const silentLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => silentLogger,
} as unknown as RollbackExecutorContext['logger'];

function ctxWith(update: unknown, hooks: Record<string, unknown> = {}): RollbackExecutorContext {
  return {
    region: 'us-east-1',
    logger: silentLogger,
    providerRegistry: {
      getProviderFor: () => ({ provider: { update, ...hooks } }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: vi.fn(),
  };
}

type Bag = Record<string, unknown>;

/** AWS holds `before` until update() runs, then `after`. */
function aws(before: Bag, after: Bag) {
  let live = before;
  return {
    update: vi.fn(async () => {
      live = after;
      return { physicalId: 'phys', wasReplaced: false };
    }),
    hooks: { readCurrentState: async () => ({ ...live }) },
  };
}

const BASE = { DeliveryStreamName: 'phys' };
const FORWARD = { ...BASE, Note: 'forward' };
/** The restored record omits Note; AWS held `kept` after its deploy. */
const restoredRecord = (observed: Bag | undefined) =>
  res({ properties: { ...BASE }, ...(observed !== undefined && { observedProperties: observed }) });

const CASES: Array<[string, Bag | undefined, Bag, string[] | undefined]> = [
  ['kept while the read still shows the forward value', { ...BASE, Note: 'kept' }, FORWARD, ['Note']],
  ['cleared once the read shows the restored snapshot value', { ...BASE, Note: 'kept' }, { ...BASE, Note: 'kept' }, undefined],
  ['cleared once the read shows nothing there', { ...BASE, Note: 'kept' }, BASE, undefined],
  ['proven by the call when the read shows an out-of-band value, neither forward nor snapshot', { ...BASE, Note: 'kept' }, { ...BASE, Note: 'oob' }, undefined],
  ['proven by the call with no snapshot of the name, as before', BASE, FORWARD, undefined],
  ['proven by the call with a redacted snapshot', { ...BASE, Note: '***' }, FORWARD, undefined],
];

describe('a rollback revert of a removal compares the read with the restored snapshot (go-to-k/cdkd#8464)', () => {
  it.each(CASES)('--revert-failed: %s', async (_l, observed, after, expected) => {
    const f = aws(FORWARD, after);
    const state = { S: res({ properties: { ...FORWARD }, unsettledProperties: ['Note'] }) };
    const ops = [
      {
        logicalId: 'S',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys',
        previousState: restoredRecord(observed),
        attemptedProperties: { ...FORWARD },
      } as unknown as FailedOperation,
    ];
    await replayFailedOperations(ops, state, 'stack', ctxWith(f.update, f.hooks));
    expect(f.update).toHaveBeenCalledOnce();
    expect(state.S.unsettledProperties).toEqual(expected);
  });

  it.each(CASES)('revert of a completed UPDATE: %s', async (_l, observed, after, expected) => {
    const f = aws(FORWARD, after);
    const ops = [
      {
        logicalId: 'S',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys',
        previousState: { ...restoredRecord(observed), unsettledProperties: ['Note'] },
      } as unknown as CompletedOperation,
    ];
    const state = { S: res({ properties: { ...FORWARD } }) };
    await replayRollback(ops, state, 'stack', ctxWith(f.update, f.hooks));
    // Kept means the revert left it, so one more update puts the snapshot value back.
    expect(f.update).toHaveBeenCalledTimes(expected === undefined ? 1 : 2);
    expect(state.S.unsettledProperties).toEqual(expected);
  });
});

describe('--revert-failed reads the forward value from the attempted bag (go-to-k/cdkd#8464)', () => {
  it('a failed record that kept the old values still keeps the name while the read shows the attempted one', async () => {
    const f = aws(FORWARD, FORWARD);
    // The failed update's record keeps its old values plus the mark; only
    // the journaled attempted bag holds what the update sent.
    const state = { S: res({ properties: { ...BASE }, unsettledProperties: ['Note'] }) };
    const ops = [
      {
        logicalId: 'S',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys',
        previousState: restoredRecord({ ...BASE, Note: 'kept' }),
        attemptedProperties: { ...FORWARD },
      } as unknown as FailedOperation,
    ];
    await replayFailedOperations(ops, state, 'stack', ctxWith(f.update, f.hooks));
    expect(state.S.unsettledProperties).toEqual(['Note']);
  });
});

describe('a kept removal keeps the restored snapshot as its drift baseline (go-to-k/cdkd#8464)', () => {
  it('the record holds the snapshot value, not the unconfirmed read the refresh took', async () => {
    const f = aws(FORWARD, FORWARD);
    const ops = [
      {
        logicalId: 'S',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys',
        previousState: { ...restoredRecord({ ...BASE, Note: 'kept' }), unsettledProperties: ['Note'] },
      } as unknown as CompletedOperation,
    ];
    const state = { S: res({ properties: { ...FORWARD } }) };
    await replayRollback(ops, state, 'stack', ctxWith(f.update, f.hooks));
    expect(state.S.unsettledProperties).toEqual(['Note']);
    expect(state.S.observedProperties?.['Note']).toBe('kept');
  });
});

describe('the shared proof over a removed name with a restored snapshot (go-to-k/cdkd#8464)', () => {
  const proof = (
    provider: ResourceProvider,
    live: Bag,
    restoredObserved?: Bag,
    forwardProperties: Bag = live
  ) =>
    unsettledAfterUpdate({
      provider: Object.assign(Object.create(provider) as ResourceProvider, {
        readCurrentState: async () => live,
      }),
      logicalId: 'S',
      physicalId: 'phys',
      resourceType: TYPE,
      recordedProperties: {},
      names: new Set(['Note']),
      desired: { ...BASE },
      restoredObserved,
      forwardProperties,
    });
  const sdk = {} as ResourceProvider;

  it('no snapshot (a deploy) proves it by the call, as before', async () => {
    await expect(proof(sdk, FORWARD)).resolves.toEqual([]);
  });

  it("the provider's verdict decides first, either way", async () => {
    const verdict = (v: boolean) => ({ unsettledValueSettled: () => v }) as unknown as ResourceProvider;
    await expect(proof(verdict(true), FORWARD, { Note: 'kept' })).resolves.toEqual([]);
    await expect(proof(verdict(false), { Note: 'kept' }, { Note: 'kept' })).resolves.toEqual(['Note']);
  });

  it('no forward value of the name (the forward update did not send it) proves it by the call', async () => {
    await expect(proof(sdk, FORWARD, { Note: 'kept' }, BASE)).resolves.toEqual([]);
  });

  it('a member the read adds beyond the snapshot is not the snapshot', async () => {
    await expect(proof(sdk, { Note: { A: 1, B: 2 } }, { Note: { A: 1 } })).resolves.toEqual(['Note']);
    await expect(proof(sdk, { Note: { A: 1 } }, { Note: { A: 1 } })).resolves.toEqual([]);
  });

  it('a Cloud Control provider confirmed its removals itself: the snapshot is not read', async () => {
    const cc = Object.create(CloudControlProvider.prototype) as ResourceProvider;
    await expect(proof(cc, FORWARD, { Note: 'kept' })).resolves.toEqual([]);
  });
});

describe('only a name the snapshot comparison kept takes the snapshot as its baseline (go-to-k/cdkd#8464)', () => {
  const kept = (provider: Record<string, unknown>, desired: Bag) =>
    withUnprovenUnsettled(
      res({ properties: { ...BASE }, observedProperties: { ...BASE, Note: 'read' } }),
      {
        provider: {
          readCurrentState: async () => ({ ...BASE, Note: 'read' }),
          ...provider,
        } as unknown as ResourceProvider,
        logicalId: 'S',
        physicalId: 'phys',
        resourceType: TYPE,
        recordedProperties: {},
        names: new Set(['Note']),
        desired,
        restoredObserved: { ...BASE, Note: 'kept' },
        forwardProperties: { ...BASE, Note: 'read' },
      },
      () => undefined
    );

  it("a removal the provider's verdict kept keeps the read as its baseline", async () => {
    const record = await kept({ unsettledValueSettled: () => false }, { ...BASE });
    expect(record.unsettledProperties).toEqual(['Note']);
    expect(record.observedProperties?.['Note']).toBe('read');
  });

  it('a declared name kept unsettled keeps the read as its baseline', async () => {
    const record = await kept({}, { ...BASE, Note: 'wanted' });
    expect(record.unsettledProperties).toEqual(['Note']);
    expect(record.observedProperties?.['Note']).toBe('read');
  });
});
