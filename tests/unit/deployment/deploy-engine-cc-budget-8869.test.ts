/**
 * go-to-k/cdkd#8869 through the REAL `DeployEngine` and `NestedStackProvider`,
 * on fake timers: a slow Cloud Control create finishes at default settings, at
 * the top level and inside nested stacks whose operations add up to hours, and
 * an explicit `--resource-timeout` still ends each.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { NestedStackProvider } from '../../../src/provisioning/providers/nested-stack-provider.js';
import {
  type NestedStackProviderContext,
  withNestedStackContext,
} from '../../../src/provisioning/nested-stack-context.js';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { enterCcOperation } from '../../../src/provisioning/slow-cc-operation-timeouts.js';
import { enclosingDeadlineRemainingMs } from '../../../src/deployment/resource-deadline.js';
import {
  raiseDefaultDeadline,
  withOptionalResourceDeadline,
} from '../../../src/deployment/optional-resource-deadline.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { getLogger } from '../../../src/utils/logger.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  }),
}));

// The calculator's create-only lookup (`DescribeType`) fails fast:
// registry-only classification, as in the other real-calculator suites.
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: vi.fn(() =>
        Promise.reject(
          Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        )
      ),
    },
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));

vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

// Loaded up front: a nested destroy builds a registry.
const providerClasses = await loadProviderClasses();

const MIN = 60_000;
const REGION = 'us-east-1';
const ROW = 'AWS::CloudFormation::Stack';
const MSK = 'AWS::MSK::Cluster';
const MWAA = 'AWS::MWAA::Environment';
const TOPIC = 'AWS::SNS::Topic';
const EXEMPT = 'AWS::Scheduler::Schedule';
const MINUTES: Record<string, number> = { [MSK]: 47, [MWAA]: 38, [TOPIC]: 47 };

let dir: string;
let states: Map<string, StackState>;
/** Minutes the enclosing deadline left each operation as it started. */
let left: Record<string, number>;

