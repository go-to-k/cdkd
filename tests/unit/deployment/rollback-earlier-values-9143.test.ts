import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#9143: where AWS refuses the removal of a property the failed deploy added, a rollback
 * sends the value AWS held before that deploy when the snapshot proves it, and the restored record
 * stays what the template declared. Without that proof it keeps the live value, as before.
 */

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/retry.js')>()),
  withRetry: vi.fn((fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../../../src/provisioning/settle-after-own-write.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/settle-after-own-write.js')>()),
  OWN_WRITE_REREAD_DELAYS_MS: [0, 0, 0],
}));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>();
  return {
    ...actual,
    getCreateOnlyPropertyPaths: vi.fn(
      async (type: string) => (await actual.cachedCreateOnlyPropertyPaths(type)) ?? []
    ),
  };
});

import {
  replayFailedOperations,
  replayRollback,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { classifyCcRemovals } from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import { sendEarlierOrKeep } from '../../../src/deployment/rollback-executor/replay-earlier-values.js';
import { guardReadRetryDelays } from '../../../src/deployment/guard-read-retry.js';
import { cachedCreateOnlyPropertyPaths } from '../../../src/provisioning/create-only-properties.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  refusesRemoval,
} from '../../../src/provisioning/cc-top-level-removals.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { SIBLING_WRITE_PAIRS } from '../../../src/provisioning/sibling-owned-members/pairs.js';
import {
  CloudControlOperationFailedError,
  CloudControlWaitAbandonedError,
} from '../../../src/provisioning/cloud-control/shared.js';
import { markMovedIdentifier } from '../../../src/provisioning/cloud-control/moved-identifier.js';
import { OWNER_VERSION_ATTRS } from '../../../src/analyzer/diff-calculator/moved-attr-lifetime.js';
import type { ResourceState } from '../../../src/types/state.js';

guardReadRetryDelays.sleep = async () => undefined;

type Bag = Record<string, unknown>;
const ID = 'R';
const PHYSICAL_ID = 'r-1';
/** `automatic` is the deploy's own rollback of its failed update, which starts from the record. */
const ARMS = ['completed', 'revert-failed', 'automatic'] as const;
type Arm = (typeof ARMS)[number];

interface Options {
  type?: string;
  property?: string;
  siblings?: Bag;
  earlier?: unknown;
  forward?: unknown;
  /** What AWS holds when the rollback starts, unless what the failed deploy sent. */
  live?: unknown;
  /** `none`: AWS answers nothing. */
  read?: 'fails' | 'none';
  /** The update that sends the earlier value is refused. */
  refuses?: boolean;
  /** How it fails, unless a refused value. */
  failure?: Error;
  /** So is every later one. */
  refusesAll?: boolean;
  /** The refused update applied what it sent first. */
  appliesFirst?: boolean;
  /** The provider returns the properties it sent. */
  effective?: boolean;
  /** The failed update's call completed after the deploy gave up on it. */
  lateSuccess?: boolean;
  /** Plaintext this run resolved from a secret. */
  secret?: string;
  /** AWS answers success and applies nothing. */
  ignores?: boolean;
  /** An interrupt arrives while that update runs. */
  interrupted?: boolean;
  restored?: Partial<ResourceState>;
  current?: Partial<ResourceState>;
  currentObserved?: Bag;
  accepted?: string[];
  /** An attribute that names a version, which every applied update makes. */
  versionAttribute?: string;
}

const ENI = 'AWS::EC2::NetworkInterface';

const ccFailure = (code: string, type = ENI): Error =>
  new CloudControlOperationFailedError(`failed: ${code}`, type, ID, PHYSICAL_ID, code, 'UPDATE');

