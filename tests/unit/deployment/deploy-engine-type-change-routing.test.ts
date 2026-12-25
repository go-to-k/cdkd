/**
 * Issues [#2668](https://github.com/go-to-k/cdkd/issues/2668) and
 * [#3036](https://github.com/go-to-k/cdkd/issues/3036): a resource whose `Type`
 * changes on an existing logical id.
 *
 * The diff emits it as an UPDATE carrying the TEMPLATE's (new) type. A
 * replacement has two halves with two types, and this suite pins which type
 * each half routes on:
 *
 *   - the OLD resource's delete (and the stateful guard that decides whether it
 *     may happen) → the STATE record's type and layer;
 *   - the create → the template's type;
 *   - the no-op skip never swallows the row, even when the two property bags
 *     compare equal (#3036).
 *
 * The registry double hands out ONE PROVIDER PER TYPE, which is the whole
 * discriminator: with a single shared provider "delete was called" is satisfied
 * by the mis-route this fixes.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { performRollback as performRollbackFn } from '../../../src/deployment/deploy-engine/rollback.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { ccAlreadyExistsError } from '../_aws-sdk-error.js';

// No real AWS client: the create-only DescribeType prefetch reads the
// process-global client factory (see _inert-cloudformation-client.ts).
// go-to-k/cdkd#7400: a custom resource's create builds its request StackId
// from the account, which this file's stubbed AWS cannot name; not the subject.
vi.mock('../../../src/deployment/deploy-engine/custom-resource-stack-id.js', () => ({
  customResourceStackIdFor: vi.fn(async () => undefined),
}));

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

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

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockResolvedValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

/** The live-progress LABEL, captured so the VERB can be asserted. */
const taskLabels: string[] = [];
vi.mock('../../../src/utils/live-renderer.js', async (orig) => {
  const actual = (await orig()) as { getLiveRenderer: () => Record<string, unknown> };
  return {
    ...actual,
    // The REAL renderer with `addTask` observed, so nothing else it does changes.
    getLiveRenderer: () => {
      const real = actual.getLiveRenderer();
      return new Proxy(real, {
        get(target, prop) {
          const value = target[prop as string];
          if (typeof value !== 'function') return value;
          const fn = value as (...args: unknown[]) => unknown;
          if (prop === 'addTask') {
            return (id: string, label: string) => {
              taskLabels.push(label);
              return fn.call(target, id, label);
            };
          }
          return fn.bind(target);
        },
      });
    },
  };
});

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

// `performRollback` stays REAL; wrapped so a case can count the engine's calls.
vi.mock('../../../src/deployment/deploy-engine/rollback.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/deploy-engine/rollback.js')>();
  return { ...actual, performRollback: vi.fn(actual.performRollback) };
});

const STACK_NAME = 'MyStack';
const LOGICAL_ID = 'Thing';
// Keep the old type unguarded so these routing cases need no replacement consent.
const OLD_TYPE = 'AWS::IAM::Role';
const NEW_TYPE = 'AWS::SQS::Queue';
const STATEFUL_TYPE = 'AWS::SSM::Parameter';
const OLD_PHYSICAL_ID = 'old-role';
const NEW_PHYSICAL_ID = 'https://sqs.us-east-1.amazonaws.com/111122223333/new-queue';

type ProviderDouble = {
  create: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  getAttribute: ReturnType<typeof vi.fn>;
};

function makeProvider(createdPhysicalId: string): ProviderDouble {
  return {
    create: vi.fn().mockResolvedValue({
      physicalId: createdPhysicalId,
      attributes: { Arn: `attr-of-${createdPhysicalId}` },
    }),
    update: vi.fn().mockResolvedValue({ physicalId: createdPhysicalId }),
    delete: vi.fn().mockResolvedValue(undefined),
    getAttribute: vi.fn(),
  };
}

