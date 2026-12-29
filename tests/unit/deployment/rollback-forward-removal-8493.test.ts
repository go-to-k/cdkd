/**
 * go-to-k/cdkd#8493: a Cloud Control rollback revert re-adding a property the
 * forward update REMOVED names it unsettled for that revert, so the Cloud
 * Control update re-sends and confirms it (#8098's late-apply confirmation):
 * #7099's detector leaves a removal out, so a lagging removal is recorded
 * applied, the re-add is a handler no-op, and the removal lands after it.
 * Both revert arms are driven; the confirmation itself is pinned in
 * `tests/unit/provisioning/cloud-control-unsettled-removal-8464.test.ts`.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { noEarlierAttempt } from '../../../src/deployment/deploy-engine/rollback/perform.js';
import { withForwardRemovals } from '../../../src/deployment/rollback-executor/forward-removals.js';
import type { ResourceState } from '../../../src/types/state.js';
import type { UpdateContext } from '../../../src/types/resource.js';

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

function ctxWith(
  update: unknown,
  hooks: Record<string, unknown> = {},
  provisionedBy = 'cc-api'
): RollbackExecutorContext {
  return {
    region: 'us-east-1',
    logger: silentLogger,
    providerRegistry: {
      getProviderFor: () => ({ provider: { update, ...hooks }, provisionedBy }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: vi.fn(),
  };
}

type Bag = Record<string, unknown>;

const BASE: Bag = { DeliveryStreamName: 'phys' };
const WITH: Bag = { ...BASE, Note: 'a' };

/** The context the revert's update() got. */
function capture() {
  const seen: { context?: UpdateContext } = {};
  const update = vi.fn(async (...args: unknown[]) => {
    seen.context = args[5] as UpdateContext;
    return { physicalId: 'phys', wasReplaced: false };
  });
  return { seen, update };
}

describe('a Cloud Control revert of a forward removal confirms the re-add (go-to-k/cdkd#8493)', () => {
  it.each([
    ['cc-api', ['Note']],
    ['sdk', undefined],
  ])('revert of a completed UPDATE routed %s', async (via, expected) => {
    const { seen, update } = capture();
    const ops = [
      {
        logicalId: 'S',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys',
        previousState: res({ properties: { ...WITH } }),
      } as unknown as CompletedOperation,
    ];
    const state = { S: res({ properties: { ...BASE } }) };
    await replayRollback(ops, state, 'stack', ctxWith(update, {}, via));
    expect(update).toHaveBeenCalledOnce();
    expect(seen.context?.unsettledProperties === undefined ? undefined : [...seen.context.unsettledProperties]).toEqual(expected);
  });

  it.each([
    ['cc-api', ['Note']],
    ['sdk', undefined],
  ])('--revert-failed routed %s reads the forward side from the attempted bag', async (via, expected) => {
    const { seen, update } = capture();
    const ops = [
      {
        logicalId: 'S',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys',
        previousState: res({ properties: { ...WITH } }),
        // The failed record kept its old values; the attempted bag removed Note.
        attemptedProperties: { ...BASE },
      } as unknown as FailedOperation,
    ];
    const state = { S: res({ properties: { ...WITH } }) };
    await replayFailedOperations(ops, state, 'stack', ctxWith(update, {}, via));
    expect(update).toHaveBeenCalledOnce();
    expect(seen.context?.unsettledProperties === undefined ? undefined : [...seen.context.unsettledProperties]).toEqual(expected);
  });

  it("a name the record already names unsettled keeps its items beside the forward removal", async () => {
    const { seen, update } = capture();
    const ops = [
      {
        logicalId: 'S',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys',
        previousState: res({ properties: { ...WITH, Other: 'x' }, unsettledProperties: ['Other'] }),
      } as unknown as CompletedOperation,
    ];
    const state = { S: res({ properties: { ...BASE, Other: 'y' } }) };
    await replayRollback(ops, state, 'stack', ctxWith(update));
    expect([...(seen.context?.unsettledProperties ?? [])].sort()).toEqual(['Note', 'Other']);
  });
});