async function rollBack(arm: Arm, options: Options = {}) {
  const { type = ENI, property = 'SourceDestCheck', siblings = { SubnetId: 'subnet-1' } } = options;
  const earlier = 'earlier' in options ? options.earlier : true;
  const forward = 'forward' in options ? options.forward : false;
  const live: Bag = { ...siblings, [property]: 'live' in options ? options.live : forward };
  let updates = 0;
  let version = 2;
  const attribute = options.versionAttribute;
  const versioned = (at: number): Bag => (attribute === undefined ? {} : { [attribute]: String(at) });
  Object.assign(live, versioned(version));
  let removalRefused = false;
  const update = vi.fn(async (...args: unknown[]) => {
    updates += 1;
    const [desired, previous] = [args[3], args[4]] as [Bag, Bag];
    const fails = options.refusesAll || (updates === 1 && options.refuses);
    if (!fails || options.appliesFirst) {
      // As a Cloud Control patch does, only the difference between the two sides is applied.
      for (const key of new Set([...Object.keys(previous), ...Object.keys(desired)])) {
        if (JSON.stringify(previous[key]) === JSON.stringify(desired[key])) continue;
        if (desired[key] === undefined) {
          if (key !== property) delete live[key];
          else {
            removalRefused = true;
            throw ccFailure('InvalidRequest', type);
          }
        } else if (options.ignores !== true) live[key] = structuredClone(desired[key]);
      }
    }
    if (!fails || options.appliesFirst) Object.assign(live, versioned(++version));
    if (fails) throw options.failure ?? ccFailure('InvalidRequest', type);
    return {
      physicalId: PHYSICAL_ID,
      wasReplaced: false,
      ...(attribute && { attributes: versioned(version) }),
      ...(options.effective && { effectiveProperties: structuredClone(desired) }),
    };
  });
  const warn = vi.fn();
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  const provider = {
    create: vi.fn(),
    delete: vi.fn(),
    update,
    readCurrentState: vi.fn(async () => {
      if (options.read === 'fails') throw new Error('read failed');
      return options.read === 'none' ? undefined : structuredClone(live);
    }),
  };
  const ctx = {
    region: 'us-east-1',
    logger,
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }) },
    recordEvent: () => {},
    ...(options.secret && {
      logOnlyNeedlesFor: () => new Map([[options.secret, '{{resolve:secretsmanager:s:SecretString:k::}}']]),
    }),
  } as unknown as RollbackExecutorContext;
  const base = {
    physicalId: PHYSICAL_ID,
    resourceType: type,
    provisionedBy: 'cc-api' as const,
    attributes: versioned(1),
    dependencies: [],
  };
  const previousState: ResourceState = {
    ...base,
    properties: siblings,
    observedProperties: { ...siblings, ...versioned(1), ...(earlier !== undefined && { [property]: earlier }) },
    ...options.restored,
  };
  const attemptedProperties = { ...siblings, [property]: forward };
  const state: Record<string, ResourceState> = {
    [ID]:
      arm === 'completed'
        ? {
            ...base,
            properties: attemptedProperties,
            observedProperties: options.currentObserved ?? { ...attemptedProperties, ...versioned(2) },
            ...(attribute && { attributes: versioned(2) }),
            ...options.current,
          }
        : {
            ...structuredClone(previousState),
            ...(options.currentObserved && { observedProperties: options.currentObserved }),
            unsettledProperties: options.accepted ?? [property],
            ...options.current,
          },
  };
  const op = {
    logicalId: ID,
    changeType: 'UPDATE' as const,
    resourceType: type,
    physicalId: PHYSICAL_ID,
    provisionedBy: 'cc-api' as const,
    previousState,
  };
  const isInterrupted = (): boolean => options.interrupted === true && updates > 0;
  const result =
    arm === 'completed'
      ? await replayRollback(
          [{ ...op, properties: attemptedProperties, oldResourceRetained: false }],
          state,
          'S',
          ctx,
          { isInterrupted }
        )
      : await replayFailedOperations([{ ...op, attemptedProperties }], state, 'S', ctx, {
          isInterrupted,
          ...(arm === 'automatic' && {
            previousFromRecord: new Map([
              [
                ID,
                { names: new Set(options.accepted ?? [property]), items: new Map(), lateSuccess: options.lateSuccess === true },
              ],
            ]),
          }),
        });
  return {
    result,
    update,
    /** The revert sent the removal AWS refuses, as it does where cdkd cannot keep the value. */
    removalRefused,
    record: state[ID]!,
    live,
    warnings: warn.mock.calls.flat().join('\n'),
    said: vi.mocked(logger.info).mock.calls.flat().join('\n'),
    sent: update.mock.calls.map((call) => call[3] as Bag),
    template: siblings,
  };
}

