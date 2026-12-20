/**
 * go-to-k/cdkd#8724: the declared-leaf re-send of an unsettled block
 * (go-to-k/cdkd#8716) could not tell a nested member the template dropped from
 * one AWS filled in, since the engine hands the update the block's live read
 * as its previous side; the dropped member stayed in AWS. The record holds what
 * the template declared, so each entry point now hands the update the record's
 * value of each unsettled name (`unsettledRecordedValues`), and the re-send
 * removes a member the record declares, the template omits and AWS holds. A
 * record value copied from AWS's read (`awsReadRecordedKeys`: `cdkd import`'s
 * pending changes, a rollback's keep of a live value) removes nothing.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';

const mockCcSend = vi.fn();
const mockCfnSend = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: mockCfnSend },
  }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

import {
  droppedMemberRemovals,
  resender,
  withPreviousAtPaths,
} from '../../../src/provisioning/cloud-control/unapplied-update.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { JsonPatchGenerator } from '../../../src/provisioning/json-patch-generator.js';
import {
  recordedUnsettledValues,
  stillUnsettledFields,
  withAwsReadRecordedKeys,
} from '../../../src/state/unsettled-properties.js';
import { withPendingRemovalReadds } from '../../../src/deployment/deploy-engine/update-in-place/pending-removal-readds.js';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { keepLiveCcRemovals } from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import { CC_TOP_LEVEL_REMOVALS, refusesRemoval } from '../../../src/provisioning/cc-top-level-removals.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
type Op = { op: string; path: string; value?: unknown };
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const isObject = (v: unknown): v is Bag => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Apply a JSON Patch as Cloud Control does, refusing a missing path `noSuchPath`. */
function applyStrict(model: Bag, ops: readonly Op[]): Bag {
  const out = clone(model);
  for (const { op, path, value } of ops) {
    const segments = path
      .split('/')
      .slice(1)
      .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
    let target: Bag = out;
    for (const segment of segments.slice(0, -1)) {
      const next = target[segment];
      if (!isObject(next)) throw new Error(`noSuchPath: ${path}`);
      target = next;
    }
    const last = segments.at(-1)!;
    if (op === 'remove') {
      if (!(last in target)) throw new Error(`noSuchPath: ${path}`);
      delete target[last];
    } else target[last] = clone(value);
  }
  return out;
}

const generator = new JsonPatchGenerator();

describe('droppedMemberRemovals', () => {
  it('removes the shallowest member the record declares, the template omits and AWS holds', () => {
    const recorded = { A: 1, B: { c: 1, d: 2 }, E: { f: 1 }, L: [1], Gone: 1 };
    const value = { A: 1, B: { c: 1 } };
    const live = { A: 1, B: { c: 1, d: 2, filled: 1 }, E: { f: 1 }, L: [1], Kms: 'k' };
    expect(droppedMemberRemovals(['X'], recorded, value, live)).toEqual([
      { op: 'remove', path: '/X/B/d' },
      { op: 'remove', path: '/X/E' },
      { op: 'remove', path: '/X/L' },
    ]);
  });

  it('removes nothing without a record value or a live object', () => {
    expect(droppedMemberRemovals(['X'], undefined, { a: 1 }, { a: 1, b: 2 })).toEqual([]);
    expect(droppedMemberRemovals(['X'], { a: 1, b: 2 }, { a: 1 }, undefined)).toEqual([]);
  });
});