describe('attemptsKnown: the names a rollback can account for (go-to-k/cdkd#9303)', () => {
  const marked = { unsettledProperties: ['Note'] };
  const NEW: Bag = { ...BASE, Note: 'b' };
  const op = (extra: Bag): Bag => ({
    logicalId: 'S', changeType: 'UPDATE', resourceType: TYPE, physicalId: 'phys', ...extra,
  });
  const known = (context: UpdateContext | undefined) => [...(context?.attemptsKnown ?? [])];

  const own = (update: unknown): RollbackExecutorContext => ({ ...ctxWith(update), ownsEveryAttempt: () => true });

  it.each([
    ['the update removed it', { previousState: res({ properties: WITH }) }, res({ properties: BASE }), ['Note']],
    ['the update left it unsettled and the journal holds what it sent', { previousState: res({ properties: WITH }), forwardUnsettledValues: { Note: 'b' } }, res({ properties: WITH, ...marked }), ['Note']],
    ['the update left it unsettled and nothing says what it sent', { previousState: res({ properties: WITH }) }, res({ properties: WITH, ...marked }), []],
    ['the restored record already marked it', { previousState: res({ properties: WITH, ...marked }) }, res({ properties: NEW }), []],
    ['the restored record marked it and the update removed it', { previousState: res({ properties: WITH, ...marked }) }, res({ properties: BASE }), []],
  ] as [string, Bag, ResourceState, string[]][])('revert of a completed update: %s', async (_why, extra, current, expected) => {
    const { seen, update } = capture();
    await replayRollback([op(extra) as unknown as CompletedOperation], { S: current }, 'stack', own(update));
    expect(update).toHaveBeenCalledOnce();
    expect(known(seen.context)).toEqual(expected);
  });

  it.each([
    ['the attempt is journaled', { previousState: res({ properties: WITH }), attemptedProperties: BASE }, ['Note']],
    ['the attempt is unknown', { previousState: res({ properties: WITH }) }, []],
    ['the restored record already marked it', { previousState: res({ properties: WITH, ...marked }), attemptedProperties: BASE }, []],
    ['its marks were lost', { previousState: res({ properties: WITH }), attemptedProperties: BASE, ownUpdateMarked: true }, [], res({ properties: WITH })],
  ] as [string, Bag, string[], ResourceState?][])('revert of a failed update by its own deploy: %s', async (_why, extra, expected, current = res({ properties: WITH, ...marked })) => {
    const { seen, update } = capture();
    await replayFailedOperations([op(extra) as unknown as FailedOperation], { S: current }, 'stack', own(update), {
      previousFromRecord: new Map([['S', { names: new Set(['Note']), items: new Map(), lateSuccess: false }]]),
    });
    expect(update).toHaveBeenCalledOnce();
    expect(known(seen.context)).toEqual(expected);
  });

  it('knows nothing in `cdkd rollback`, where a newer deploy may have sent another value', async () => {
    const previousState = res({ properties: WITH });
    const later = res({ properties: WITH, ...marked });
    const failed = capture();
    await replayFailedOperations([op({ previousState, attemptedProperties: BASE }) as unknown as FailedOperation], { S: later }, 'stack', ctxWith(failed.update));
    const completed = capture();
    await replayRollback([op({ previousState, forwardUnsettledValues: { Note: 'b' } }) as unknown as CompletedOperation], { S: later }, 'stack', ctxWith(completed.update));
    for (const { seen, update } of [failed, completed]) {
      expect(update).toHaveBeenCalledOnce();
      expect(known(seen.context)).toEqual([]);
    }
  });

  it('a deploy owns every attempt only when no journal it started with names the resource', () => {
    const at = (segments: unknown) => noEarlierAttempt('S', (() => segments) as never);
    expect(at(undefined)).toBe(true);
    expect(at([{ operations: [{ logicalId: 'T' }] }])).toBe(true);
    expect(at([{ operations: [{ logicalId: 'S' }] }])).toBe(false);
    expect(at([{ operations: [], failedOperations: [{ logicalId: 'S' }] }])).toBe(false);
    expect(at(null)).toBe(false);
    expect(noEarlierAttempt('S', undefined)).toBe(false);
  });

  it('only the rollback sets it, and only a deploy vouches for it', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '../../../src');
    const sources = (readdirSync(root, { recursive: true }) as string[])
      .filter((file) => file.endsWith('.ts'))
      .map((file) => ({ file, text: readFileSync(join(root, file), 'utf8') }));
    const settersOf = (name: string) =>
      sources
        .filter(({ text }) => text.includes(name) && new RegExp(`\\b${name}:`).test(text))
        .map(({ file }) => file)
        .sort();
    expect(settersOf('attemptsKnown')).toEqual(['deployment/rollback-executor/forward-removals.ts']);
    expect(settersOf('ownsEveryAttempt')).toEqual(['deployment/deploy-engine/rollback/perform.ts']);
  }, 60_000);
});