beforeEach(() => vi.clearAllMocks());

/** What a row refused only beside a sibling, or for a sibling's value, needs declared. */
function siblingsOf(type: string, property: string): Bag {
  const row = CC_TOP_LEVEL_REMOVALS.get(type)?.[property];
  const nested = row?.onlyWhileMemberDeclared;
  const byValue = row?.onlyWhileSiblingValue;
  return {
    Anchor: 'a',
    ...Object.fromEntries((row?.onlyWhileDeclared ?? []).map((name) => [name, 's'])),
    ...(nested && { [nested.property]: { [nested.member]: 's' } }),
    ...(byValue && { [byValue.property]: byValue.values[0] }),
  };
}

const ROWS = [...CC_TOP_LEVEL_REMOVALS].flatMap(([type, rows]) =>
  Object.entries(rows)
    .filter(([, row]) => refusesRemoval(row) && row.onlyWhileRecordedMember === undefined)
    .map(([property]) => ({ type, property, siblings: siblingsOf(type, property) }))
    // A row this stand-in value does not make AWS refuse has nothing to send.
    .filter(({ property, siblings }) => {
      const held = { ...siblings, [property]: 'forward' };
      const { keep, secret } = classifyCcRemovals(type, siblings, held, undefined, [], true);
      return [...keep, ...secret].includes(property);
    })
);

/** Tags are confirmed as a list of keys, so theirs is one. */
const valuesOf = (property: string): [unknown, unknown] =>
  property === 'Tags'
    ? [[{ Key: 'k', Value: 'earlier' }], [{ Key: 'k', Value: 'forward' }]]
    : ['earlier', 'forward'];

const reaches = (paths: ReadonlyArray<readonly string[]> | undefined, property: string): boolean =>
  (paths ?? []).some((path) => path[0] === property);