beforeEach(() => {
  // Real `setImmediate`: the engine's real file reads and lazy imports settle between steps.
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  vi.clearAllMocks();
  dir = mkdtempSync(join(tmpdir(), 'cdkd-8869-'));
  states = new Map();
  left = {};
});
afterEach(() => {
  clearResolvedResourceTimeouts();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const slow = (id: string, type: string): Promise<void> => {
  left[id] = enclosingDeadlineRemainingMs() / MIN;
  return new Promise((resolve) => setTimeout(resolve, MINUTES[type]! * MIN));
};
const leaf = {
  create: vi.fn(async (id: string, type: string) => {
    await slow(id, type);
    return { physicalId: `${id}-id`, attributes: {} };
  }),
  update: vi.fn(async (id: string, physicalId: string, type: string) => {
    await slow(id, type);
    return { physicalId, wasReplaced: false };
  }),
  delete: vi.fn(async (id: string, _physicalId: string, type: string) => {
    await slow(id, type);
  }),
  getAttribute: vi.fn(),
  readCurrentState: async () => undefined,
} as unknown as ResourceProvider;

/** The Cloud Control provider: the leaf behind the entry the real one calls (`enterCcOperation`). */
const ccLeaf = {
  ...leaf,
  create: (...args: Parameters<ResourceProvider['create']>) => {
    enterCcOperation(args[1], 'CREATE');
    return leaf.create(...args);
  },
  update: (...args: Parameters<ResourceProvider['update']>) => {
    enterCcOperation(args[2], 'UPDATE');
    return leaf.update(...args);
  },
  delete: (...args: Parameters<ResourceProvider['delete']>) => {
    enterCcOperation(args[2], 'DELETE');
    return leaf.delete(...args);
  },
} as ResourceProvider;

/** A chain: each resource depends on the one before it. */
const chain = (...types: string[]): CloudFormationTemplate => ({
  Resources: Object.fromEntries(
    types.map((Type, i) => [
      `R${i}`,
      { Type, Properties: {}, ...(i > 0 && { DependsOn: `R${i - 1}` }) },
    ])
  ),
});
const row = (path: string): CloudFormationTemplate => ({
  Resources: {
    Child: {
      Type: ROW,
      Properties: { TemplateURL: 'https://s3.amazonaws.com/a/child.json' },
      Metadata: { 'aws:asset:path': path },
    },
  },
});

interface Flags {
  globalMs?: number;
  perTypeMs?: Record<string, number>;
}

async function deploy(
  template: CloudFormationTemplate,
  flags?: Flags,
  nestedTemplates: Record<string, string> = {},
  extraOptions: Record<string, unknown> = {},
  routes?: ProviderRegistry
): Promise<Error | undefined> {
  setResolvedResourceTimeouts(flags);
  const nested = new NestedStackProvider() as unknown as ResourceProvider;
  const providerRegistry = {
    getProvider: vi.fn((type: string) => (type === ROW ? nested : leaf)),
    getProviderFor: vi.fn(
      (input: { resourceType: string; provisionedBy?: 'sdk' | 'cc-api' }) => {
        if (input.resourceType === ROW) return { provider: nested, provisionedBy: 'sdk' };
        const provisionedBy =
          routes?.getProviderFor(input).provisionedBy ??
          (input.resourceType === EXEMPT
            ? 'sdk'
            : (input.provisionedBy ?? (input.resourceType === TOPIC ? 'sdk' : 'cc-api')));
        return { provider: provisionedBy === 'cc-api' ? ccLeaf : leaf, provisionedBy };
      }
    ),
    getRegisteredTypes: vi.fn().mockReturnValue([]),
    validateResourceTypes: vi.fn(),
    validateResourceProperties: vi.fn(),
    ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
  };
  const stateBackend = {
    getState: vi.fn(async (name: string) => {
      const state = states.get(name);
      return state ? { state: structuredClone(state), etag: `etag-${name}` } : null;
    }),
    saveState: vi.fn(async (name: string, _region: string, state: StackState) => {
      states.set(name, structuredClone(state));
      return `etag-${name}`;
    }),
    deleteState: vi.fn(async (name: string) => void states.delete(name)),
    loadCreateTokenLedger: vi.fn(async () => null),
    stackInstanceIdForFirstWrite: vi.fn().mockResolvedValue('3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f'),
    loadRollbackJournal: vi.fn().mockResolvedValue(null),
    purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
    rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
    warmConnections: vi.fn().mockResolvedValue(undefined),
    saveRollbackJournal: vi.fn().mockResolvedValue(undefined),
    appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
    deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
  };
  const lockManager = {
    acquireLock: vi.fn().mockResolvedValue(true),
    acquireLockWithRetry: vi.fn().mockResolvedValue(true),
    releaseLock: vi.fn().mockResolvedValue(undefined),
  };
  const exportIndexStore = {
    updateForStack: vi.fn().mockResolvedValue(undefined),
    removeStack: vi.fn().mockResolvedValue(undefined),
    prefetch: vi.fn().mockResolvedValue(undefined),
    lookup: vi.fn().mockResolvedValue(null),
    loadCount: 1,
    patchEntry: vi.fn().mockResolvedValue(undefined),
  };
  const dagBuilder = new DagBuilder();
  const diffCalculator = new DiffCalculator();
  const options = {
    dryRun: false,
    concurrency: 4,
    noRollback: true,
    ...extraOptions,
    ...(flags?.globalMs !== undefined && { resourceTimeoutMs: flags.globalMs }),
    ...(flags?.perTypeMs && { resourceTimeoutByType: flags.perTypeMs }),
  };
  const engine = new DeployEngine(
    stateBackend as never,
    lockManager as never,
    dagBuilder,
    diffCalculator,
    providerRegistry as never,
    options,
    REGION,
    exportIndexStore as never
  );
  const ctx: NestedStackProviderContext = {
    stateBackend: stateBackend as never,
    lockManager: lockManager as never,
    providerRegistry: providerRegistry as never,
    parentStackName: 'P',
    parentRegion: REGION,
    accountId: '123456789012',
    awsClients: {} as never,
    stateBucket: 'cdkd-state-test',
    exportIndexStore: exportIndexStore as never,
    nestedTemplates,
    dagBuilder,
    diffCalculator,
    options,
  };
  let settled = false;
  const done = withNestedStackContext(ctx, () => engine.deploy('P', template))
    .then(
      () => undefined,
      (e: Error) => e
    )
    .finally(() => (settled = true));
  for (let i = 0; i < 1200 && !settled; i++) {
    await vi.dynamicImportSettled();
    for (let j = 0; j < 5; j++) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(MIN / 4);
  }
  expect(settled, 'the deploy never settled').toBe(true);
  return done;
}

/** The parent template and its `nestedTemplates`, `levels` nested stacks above the chain. */
function nest(leafTemplate: CloudFormationTemplate, levels = 1): [CloudFormationTemplate, Record<string, string>] {
  writeFileSync(join(dir, 'l0.json'), JSON.stringify(leafTemplate));
  for (let i = 1; i < levels; i++) {
    writeFileSync(join(dir, `l${i}.json`), JSON.stringify(row(`l${i - 1}.json`)));
  }
  const top = `l${levels - 1}.json`;
  return [row(top), { Child: join(dir, top) }];
}

const chainText = (error: Error | undefined): string => {
  const parts: string[] = [];
  for (let c: unknown = error; c instanceof Error; c = c.cause) parts.push(c.message);
  return parts.join(' | ');
};

function seed(type: string, provisionedBy: 'sdk' | 'cc-api' | undefined): void {
  states.set('P', {
    version: 7,
    region: REGION,
    stackName: 'P',
    resources: {
      R0: {
        physicalId: 'r0',
        resourceType: type,
        properties: {},
        attributes: {},
        dependencies: [],
        ...(provisionedBy && { provisionedBy }),
      },
    },
    outputs: {},
    lastModified: 0,
  });
}

describe('a slow Cloud Control create at the top level (#8869)', () => {
  it('finishes at default settings past both the 15- and the 30-minute limit', async () => {
    expect(await deploy(chain(MSK))).toBeUndefined();
    expect(left['R0']).toBe(135);
  });

  it('past the raised limit, the error names that limit and not the one the row started with', async () => {
    MINUTES[MSK] = 200;
    try {
      const text = chainText(await deploy(chain(MSK)));
      expect(text).toMatch(/timed out after (2h ?15m|135m)/);
      expect(text).not.toContain('30m');
    } finally {
      MINUTES[MSK] = 47;
    }
  });

  it('is ended by an explicit bare or per-type value', async () => {
    expect(chainText(await deploy(chain(MSK), { globalMs: 10 * MIN }))).toContain('timed out after 10m');
    expect(chainText(await deploy(chain(MSK), { perTypeMs: { [MSK]: 20 * MIN } }))).toContain(
      'timed out after 20m'
    );
  });

  it('leaves an SDK-routed type on the 30-minute default', async () => {
    expect(chainText(await deploy(chain(TOPIC)))).toContain('timed out after 30m');
    expect(left['R0']).toBe(30);
  });
});

describe('an UPDATE gets the budget of the route it takes (#8869)', () => {
  it.each([
    ['an SDK record whose create would run through Cloud Control', MWAA, 'sdk', 30],
    ['a Cloud Control record', MWAA, 'cc-api', 135],
    ['a Cloud Control record of a type now created through the SDK', TOPIC, 'cc-api', 135],
    ['an SDK record that stays on the SDK route', TOPIC, 'sdk', 30],
  ] as const)('%s', async (_what, type, provisionedBy, minutes) => {
    MINUTES[type] = 1;
    try {
      const properties = { Tags: [{ Key: 'a', Value: '1' }] };
      states.set('P', {
        version: 7,
        region: REGION,
        stackName: 'P',
        resources: {
          R0: {
            physicalId: 'r0',
            resourceType: type,
            properties,
            attributes: {},
            dependencies: [],
            provisionedBy,
          },
        },
        outputs: {},
        lastModified: 0,
      });
      const template = chain(type);
      template.Resources['R0']!.Properties = { Tags: [{ Key: 'a', Value: '2' }] };
      expect(await deploy(template)).toBeUndefined();
      expect(vi.mocked(leaf.update)).toHaveBeenCalledTimes(1);
      expect(left['R0']).toBe(minutes);
    } finally {
      Object.assign(MINUTES, { [MWAA]: 38, [TOPIC]: 47 });
    }
  });
});

describe('what a removal or a changed type deletes (#8869)', () => {

  it.each([
    ['an SDK record of a type now created through Cloud Control', MWAA, 'sdk', 30],
    ['a Cloud Control record', MWAA, 'cc-api', 135],
    ['a Cloud Control record whose type went back to its SDK provider', EXEMPT, 'cc-api', 30],
  ] as const)('%s', async (_what, type, provisionedBy, minutes) => {
    MINUTES[type] = 1;
    try {
      seed(type, provisionedBy);
      expect(await deploy({ Resources: {} })).toBeUndefined();
      expect(vi.mocked(leaf.delete)).toHaveBeenCalledTimes(1);
      expect(left['R0']).toBe(minutes);
    } finally {
      MINUTES[MWAA] = 38;
    }
  });

  it('--recreate-via-sdk-provider still deletes the Cloud Control copy', async () => {
    MINUTES[TOPIC] = 1;
    try {
      seed(TOPIC, 'cc-api');
      const recreateTargets = {
        stackName: 'P',
        viaCcApi: new Set<string>(),
        viaSdkProvider: new Set(['R0']),
      };
      expect(await deploy(chain(TOPIC), undefined, {}, { recreateTargets })).toBeUndefined();
      expect(vi.mocked(leaf.create)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(leaf.delete)).toHaveBeenCalledTimes(1);
      expect(left['R0']).toBeGreaterThan(120);
    } finally {
      MINUTES[TOPIC] = 47;
    }
  });
});

describe('a route the deploy only learns inside the row, by the real registry (#8869)', () => {
  const real = (): ProviderRegistry => {
    const registry = new ProviderRegistry();
    registerAllProviders(registry, providerClasses);
    return registry;
  };

  it.each([
    ['Yes', 135],
    ['No', 30],
  ])('a property behind Fn::If (%s) that only Cloud Control can write', async (on, minutes) => {
    const ZONE = 'AWS::Route53::HostedZone';
    MINUTES[ZONE] = 1;
    const template: CloudFormationTemplate = {
      Parameters: { On: { Type: 'String', Default: on } },
      Conditions: { C: { 'Fn::Equals': [{ Ref: 'On' }, 'Yes'] } },
      Resources: {
        R0: {
          Type: ZONE,
          Properties: {
            Name: 'example.com.',
            HostedZoneFeatures: {
              'Fn::If': ['C', { EnablePublicDNSFallback: true }, { Ref: 'AWS::NoValue' }],
            },
          },
        },
      },
    };
    expect(await deploy(template, undefined, {}, {}, real())).toBeUndefined();
    expect(left['R0']).toBe(minutes);
  });

  // An inline policy's replacement deletes the old one inside the row, not after the deploy.
  it.each([
    ['at default settings', undefined, 135],
    ['under an explicit value', { globalMs: 20 * MIN }, 20],
    ['under a value of the old type, which its delete uses', { perTypeMs: { 'AWS::IAM::RolePolicy': 180 * MIN } }, 180],
    ['under a value of the new type, which the row keeps', { perTypeMs: { [TOPIC]: 20 * MIN } }, 20],
  ] as const)('the old type of a record that names no route, %s', async (_what, flags, minutes) => {
    const POLICY = 'AWS::IAM::RolePolicy';
    Object.assign(MINUTES, { [POLICY]: 0.1, [TOPIC]: 0.1 });
    try {
      seed(POLICY, undefined);
      expect(real().getProviderFor({ resourceType: POLICY }).provisionedBy).toBe('cc-api');
      expect(
        await deploy(chain(TOPIC), flags, {}, { forceStatefulRecreation: true }, real())
      ).toBeUndefined();
      expect(vi.mocked(leaf.delete)).toHaveBeenCalledTimes(1);
      expect(Math.round(left['R0']!)).toBe(minutes);
    } finally {
      MINUTES[TOPIC] = 47;
    }
  });
});

describe('raiseDefaultDeadline (#8869)', () => {
  const run = async (
    raises: Array<[operation: 'CREATE' | 'DELETE', minutes: number, runs?: number]>,
    opts: { timeoutMs?: number; isDefault?: boolean; minutes: number }
  ): Promise<unknown> => {
    const done = withOptionalResourceDeadline(
      async () => {
        for (const [operation, budget, runs = opts.minutes] of raises) {
          raiseDefaultDeadline(operation, 'T', budget * MIN);
          await new Promise((resolve) => setTimeout(resolve, runs * MIN));
        }
        return 'ok';
      },
      {
        warnAfterMs: 5 * MIN,
        timeoutMs: opts.timeoutMs ?? 30 * MIN,
        isDefault: opts.isDefault ?? true,
        onTimeout: (elapsedMs, limitMs) => new Error(`${elapsedMs / MIN} of ${limitMs / MIN}`),
      }
    ).catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(300 * MIN);
    return done;
  };

  it('ends the operation at the raised limit, and never lowers one', async () => {
    expect(await run([['CREATE', 120]], { minutes: 100 })).toBe('ok');
    expect(await run([['CREATE', 120]], { minutes: 200 })).toBe('120 of 120');
    expect(await run([['CREATE', 10]], { minutes: 200 })).toBe('30 of 30');
  });

  it('gives each operation of a replacement its own time, and a retry none', async () => {
    expect(await run([['DELETE', 85], ['CREATE', 85]], { minutes: 70 })).toBe('ok');
    expect(await run([['DELETE', 85], ['DELETE', 85]], { minutes: 70 })).toBe('85 of 85');
    expect(await run([['DELETE', 85], ['CREATE', 85]], { minutes: 84 })).toBe('ok');
    expect(await run([['DELETE', 60], ['CREATE', 85]], { minutes: 59 })).toBe('ok');
  });

  it('gives the create after the delete of a delete-first replacement its own time, once', async () => {
    const refused: ['CREATE', number, number] = ['CREATE', 135, 1];
    expect(await run([refused, ['DELETE', 135, 40], ['CREATE', 135, 130]], { minutes: 0 })).toBe('ok');
    expect(
      await run([refused, ['DELETE', 135, 40], ['CREATE', 135, 100], ['CREATE', 135, 100]], { minutes: 0 })
    ).toBe('176 of 176');
  });

  it('leaves a value the user set', async () => {
    expect(await run([['CREATE', 120]], { minutes: 200, isDefault: false })).toBe('30 of 30');
  });

  it('reaches only its own row, not the nested stack around it', async () => {
    const inner = (): Promise<unknown> =>
      withOptionalResourceDeadline(
        async () => {
          raiseDefaultDeadline('CREATE', 'T', 120 * MIN);
          await new Promise((resolve) => setTimeout(resolve, 100 * MIN));
        },
        { warnAfterMs: MIN, timeoutMs: 30 * MIN, isDefault: true, onTimeout: () => new Error('in') }
      );
    const outer = withOptionalResourceDeadline(inner, {
      warnAfterMs: MIN,
      timeoutMs: 60 * MIN,
      isDefault: true,
      onTimeout: () => new Error('out'),
    }).catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(300 * MIN);
    expect(await outer).toBe('out');
  });
});

describe('withOptionalResourceDeadline without a deadline (#8869)', () => {
  it('leaves no timer and no warning behind an operation that ends early', async () => {
    const onWarn = vi.fn();
    const onTimeout = (): Error => new Error('unused');
    await withOptionalResourceDeadline(async () => 'ok', {
      warnAfterMs: 5 * MIN,
      timeoutMs: undefined,
      isDefault: true,
      onWarn,
      onTimeout,
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(onWarn).not.toHaveBeenCalled();
  });
});

describe('nested stacks have no overall default deadline (#8869)', () => {
  it.each([1, 2])('a chain past any single limit finishes %d level(s) down', async (levels) => {
    // 47 + 38 + 38 + 47 = 170 minutes.
    expect(await deploy(...withFlags(nest(chain(MSK, MWAA, MWAA, MSK), levels)))).toBeUndefined();
    // Each resource gets its own whole budget: no row's deadline is charged.
    expect(left).toEqual({ R0: 135, R1: 135, R2: 135, R3: 135 });
    const warns = vi.mocked(getLogger().warn).mock.calls.map((c) => String(c[0]));
    const rowWarning = warns.find((w) => w.includes(ROW));
    expect(rowWarning).toContain('has been creating for 5m');
    expect(rowWarning).not.toMatch(/time ?out|limit|--resource-timeout/i);
  });

  it('a child resource past its OWN deadline still fails the row', async () => {
    const [template, templates] = nest(chain(TOPIC));
    expect(chainText(await deploy(template, undefined, templates))).toContain('timed out after 30m');
  });

  it.each([
    ['bare', { globalMs: 60 * MIN }],
    ['per-type', { perTypeMs: { [ROW]: 60 * MIN } }],
  ] as const)('an explicit %s value bounds the whole row', async (_kind, flags) => {
    const [template, templates] = nest(chain(MSK, MWAA));
    const error = await deploy(template, flags, templates);
    expect(chainText(error)).toContain(`(${ROW}) in ${REGION} timed out after 1h`);
  });

  it('a deploy that removes a nested stack waits out its deletes', async () => {
    const [template, templates] = nest(chain(MSK, MWAA));
    MINUTES[MSK] = 29; // its delete handler states 30 minutes
    try {
      expect(await deploy(template, undefined, templates)).toBeUndefined();
      left = {};
      expect(await deploy(chain(MSK))).toBeUndefined();
    } finally {
      MINUTES[MSK] = 47;
    }
    expect(states.has('P~Child')).toBe(false);
    // The removed child's MWAA delete, in a destroy that is handed no timeout.
    expect(left['R1']).toBe(135);
  });
});

function withFlags(
  nested: [CloudFormationTemplate, Record<string, string>]
): [CloudFormationTemplate, undefined, Record<string, string>] {
  return [nested[0], undefined, nested[1]];
}