const rec = (properties: Bag | undefined, extra: Partial<ResourceState> = {}): ResourceState =>
  res({ properties: properties as ResourceState['properties'], ...extra });

describe('the post-update proof covers the forward-removed name (go-to-k/cdkd#8493)', () => {
  /** AWS shows `after` once update() ran. */
  const aws = (after: Bag) => {
    let live: Bag = { ...BASE };
    return {
      update: vi.fn(async () => {
        live = after;
        return { physicalId: 'phys', wasReplaced: false };
      }),
      hooks: { readCurrentState: async () => ({ ...live }) },
    };
  };

  it('revert of a completed UPDATE: a re-add the read shows otherwise stays unsettled', async () => {
    const f = aws({ ...BASE, Note: 'other' });
    const ops = [
      {
        logicalId: 'S',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys',
        previousState: res({ properties: { ...WITH } }),
      } as unknown as CompletedOperation,
    ];
    const state = { S: res({ properties: { ...BASE } }) };
    await replayRollback(ops, state, 'stack', ctxWith(f.update, f.hooks));
    expect(state.S.unsettledProperties).toEqual(['Note']);
  });

  it('--revert-failed: a re-add the read shows otherwise stays unsettled', async () => {
    const f = aws({ ...BASE, Note: 'other' });
    const ops = [
      {
        logicalId: 'S',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys',
        previousState: res({ properties: { ...WITH } }),
        attemptedProperties: { ...BASE },
      } as unknown as FailedOperation,
    ];
    const state = { S: res({ properties: { ...WITH } }) };
    await replayFailedOperations(ops, state, 'stack', ctxWith(f.update, f.hooks));
    expect(state.S.unsettledProperties).toEqual(['Note']);
  });
});

