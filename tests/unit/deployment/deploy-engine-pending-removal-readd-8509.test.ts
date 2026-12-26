/**
 * go-to-k/cdkd#8509: a Cloud Control deploy re-adding a property the record
 * omits while its Cloud Control snapshot still holds it (an earlier removal's
 * read-back that lagged) names the property unsettled for the update, with
 * the key whose absence is not held, so the update re-sends and confirms it.
 * No AWS call decides it: the record is the evidence. The confirmation itself
 * is pinned in `tests/unit/provisioning/cloud-control-unsettled-removal-8464.test.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const log = vi.hoisted(() => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: (): unknown => fns,
  };
  return fns;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => log }));
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (region: string): Record<string, unknown> => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    credentialConfig: {},
    config: { region: () => Promise.resolve(region) },
    withRegion: (target: string) => clients(target),
  });
  return { getAwsClients: () => clients('us-east-1') };
});
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: () => Promise.reject(new Error('DescribeType unavailable in this test')),
    })),
  };
});
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate, UpdateContext } from '../../../src/types/resource.js';
import { withPendingRemovalReadds } from '../../../src/deployment/deploy-engine/update-in-place/pending-removal-readds.js';
import { stampRemovalShownKeys } from '../../../src/deployment/deploy-engine/removal-shown-keys.js';
import { CC_TOP_LEVEL_REMOVALS } from '../../../src/provisioning/cc-top-level-removals.js';
import { TOP_LEVEL_DEFAULTS } from '../../../src/provisioning/top-level-required.generated.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const ENC = 'DeliveryStreamEncryptionConfigurationInput';

interface Call {
  props: Record<string, unknown>;
  prev: Record<string, unknown>;
  context: UpdateContext | undefined;
}

interface Run {
  thrown: unknown;
  calls: Call[];
  saved: StackState | undefined;
  /** Every journal segment appended, in order. */
  segments: Array<Record<string, unknown>>;
  transitionCalls: number;
}

async function deploy(opts: {
  record?: Partial<ResourceState>;
  template: CloudFormationTemplate;
  /** The deploy's update (call 0) and the rollback's revert (call 1). */
  update: (call: number, context: UpdateContext | undefined) => Promise<void>;
  /** `unsettledInTransition`'s answer per poll; absent = no hook. */
  moving?: (poll: number) => string[];
  /** What AWS holds now, per read (`readUnsettled`). */
  live?: (call: number) => Record<string, unknown>;
  options?: Record<string, unknown>;
  /** Set the user's Ctrl-C (`userInterrupted`) when this answers true for a poll. */
  interruptAt?: (poll: number) => boolean;
  /** `readCurrentState`'s answer; absent = no read path. */
  read?: () => Promise<unknown>;
  /** The update's route (default `cc-api`). */
  route?: string;
}): Promise<Run> {
  const calls: Call[] = [];
  const segments: Array<Record<string, unknown>> = [];
  let polls = 0;
  let engineRef: DeployEngine | undefined;
  const provider: Record<string, unknown> = {
    create: vi.fn(),
    update: vi.fn(
      async (
        _id: string,
        pid: string,
        _type: string,
        props: Record<string, unknown>,
        prev: Record<string, unknown>,
        context?: UpdateContext
      ) => {
        const call = calls.length;
        calls.push({ props, prev, context });
        await opts.update(call, context);
        return { physicalId: pid, attributes: {} };
      }
    ),
    delete: vi.fn(),
    getAttribute: vi.fn(),
  };
  if (opts.moving !== undefined) {
    const moving = opts.moving;
    provider['unsettledInTransition'] = vi.fn(async () => {
      const poll = polls++;
      if (opts.interruptAt?.(poll) === true && engineRef !== undefined) {
        (engineRef as { userInterrupted: boolean }).userInterrupted = true;
      }
      return new Set(moving(poll));
    });
  }
  if (opts.read !== undefined) provider['readCurrentState'] = vi.fn(opts.read);
  if (opts.live !== undefined) {
    const live = opts.live;
    provider['readUnsettled'] = vi.fn(async () => live(calls.length));
  }
  const state: StackState = {
    version: 15,
    stackName: 's',
    region: 'us-east-1',
    resources: {
      S: {
        physicalId: 'stream',
        resourceType: TYPE,
        properties: { DeliveryStreamName: 'stream' },
        attributes: {},
        dependencies: [],
        ...opts.record,
      } as ResourceState,
    },
    outputs: {},
    lastModified: 0,
  } as StackState;
  const saves: StackState[] = [];
  const engine = new DeployEngine(
    {
      getState: vi.fn(async () => ({ state, etag: 'e0' })),
      saveState: vi.fn(async (_s: string, _r: string, saved: StackState) => {
        saves.push(JSON.parse(JSON.stringify(saved)) as StackState);
        return 'etag';
      }),
      getStateIfExists: vi.fn(async () => ({ state, etag: 'e0' })),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn(async (_s: string, _r: string, segment: unknown) => {
        segments.push(JSON.parse(JSON.stringify(segment)) as Record<string, unknown>);
      }),
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: vi.fn(),
    } as never,
    { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([['S']]),
      getDirectDependencies: vi.fn(() => []),
    } as never,
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: opts.route ?? 'cc-api' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    {
      dryRun: false,
      forceStatefulRecreation: true,
      unsettledRevertWait: { timeoutMs: 2_000, pollMs: 5 },
      ...opts.options,
    },
    'us-east-1'
  );
  engineRef = engine;
  let thrown: unknown;
  await engine.deploy('s', opts.template).catch((e: unknown) => {
    thrown = e;
  });
  return { thrown, calls, saved: saves.at(-1), segments, transitionCalls: polls };
}

