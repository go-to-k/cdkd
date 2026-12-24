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
import { guardReadRetryDelays } from '../../../src/deployment/guard-read-retry.js';
import { cachedCreateOnlyPropertyPaths } from '../../../src/provisioning/create-only-properties.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  refusesRemoval,
} from '../../../src/provisioning/cc-top-level-removals.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { SIBLING_WRITE_PAIRS } from '../../../src/provisioning/sibling-owned-members/pairs.js';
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
  /** The update that sends the earlier value is refused. */
  refuses?: boolean;
  /** So is every later one. */
  refusesAll?: boolean;
  /** AWS answers success and applies nothing. */
  ignores?: boolean;
  /** An interrupt arrives while that update runs. */
  interrupted?: boolean;
  restored?: Partial<ResourceState>;
  currentObserved?: Bag;
  accepted?: string[];
}

const ENI = 'AWS::EC2::NetworkInterface';

async function rollBack(arm: Arm, options: Options = {}) {
  const { type = ENI, property = 'SourceDestCheck', siblings = { SubnetId: 'subnet-1' } } = options;
  const earlier = 'earlier' in options ? options.earlier : true;
  const forward = 'forward' in options ? options.forward : false;
  let live: Bag = { ...siblings, [property]: forward };
  let updates = 0;
  const update = vi.fn(async (...args: unknown[]) => {
    updates += 1;
    if (options.refusesAll || (updates === 1 && options.refuses)) throw new Error('InvalidRequest');
    if (options.ignores !== true) live = { ...live, ...structuredClone(args[3] as Bag) };
    return { physicalId: PHYSICAL_ID, wasReplaced: false };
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
    readCurrentState: vi.fn(async () => structuredClone(live)),
  };
  const ctx = {
    region: 'us-east-1',
    logger,
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }) },
    recordEvent: () => {},
  } as unknown as RollbackExecutorContext;
  const base = {
    physicalId: PHYSICAL_ID,
    resourceType: type,
    provisionedBy: 'cc-api' as const,
    attributes: {},
    dependencies: [],
  };
  const previousState: ResourceState = {
    ...base,
    properties: siblings,
    observedProperties: { ...siblings, ...(earlier !== undefined && { [property]: earlier }) },
    ...options.restored,
  };
  const attemptedProperties = { ...siblings, [property]: forward };
  const state: Record<string, ResourceState> = {
    [ID]:
      arm === 'completed'
        ? {
            ...base,
            properties: attemptedProperties,
            observedProperties: options.currentObserved ?? attemptedProperties,
          }
        : {
            ...structuredClone(previousState),
            ...(options.currentObserved && { observedProperties: options.currentObserved }),
            unsettledProperties: options.accepted ?? [property],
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
                { names: new Set(options.accepted ?? [property]), items: new Map(), lateSuccess: false },
              ],
            ]),
          }),
        });
  return {
    result,
    update,
    record: state[ID]!,
    live,
    warnings: warn.mock.calls.flat().join('\n'),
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
      if (wasSent === fixed || !clean || run.result.failures !== 0) {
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
    ['another route', { restored: { provisionedBy: 'sdk' } }],
    [
      'a change accepted since',
      { earlier: 'a', forward: 'b', currentObserved: { SubnetId: 'subnet-1', SourceDestCheck: 'c' } },
    ],
  ])('keeps what AWS holds: %s', async (_name, options) => {
    const run = await rollBack(arm, options);
    const forward = 'forward' in options ? options.forward : false;
    const earlier = 'earlier' in options ? options.earlier : true;
    expect(run.result.failures).toBe(0);
    // Putting a leftover back in a second update has its own proof.
    const [sent = {}] = run.sent;
    if ('SourceDestCheck' in sent) expect(sent['SourceDestCheck']).toEqual(forward);
    expect(sent['SourceDestCheck'] === earlier && earlier !== undefined).toBe(false);
  });

  it('falls back to the value AWS keeps when it refuses the earlier one', async () => {
    const run = await rollBack(arm, { refuses: true });
    expect(run.result.failures).toBe(0);
    // The automatic rollback's record never held the value, so it is named and left to drift.
    const recorded = arm !== 'automatic';
    expect(run.sent.map((sent) => sent['SourceDestCheck'])).toEqual([
      true,
      recorded ? false : undefined,
    ]);
    expect(run.record.properties).toEqual({
      SubnetId: 'subnet-1',
      ...(recorded && { SourceDestCheck: false }),
    });
    expect(run.warnings).toContain(
      recorded
        ? 'SourceDestCheck is kept, not removed'
        : 'AWS still holds what the failed deploy left at SourceDestCheck'
    );
    if (!recorded) expect(run.record.observedProperties?.['SourceDestCheck']).toBe(true);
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
