/**
 * go-to-k/cdkd#9108: an in-place SDK update records the keys it removed that the read right after
 * still showed (`sdkRemovalShownKeys`), so `drift --revert` can refuse undoing the removal once AWS
 * applies it. The Cloud Control route keeps its own list, `ccRemovalShownKeys`.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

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
import {
  stampRemovalShownKeys,
  stampSdkRemovalShownKeys,
} from '../../../src/deployment/deploy-engine/removal-shown-keys.js';
import { CC_TOP_LEVEL_REMOVALS } from '../../../src/provisioning/cc-top-level-removals.js';
import { TOP_LEVEL_DEFAULTS } from '../../../src/provisioning/top-level-required.generated.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const TYPE = 'AWS::KinesisFirehose::DeliveryStream';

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
  /** `readUnsetSpellings`' answer; absent = no such hook. */
  unset?: Record<string, unknown>;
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
  if (opts.unset !== undefined) provider['readUnsetSpellings'] = vi.fn(() => opts.unset);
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

const NOTE = 'Note';
const templateOf = (properties: Record<string, unknown>): CloudFormationTemplate =>
  ({ Resources: { S: { Type: TYPE, Properties: properties } } }) as CloudFormationTemplate;
const dropped = templateOf({ DeliveryStreamName: 'stream' });
const ok = async (): Promise<void> => undefined;
const declared = { DeliveryStreamName: 'stream', [NOTE]: 'a' };

describe('the capture after an in-place update removing a key (go-to-k/cdkd#9108)', () => {
  it.each([
    ['sdk', 'sdkRemovalShownKeys', 'ccRemovalShownKeys'],
    ['cc-api', 'ccRemovalShownKeys', 'sdkRemovalShownKeys'],
  ] as const)('on the %s route names a key the read still shows, in its own field', async (route, own, other) => {
    const run = await deploy({
      record: { provisionedBy: route, properties: declared, observedProperties: declared },
      template: dropped,
      update: ok,
      read: async () => ({ ...declared }),
      route,
    });
    expect(run.thrown).toBeUndefined();
    expect(run.calls).toHaveLength(1);
    const saved = run.saved?.resources['S'];
    expect(saved?.properties?.[NOTE]).toBeUndefined();
    expect(saved?.[own]).toEqual([NOTE]);
    expect(saved?.[other]).toBeUndefined();
  });

  it.each(['sdk', 'cc-api'] as const)(
    'on the %s route reads the provider\'s spelling of unset as the removal applied (go-to-k/cdkd#9350)',
    async (route) => {
      const run = await deploy({
        record: { provisionedBy: route, properties: declared, observedProperties: declared },
        template: dropped,
        update: ok,
        read: async () => ({ DeliveryStreamName: 'stream', [NOTE]: { Arn: '' } }),
        route,
        unset: { [NOTE]: { Arn: '' } },
      });
      expect(run.thrown).toBeUndefined();
      const saved = run.saved?.resources['S'];
      expect(saved?.sdkRemovalShownKeys).toBeUndefined();
      expect(saved?.ccRemovalShownKeys).toBeUndefined();
    }
  );

  it('drops a stale SDK list once a later write reads the key gone', async () => {
    const run = await deploy({
      record: {
        provisionedBy: 'sdk',
        properties: declared,
        observedProperties: declared,
        sdkRemovalShownKeys: ['Stale'],
      },
      template: dropped,
      update: ok,
      read: async () => ({ DeliveryStreamName: 'stream' }),
      route: 'sdk',
    });
    expect(run.thrown).toBeUndefined();
    expect(run.saved?.resources['S']?.sdkRemovalShownKeys).toBeUndefined();
  });
});

describe('stampSdkRemovalShownKeys (go-to-k/cdkd#9108)', () => {
  const target = (type: string, properties: Record<string, unknown>): ResourceState =>
    ({ physicalId: 'p', resourceType: type, properties, attributes: {}, dependencies: [] }) as ResourceState;

  it('names a removed key the read still holds; nothing for one never declared, still declared or read empty', () => {
    const t = target(TYPE, { A: 1 });
    stampSdkRemovalShownKeys(t, target(TYPE, { A: 1, B: 'b', E: 'e', L: ['x'] }), {
      A: 1,
      B: 'b',
      E: '',
      L: [],
      D: 'undeclared',
    }, undefined);
    expect(t.sdkRemovalShownKeys).toEqual(['B']);
    expect(t.ccRemovalShownKeys).toBeUndefined();
  });

  it('names a key a Cloud Control kept row covers: that row is about the Cloud Control handler', () => {
    const [keptType, rows] = [...CC_TOP_LEVEL_REMOVALS].find(([, r]) =>
      Object.values(r).some((row) => row.verdict === 'kept-cfn-parity')
    )!;
    const keptKey = Object.entries(rows).find(([, row]) => row.verdict === 'kept-cfn-parity')![0];
    const sdk = target(keptType, {});
    stampSdkRemovalShownKeys(sdk, target(keptType, { [keptKey]: 'v' }), { [keptKey]: 'v' }, undefined);
    expect(sdk.sdkRemovalShownKeys).toEqual([keptKey]);
    const cc = target(keptType, {});
    stampRemovalShownKeys(cc, target(keptType, { [keptKey]: 'v' }), { [keptKey]: 'v' }, undefined);
    expect(cc.ccRemovalShownKeys).toBeUndefined();
  });

  it('names nothing for a key the read shows at its schema default', () => {
    const [type, key] = [...TOP_LEVEL_DEFAULTS]
      .flatMap(([t, d]) =>
        Object.entries(d)
          .filter(([, v]) => v === false)
          .map(([k]) => [t, k] as const)
      )[0]!;
    const t = target(type, {});
    stampSdkRemovalShownKeys(t, target(type, { [key]: true }), { [key]: false }, undefined);
    expect(t.sdkRemovalShownKeys).toBeUndefined();
    stampSdkRemovalShownKeys(t, target(type, { [key]: true }), { [key]: true }, undefined);
    expect(t.sdkRemovalShownKeys).toEqual([key]);
  });

  it('names nothing for a previous value holding read-only members only', () => {
    const type = 'AWS::Lightsail::Instance';
    const t = target(type, {});
    stampSdkRemovalShownKeys(t, target(type, { Location: { RegionName: 'us-east-1' } }), {
      Location: { RegionName: 'us-east-1', AvailabilityZone: 'us-east-1a' },
    }, undefined);
    expect(t.sdkRemovalShownKeys).toBeUndefined();
  });

  it('drops a stale list with no prior record', () => {
    const t = { ...target(TYPE, {}), sdkRemovalShownKeys: ['Old'] };
    stampSdkRemovalShownKeys(t, undefined, { Old: 'x' }, undefined);
    expect(t.sdkRemovalShownKeys).toBeUndefined();
  });
});