const TYPE_NOTE = 'Note';
const templateOf = (properties: Record<string, unknown>): CloudFormationTemplate =>
  ({ Resources: { S: { Type: TYPE, Properties: properties } } }) as CloudFormationTemplate;
const readd = templateOf({ DeliveryStreamName: 'stream', [TYPE_NOTE]: 'a' });
const ok = async (): Promise<void> => undefined;
const names = (run: Run): string[] => [...(run.calls[0]?.context?.unsettledProperties ?? [])].sort();
const keys = (run: Run): string[] => [...(run.calls[0]?.context?.restoredReadModelKeys ?? [])].sort();

beforeEach(() => {
  log.warn.mockClear();
});

describe('a Cloud Control deploy re-adding a property a pending removal may undo (go-to-k/cdkd#8509)', () => {
  const lagged = {
    provisionedBy: 'cc-api',
    properties: { DeliveryStreamName: 'stream' },
    // The removal's read-back still showed Note.
    observedProperties: { DeliveryStreamName: 'stream', [TYPE_NOTE]: 'a' },
    ccRemovalShownKeys: [TYPE_NOTE],
  } as Partial<ResourceState>;

  it('names it unsettled and its absence not held', async () => {
    const run = await deploy({ record: lagged, template: readd, update: ok });
    expect(run.calls).toHaveLength(1);
    expect(names(run)).toEqual([TYPE_NOTE]);
    expect(keys(run)).toEqual([TYPE_NOTE]);
  });

  it.each([
    ['the snapshot does not hold it (the removal read back applied)', { ...lagged, observedProperties: { DeliveryStreamName: 'stream' } }, 'cc-api'],
    ['no removal named it: AWS held it before the template first declared it (a default, an out-of-band value)', { ...lagged, ccRemovalShownKeys: undefined }, 'cc-api'],
    ['the record was read through the SDK provider', { ...lagged, provisionedBy: 'sdk' }, 'cc-api'],
    ['the update routes through the SDK provider', lagged, 'sdk'],
    ['the Cloud Control read model omits the key', { ...lagged, ccReadModelOmittedKeys: [TYPE_NOTE] }, 'cc-api'],
  ])('not when %s', async (_l, record, route) => {
    const run = await deploy({ record: record as Partial<ResourceState>, template: readd, update: ok, route });
    expect(run.calls).toHaveLength(1);
    expect(names(run)).toEqual([]);
    expect(keys(run)).toEqual([]);
  });
});

describe('withPendingRemovalReadds (go-to-k/cdkd#8509)', () => {
  const record = (extra: Partial<ResourceState>): ResourceState =>
    ({
      physicalId: 'p',
      resourceType: TYPE,
      provisionedBy: 'cc-api',
      properties: { A: 1 },
      observedProperties: { A: 1, B: 'b', C: 'default', Tags: [{ Key: 'k', Value: 'v' }] },
      ccRemovalShownKeys: ['B', 'Tags'],
      attributes: {},
      dependencies: [],
      ...extra,
    }) as ResourceState;

  it('adds only a re-added key a removal named and the snapshot holds, never Tags nor a never-declared default', () => {
    const out = withPendingRemovalReadds(new Set(['X']), record({}), { A: 1, B: 'b', C: 'set', Tags: [{ Key: 'k', Value: 'v' }] }, 'cc-api');
    expect([...out.unsettled].sort()).toEqual(['B', 'X']);
    expect([...(out.context.restoredReadModelKeys ?? [])]).toEqual(['B']);
  });

  it('leaves an undeclared key, a recorded key, a name the record holds unsettled, and another route alone', () => {
    const none = (out: ReturnType<typeof withPendingRemovalReadds>): void => {
      expect([...out.unsettled]).toEqual([]);
      expect(out.context).toEqual({});
    };
    none(withPendingRemovalReadds(new Set(), record({}), { A: 1 }, 'cc-api'));
    none(withPendingRemovalReadds(new Set(), record({ properties: { A: 1, B: 'b' } }), { A: 1, B: 'b' }, 'cc-api'));
    none(withPendingRemovalReadds(new Set(), record({ unsettledProperties: ['B'] }), { A: 1, B: 'b' }, 'cc-api') as never);
    none(withPendingRemovalReadds(new Set(), record({}), { A: 1, B: 'b' }, 'sdk'));
  });
});