describe('resender with the record\'s values', () => {
  const live = { X: { Enabled: true, KmsKeyId: 'k', Dropped: { a: 1 } } };
  const desired = { X: { Enabled: true } };
  const recorded = { X: { Enabled: true, Dropped: { a: 1 } } };

  it('removes the dropped member and keeps the filled one', () => {
    const patch = resender(generator, desired, {
      unsettledProperties: new Set(['X']),
      unsettledRecordedValues: recorded,
    })(clone(live));
    expect(patch).toEqual([
      { op: 'remove', path: '/X/Dropped' },
      { op: 'add', path: '/X/Enabled', value: true },
    ]);
    expect(applyStrict(live, patch)).toEqual({ X: { Enabled: true, KmsKeyId: 'k' } });
  });

  it('a template declaring the block empty removes every member the record declared', () => {
    const patch = resender(generator, { X: {} }, {
      unsettledProperties: new Set(['X']),
      unsettledRecordedValues: recorded,
    })(clone(live));
    expect(applyStrict(live, patch)).toEqual({ X: { KmsKeyId: 'k' } });
  });

  it('no record value (or one AWS\'s read wrote): the #8716 leaves only', () => {
    for (const context of [{}, { unsettledRecordedValues: {} }]) {
      const patch = resender(generator, desired, {
        unsettledProperties: new Set(['X']),
        ...context,
      })(clone(live));
      expect(patch).toEqual([{ op: 'add', path: '/X/Enabled', value: true }]);
    }
  });

  // The class over any shape: whatever the record declared, the template now
  // keeps of it, and AWS filled in beside it at any depth, the re-send leaves
  // AWS holding exactly the template's members plus the filled ones, and is
  // never refused `noSuchPath`.
  it('property: dropped members go, filled members stay', () => {
    const key = fc.constantFrom('A', 'B', 'c/d', 'e~f');
    const leaf = fc.oneof(fc.integer(), fc.boolean(), fc.array(fc.integer(), { maxLength: 2 }));
    const tree = fc.letrec<{ node: unknown }>((tie) => ({
      node: fc.oneof(
        { depthSize: 'small' },
        leaf,
        fc.dictionary(key, tie('node'), { maxKeys: 3 })
      ),
    })).node;
    /** `recorded` with each member kept or dropped by `keep` (a deterministic walk). */
    const prune = (recorded: unknown, keep: boolean[], at = { i: 0 }): unknown =>
      isObject(recorded)
        ? Object.fromEntries(
            Object.entries(recorded)
              .filter(() => keep[at.i++ % Math.max(keep.length, 1)] ?? true)
              .map(([k, v]) => [k, prune(v, keep, at)])
          )
        : recorded;
    const fill = (value: unknown, extra: Bag, depth = 0): unknown =>
      isObject(value)
        ? {
            ...(depth > 0 ? extra : {}),
            ...Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, extra, depth + 1)])),
          }
        : value;
    fc.assert(
      fc.property(
        fc.dictionary(key, fc.dictionary(key, tree, { maxKeys: 3 }), { minKeys: 1, maxKeys: 2 }),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
        fc.dictionary(fc.constantFrom('Filled', 'Kms'), leaf, { maxKeys: 2 }),
        (recordedBag, keep, extra) => {
          const desired: Bag = {};
          for (const [name, value] of Object.entries(recordedBag)) {
            desired[name] = prune(value, keep);
          }
          const live = fill(recordedBag, extra) as Bag;
          const patch = resender(generator, desired, {
            unsettledProperties: new Set(Object.keys(recordedBag)),
            unsettledRecordedValues: recordedBag,
          })(clone(live));
          expect(applyStrict(live, patch)).toEqual(fill(desired, extra));
        }
      )
    );
  });
});