describe('withForwardRemovals (go-to-k/cdkd#8493)', () => {
  it('names the keys a Cloud Control snapshot proves the read returns, never an SDK one or an omitted key', () => {
    const observed = { ...WITH, Empty: '', Omitted: 'o' };
    const cc = rec(WITH, { provisionedBy: 'cc-api', observedProperties: observed, ccReadModelOmittedKeys: ['Omitted'] });
    expect([...(withForwardRemovals({}, cc, BASE, 'cc-api').restoredReadModelKeys ?? [])].sort()).toEqual(['DeliveryStreamName', 'Note']);
    const heldUnsettled = rec(WITH, {
      provisionedBy: 'cc-api',
      observedProperties: observed,
      unsettledProperties: ['Note'],
    });
    expect(withForwardRemovals({}, heldUnsettled, BASE, 'cc-api').restoredReadModelKeys?.has('Note')).toBe(false);
    const sdk = rec(WITH, { provisionedBy: 'sdk', observedProperties: observed });
    expect(withForwardRemovals({}, sdk, BASE, 'cc-api').restoredReadModelKeys).toBeUndefined();
  });

  it('never names a removal the forward update did not send (a measured omitRemoval row, go-to-k/cdkd#8797)', () => {
    // Lightsail Instance `Networking`: kept by CloudFormation, left out of the forward patch.
    const restored: ResourceState = {
      ...rec({ InstanceName: 'i', Networking: { Ports: [{ FromPort: 22, ToPort: 22, Protocol: 'tcp' }] }, Note: 'n' }),
      resourceType: 'AWS::Lightsail::Instance',
    };
    const out = withForwardRemovals({}, restored, { InstanceName: 'i' }, 'cc-api');
    expect(out.unsettledProperties).toEqual(new Set(['Note']));
    // Only the unsent removal: nothing to confirm, the context is unchanged.
    const onlyUnsent = { ...restored, properties: { InstanceName: 'i', Networking: { Ports: [] } } };
    expect(withForwardRemovals({}, onlyUnsent, { InstanceName: 'i' }, 'cc-api')).toEqual({});
    // A value holding read-only members only: the update drops it, no remove is sent.
    const readOnlyOnly = { ...restored, properties: { InstanceName: 'i', Location: { RegionName: 'us-east-1' }, Note: 'n' } };
    expect(withForwardRemovals({}, readOnlyOnly, { InstanceName: 'i' }, 'cc-api').unsettledProperties).toEqual(new Set(['Note']));
  });

  it('adds each name the restored record declares and the forward bag omits, Cloud Control only', () => {
    expect(withForwardRemovals({}, rec(WITH), BASE, 'cc-api').unsettledProperties).toEqual(new Set(['Note']));
    expect(withForwardRemovals({}, rec(WITH), BASE, 'sdk')).toEqual({});
    expect(withForwardRemovals({}, rec(WITH), BASE, undefined)).toEqual({});
  });

  it('leaves Tags (merge semantics), a null on either side read as absent, and missing bags', () => {
    expect(withForwardRemovals({}, rec({ ...BASE, Tags: [{ Key: 'k', Value: 'v' }] }), BASE, 'cc-api')).toEqual({});
    expect(withForwardRemovals({}, rec({ ...BASE, Note: null }), BASE, 'cc-api')).toEqual({});
    expect(withForwardRemovals({}, rec(WITH), { ...BASE, Note: null }, 'cc-api').unsettledProperties).toEqual(new Set(['Note']));
    expect(withForwardRemovals({}, rec(undefined), BASE, 'cc-api')).toEqual({});
    expect(withForwardRemovals({}, rec(WITH), undefined, 'cc-api')).toEqual({});
  });

  it('keeps the context as it is when nothing was removed, and unions with what it names', () => {
    const context = { unsettledProperties: new Set(['X']) };
    expect(withForwardRemovals(context, rec(BASE), BASE, 'cc-api')).toBe(context);
    expect(withForwardRemovals(context, rec(WITH), BASE, 'cc-api').unsettledProperties).toEqual(new Set(['X', 'Note']));
  });

  it.each([
    ['a member at the failed value', { T: 30 }, { T: 60 }, { T: 60, D: 0 }, false],
    ['a member at another value', { T: 30 }, { T: 60 }, { T: 31, D: 0 }, true],
    ['a number shown as text', { T: 30 }, { T: 60 }, { T: '60' }, false],
    ['an equal member beside a changed one', { T: 30, E: 1 }, { T: 60, E: 1 }, { T: 'x', E: 1 }, true],
    ['a member the failed deploy left out', { T: 30, E: 1 }, { T: 30 }, { T: 30 }, false],
    ['a member it left out, still shown', { T: 30, E: 1 }, { T: 30 }, { T: 30, E: '1' }, true],
    ['a list entry at the failed value', [{ T: 30 }], [{ T: 60 }], [{ T: 60 }], false],
  ])('takes no snapshot that holds what the failed deploy sent: %s (#9672)', (_what, own, sent, shown, names) => {
    const restored = { ...rec({ ...BASE, X: own }), observedProperties: { X: shown } } as ResourceState;
    const context = withForwardRemovals({ unsettledProperties: new Set(['X']) }, restored, { ...BASE, X: sent }, 'cc-api');
    expect(context.restoredShownNames?.has('X') ?? false).toBe(names);
  });

  it.each([
    ['declared, in the snapshot', {}, ['X']],
    ['no snapshot', { observedProperties: undefined }, undefined],
    ['not in the snapshot', { observedProperties: { Y: 1 } }, undefined],
    ['marked unsettled by the restored record', { unsettledProperties: ['X'] }, undefined],
    ['a reference, whose value can have changed', { properties: { ...BASE, X: '{{resolve:ssm:/p}}' } }, undefined],
    ['what the failed deploy sent, once accepted', { observedProperties: { X: 'b' } }, undefined],
  ])('names what AWS showed for a restored value: %s (#9672)', (_what, over, expected) => {
    const restored = { ...rec({ ...BASE, X: 'arn' }), observedProperties: { X: 'id' }, ...over } as ResourceState;
    const context = withForwardRemovals({ unsettledProperties: new Set(['X']) }, restored, { ...BASE, X: 'b' }, 'cc-api');
    expect(context.restoredShownNames && [...context.restoredShownNames]).toEqual(expected);
  });
});