describe('DeployEngine routes each half of a Type-change replacement on its own type', () => {
  let mockStateBackend: { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn> };
  let mockLockManager: {
    acquireLockWithRetry: ReturnType<typeof vi.fn>;
    listRetiringExports: ReturnType<typeof vi.fn>;
    releaseLock: ReturnType<typeof vi.fn>;
  };
  let mockDagBuilder: {
    buildGraph: ReturnType<typeof vi.fn>;
    getExecutionLevels: ReturnType<typeof vi.fn>;
    getDirectDependencies: ReturnType<typeof vi.fn>;
  };
  let mockDiffCalculator: {
    calculateDiff: ReturnType<typeof vi.fn>;
    hasChanges: ReturnType<typeof vi.fn>;
    filterByType: ReturnType<typeof vi.fn>;
  };
  /** The change map the last `arrange` handed the diff double, for a case that edits it. */
  let arrangedChanges: Map<string, ResourceChange>;
  /** One provider per (type, layer): `sdk:<type>` / `cc-api:<type>`. */
  let providers: Map<string, ProviderDouble>;
  let mockProviderRegistry: {
    getProvider: ReturnType<typeof vi.fn>;
    getProviderFor: ReturnType<typeof vi.fn>;
    getRegisteredTypes: ReturnType<typeof vi.fn>;
    validateResourceTypes: ReturnType<typeof vi.fn>;
    validateResourceProperties: ReturnType<typeof vi.fn>;
    ccRouteUnavailableReason: ReturnType<typeof vi.fn>;
  };
  let mockExportIndexStore: {
    updateForStack: ReturnType<typeof vi.fn>;
    prefetch: ReturnType<typeof vi.fn>;
    lookup: ReturnType<typeof vi.fn>;
    loadCount: 1,
    patchEntry: ReturnType<typeof vi.fn>;
  };

  const providerFor = (type: string, layer: 'sdk' | 'cc-api' = 'sdk'): ProviderDouble => {
    const key = `${layer}:${type}`;
    let p = providers.get(key);
    if (!p) {
      // Every double "creates" the same id so a test can also make the two
      // types' ids COLLIDE by overriding one of them.
      p = makeProvider(NEW_PHYSICAL_ID);
      providers.set(key, p);
    }
    return p;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    taskLabels.length = 0;
    providers = new Map();
    mockLockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      listRetiringExports: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
    mockDagBuilder = {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    };
    mockDiffCalculator = {
      calculateDiff: vi.fn(),
      hasChanges: vi.fn().mockReturnValue(true),
      filterByType: vi
        .fn()
        .mockImplementation((changes: Map<string, ResourceChange>, type: string) =>
          Array.from(changes.values()).filter((c) => c.changeType === type)
        ),
    };
    mockProviderRegistry = {
      getProvider: vi.fn().mockImplementation((type: string) => providerFor(type)),
      // Mirrors the real decision's two inputs that matter here: the TYPE picks
      // the provider, and a recorded `cc-api` layer is sticky.
      getProviderFor: vi
        .fn()
        .mockImplementation((input: { resourceType: string; provisionedBy?: 'sdk' | 'cc-api' }) => {
          const layer = input.provisionedBy === 'cc-api' ? 'cc-api' : 'sdk';
          return { provider: providerFor(input.resourceType, layer), provisionedBy: layer };
        }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    };
    mockStateBackend = {
      getState: vi.fn(),
      saveState: vi.fn().mockResolvedValue('etag-new'),
    };
    mockExportIndexStore = {
      updateForStack: vi.fn().mockResolvedValue(undefined),
      prefetch: vi.fn().mockResolvedValue(undefined),
      lookup: vi.fn().mockResolvedValue(null),
      loadCount: 1,
      patchEntry: vi.fn().mockResolvedValue(undefined),
    };
  });

  function makeEngine(options: Record<string, unknown> = {}) {
    return new DeployEngine(
      mockStateBackend as never,
      mockLockManager as never,
      mockDagBuilder as never,
      mockDiffCalculator as never,
      mockProviderRegistry as never,
      { dryRun: false, ...options } as never,
      'us-east-1',
      mockExportIndexStore as never
    );
  }

  interface Arrangement {
    recordedType: string;
    templateType: string;
    recordedProps?: Record<string, unknown>;
    templateProps?: Record<string, unknown>;
    provisionedBy?: 'sdk' | 'cc-api';
    /** Omit the diff's synthetic `Type` row, as a change-shape regression would. */
    omitTypeRow?: boolean;
    attributeChanges?: ResourceChange['attributeChanges'];
    updateReplacePolicy?: 'Retain' | 'Snapshot';
  }

  function arrange(a: Arrangement): CloudFormationTemplate {
    const recordedProps = a.recordedProps ?? { Marker: 'old' };
    const templateProps = a.templateProps ?? { Marker: 'new' };
    const record = {
      physicalId: OLD_PHYSICAL_ID,
      resourceType: a.recordedType,
      properties: { ...recordedProps },
      // Create-time attributes of the OLD resource: they must not survive onto
      // the new record.
      attributes: { Arn: 'attr-of-the-OLD-resource', RoleId: 'old-role-id' },
      dependencies: [],
      ...(a.provisionedBy && { provisionedBy: a.provisionedBy }),
    } as unknown as ResourceState;
    const state: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: 'us-east-1',
      stackName: STACK_NAME,
      resources: { [LOGICAL_ID]: record },
      outputs: {},
      lastModified: 0,
    };
    mockStateBackend.getState.mockResolvedValue({ state, etag: 'etag-old' });
    const typeDiffers = a.recordedType !== a.templateType;
    const change: ResourceChange = {
      logicalId: LOGICAL_ID,
      changeType: 'UPDATE',
      resourceType: a.templateType,
      currentProperties: { ...recordedProps },
      desiredProperties: { ...templateProps },
      propertyChanges:
        typeDiffers && !a.omitTypeRow
          ? [
              {
                path: 'Type',
                oldValue: a.recordedType,
                newValue: a.templateType,
                requiresReplacement: true,
              },
            ]
          : typeDiffers
            ? []
            : [{ path: 'Marker', oldValue: 'old', newValue: 'new', requiresReplacement: false }],
      ...(a.attributeChanges && { attributeChanges: a.attributeChanges }),
    };
    arrangedChanges = new Map<string, ResourceChange>([[LOGICAL_ID, change]]);
    mockDiffCalculator.calculateDiff.mockResolvedValue(arrangedChanges);
    return {
      Resources: {
        [LOGICAL_ID]: {
          Type: a.templateType,
          Properties: { ...templateProps },
          ...(a.updateReplacePolicy && { UpdateReplacePolicy: a.updateReplacePolicy }),
        },
      },
    } as CloudFormationTemplate;
  }

  async function deployAndCatch(
    engine: InstanceType<typeof DeployEngine>,
    template: CloudFormationTemplate
  ): Promise<unknown> {
    return engine.deploy(STACK_NAME, template).then(
      () => undefined,
      (e: unknown) => e
    );
  }

  /** The engine wraps a provisioning failure; the refusal's text is on the `cause` chain. */
  function chainText(err: unknown): string {
    const parts: string[] = [];
    let cur: unknown = err;
    for (let depth = 0; cur instanceof Error && depth < 8; depth++) {
      parts.push(`${(cur as { code?: string }).code ?? ''} ${cur.message}`);
      cur = cur.cause;
    }
    return parts.join('\n');
  }

  /** The record the LAST `saveState` persisted for the row. */
  function savedRecord(): ResourceState | undefined {
    const calls = mockStateBackend.saveState.mock.calls;
    const last = calls[calls.length - 1];
    return (last?.[2] as StackState | undefined)?.resources[LOGICAL_ID];
  }

  for (const layer of ['sdk', 'cc-api'] as const) {
    it(`deletes the OLD resource through the OLD type's provider (record on ${layer})`, async () => {
      const template = arrange({
        recordedType: OLD_TYPE,
        templateType: NEW_TYPE,
        provisionedBy: layer,
      });
      const err = await deployAndCatch(makeEngine(), template);
      expect(err).toBeUndefined();

      // The delete: old type, recorded layer, old physical id.
      const oldProvider = providerFor(OLD_TYPE, layer);
      expect(oldProvider.delete).toHaveBeenCalledTimes(1);
      const [delLogicalId, delPhysicalId, delType] = oldProvider.delete.mock.calls[0]!;
      expect(delLogicalId).toBe(LOGICAL_ID);
      expect(delPhysicalId).toBe(OLD_PHYSICAL_ID);
      expect(delType).toBe(OLD_TYPE);

      // The mis-route this replaces: the NEW type's provider, on either layer,
      // must never be asked to delete anything.
      expect(providerFor(NEW_TYPE, 'sdk').delete).not.toHaveBeenCalled();
      expect(providerFor(NEW_TYPE, 'cc-api').delete).not.toHaveBeenCalled();

      // The create: new type, and NOT the old type's provider. The new
      // resource's layer is a fresh decision, not the old record's.
      const newProvider = providerFor(NEW_TYPE, 'sdk');
      expect(newProvider.create).toHaveBeenCalledTimes(1);
      expect(newProvider.create.mock.calls[0]![1]).toBe(NEW_TYPE);
      expect(oldProvider.create).not.toHaveBeenCalled();

      // Never an in-place update, of either type.
      for (const p of providers.values()) expect(p.update).not.toHaveBeenCalled();
    });
  }

  it('records the NEW type, the new physical id, and none of the old attributes', async () => {
    const template = arrange({ recordedType: OLD_TYPE, templateType: NEW_TYPE });
    expect(await deployAndCatch(makeEngine(), template)).toBeUndefined();
    const record = savedRecord();
    expect(record?.resourceType).toBe(NEW_TYPE);
    expect(record?.physicalId).toBe(NEW_PHYSICAL_ID);
    expect(record?.attributes).toEqual({ Arn: `attr-of-${NEW_PHYSICAL_ID}` });
    expect(record?.attributes).not.toHaveProperty('RoleId');
  });

  describe('#3036: the no-op skip must not swallow a Type change', () => {
    const SAME = { Marker: 'same' };

    it('replaces when the two property bags compare EQUAL', async () => {
      const template = arrange({
        recordedType: OLD_TYPE,
        templateType: NEW_TYPE,
        recordedProps: SAME,
        templateProps: SAME,
      });
      expect(await deployAndCatch(makeEngine(), template)).toBeUndefined();
      // Pre-fix: zero provider calls and the record kept the OLD type.
      expect(providerFor(NEW_TYPE).create).toHaveBeenCalledTimes(1);
      expect(providerFor(OLD_TYPE).delete).toHaveBeenCalledTimes(1);
      expect(providerFor(OLD_TYPE).delete.mock.calls[0]![1]).toBe(OLD_PHYSICAL_ID);
      expect(savedRecord()?.resourceType).toBe(NEW_TYPE);
    });

    it('replaces rather than taking the attribute-only branch nested in the skip', async () => {
      // That branch spreads `...currentResource`, so it kept the OLD type while
      // reporting "updated (metadata)".
      const template = arrange({
        recordedType: OLD_TYPE,
        templateType: NEW_TYPE,
        recordedProps: SAME,
        templateProps: SAME,
        attributeChanges: [
          { attribute: 'DeletionPolicy', oldValue: undefined, newValue: 'Delete' },
        ] as ResourceChange['attributeChanges'],
      });
      expect(await deployAndCatch(makeEngine(), template)).toBeUndefined();
      expect(providerFor(NEW_TYPE).create).toHaveBeenCalledTimes(1);
      expect(savedRecord()?.resourceType).toBe(NEW_TYPE);
    });

    it('replaces even when the change carries no synthetic Type row', async () => {
      // The verdict is read off the RECORD, so a diff shape that drops the row
      // cannot send the old physical id into the new type's `update()`.
      const template = arrange({
        recordedType: OLD_TYPE,
        templateType: NEW_TYPE,
        omitTypeRow: true,
      });
      expect(await deployAndCatch(makeEngine(), template)).toBeUndefined();
      expect(providerFor(NEW_TYPE).create).toHaveBeenCalledTimes(1);
      expect(providerFor(NEW_TYPE).update).not.toHaveBeenCalled();
      expect(providerFor(OLD_TYPE).delete).toHaveBeenCalledTimes(1);
      const { getLogger } = await import('../../../src/utils/logger.js');
      const lines = vi.mocked(getLogger().info).mock.calls.map((c) => String(c[0]));
      expect(lines.filter((l) => l.startsWith('Replacing '))).toEqual([
        `Replacing Thing (${OLD_TYPE} -> ${NEW_TYPE}) - resource type changed`,
      ]);
    });

    it('CONTROL: an unchanged type with equal bags is still skipped', async () => {
      // The other polarity. A fix that disabled the skip outright would turn
      // every resolved-equal UPDATE into a provider call.
      const template = arrange({
        recordedType: OLD_TYPE,
        templateType: OLD_TYPE,
        recordedProps: SAME,
        templateProps: SAME,
      });
      expect(await deployAndCatch(makeEngine(), template)).toBeUndefined();
      for (const p of providers.values()) {
        expect(p.create).not.toHaveBeenCalled();
        expect(p.update).not.toHaveBeenCalled();
        expect(p.delete).not.toHaveBeenCalled();
      }
    });
  });

  describe('the stateful guard evaluates the OLD type', () => {
    it('refuses a STATEFUL old type becoming a non-stateful one, before any provider call', async () => {
      // Pre-fix the guard keyed on the template's type, so this escaped it.
      const template = arrange({ recordedType: STATEFUL_TYPE, templateType: NEW_TYPE });
      const err = await deployAndCatch(makeEngine({ noRollback: true }), template);
      expect(err, 'the deploy did not throw').toBeDefined();
      expect(chainText(err)).toContain('STATEFUL_REPLACE_BLOCKED');
      expect(chainText(err)).toContain('--force-stateful-recreation');
      expect(chainText(err)).toContain(STATEFUL_TYPE);
      for (const p of providers.values()) {
        expect(p.create).not.toHaveBeenCalled();
        expect(p.delete).not.toHaveBeenCalled();
      }
    });

    it('proceeds under --force-stateful-recreation, deleting through the stateful OLD type', async () => {
      const template = arrange({ recordedType: STATEFUL_TYPE, templateType: NEW_TYPE });
      const err = await deployAndCatch(makeEngine({ forceStatefulRecreation: true }), template);
      expect(err).toBeUndefined();
      const oldDelete = providerFor(STATEFUL_TYPE).delete;
      expect(oldDelete).toHaveBeenCalledTimes(1);
      expect(oldDelete.mock.calls[0]![2]).toBe(STATEFUL_TYPE);
      // The consent reaches the provider's own data guard.
      expect(oldDelete.mock.calls[0]![4]).toMatchObject({ forceDataDelete: true });
    });

    it('does NOT refuse a non-stateful old type becoming a stateful one', async () => {
      // Nothing stateful is destroyed; pre-fix this was a false refusal.
      const template = arrange({ recordedType: OLD_TYPE, templateType: STATEFUL_TYPE });
      expect(await deployAndCatch(makeEngine(), template)).toBeUndefined();
      expect(providerFor(STATEFUL_TYPE).create).toHaveBeenCalledTimes(1);
      expect(providerFor(OLD_TYPE).delete).toHaveBeenCalledTimes(1);
    });
  });

  it('treats an EQUAL physical id across two types as two resources', async () => {
    // Overlapping namespaces: a log group and a Lambda function can both be the
    // bare name `myapp`. The same-type guard reads an equal id as "the Create
    // API handed back the existing resource" and refuses; across a Type change
    // the create was genuine and the old resource still has to go.
    providerFor(NEW_TYPE).create.mockResolvedValue({ physicalId: OLD_PHYSICAL_ID, attributes: {} });
    const template = arrange({ recordedType: OLD_TYPE, templateType: NEW_TYPE });
    expect(await deployAndCatch(makeEngine(), template)).toBeUndefined();
    expect(providerFor(OLD_TYPE).delete).toHaveBeenCalledTimes(1);
    expect(providerFor(NEW_TYPE).delete).not.toHaveBeenCalled();
    expect(savedRecord()?.resourceType).toBe(NEW_TYPE);
  });

  it('CONTROL: an equal physical id within ONE type is still refused as name-idempotent', async () => {
    const SAME_TYPE = OLD_TYPE;
    providerFor(SAME_TYPE).create.mockResolvedValue({
      physicalId: OLD_PHYSICAL_ID,
      attributes: {},
    });
    const template = arrange({ recordedType: SAME_TYPE, templateType: SAME_TYPE });
    // Make the same-type row a replacement.
    arrangedChanges.get(LOGICAL_ID)!.propertyChanges![0]!.requiresReplacement = true;
    const err = await deployAndCatch(makeEngine({ noRollback: true }), template);
    expect(chainText(err)).toContain('name-idempotent');
    expect(providerFor(SAME_TYPE).delete).not.toHaveBeenCalled();
  });

  it.each([
    ['a top-level engine', undefined],
    ['a nested child engine', { parentStack: 'Top', parentLogicalId: 'Child', parentRegion: 'us-east-1' }],
    ['a grandchild engine', { parentStack: 'Top~Child', parentLogicalId: 'Grand', parentRegion: 'us-east-1' }],
  ])(
    '--no-rollback: %s ends on the recovery that applies to it (go-to-k/cdkd#3864)',
    async (_label, parentStackInfo) => {
      // A nested child's stack-less `cdkd rollback` resolves to the top-level
      // stack, whose own failure message follows, so the child names none.
      const template = arrange({ recordedType: OLD_TYPE, templateType: NEW_TYPE });
      arrangedChanges.set('Boom', {
        logicalId: 'Boom',
        changeType: 'CREATE',
        resourceType: 'AWS::Test::Boom',
        desiredProperties: {},
      });
      (template.Resources as Record<string, unknown>)['Boom'] = { Type: 'AWS::Test::Boom', Properties: {} };
      providerFor('AWS::Test::Boom').create.mockRejectedValue(new Error('boom'));
      Object.assign(mockStateBackend, { appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined) });
      const { getLogger } = await import('../../../src/utils/logger.js');
      const warn = getLogger().warn as ReturnType<typeof vi.fn>;
      warn.mockClear();

      const err = await deployAndCatch(
        makeEngine({ noRollback: true, ...(parentStackInfo && { parentStackInfo }) }),
        template
      );

      expect(err, 'the deploy did not fail').toBeDefined();
      const lines = warn.mock.calls.map((c) => String(c[0]));
      const hint = lines.find((l) => l.startsWith('Partial state has been saved.'));
      expect(hint, 'the --no-rollback arm was not reached').toBeDefined();
      if (parentStackInfo === undefined) {
        expect(hint).toBe(
          'Partial state has been saved. Resume, revert, or clean up with one of:\n' +
            '  cdkd deploy MyStack\n' +
            '  cdkd rollback MyStack\n' +
            '  cdkd destroy MyStack'
        );
      } else {
        expect(hint).toBe(
          "Partial state has been saved. This is a nested stack: recover it through its top-level " +
            "stack 'Top', whose own message follows."
        );
        expect(hint).not.toContain('cdkd rollback');
      }
    }
  );

  it.each([
    ['a top-level engine', undefined, 'MyStack', ''],
    [
      'a grandchild engine',
      { parentStack: 'Top~Child', parentLogicalId: 'Grand', parentRegion: 'us-east-1' },
      'Top',
      'This is a nested stack: recover it through its top-level stack. ',
    ],
  ] as const)(
    'interrupted: %s names the commands itself, promising no parent message (go-to-k/cdkd#3875, #6245)',
    async (_label, parentStackInfo, named, prefix) => {
      const template = arrange({ recordedType: OLD_TYPE, templateType: NEW_TYPE });
      arrangedChanges.set('Boom', {
        logicalId: 'Boom',
        changeType: 'CREATE',
        resourceType: 'AWS::Test::Boom',
        desiredProperties: {},
      });
      (template.Resources as Record<string, unknown>)['Boom'] = { Type: 'AWS::Test::Boom', Properties: {} };
      const engine = makeEngine({ ...(parentStackInfo && { parentStackInfo }) });
      const fields = engine as unknown as { interrupted: boolean; interruptCause: string | null };
      providerFor('AWS::Test::Boom').create.mockImplementation(async () => {
        fields.interrupted = true;
        fields.interruptCause = 'user';
        const inner = new Error('Deployment interrupted by user (Ctrl+C)');
        inner.name = 'InterruptedError';
        throw inner;
      });
      Object.assign(mockStateBackend, { appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined) });
      const { getLogger } = await import('../../../src/utils/logger.js');
      const info = getLogger().info as ReturnType<typeof vi.fn>;
      info.mockClear();

      await deployAndCatch(engine, template);

      const hint = info.mock.calls.map((c) => String(c[0])).find((l) => l.startsWith('Partial state saved'));
      expect(hint, 'the interrupted arm was not reached').toBeDefined();
      expect(hint!.replace(/^Partial state saved \(\d+ resources\)\. /, '')).toBe(
        `${prefix}Resume, revert, or clean up with one of:\n` +
          `  cdkd deploy ${named}\n` +
          `  cdkd rollback ${named}\n` +
          `  cdkd destroy ${named}`
      );
      expect(hint).not.toContain('whose own message follows');
    }
  );

  it.each([
    ['a user interrupt (SIGINT fired first)', 'user', 'interrupted', false],
    ['no interrupt (CONTROL)', null, 'auto-rollback-started', true],
    ['a sibling-failure abort (CONTROL)', 'sibling-failure', 'auto-rollback-started', true],
  ] as const)(
    'a WRAPPED InterruptedError after %s: journal %s, rollback %s (go-to-k/cdkd#3875)',
    async (_label, cause, reason, rollsBack) => {
      // A Ctrl-C raised by the engine's retry backoff, or by a NESTED child
      // engine's poll, reaches the outer catch wrapped in
      // `provisionResource`'s `ProvisioningError`, where neither the class
      // test nor the `InterruptedWaitError` cause walk sees it. The engine's
      // own SIGINT handler has set `interruptCause = 'user'` before either can
      // observe the signal, so that is what the branch keys on. A real SIGINT
      // is not emitted here because it races the test runner's own listeners;
      // the user row calls the engine's registered listener instead.
      const template = arrange({ recordedType: OLD_TYPE, templateType: NEW_TYPE });
      arrangedChanges.set('Boom', {
        logicalId: 'Boom',
        changeType: 'CREATE',
        resourceType: 'AWS::Test::Boom',
        desiredProperties: {},
      });
      (template.Resources as Record<string, unknown>)['Boom'] = { Type: 'AWS::Test::Boom', Properties: {} };
      mockDagBuilder.getDirectDependencies.mockImplementation((_dag: unknown, id: string) =>
        id === 'Boom' ? [LOGICAL_ID] : []
      );
      const engine = makeEngine();
      const fields = engine as unknown as { interrupted: boolean; interruptCause: string | null };
      // The user row fires the SIGINT listener `deploy()` itself registered —
      // found by diffing the listener list, so no real signal is raised — which
      // proves the handler-to-branch link, not only the branch condition.
      const before = new Set(process.listeners('SIGINT'));
      providerFor('AWS::Test::Boom').create.mockImplementation(async () => {
        if (cause === 'user') {
          const registered = process.listeners('SIGINT').filter((l) => !before.has(l));
          expect(registered, 'deploy() registered no SIGINT listener').toHaveLength(1);
          (registered[0] as () => void)();
          expect(fields.interruptCause).toBe('user');
        } else if (cause !== null) {
          fields.interrupted = true;
          fields.interruptCause = cause;
        }
        // The shape a child engine's poll or a backoff's `onInterrupted`
        // produces: this module's private `InterruptedError`, spelled by name.
        const inner = new Error('Deployment interrupted by user (Ctrl+C)');
        inner.name = 'InterruptedError';
        throw inner;
      });
      const appendRollbackJournalSegment = vi.fn().mockResolvedValue(undefined);
      Object.assign(mockStateBackend, { appendRollbackJournalSegment });
      const performRollback = vi.mocked(performRollbackFn);
      performRollback.mockClear();

      const err = await deployAndCatch(engine, template);

      expect(err, 'the deploy did not fail').toBeDefined();
      const reasons = appendRollbackJournalSegment.mock.calls.map(
        (c) => (c[2] as { reason: string }).reason
      );
      expect(reasons).toContain(reason);
      expect(performRollback).toHaveBeenCalledTimes(rollsBack ? 1 : 0);
      // The wrapper is the binding the engine calls: a rolling-back row's
      // call carries THIS engine's deps.
      if (rollsBack) {
        expect((performRollback.mock.calls[0]![0] as { owner: unknown }).owner).toBe(engine);
      }
    }
  );

  it('journals BOTH types, so a rollback can re-create the old one through its own provider', async () => {
    // `resourceType` on the op is the template's type; without the second field
    // the journal names only the NEW one.
    const template = arrange({ recordedType: OLD_TYPE, templateType: NEW_TYPE });
    // A second resource that depends on the replaced one and FAILS, so the
    // completed replacement is what the journal segment has to carry.
    arrangedChanges.set('Boom', {
      logicalId: 'Boom',
      changeType: 'CREATE',
      resourceType: 'AWS::Test::Boom',
      desiredProperties: {},
    });
    (template.Resources as Record<string, unknown>)['Boom'] = {
      Type: 'AWS::Test::Boom',
      Properties: {},
    };
    mockDagBuilder.getDirectDependencies.mockImplementation((_dag: unknown, id: string) =>
      id === 'Boom' ? [LOGICAL_ID] : []
    );
    providerFor('AWS::Test::Boom').create.mockRejectedValue(new Error('boom'));
    const appendRollbackJournalSegment = vi.fn().mockResolvedValue(undefined);
    Object.assign(mockStateBackend, { appendRollbackJournalSegment });

    const err = await deployAndCatch(makeEngine({ noRollback: true }), template);
    expect(err, 'the deploy did not fail').toBeDefined();
    expect(appendRollbackJournalSegment).toHaveBeenCalledTimes(1);
    const segment = appendRollbackJournalSegment.mock.calls[0]![2] as {
      operations: Array<Record<string, unknown>>;
    };
    const op = segment.operations.find((o) => o['logicalId'] === LOGICAL_ID);
    expect(op, 'the completed replacement was not journaled').toBeDefined();
    expect(op!['resourceType']).toBe(NEW_TYPE);
    expect(op!['previousResourceType']).toBe(OLD_TYPE);
    expect((op!['previousState'] as ResourceState).resourceType).toBe(OLD_TYPE);
  });

  describe('the custom-resource family is ONE id namespace; a shared provider instance is not', () => {
    // A handler may return the same `PhysicalResourceId` for `Custom::Foo` and
    // `Custom::Bar`. There the equal id IS the existing resource: deleting "the
    // old one" would send `Delete` for what the create just built. The verdict
    // is keyed on the TYPES, not on the two halves resolving to one provider
    // instance — `register-providers.ts` shares one instance across types whose
    // namespaces are disjoint (IAM User / Group, the EC2 family, ...).
    const shareOneProvider = (): ProviderDouble => {
      const shared = makeProvider(OLD_PHYSICAL_ID);
      mockProviderRegistry.getProviderFor.mockImplementation(() => ({
        provider: shared,
        provisionedBy: 'sdk' as const,
      }));
      mockProviderRegistry.getProvider.mockReturnValue(shared);
      return shared;
    };

    it('keeps the name-idempotent guard live: refuses, and deletes NOTHING', async () => {
      const shared = shareOneProvider();
      const template = arrange({ recordedType: 'Custom::Foo', templateType: 'Custom::Bar' });
      const err = await deployAndCatch(makeEngine({ noRollback: true }), template);
      expect(chainText(err)).toContain('NAMED_REPLACEMENT_IDEMPOTENT_CREATE');
      expect(shared.delete).not.toHaveBeenCalled();
    });

    it('CONTROL: the same shared provider with a DIFFERENT new id replaces normally', async () => {
      const shared = shareOneProvider();
      shared.create.mockResolvedValue({ physicalId: 'a-new-id', attributes: {} });
      const template = arrange({ recordedType: 'Custom::Foo', templateType: 'Custom::Bar' });
      expect(await deployAndCatch(makeEngine(), template)).toBeUndefined();
      expect(shared.delete).toHaveBeenCalledTimes(1);
      expect(shared.delete.mock.calls[0]![1]).toBe(OLD_PHYSICAL_ID);
      expect(shared.delete.mock.calls[0]![2]).toBe('Custom::Foo');
    });

    it('custom types created through Cloud Control are NOT one namespace (type + identifier)', async () => {
      const shared = makeProvider(OLD_PHYSICAL_ID);
      mockProviderRegistry.getProviderFor.mockImplementation(() => ({
        provider: shared,
        provisionedBy: 'cc-api' as const,
      }));
      const template = arrange({
        recordedType: 'Custom::Foo',
        templateType: 'Custom::Bar',
        provisionedBy: 'cc-api',
      });
      expect(await deployAndCatch(makeEngine(), template)).toBeUndefined();
      expect(shared.delete).toHaveBeenCalledTimes(1);
      expect(shared.delete.mock.calls[0]![2]).toBe('Custom::Foo');
    });

    it('ONE provider instance serving two NON-custom types is still two namespaces', async () => {
      // `AWS::IAM::User` `foo` -> `AWS::IAM::Group` `foo`: one registered
      // instance, two namespaces, equal bare-name ids. The create is genuine, so
      // refusing it as "name-idempotent" would strand the new group and keep
      // the user; the old user has to go, through its own type.
      const shared = shareOneProvider();
      const template = arrange({ recordedType: 'AWS::IAM::User', templateType: 'AWS::IAM::Group' });
      // Consent to replacing the unreviewed IAM user so the namespace check runs.
      const err = await deployAndCatch(makeEngine({ forceStatefulRecreation: true }), template);
      expect(err).toBeUndefined();
      expect(shared.delete).toHaveBeenCalledTimes(1);
      expect(shared.delete.mock.calls[0]![1]).toBe(OLD_PHYSICAL_ID);
      expect(shared.delete.mock.calls[0]![2]).toBe('AWS::IAM::User');
      expect(savedRecord()?.resourceType).toBe('AWS::IAM::Group');
    });
  });

  it('--recreate-via-cc-api on a type-changed row deletes through the OLD type', async () => {
    const template = arrange({ recordedType: OLD_TYPE, templateType: NEW_TYPE });
    const engine = makeEngine({
      recreateTargets: {
        stackName: STACK_NAME,
        viaCcApi: new Set([LOGICAL_ID]),
        viaSdkProvider: new Set<string>(),
      },
    });
    expect(await deployAndCatch(engine, template)).toBeUndefined();
    const oldDelete = providerFor(OLD_TYPE, 'sdk').delete;
    expect(oldDelete).toHaveBeenCalledTimes(1);
    expect(oldDelete.mock.calls[0]![1]).toBe(OLD_PHYSICAL_ID);
    expect(oldDelete.mock.calls[0]![2]).toBe(OLD_TYPE);
    expect(providerFor(NEW_TYPE, 'cc-api').create).toHaveBeenCalledTimes(1);
    expect(providerFor(NEW_TYPE, 'cc-api').delete).not.toHaveBeenCalled();
    expect(providerFor(NEW_TYPE, 'sdk').delete).not.toHaveBeenCalled();
  });

  it('the --replace delete-first fallback deletes through the OLD type, then creates the new one', async () => {
    // Two types sharing ONE name space (RDS and Neptune cluster identifiers),
    // so the old cluster can hold the name the new one's create collided on:
    // the delete-first runs only once that is proven (#3979).
    const OLD_DB = 'AWS::RDS::DBCluster';
    const NEW_DB = 'AWS::Neptune::DBCluster';
    const newProvider = providerFor(NEW_DB);
    newProvider.create
      .mockRejectedValueOnce(
        ccAlreadyExistsError(`CREATE failed for ${LOGICAL_ID}: Resource of type '${NEW_DB}' with identifier 'db1' already exists.`)
      )
      .mockResolvedValue({ physicalId: NEW_PHYSICAL_ID, attributes: {} });
    const template = arrange({
      recordedType: OLD_DB,
      templateType: NEW_DB,
      recordedProps: { DBClusterIdentifier: 'db1' },
      templateProps: { DBClusterIdentifier: 'db1' },
    });
    expect(
      await deployAndCatch(makeEngine({ replace: true, forceStatefulRecreation: true }), template)
    ).toBeUndefined();
    const oldDelete = providerFor(OLD_DB).delete;
    expect(oldDelete).toHaveBeenCalledTimes(1);
    expect(oldDelete.mock.calls[0]![2]).toBe(OLD_DB);
    expect(newProvider.delete).not.toHaveBeenCalled();
    expect(newProvider.create).toHaveBeenCalledTimes(2);
    expect(newProvider.create.mock.calls[1]![1]).toBe(NEW_DB);
  });

  it('under --replace, a collision across two types sharing no name space deletes NOTHING (#3979)', async () => {
    // A role cannot hold a queue's name: deleting it first would free
    // nothing and collide again.
    providerFor(NEW_TYPE).create.mockRejectedValue(
      ccAlreadyExistsError(`CREATE failed for ${LOGICAL_ID}: Resource of type '${NEW_TYPE}' with identifier 'x' already exists.`)
    );
    const template = arrange({ recordedType: OLD_TYPE, templateType: NEW_TYPE });
    const err = await deployAndCatch(makeEngine({ replace: true }), template);
    expect(chainText(err)).toContain('NAMED_REPLACEMENT_COLLISION');
    expect(chainText(err)).toContain(`which cdkd does not know to share a name space with ${NEW_TYPE}`);
    expect(chainText(err)).toContain('--replace was NOT applied and nothing was deleted');
    expect(providerFor(OLD_TYPE).delete).not.toHaveBeenCalled();
    expect(providerFor(NEW_TYPE).create).toHaveBeenCalledTimes(1);
  });

  it('a create-first collision WITHOUT --replace says the holder may be an unrelated resource, and offers no --replace', async () => {
    providerFor(NEW_TYPE).create.mockRejectedValue(
      ccAlreadyExistsError(`CREATE failed for ${LOGICAL_ID}: Resource of type '${NEW_TYPE}' with identifier 'x' already exists.`)
    );
    const template = arrange({ recordedType: OLD_TYPE, templateType: NEW_TYPE });
    const err = await deployAndCatch(makeEngine({ noRollback: true }), template);
    expect(chainText(err)).toContain('NAMED_REPLACEMENT_COLLISION');
    expect(chainText(err)).toContain(
      `which cdkd does not know to share a name space with ${NEW_TYPE}`
    );
    // No `--replace` advice: the flag would refuse the same way.
    expect(chainText(err)).toContain('`cdkd deploy --replace` would refuse the same way');
    expect(chainText(err)).not.toContain('to delete the old resource FIRST');
    expect(providerFor(OLD_TYPE).delete).not.toHaveBeenCalled();
  });

  it('UpdateReplacePolicy: Snapshot takes the final snapshot of the OLD type', async () => {
    // `AWS::RDS::DBInstance` is an atomic-final-snapshot type; the role
    // replacing it is not. Keyed on the template's type the old instance was
    // deleted with NO snapshot identifier (or refused as unsupported).
    const RDS = 'AWS::RDS::DBInstance';
    const template = arrange({
      recordedType: RDS,
      templateType: OLD_TYPE,
      updateReplacePolicy: 'Snapshot',
    });
    const err = await deployAndCatch(makeEngine({ forceStatefulRecreation: true }), template);
    expect(err).toBeUndefined();
    const oldDelete = providerFor(RDS).delete;
    expect(oldDelete).toHaveBeenCalledTimes(1);
    expect(oldDelete.mock.calls[0]![2]).toBe(RDS);
    expect(
      (oldDelete.mock.calls[0]![4] as { finalSnapshotIdentifier?: string }).finalSnapshotIdentifier
    ).toEqual(expect.any(String));
  });

  it('labels the row Replacing, even when the change carries no synthetic Type row', async () => {
    const template = arrange({
      recordedType: OLD_TYPE,
      templateType: NEW_TYPE,
      omitTypeRow: true,
    });
    expect(await deployAndCatch(makeEngine(), template)).toBeUndefined();
    expect(taskLabels.some((l) => l.startsWith(`Replacing ${LOGICAL_ID}`))).toBe(true);
    expect(taskLabels.some((l) => l.startsWith(`Updating ${LOGICAL_ID}`))).toBe(false);
  });

  it('the stateful refusal names the OLD type, the new one, and `Type` as the cause', async () => {
    const template = arrange({
      recordedType: STATEFUL_TYPE,
      templateType: NEW_TYPE,
      omitTypeRow: true,
    });
    const err = await deployAndCatch(makeEngine({ noRollback: true }), template);
    expect(chainText(err)).toContain(`${LOGICAL_ID} (${STATEFUL_TYPE}) requires replacement`);
    expect(chainText(err)).toContain(`immutable property changed: Type, to ${NEW_TYPE})`);
  });

  it('under UpdateReplacePolicy: Retain, creates the new type and deletes nothing', async () => {
    const template = arrange({
      recordedType: OLD_TYPE,
      templateType: NEW_TYPE,
      updateReplacePolicy: 'Retain',
    });
    expect(await deployAndCatch(makeEngine(), template)).toBeUndefined();
    expect(providerFor(NEW_TYPE).create).toHaveBeenCalledTimes(1);
    for (const p of providers.values()) expect(p.delete).not.toHaveBeenCalled();
  });
});