// go-to-k/cdkd#8877: the previous side of an unsettled name is a reading of AWS,
// so a provider needs the record's own value to know what a template declared.
describe('an SDK-route deploy retrying an unsettled property (go-to-k/cdkd#8877)', () => {
  it('hands the provider the value the record holds beside the reading that replaces it', async () => {
    const run = await deploy({
      record: {
        provisionedBy: 'sdk',
        properties: { DeliveryStreamName: 'stream', [TYPE_NOTE]: 'declared' },
        unsettledProperties: [TYPE_NOTE],
      } as Partial<ResourceState>,
      template: templateOf({ DeliveryStreamName: 'stream' }),
      update: ok,
      live: () => ({ [TYPE_NOTE]: 'live' }),
      route: 'sdk',
    });
    expect(run.calls[0]?.prev[TYPE_NOTE]).toBe('live');
    expect(names(run)).toEqual([TYPE_NOTE]);
    expect(run.calls[0]?.context?.unsettledRecordedValues).toEqual({ [TYPE_NOTE]: 'declared' });
    expect(keys(run)).toEqual([]);
  });
});

describe('stampRemovalShownKeys (go-to-k/cdkd#8509)', () => {
  const target = (type: string, properties: Record<string, unknown>): ResourceState =>
    ({ physicalId: 'p', resourceType: type, properties, attributes: {}, dependencies: [] }) as ResourceState;

  it('names a removed key the read still holds; nothing for a key never declared, read empty, or kept by design', () => {
    const prior = target(TYPE, { A: 1, B: 'b', E: 'e' });
    const t = target(TYPE, { A: 1 });
    stampRemovalShownKeys(t, prior, { A: 1, B: 'b', E: '', D: 'default' }, undefined);
    expect(t.ccRemovalShownKeys).toEqual(['B']);
    const [keptType, rows] = [...CC_TOP_LEVEL_REMOVALS].find(([, r]) =>
      Object.values(r).some((row) => row.verdict === 'kept-cfn-parity')
    )!;
    const keptKey = Object.entries(rows).find(([, row]) => row.verdict === 'kept-cfn-parity')![0];
    const k = target(keptType, {});
    stampRemovalShownKeys(k, target(keptType, { [keptKey]: 'v' }), { [keptKey]: 'v' }, undefined);
    expect(k.ccRemovalShownKeys).toBeUndefined();
  });

  it('names nothing for a key the read shows at its schema default', () => {
    // A type and boolean default key with no measured kept row.
    const [type, key] = [...TOP_LEVEL_DEFAULTS]
      .flatMap(([t, d]) =>
        Object.entries(d)
          .filter(([k, v]) => v === false && CC_TOP_LEVEL_REMOVALS.get(t)?.[k]?.verdict !== 'kept-cfn-parity')
          .map(([k]) => [t, k] as const)
      )[0]!;
    const t = target(type, {});
    stampRemovalShownKeys(t, target(type, { [key]: true }), { [key]: false }, undefined);
    expect(t.ccRemovalShownKeys).toBeUndefined();
    stampRemovalShownKeys(t, target(type, { [key]: true }), { [key]: true }, undefined);
    expect(t.ccRemovalShownKeys).toEqual([key]);
  });

  it('names nothing for a key the read shows at a measured removal\'s written shape (go-to-k/cdkd#8797)', () => {
    // Lightsail Instance `Hardware` is written as `{ Disks: [] }` plus its read-only members.
    const type = 'AWS::Lightsail::Instance';
    const t = target(type, {});
    const prior = target(type, { Hardware: { Disks: [{ DiskName: 'd', Path: '/dev/xvdf' }] } });
    stampRemovalShownKeys(t, prior, { Hardware: { Disks: [], CpuCount: 2, RamSizeInGb: 1 } }, undefined);
    expect(t.ccRemovalShownKeys).toBeUndefined();
    stampRemovalShownKeys(t, prior, { Hardware: { Disks: [{ DiskName: 'd', Path: '/dev/xvdf' }], CpuCount: 2 } }, undefined);
    expect(t.ccRemovalShownKeys).toEqual(['Hardware']);
    // A previous value holding read-only members only sent no remove.
    const location = target(type, {});
    stampRemovalShownKeys(location, target(type, { Location: { RegionName: 'us-east-1' } }), {
      Location: { RegionName: 'us-east-1', AvailabilityZone: 'us-east-1a' },
    }, undefined);
    expect(location.ccRemovalShownKeys).toBeUndefined();
  });

  it('drops a stale list when nothing applies, and with no prior record', () => {
    const t = { ...target(TYPE, {}), ccRemovalShownKeys: ['Old'] };
    stampRemovalShownKeys(t, undefined, { Old: 'x' }, undefined);
    expect(t.ccRemovalShownKeys).toBeUndefined();
  });
});