describe('the record values each entry point hands the update', () => {
  const record = (extra: Partial<ResourceState> = {}): ResourceState =>
    ({
      physicalId: 'p',
      resourceType: 'AWS::Demo::Thing',
      provisionedBy: 'cc-api',
      properties: { X: { Enabled: true, Dropped: 1 }, Y: 1 },
      attributes: {},
      dependencies: [],
      unsettledProperties: ['X'],
      ...extra,
    }) as ResourceState;

  it('recordedUnsettledValues: the unsettled names, minus a key AWS\'s read wrote', () => {
    expect(recordedUnsettledValues(record().properties, new Set(['X']), undefined)).toEqual({
      X: { Enabled: true, Dropped: 1 },
    });
    expect(
      recordedUnsettledValues(record().properties, new Set(['X']), ['X'])
    ).toBeUndefined();
    expect(recordedUnsettledValues(record().properties, new Set(), undefined)).toBeUndefined();
  });

  it('withAwsReadRecordedKeys unions sorted keys and returns the record when nothing is added', () => {
    const r = record({ awsReadRecordedKeys: ['b'] });
    expect(withAwsReadRecordedKeys(r, ['a', 'b']).awsReadRecordedKeys).toEqual(['a', 'b']);
    expect(withAwsReadRecordedKeys(r, ['b'])).toBe(r);
  });

  it('deploy: the Cloud Control update context carries them', () => {
    const { context } = withPendingRemovalReadds(new Set(['X']), record(), { X: {} }, 'cc-api');
    expect(context.unsettledRecordedValues).toEqual({ X: { Enabled: true, Dropped: 1 } });
    const imported = withPendingRemovalReadds(
      new Set(['X']),
      record({ awsReadRecordedKeys: ['X'] }),
      { X: {} },
      'cc-api'
    );
    expect(imported.context.unsettledRecordedValues).toBeUndefined();
  });

  function logger(): RollbackExecutorContext['logger'] {
    const l = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      setLevel: vi.fn(),
      child: () => l,
    };
    return l as unknown as RollbackExecutorContext['logger'];
  }

  it.each(['revert', 'revert-failed'] as const)(
    'rollback %s: the forward record\'s values, minus a key AWS\'s read wrote',
    async (arm) => {
      for (const stamped of [false, true]) {
        const update = vi.fn().mockResolvedValue({ physicalId: 'p' });
        const readCurrentState = vi.fn(async () => ({
          X: { Enabled: true, Dropped: 1, Kms: 'k' },
          Y: 1,
        }));
        const ctx: RollbackExecutorContext = {
          region: 'us-east-1',
          logger: logger(),
          providerRegistry: {
            getProviderFor: () => ({
              provider: { update, readCurrentState },
              provisionedBy: 'cc-api',
            }),
          } as unknown as RollbackExecutorContext['providerRegistry'],
        };
        const op = {
          logicalId: 'R',
          changeType: 'UPDATE',
          resourceType: 'AWS::Demo::Thing',
          physicalId: 'p',
          provisionedBy: 'cc-api',
          previousState: { ...record(), properties: { X: { Enabled: true }, Y: 1 } },
        };
        const state: Record<string, ResourceState> = {
          R: record(stamped ? { awsReadRecordedKeys: ['X'] } : {}),
        };
        const outcome =
          arm === 'revert'
            ? await replayRollback([op as unknown as CompletedOperation], state, 'S', ctx)
            : await replayFailedOperations([op as unknown as FailedOperation], state, 'S', ctx);
        expect(outcome.failures).toBe(0);
        const [, , , , , context] = update.mock.calls[0]!;
        expect(context.unsettledProperties).toEqual(new Set(['X']));
        expect(context.unsettledRecordedValues).toEqual(
          stamped ? undefined : { X: { Enabled: true, Dropped: 1 } }
        );
      }
    }
  );
});

describe('writers recording a value from AWS\'s read stamp the key', () => {
  it('a rollback keeping the live value of a refused Cloud Control removal', async () => {
    const [type, property] = [...CC_TOP_LEVEL_REMOVALS].flatMap(([t, rows]) =>
      Object.entries(rows)
        .filter(([, m]) => refusesRemoval(m) && !m.onlyWhileDeclared && !m.onlyWhileMemberDeclared)
        .map(([p]) => [t, p] as const)
    )[0]!;
    const restored = {
      physicalId: 'p',
      resourceType: type,
      provisionedBy: 'cc-api',
      properties: {},
      attributes: {},
      dependencies: [],
    } as ResourceState;
    const out = await keepLiveCcRemovals(
      { readCurrentState: async () => ({ [property]: 'live-value' }) } as never,
      { logicalId: 'R', resourceType: type, revertVia: 'cc-api' },
      'p',
      restored,
      { removedFrom: { [property]: 'forward-value' }, warn: () => undefined }
    );
    expect(out.properties[property]).toBe('live-value');
    expect(out.awsReadRecordedKeys).toEqual([property]);
  });
});