describe('every removal AWS refuses is undone with the earlier value (#9143)', () => {
  it('reads the removal tables', () => {
    expect(ROWS.length).toBeGreaterThan(100);
  });

  it.each(ARMS)('%s', async (arm) => {
    const wrong: string[] = [];
    let sentRows = 0;
    for (const row of ROWS) {
      const [earlier, forward] = valuesOf(row.property);
      const run = await rollBack(arm, { ...row, earlier, forward });
      const fixed =
        reaches(await cachedCreateOnlyPropertyPaths(row.type), row.property) ||
        reaches(WRITE_ONLY_PATHS_SNAPSHOT.get(row.type), row.property) ||
        reaches(READ_ONLY_PATHS_SNAPSHOT.get(row.type), row.property) ||
        // Another resource can have written it since the snapshot.
        SIBLING_WRITE_PAIRS.some(
          ({ parent, key, verdict }) =>
            verdict !== 'none' && parent === row.type && new RegExp(`\\b${row.property}\\b`).test(key)
        );
      const holds = (bag: Bag | undefined): boolean =>
        JSON.stringify(bag?.[row.property]) === JSON.stringify(earlier);
      const wasSent = holds(run.sent[0]);
      if (wasSent) sentRows += 1;
      const clean =
        !wasSent ||
        (JSON.stringify(run.record.properties) === JSON.stringify(row.siblings) &&
          holds(run.record.observedProperties) &&
          run.record.unsettledProperties === undefined &&
          !run.warnings.includes(row.property));
      if (wasSent === fixed || !clean || run.result.failures !== (run.removalRefused ? 1 : 0)) {
        wrong.push(`${row.type} ${row.property}: sent=${wasSent} fixed=${fixed} clean=${clean}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(sentRows).toBeGreaterThan(80);
  });
});

describe.each(ARMS)('the value to send is proven (%s, #9143)', (arm) => {
  it('sends the earlier value and restores the template', async () => {
    const run = await rollBack(arm);
    expect(run.sent).toEqual([{ SubnetId: 'subnet-1', SourceDestCheck: true }]);
    expect(run.record.properties).toEqual({ SubnetId: 'subnet-1' });
    expect(run.record.observedProperties?.['SourceDestCheck']).toBe(true);
    expect(run.live['SourceDestCheck']).toBe(true);
    expect(run.warnings).toBe('');
  });

  it.each<[string, Options]>([
    ['no snapshot', { restored: { observedProperties: undefined } }],
    ['a refused snapshot', { restored: { observedBaselineRefused: true } }],
    ['no earlier value', { earlier: undefined }],
    ['a null earlier value', { earlier: null }],
    ['an empty string', { earlier: '' }],
    ['an empty list', { earlier: [] }],
    ['a masked value', { earlier: '***' }],
    ['a reference', { earlier: '{{resolve:secretsmanager:s:SecretString:p}}' }],
    ['a leaf marked secret', { restored: { observedMaskedLeaves: [['SourceDestCheck']] } }],
    ['a derived secret leaf', { restored: { derivedSecretLeaves: [['SourceDestCheck']] } }],
    ['a NoEcho leaf', { restored: { noEchoLeaves: [['SourceDestCheck']] } }],
    ['a property left unsettled', { restored: { unsettledProperties: ['SourceDestCheck'] } }],
    ['a leaf marked secret since', { current: { observedMaskedLeaves: [['SourceDestCheck']] } }],
    ['a leaf derived from a secret since', { current: { derivedSecretLeaves: [['SourceDestCheck']] } }],
    ['a leaf marked NoEcho since', { current: { noEchoLeaves: [['SourceDestCheck']] } }],
    ['changed by hand since, not accepted', { earlier: 'a', forward: 'b', live: 'c' }],
    ['a member added by hand since', { earlier: { M: 'a' }, forward: { M: 'b' }, live: { M: 'b', N: 'c' } }],
    ['removed by hand since', { live: undefined }],
    ['a read that fails', { read: 'fails' }],
    ['a read AWS does not answer', { read: 'none' }],
    ['another route', { restored: { provisionedBy: 'sdk' } }],
    [
      'a change accepted since',
      { earlier: 'a', forward: 'b', currentObserved: { SubnetId: 'subnet-1', SourceDestCheck: 'c' } },
    ],
  ])('keeps what AWS holds: %s', async (_name, options) => {
    const run = await rollBack(arm, options);
    const forward = 'forward' in options ? options.forward : false;
    const earlier = 'earlier' in options ? options.earlier : true;
    // An unsettled property cannot be reverted without a read, so that operation stays journaled.
    const unread = options.read !== undefined && arm !== 'completed';
    expect(run.result.failures).toBe(unread || run.removalRefused ? 1 : 0);
    // Putting a leftover back in a second update has its own proof.
    const [sent = {}] = run.sent;
    if ('SourceDestCheck' in sent) {
      expect([forward, options.live]).toContainEqual(sent['SourceDestCheck']);
    }
    if (earlier !== undefined) expect(sent['SourceDestCheck']).not.toEqual(earlier);
    expect(run.said).not.toContain('AWS refuses to remove');
  });

  it.each<[string, Options]>([
    ['AWS holds it already', { live: true }],
    ['a list read back in another order', { earlier: ['a'], forward: ['b', 'c'], live: ['c', 'b'] }],
    ['a number read back as text', { earlier: 1, forward: 2, live: '2' }],
  ])('sends the earlier value: %s', async (_name, options) => {
    const run = await rollBack(arm, options);
    const earlier = 'earlier' in options ? options.earlier : true;
    expect(run.sent[0]?.['SourceDestCheck']).toEqual(earlier);
    expect(run.record.properties).toEqual({ SubnetId: 'subnet-1' });
  });

  it('records no value it sent when the provider returns its properties', async () => {
    const run = await rollBack(arm, { effective: true });
    expect(run.sent[0]?.['SourceDestCheck']).toBe(true);
    expect(run.record.properties).toEqual({ SubnetId: 'subnet-1' });
  });

  it('confirms a value the refused update may have applied', async () => {
    const run = await rollBack(arm, { refuses: true, appliesFirst: true });
    expect(run.live['SourceDestCheck']).toBe(true);
    const recorded = run.record.properties?.['SourceDestCheck'] ?? true;
    // A record AWS contradicts must say so, or the next deploy trusts it.
    if (recorded !== true) expect(run.record.unsettledProperties).toContain('SourceDestCheck');
  });

  // A completed update's record holds the value already.
  it.skipIf(arm === 'completed')('copies no live secret into the record when the earlier value is refused', async () => {
    const run = await rollBack(arm, {
      type: 'AWS::Location::GeofenceCollection',
      property: 'Description',
      siblings: { CollectionName: 'c' },
      earlier: 'before',
      forward: 'plain-secret',
      secret: 'plain-secret',
      refuses: true,
    });
    expect(run.sent[0]?.['Description']).toBe('before');
    expect(JSON.stringify(run.record)).not.toContain('plain-secret');
    expect(`${run.said}\n${run.warnings}`).not.toContain('plain-secret');
  });

  it('names what it sent, never the value', async () => {
    const run = await rollBack(arm, { earlier: 'value-before', forward: 'value-sent' });
    const lines = run.said.split('\n').filter((line) => line.includes('AWS refuses to remove'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('SourceDestCheck');
    expect(run.said).not.toMatch(/value-before|value-sent/);
  });

  it.each<[string, () => Error, number]>([
    ['InvalidRequest', () => ccFailure('InvalidRequest'), 2],
    ['GeneralServiceException', () => ccFailure('GeneralServiceException'), 2],
    ['NotUpdatable', () => ccFailure('NotUpdatable'), 2],
    ['AccessDenied', () => ccFailure('AccessDenied'), 2],
    [
      'a validation error of the call',
      () =>
        Object.assign(new Error('bad'), {
          name: 'ValidationException',
          $metadata: { httpStatusCode: 400 },
        }),
      2,
    ],
    ['ResourceConflict', () => ccFailure('ResourceConflict'), 1],
    ['NotStabilized', () => ccFailure('NotStabilized'), 1],
    ['ServiceTimeout', () => ccFailure('ServiceTimeout'), 1],
    ['InternalFailure', () => ccFailure('InternalFailure'), 1],
    ['a wrapped ResourceConflict', () => new Error('w', { cause: ccFailure('ResourceConflict') }), 1],
    ['a throttle', () => Object.assign(new Error('slow'), { name: 'ThrottlingException' }), 1],
    ['a server error', () => Object.assign(new Error('x'), { $metadata: { httpStatusCode: 500 } }), 1],
    ['a lost connection', () => Object.assign(new Error('x'), { code: 'ECONNRESET' }), 1],
    [
      'an abandoned wait',
      () => new CloudControlWaitAbandonedError('gave up', ENI, ID, 'token', 'UPDATE', PHYSICAL_ID),
      1,
    ],
    ['a moved id', () => markMovedIdentifier(ccFailure('InvalidRequest'), ID, ENI, 'r-2'), 1],
  ])('falls back only from a refusal: %s', async (_name, failure, updates) => {
    const run = await rollBack(arm, { refuses: true, failure: failure() });
    expect(run.update).toHaveBeenCalledTimes(updates);
    expect(run.result.failures).toBe(updates === 1 || run.removalRefused ? 1 : 0);
  });

  it('falls back to the value AWS keeps when it refuses the earlier one', async () => {
    const run = await rollBack(arm, { refuses: true });
    expect(run.sent).toHaveLength(2);
    expect(run.sent[0]?.['SourceDestCheck']).toBe(true);
    if (arm === 'automatic') {
      // Its record never held the value, so the removal is sent, and refused: the operation fails.
      expect(run.sent[1]).not.toHaveProperty('SourceDestCheck');
      expect(run.result.failures).toBe(1);
      expect(run.result).toHaveProperty('remainingFailedOps.length', 1);
      expect(run.record.properties).toEqual({ SubnetId: 'subnet-1' });
      expect(run.record.unsettledProperties).toContain('SourceDestCheck');
      return;
    }
    expect(run.result.failures).toBe(0);
    expect(run.sent[1]?.['SourceDestCheck']).toBe(false);
    expect(run.record.properties).toEqual({ SubnetId: 'subnet-1', SourceDestCheck: false });
    expect(run.warnings).toContain('SourceDestCheck is kept, not removed');
  });

  it('names an earlier value AWS accepted and never applied', async () => {
    const run = await rollBack(arm, { ignores: true });
    expect(run.sent[0]?.['SourceDestCheck']).toBe(true);
    expect(run.record.properties).toEqual({ SubnetId: 'subnet-1' });
    expect(run.record.observedProperties?.['SourceDestCheck']).toBe(true);
    expect(run.warnings).toContain('failed deploy left at SourceDestCheck');
  });

  it('fails once, and keeps the record, when AWS refuses both', async () => {
    const run = await rollBack(arm, { refusesAll: true });
    expect(run.result.failures).toBe(1);
    expect(run.update).toHaveBeenCalledTimes(2);
  });

  it('sends nothing more once interrupted', async () => {
    const run = await rollBack(arm, { refuses: true, interrupted: true });
    expect(run.update).toHaveBeenCalledTimes(1);
  });
});

it.each(['revert-failed', 'automatic'] as const)(
  '%s sends no earlier value of a property no call accepted (#9143)',
  async (arm) => {
    for (const accepted of [[], ['Description']]) {
      // AWS refused the update, so the live value is a change made outside cdkd.
      const run = await rollBack(arm, { accepted });
      expect(run.sent.map((sent) => sent['SourceDestCheck']), `${accepted}`).not.toContain(true);
    }
  }
);

it('sends the earlier value of a failed update that completed late (#9143)', async () => {
  const run = await rollBack('automatic', { accepted: [], lateSuccess: true });
  expect(run.sent[0]?.['SourceDestCheck']).toBe(true);
});

it('refuses a kept secret before the second update sends it (#9143)', async () => {
  const send = vi.fn(async () => {
    throw ccFailure('InvalidRequest');
  });
  const refuseSecrets = vi.fn((bag: Bag) => {
    if (bag['Description'] === 'plain-secret') throw new Error('a kept secret');
  });
  const revert = sendEarlierOrKeep({
    logicalId: ID,
    resourceType: ENI,
    earlier: new Map([['Description', 'before']]),
    record: { physicalId: PHYSICAL_ID, resourceType: ENI, properties: {} } as ResourceState,
    desired: { Description: 'before' },
    send,
    keep: (record) => ({ ...record, properties: { Description: 'plain-secret' } }),
    refuseSecrets,
    isInterrupted: undefined,
    mask: (text) => text,
    logger: { debug: vi.fn(), info: vi.fn() },
  });
  await expect(revert).rejects.toThrow('a kept secret');
  expect(send).toHaveBeenCalledTimes(1);
});

describe.each(ARMS)('a version the rollback of a refused removal makes (%s, #9140)', (arm) => {
  const rows = ROWS.filter(({ type }) => Object.hasOwn(OWNER_VERSION_ATTRS, type)).map((row) => {
    const [earlier, forward] = valuesOf(row.property);
    return { ...row, earlier, forward, versionAttribute: OWNER_VERSION_ATTRS[row.type]![0]! };
  });

  it.each([
    ['takes the earlier value', {}],
    ['refuses the earlier value', { refuses: true }],
    ['refuses it after applying it', { refuses: true, appliesFirst: true }],
  ] as const)('claims no earlier version when AWS %s', async (_name, options) => {
    const claimed: string[] = [];
    let sent = 0;
    for (const row of rows) {
      const run = await rollBack(arm, { ...row, ...options });
      if (JSON.stringify(run.sent[0]?.[row.property]) !== JSON.stringify(row.earlier)) continue;
      sent += 1;
      const name = `${row.type} ${row.property}`;
      const entry = run.record.sameContentVersions?.[row.versionAttribute];
      if ((entry?.earlier.length ?? 0) > 0) claimed.push(name);
      if (run.result.failures > 0) continue;
      // The claim is about the last version the rollback made.
      const made = run.live[row.versionAttribute];
      expect(run.record.attributes, name).toEqual({ [row.versionAttribute]: made });
      expect([undefined, made], name).toContain(entry?.current);
      expect(run.warnings, name).not.toContain(row.versionAttribute);
    }
    expect(claimed).toEqual([]);
    expect(sent).toBeGreaterThan(0);
  });
});