// A re-send that lags again: the record must keep the record's own value at
// the unapplied key, never the engine's live read of it (members AWS filled
// in included), or the next re-send removes those members as dropped ones.
describe('a lagged re-send keeps the record\'s value, not the live read', () => {
  const recordedX = { Enabled: true, Dropped: 1 };
  const liveX = { Enabled: true, Dropped: 1, KmsKeyId: 'k' };

  it('withPreviousAtPaths restores the record value of an unsettled name', () => {
    expect(
      withPreviousAtPaths({ X: { Enabled: false } }, { X: liveX }, [['X']], {
        unsettledRecordedValues: { X: recordedX },
      })
    ).toEqual({ X: recordedX });
    expect(withPreviousAtPaths({ X: { Enabled: false } }, { X: liveX }, [['X']])).toEqual({
      X: liveX,
    });
  });

  it('CloudControlProvider.update: the #7099-unapplied key records the record value', async () => {
    mockCcSend.mockReset();
    mockCfnSend.mockReset();
    mockCfnSend.mockResolvedValue({
      Schema: JSON.stringify({
        properties: {},
        createOnlyProperties: [],
        writeOnlyProperties: [],
        readOnlyProperties: ['/properties/Id'],
        primaryIdentifier: ['/properties/Id'],
      }),
    });
    // AWS never applies the update: every read shows the live block.
    mockCcSend.mockImplementation(async (command: { constructor: { name: string } }) => {
      switch (command.constructor.name) {
        case 'UpdateResourceCommand':
          return { ProgressEvent: { RequestToken: 't', OperationStatus: 'IN_PROGRESS' } };
        case 'GetResourceRequestStatusCommand':
          return { ProgressEvent: { OperationStatus: 'SUCCESS' } };
        case 'GetResourceCommand':
          return { ResourceDescription: { Properties: JSON.stringify({ Id: 'd', X: liveX }) } };
        default:
          return {};
      }
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const provider = new CloudControlProvider();
      provider.sleep = async (ms: number) => {
        vi.setSystemTime(Date.now() + ms);
      };
      const result = await provider.update(
        'R',
        'd',
        'AWS::Demo::Thing',
        { X: { Enabled: false } },
        { X: liveX },
        { unsettledProperties: new Set(['X']), unsettledRecordedValues: { X: recordedX } }
      );
      expect(result.leftUnsettled).toEqual(['X']);
      expect(result.effectiveProperties?.['X']).toEqual(recordedX);
    } finally {
      vi.useRealTimers();
    }
  });
});

// The deploy's rebuilt record: a stamped key that stays unsettled holds AWS's
// read again (its record value was one), so it keeps the stamp.
it('stillUnsettledFields keeps the stamp of a key that stays unsettled only', () => {
  expect(stillUnsettledFields({ awsReadRecordedKeys: ['X', 'Y'] }, ['X'])).toEqual({
    awsReadRecordedKeys: ['X'],
  });
  expect(stillUnsettledFields({ awsReadRecordedKeys: ['Y'] }, ['X'])).toEqual({});
});

// The opensearch-domain-getatt Step 2d sequence: a refused `--no-rollback`
// deploy dropped one key of a MAP-typed block (`AdvancedOptions`, string keys)
// and left it unsettled, the record keeping both keys; the next deploy reads
// the block back with AWS's own defaults beside them.
it('a map-typed block: the retry removes the dropped key, keeps the declared one as a leaf', async () => {
  mockCcSend.mockReset();
  mockCfnSend.mockReset();
  mockCfnSend.mockResolvedValue({
    Schema: JSON.stringify({
      properties: {},
      createOnlyProperties: ['/properties/DomainName'],
      writeOnlyProperties: [],
      readOnlyProperties: ['/properties/Arn'],
      primaryIdentifier: ['/properties/DomainName'],
    }),
  });
  const MAX = 'indices.query.bool.max_clause_count';
  const CACHE = 'indices.fielddata.cache.size';
  const live = {
    DomainName: 'd',
    AdvancedOptions: {
      [MAX]: '1024',
      [CACHE]: '20',
      override_main_response_version: 'false',
      'rest.action.multi.allow_explicit_index': 'true',
    },
  };
  const patches: string[] = [];
  mockCcSend.mockImplementation(
    async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (command.constructor.name) {
        case 'UpdateResourceCommand':
          patches.push(String(command.input['PatchDocument']));
          return { ProgressEvent: { RequestToken: 't', OperationStatus: 'IN_PROGRESS' } };
        case 'GetResourceRequestStatusCommand':
          return { ProgressEvent: { OperationStatus: 'SUCCESS' } };
        case 'GetResourceCommand':
          return { ResourceDescription: { Properties: JSON.stringify(live) } };
        default:
          return {};
      }
    }
  );
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const provider = new CloudControlProvider();
    provider.sleep = async (ms: number) => {
      vi.setSystemTime(Date.now() + ms);
    };
    await provider.update(
      'Dom',
      'd',
      'AWS::OpenSearchService::Domain',
      { DomainName: 'd', AdvancedOptions: { [MAX]: '1024' } },
      structuredClone(live),
      {
        unsettledProperties: new Set(['AdvancedOptions']),
        unsettledRecordedValues: { AdvancedOptions: { [MAX]: '1024', [CACHE]: '20' } },
      }
    );
  } finally {
    vi.useRealTimers();
  }
  const ops = JSON.parse(patches[0]!) as Array<{ op: string; path: string }>;
  expect(ops).toContainEqual({ op: 'remove', path: `/AdvancedOptions/${CACHE}` });
  expect(ops).toContainEqual({ op: 'add', path: `/AdvancedOptions/${MAX}`, value: '1024' });
  expect(ops.some((op) => op.path === '/AdvancedOptions')).toBe(false);
  expect(ops).not.toContainEqual({
    op: 'remove',
    path: '/AdvancedOptions/rest.action.multi.allow_explicit_index',
  });
});
