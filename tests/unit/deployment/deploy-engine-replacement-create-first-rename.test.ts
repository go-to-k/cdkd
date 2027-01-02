/**
 * go-to-k/cdkd#3931 and #3937, the #3808 siblings.
 *
 * #3931: the UPDATE-not-supported fallback and the `--recreate-via-*` recreate
 * deleted the old resource FIRST even when the replacement also moved its
 * explicit name off the one the old resource holds. Deleting first frees
 * nothing then; when another resource held the new name the create collided
 * with the managed resource already gone. Both now create first when the name
 * is KNOWN to differ, and a collision deletes nothing.
 *
 * #3937: a create API that hands back (SQS, SNS, Step Functions) or overwrites
 * (EventBridge, CloudWatch alarms) a resource already holding the name cannot
 * collide, so a rename onto a third party's name "succeeded" with that
 * resource, the old one was deleted, and state recorded the stranger's. The
 * name is now probed before the create.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { provisionResource } from '../../../src/deployment/deploy-engine/provision.js';
import {
  checkedReplacementNameChange,
  deleteReplacedAfterCreate,
} from '../../../src/deployment/deploy-engine/replacement.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange } from '../../../src/types/state.js';
import {
  hasRedactedCause,
  isMarkedNonRetryable,
} from '../../../src/deployment/retryable-errors.js';
import { ccUpdateUnsupportedRejection } from '../_cc-unsupported-action.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control-provider.js';
import { awsSdkError } from '../_aws-sdk-error.js';
import { getLogger } from '../../../src/utils/logger.js';
import { isRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';
import { OWN_RECORD_READERS } from '../../../src/deployment/own-name-holder.js';
import { markReplayMayCollide } from '../../../src/deployment/retryable-errors.js';
import { withSkipPrefix, withStackScope } from '../../../src/provisioning/resource-name.js';
import { markWaitAbandoned } from '../../../src/provisioning/wait-abandoned.js';

// go-to-k/cdkd#4438: a Retain that leaves the old resource alive rotates the
// stack's create-token nonce; the type filter lives in the ledger module.
const noteRetained = vi.hoisted(() =>
  vi.fn(async (_resourceType: string, _logicalId: string) => undefined)
);
vi.mock('../../../src/provisioning/providers/create-token-ledger.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/provisioning/providers/create-token-ledger.js')
  >('../../../src/provisioning/providers/create-token-ledger.js');
  return { ...actual, noteRetainedResource: noteRetained };
});
beforeEach(() => {
  noteRetained.mockClear();
});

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

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    // A Name carrying SECRETVALUE stands for one resolved from a secret.
    resolve: vi
      .fn()
      .mockImplementation(
        (value: unknown, ctx?: { recordedSecretValues?: Map<string, string> }) => {
          const name = (value as { Name?: unknown } | null)?.Name;
          if (typeof name === 'string' && name.includes('SECRETVALUE')) {
            ctx?.recordedSecretValues?.set(name, '{{resolve:secretsmanager:name:SecretString}}');
          }
          return Promise.resolve(value);
        }
      ),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  withResourceDeadline: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));

type Inner = Error & { code?: string; cause?: unknown };

/** Lambda's real collision spelling, anchored on the logical id. */
const collision = (name: string): Error =>
  new Error(`Failed to create Lambda function Fn: Function already exist: ${name}`, {
    cause: awsSdkError(`Function already exist: ${name}`),
  });

const logger = getLogger() as unknown as {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  debug: ReturnType<typeof vi.fn>;
};

interface Harness {
  callOrder: string[];
  createFailures: Error[];
  createIds: string[];
  deleteFailure: Error | undefined;
  importResult: { physicalId: string } | null | Error;
  provider: ResourceProvider;
}

function makeHarness(type: string, opts: { withImport?: boolean } = {}): Harness {
  const h: Harness = {
    callOrder: [],
    createFailures: [],
    createIds: [],
    deleteFailure: undefined,
    importResult: null,
    provider: undefined as unknown as ResourceProvider,
  };
  h.provider = {
    create: vi.fn().mockImplementation(async () => {
      h.callOrder.push('create');
      const failure = h.createFailures.shift();
      if (failure) throw failure;
      return { physicalId: h.createIds.shift() ?? 'new-id', attributes: {} };
    }),
    update: vi.fn().mockImplementation(async (logicalId: string) => {
      h.callOrder.push('update');
      throw ccUpdateUnsupportedRejection(type, logicalId);
    }),
    delete: vi.fn().mockImplementation(async () => {
      h.callOrder.push('delete');
      if (h.deleteFailure) throw h.deleteFailure;
    }),
    getAttribute: vi.fn(),
    ...(opts.withImport !== false && {
      import: vi.fn().mockImplementation(async () => {
        h.callOrder.push('import');
        if (h.importResult instanceof Error) throw h.importResult;
        return h.importResult;
      }),
    }),
  };
  return h;
}

function makeEngine(
  h: Harness,
  opts: {
    replace?: boolean;
    recreateViaSdkProvider?: boolean;
    recreateViaCcApi?: boolean;
    forceStatefulRecreation?: boolean;
    provisionedBy?: 'sdk' | 'cc-api';
    /** Collects the deployment events the engine records (issue #2422). */
    events?: Array<{ eventType: string; provisionedBy?: string; operation?: string }>;
  } = {}
): InstanceType<typeof DeployEngine> {
  return new DeployEngine(
    { getState: vi.fn(), saveState: vi.fn().mockResolvedValue('etag-2') } as unknown as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as unknown as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    } as unknown as never,
    {
      calculateDiff: vi.fn().mockResolvedValue(new Map<string, ResourceChange>()),
      hasChanges: vi.fn().mockReturnValue(false),
      filterByType: vi.fn().mockReturnValue([]),
    } as unknown as never,
    {
      getProvider: vi.fn().mockReturnValue(h.provider),
      getProviderFor: vi
        .fn()
        .mockReturnValue({ provider: h.provider, provisionedBy: opts.provisionedBy ?? 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    } as unknown as never,
    {
      ...(opts.replace !== undefined && { replace: opts.replace }),
      ...(opts.forceStatefulRecreation === true && { forceStatefulRecreation: true }),
      ...(opts.events !== undefined && {
        eventRecorder: {
          runId: 'run-1',
          record: (event: { eventType: string }) => opts.events!.push(event),
        },
      }),
      ...((opts.recreateViaSdkProvider === true || opts.recreateViaCcApi === true) && {
        recreateTargets: {
          stackName: 'MyStack',
          viaCcApi: new Set<string>(opts.recreateViaCcApi === true ? ['Fn'] : []),
          viaSdkProvider: new Set<string>(opts.recreateViaSdkProvider === true ? ['Fn'] : []),
        },
      }),
    },
    'us-east-1'
  );
}

/**
 * `replacement: false` reaches the UPDATE-not-supported fallback; `true` the
 * property-driven path (or the recreate arm, with the engine's recreate flag).
 */
async function provision(
  engine: InstanceType<typeof DeployEngine>,
  opts: {
    type?: string;
    nameProperty?: string;
    recorded: string;
    desired: string;
    physicalId?: string;
    policy?: 'Retain' | 'Snapshot';
    /** The state record's policy, for a template that declares none. */
    statePolicy?: 'Snapshot';
    replacement?: boolean;
    provisionedBy?: 'sdk' | 'cc-api';
    /** The state record's type and name property, for a Type change. */
    oldType?: string;
    oldNameProperty?: string;
    /** Extra properties on the old / new bag. */
    oldExtra?: Record<string, unknown>;
    newExtra?: Record<string, unknown>;
    /** go-to-k/cdkd#6589: other state records, keyed by logical id. */
    stateExtra?: Record<string, unknown>;
    /** go-to-k/cdkd#6589: other template resources, keyed by logical id. */
    templateExtra?: CloudFormationTemplate['Resources'];
  }
): Promise<Inner | null> {
  const type = opts.type ?? 'AWS::Lambda::Function';
  const nameProperty = opts.nameProperty ?? 'FunctionName';
  const replacement = opts.replacement ?? true;
  const oldProps = {
    Runtime: 'nodejs20.x',
    [opts.oldNameProperty ?? nameProperty]: opts.recorded,
    ...opts.oldExtra,
  };
  const newProps = { Runtime: 'nodejs22.x', [nameProperty]: opts.desired, ...opts.newExtra };
  const change: ResourceChange = {
    logicalId: 'Fn',
    changeType: 'UPDATE',
    resourceType: type,
    currentProperties: oldProps,
    desiredProperties: newProps,
    propertyChanges: [
      {
        path: 'Runtime',
        oldValue: 'nodejs20.x',
        newValue: 'nodejs22.x',
        requiresReplacement: replacement,
      },
    ],
  };
  const stateResources = {
    Fn: {
      physicalId: opts.physicalId ?? opts.recorded,
      resourceType: opts.oldType ?? type,
      properties: oldProps,
      attributes: {},
      dependencies: [],
      provisionedBy: opts.provisionedBy ?? ('sdk' as const),
      ...(opts.statePolicy !== undefined && { updateReplacePolicy: opts.statePolicy }),
    },
    ...opts.stateExtra,
  };
  const template: CloudFormationTemplate = {
    Resources: {
      Fn: {
        Type: type,
        Properties: newProps,
        ...(opts.policy !== undefined && { UpdateReplacePolicy: opts.policy }),
      },
      ...opts.templateExtra,
    },
  };
  return provisionResource(
    engine,
    'Fn',
    change,
    stateResources as unknown as Record<string, never>,
    'MyStack',
    template
  ).then(
    () => null,
    (e) => (e as { cause?: unknown }).cause as Inner
  );
}

const infoLines = (): string[] => logger.info.mock.calls.map((c) => String(c[0]));
const warnLines = (): string[] => logger.warn.mock.calls.map((c) => String(c[0]));
const debugLines = (): string[] => logger.debug.mock.calls.map((c) => String(c[0]));

describe('DeployEngine — create-first when a replacement moves its name (#3931)', () => {
  let h: Harness;

  beforeEach(() => {
    logger.info.mockClear();
    logger.warn.mockClear();
    h = makeHarness('AWS::Lambda::Function', { withImport: false });
  });

  // go-to-k/cdkd#8751: a create AWS refused for the name, where the template
  // asks to re-create exactly the old copy this stack keeps in
  // supersededResources (a reverted rename), names that copy and
  // `cdkd rollback` in place of "delete the resource holding it if it is
  // yours", and is marked refused-before-applying. Both create-first sites.
  describe.each([
    ['the UPDATE-not-supported fallback', false],
    ['a property-driven replacement', true],
  ])('an old copy re-created on %s', (_site, replacement) => {
    const hostWith = (logicalId: string, properties: Record<string, unknown>) =>
      ({
        resources: {},
        supersededResources: [
          {
            logicalId,
            supersededAt: 1,
            state: {
              physicalId: 'taken-name',
              resourceType: 'AWS::Lambda::Function',
              properties,
              attributes: {},
              dependencies: [],
            },
          },
        ],
      }) as never;
    const desired = { Runtime: 'nodejs22.x', FunctionName: 'taken-name' };

    it('names the old copy and the rollback', async () => {
      h.createFailures = [collision('taken-name')];
      const engine = makeEngine(h);
      engine.replacementRun.supersededHost = hostWith('Fn', desired);

      const err = await provision(engine, { recorded: 'my-fn', desired: 'taken-name', replacement });

      expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
      expect(err!.message).toContain("This stack's state keeps an old copy of this resource");
      expect(err!.message).toContain("The holder is this stack's own old copy of Fn");
      expect(err!.message).toContain('cdkd rollback MyStack');
      expect(err!.message).not.toContain('if it is yours');
      expect(isRefusedBeforeApplying(err, 'Fn')).toBe(true);
      expect(h.provider.delete).not.toHaveBeenCalled();
    });

    it('conditions the advice on a name-only match, never advising a delete', async () => {
      h.createFailures = [collision('taken-name')];
      const engine = makeEngine(h);
      engine.replacementRun.supersededHost = hostWith('Fn', { ...desired, Runtime: 'nodejs20.x' });

      const err = await provision(engine, { recorded: 'my-fn', desired: 'taken-name', replacement });

      expect(err!.message).toContain('If the holder is that copy');
      expect(err!.message).toContain('cdkd rollback MyStack');
      expect(err!.message).not.toContain('if it is yours');
      expect(isRefusedBeforeApplying(err, 'Fn')).toBe(true);
    });

    it('keeps the generic advice for a copy of another logical id', async () => {
      h.createFailures = [collision('taken-name')];
      const engine = makeEngine(h);
      engine.replacementRun.supersededHost = hostWith('Other', desired);

      const err = await provision(engine, { recorded: 'my-fn', desired: 'taken-name', replacement });

      expect(err!.message).toContain('if it is yours');
      expect(err!.message).not.toContain("This stack's state keeps");
      // Marked all the same: the collision was this call's.
      expect(isRefusedBeforeApplying(err, 'Fn')).toBe(true);
    });

    it('leaves a collision an earlier attempt may have caused unmarked', async () => {
      h.createFailures = [markReplayMayCollide(collision('taken-name'))];

      const err = await provision(makeEngine(h), { recorded: 'my-fn', desired: 'taken-name', replacement });

      // Whatever it becomes, it is no proof that nothing was applied.
      expect(err).not.toBeNull();
      expect(isRefusedBeforeApplying(err, 'Fn')).toBe(false);
    });
  });

  describe('the UPDATE-not-supported fallback', () => {
    it('refuses and deletes NOTHING when the new name is held elsewhere', async () => {
      h.createFailures = [collision('taken-name')];

      const err = await provision(makeEngine(h), {
        recorded: 'my-fn',
        desired: 'taken-name',
        replacement: false,
      });

      expect(err).not.toBeNull();
      expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
      expect(err!.message).toContain('created the new resource first because its name differs');
      expect(err!.message).toContain('held by ANOTHER existing resource');
      expect(err!.message).toContain('The old resource was not deleted');
      expect(err!.message).not.toContain('is now gone');
      expect(isMarkedNonRetryable(err)).toBe(true);
      expect((err!.cause as Error).message).toContain('Function already exist: taken-name');
      // The feared shape: update -> delete -> create.
      expect(h.callOrder).toEqual(['update', 'create']);
      expect(h.provider.delete).not.toHaveBeenCalled();
    });

    // go-to-k/cdkd#2319: the refusal is persisted, and an SDK error a
    // provider let escape can carry the caller's ARN. cdkd's own "the create
    // collided" sentence stays; only AWS's text moves to debug.
    it('quotes an AWS-authored collision by its class, its text in debug', async () => {
      logger.debug.mockClear();
      const raw = awsSdkError(
        'Function already exist: taken-name (arn:aws:sts::123456789012:assumed-role/Deployer/s)'
      );
      h.createFailures = [raw];

      const err = await provision(makeEngine(h), {
        recorded: 'my-fn',
        desired: 'taken-name',
        replacement: false,
      });

      expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
      expect(err!.message).toContain(
        "but the create collided: ResourceConflictException. Re-run with --verbose for AWS's own message. If the collision is on the requested name"
      );
      expect(err!.message).not.toContain('123456789012');
      expect(err!.message).not.toContain('Deployer');
      expect(err!.cause).toBe(raw);
      expect(isMarkedNonRetryable(err)).toBe(true);
      expect(debugLines().find((l) => l.includes('Deployer'))).toContain(
        'the create-first attempt collided: Function already exist: taken-name'
      );
    });

    it('creates the renamed resource BEFORE deleting the old one', async () => {
      const err = await provision(makeEngine(h), {
        recorded: 'my-fn',
        desired: 'free-name',
        replacement: false,
      });

      expect(err).toBeNull();
      expect(h.callOrder).toEqual(['update', 'create', 'delete']);
      expect(h.provider.delete).toHaveBeenCalledWith(
        'Fn',
        'my-fn',
        'AWS::Lambda::Function',
        expect.objectContaining({ FunctionName: 'my-fn' }),
        expect.anything()
      );
      expect(infoLines().some((l) => l.includes('replacing (CREATE → DELETE'))).toBe(true);
      expect(infoLines().some((l) => l.includes('replacing (DELETE → CREATE)'))).toBe(false);
    });

    it('keeps the fallback create-only under Retain for a rename onto a free name', async () => {
      const err = await provision(makeEngine(h), {
        recorded: 'my-fn',
        desired: 'free-name',
        replacement: false,
        policy: 'Retain',
      });

      expect(err).toBeNull();
      // The old resource is retained: no delete at all.
      expect(h.callOrder).toEqual(['update', 'create']);
      expect(h.provider.delete).not.toHaveBeenCalled();
    });

    it('warns on a failed old-resource delete even when its text says NotFound', async () => {
      // An AccessDenied naming a missing dependency, while the old resource is
      // alive: a substring "already gone" read would silence the orphan.
      h.deleteFailure = new Error('AccessDenied: KMS key NotFound for my-fn; role does not exist');
      logger.debug.mockClear();

      const err = await provision(makeEngine(h), {
        recorded: 'my-fn',
        desired: 'free-name',
        replacement: false,
      });

      expect(err).toBeNull();
      expect(h.callOrder).toEqual(['update', 'create', 'delete']);
      expect(
        warnLines().some(
          (l) => l.includes('Failed to delete old resource Fn') && l.includes('AccessDenied')
        )
      ).toBe(true);
      expect(debugLines().some((l) => l.includes('already gone'))).toBe(false);
    });

    it('masks a secret the failed old-resource delete echoes', async () => {
      const secret = 'hunter2\u0007secret-value';
      h.deleteFailure = new Error(`AccessDenied for ${secret}`);
      const engine = makeEngine(h);

      await deleteReplacedAfterCreate(
        engine.replacementRun,
        engine.replacementDeps(),
        'Fn',
        'AWS::Lambda::Function',
        { physicalId: 'my-fn', resourceType: 'AWS::Lambda::Function', properties: {} },
        h.provider,
        {},
        undefined,
        undefined,
        new Map([[secret, '{{resolve:secretsmanager:s}}']]),
        undefined
      );

      const line = warnLines().find((l) => l.includes('Failed to delete old resource Fn'));
      expect(line).toBeDefined();
      expect(line).not.toContain('secret-value');
      expect(line).toContain('***');
    });

    it('a skipped cleanup SHOWS a composite physical id: its line has no command, and the id is the only trace (go-to-k/cdkd#4265)', async () => {
      // The `|`-composite ids (Route 53, Glue, API Gateway) are never plain, so
      // the delete-skip sentence would describe them beside a command. Here
      // the record is already gone and nothing else names the resource, so
      // the id is printed, bounded in JSON quotes.
      const composite = 'Z123|www.example.com|A';
      h.provider.delete = vi.fn().mockResolvedValue({
        outcome: 'skipped',
        reason: 'malformed physicalId in state — no delete issued',
      });
      const engine = makeEngine(h);

      await deleteReplacedAfterCreate(
        engine.replacementRun,
        engine.replacementDeps(),
        'Rec',
        'AWS::Route53::RecordSet',
        { physicalId: composite, resourceType: 'AWS::Route53::RecordSet', properties: {} },
        h.provider,
        {},
        undefined,
        undefined,
        new Map(),
        undefined
      );

      const line = warnLines().find((l) => l.includes('while cleaning up the replaced resource'));
      expect(line).toContain(`cdkd did not confirm Rec (${JSON.stringify(composite)}) was deleted`);
      expect(line).toContain('Delete it manually');
      expect(line).not.toContain('not a plain identifier');
    });

    it('keeps DELETE → CREATE for a same-name replacement (negative control)', async () => {
      const err = await provision(makeEngine(h), {
        recorded: 'my-fn',
        desired: 'my-fn',
        replacement: false,
      });

      expect(err).toBeNull();
      expect(h.callOrder).toEqual(['update', 'delete', 'create']);
      expect(infoLines().some((l) => l.includes('replacing (DELETE → CREATE)'))).toBe(true);
    });

    it('warns and keeps the replacement when the old delete fails after the create', async () => {
      h.deleteFailure = new Error('AccessDenied on delete');

      const err = await provision(makeEngine(h), {
        recorded: 'my-fn',
        desired: 'free-name',
        replacement: false,
      });

      expect(err).toBeNull();
      expect(h.callOrder).toEqual(['update', 'create', 'delete']);
      expect(
        warnLines().some(
          (l) => l.includes('Failed to delete old resource Fn') && l.includes('AccessDenied')
        )
      ).toBe(true);
    });

    it('refuses a final snapshot it cannot take BEFORE creating anything', async () => {
      const err = await provision(makeEngine(h), {
        recorded: 'my-fn',
        desired: 'free-name',
        replacement: false,
        policy: 'Snapshot',
      });

      expect(err).not.toBeNull();
      expect(err!.code).toMatch(/^FINAL_SNAPSHOT_/);
      expect(h.callOrder).toEqual(['update']);
    });

    it('surfaces a create failure that is not a collision raw, without the "gone" wording', async () => {
      h.createFailures = [new Error('AccessDenied: lambda:CreateFunction')];

      const err = await provision(makeEngine(h), {
        recorded: 'my-fn',
        desired: 'free-name',
        replacement: false,
      });

      expect(err!.message).toContain('AccessDenied: lambda:CreateFunction');
      expect(err!.message).not.toContain('is now gone');
      expect(err!.message).not.toContain('Nothing was deleted');
      expect(h.callOrder).toEqual(['update', 'create']);
    });

    it.each([
      { answered: 'my-fn' },
      // AWS folds the case of this name, so both spellings are the old resource.
      { answered: 'My-Fn', type: 'AWS::RDS::DBProxy', nameProperty: 'DBProxyName' },
    ])('refuses without deleting when the create hands the old resource back: %o', async ({ answered, ...of }) => {
      h.createIds = [answered];

      const err = await provision(makeEngine(h), {
        ...of,
        recorded: 'my-fn',
        desired: 'free-name',
        replacement: false,
      });

      expect(err!.code).toBe('NAMED_REPLACEMENT_IDEMPOTENT_CREATE');
      expect(err!.message).toContain('Nothing was deleted');
      expect(isMarkedNonRetryable(err)).toBe(true);
      expect(h.callOrder).toEqual(['update', 'create']);
    });
  });

  // go-to-k/cdkd#8770: each recreate arm notes the token of a replacement
  // CREATE whose wait was abandoned, which provision-node journals beside the
  // UPDATE; the destroy-then-create arm also notes the old copy is gone.
  describe('an abandoned recreate CREATE (go-to-k/cdkd#8770)', () => {
    const abandoned = (op: 'CREATE' | 'UPDATE' = 'CREATE') =>
      markWaitAbandoned(new Error('cdkd stopped waiting'), { requestToken: 'tok-8770', operation: op });

    it('the create-first arm (a moved name) notes the token, the old copy untouched', async () => {
      h.createFailures = [abandoned()];
      const engine = makeEngine(h, { recreateViaSdkProvider: true });
      await provision(engine, { recorded: 'my-fn', desired: 'free-name' });
      expect(h.callOrder).toEqual(['create']);
      expect(engine.replacementRun.abandonedReplacementCreates.get('Fn')).toBe('tok-8770');
      expect(engine.replacementRun.oldDeletedBeforeCreate.has('Fn')).toBe(false);
    });

    it('the destroy-then-create arm notes the token and that the old copy is gone', async () => {
      h.createFailures = [abandoned()];
      const engine = makeEngine(h, { recreateViaSdkProvider: true });
      await provision(engine, { recorded: 'my-fn', desired: 'my-fn' });
      expect(h.callOrder).toEqual(['delete', 'create']);
      expect(engine.replacementRun.abandonedReplacementCreates.get('Fn')).toBe('tok-8770');
      expect(engine.replacementRun.oldDeletedBeforeCreate.has('Fn')).toBe(true);
    });

    it('notes no token for an abandoned wait of another operation', async () => {
      h.createFailures = [abandoned('UPDATE')];
      const engine = makeEngine(h, { recreateViaSdkProvider: true });
      await provision(engine, { recorded: 'my-fn', desired: 'free-name' });
      expect(engine.replacementRun.abandonedReplacementCreates.has('Fn')).toBe(false);
    });

    it('notes no token the journal parser would refuse', async () => {
      h.createFailures = [
        markWaitAbandoned(new Error('cdkd stopped waiting'), {
          requestToken: 'not a token!',
          operation: 'CREATE',
        }),
      ];
      const engine = makeEngine(h, { recreateViaSdkProvider: true });
      await provision(engine, { recorded: 'my-fn', desired: 'free-name' });
      expect(engine.replacementRun.abandonedReplacementCreates.has('Fn')).toBe(false);
    });
  });

  describe('the --recreate-via-sdk-provider recreate', () => {
    it('refuses and deletes NOTHING when the new name is held elsewhere', async () => {
      h.createFailures = [collision('taken-name')];

      const err = await provision(makeEngine(h, { recreateViaSdkProvider: true }), {
        recorded: 'my-fn',
        desired: 'taken-name',
      });

      expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
      expect(err!.message).toContain('(--recreate-via-sdk-provider)');
      expect(err!.message).toContain('The old resource was not deleted');
      expect(isMarkedNonRetryable(err)).toBe(true);
      // Once: the recreate's name-release retry is not run on a name the old
      // resource never held.
      expect(h.callOrder).toEqual(['create']);
    });

    it('creates the renamed resource BEFORE destroying the old one', async () => {
      const err = await provision(makeEngine(h, { recreateViaSdkProvider: true }), {
        recorded: 'my-fn',
        desired: 'free-name',
      });

      expect(err).toBeNull();
      expect(h.callOrder).toEqual(['create', 'delete']);
      expect(infoLines().some((l) => l.includes('before recreate'))).toBe(false);
    });

    it('creates first for a case-only rename of a case-sensitive name (#3931)', async () => {
      const err = await provision(makeEngine(h, { recreateViaSdkProvider: true }), {
        recorded: 'my-fn',
        desired: 'My-Fn',
      });

      expect(err).toBeNull();
      // Lambda names are case-sensitive: `My-Fn` is another name, which the old
      // function does not hold, so deleting it first would free nothing.
      expect(h.callOrder).toEqual(['create', 'delete']);
    });

    it('keeps destroy-then-create for a case-only rename of a case-folding name', async () => {
      h = makeHarness('AWS::IAM::Role', { withImport: false });

      const err = await provision(makeEngine(h, { recreateViaSdkProvider: true }), {
        type: 'AWS::IAM::Role',
        nameProperty: 'RoleName',
        recorded: 'my-role',
        desired: 'My-Role',
      });

      expect(err).toBeNull();
      expect(h.callOrder).toEqual(['delete', 'create']);
    });

    it('keeps destroy-then-create for a same-name recreate (negative control)', async () => {
      const err = await provision(makeEngine(h, { recreateViaSdkProvider: true }), {
        recorded: 'my-fn',
        desired: 'my-fn',
      });

      expect(err).toBeNull();
      expect(h.callOrder).toEqual(['delete', 'create']);
    });

    it('refuses a collision at once under Retain, not after the name-release retries', async () => {
      h.createFailures = [collision('taken-name')];

      const err = await provision(makeEngine(h, { recreateViaSdkProvider: true }), {
        recorded: 'my-fn',
        desired: 'taken-name',
        policy: 'Retain',
      });

      expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
      expect(isMarkedNonRetryable(err)).toBe(true);
      expect(err!.message).toContain(
        'The old resource was not deleted (UpdateReplacePolicy: Retain keeps the old resource in place)'
      );
      expect(h.callOrder).toEqual(['create']);
    });

    // go-to-k/cdkd#6589: a name only the reverse-replacement name keys read
    // (a delivery source is in neither adoption table) ordered the recreate
    // delete-first, so a delivery that still used the old source blocked it.
    it('creates first for a renamed CloudWatch Logs delivery source (#6589)', async () => {
      h = makeHarness('AWS::Logs::DeliverySource', { withImport: false });

      const err = await provision(makeEngine(h, { recreateViaCcApi: true }), {
        type: 'AWS::Logs::DeliverySource',
        nameProperty: 'Name',
        recorded: 'src-1',
        desired: 'src-2',
      });

      expect(err).toBeNull();
      expect(h.callOrder).toEqual(['create', 'delete']);
      expect(infoLines().some((l) => l.includes('before recreate'))).toBe(false);
    });

    it('keeps destroy-then-create for a same-name delivery source (#6589)', async () => {
      h = makeHarness('AWS::Logs::DeliverySource', { withImport: false });

      const err = await provision(makeEngine(h, { recreateViaCcApi: true }), {
        type: 'AWS::Logs::DeliverySource',
        nameProperty: 'Name',
        recorded: 'src-1',
        desired: 'src-1',
      });

      expect(err).toBeNull();
      expect(h.callOrder).toEqual(['delete', 'create']);
    });

    it('keeps destroy-then-create when the old name is not recorded (#6589)', async () => {
      h = makeHarness('AWS::Logs::DeliverySource', { withImport: false });

      const err = await provision(makeEngine(h, { recreateViaCcApi: true }), {
        type: 'AWS::Logs::DeliverySource',
        nameProperty: 'Name',
        recorded: 'src-1',
        desired: 'src-2',
        // The record holds a mask where the name was: the old name is unknown.
        oldExtra: { Name: '***' },
      });

      expect(err).toBeNull();
      expect(h.callOrder).toEqual(['delete', 'create']);
    });

    describe('a same-name recreate whose delete a same-stack dependent blocks (#6589)', () => {
      const conflict = (): Error =>
        new Error('Failed to delete CloudWatch Logs delivery source Fn: ConflictException.', {
          cause: awsSdkError('Delivery source is in use', 'ConflictException'),
        });
      const delivery = {
        Delivery: {
          physicalId: 'delivery-id',
          resourceType: 'AWS::Logs::Delivery',
          properties: { DeliverySourceName: 'src-1' },
          attributes: {},
          dependencies: ['Fn'],
          provisionedBy: 'sdk',
        },
      };
      const deliveryTemplate: CloudFormationTemplate['Resources'] = {
        Delivery: {
          Type: 'AWS::Logs::Delivery',
          Properties: { DeliverySourceName: { Ref: 'Fn' } },
        },
      };
      const sameName = {
        type: 'AWS::Logs::DeliverySource',
        nameProperty: 'Name',
        recorded: 'src-1',
        desired: 'src-1',
      };

      beforeEach(() => {
        h = makeHarness('AWS::Logs::DeliverySource', { withImport: false });
      });

      it('names the dependent and both ways round it', async () => {
        h.deleteFailure = conflict();

        const err = await provision(makeEngine(h, { recreateViaCcApi: true }), {
          ...sameName,
          stateExtra: delivery,
          templateExtra: deliveryTemplate,
        });

        expect(err!.message).toContain('Failed to destroy old resource Fn (src-1)');
        expect(err!.message).toContain(
          "\n  Fn's replacement is not known to take a new name, so --recreate-via-cc-api " +
            'deletes the old resource before it creates the new one, while resources of ' +
            'this stack still depend on it (Delivery)'
        );
        expect(err!.message).toContain('Give it a new name in the template');
        expect(err!.message).toContain(
          'remove those dependents from the template, deploy, recreate it, and add them back.'
        );
        expect(h.callOrder).toEqual(['delete']);
      });

      it('offers no rename for a type with no name it reads', async () => {
        h = makeHarness('AWS::Logs::Delivery', { withImport: false });
        h.deleteFailure = new Error('DependencyViolation', {
          cause: awsSdkError('in use', 'DependencyViolation'),
        });

        const err = await provision(makeEngine(h, { recreateViaCcApi: true }), {
          type: 'AWS::Logs::Delivery',
          nameProperty: 'DeliverySourceName',
          recorded: 'src-1',
          desired: 'src-1',
          physicalId: 'delivery-id',
          stateExtra: delivery,
          templateExtra: deliveryTemplate,
        });

        expect(err!.message).toContain('still depend on it (Delivery)');
        expect(err!.message).not.toContain('new name in the template');
        expect(err!.message).toContain(
          'Remove those dependents from the template, deploy, recreate it, and add them back.'
        );
      });

      it('offers no rename when the old name is not readable', async () => {
        h.deleteFailure = conflict();

        const err = await provision(makeEngine(h, { recreateViaCcApi: true }), {
          ...sameName,
          oldExtra: { Name: '***' },
          stateExtra: delivery,
          templateExtra: deliveryTemplate,
        });

        expect(err!.message).toContain('still depend on it (Delivery)');
        expect(err!.message).not.toContain('new name in the template');
        expect(err!.message).toContain('Remove those dependents from the template');
      });

      it('names no dependent the template no longer has reference the target', async () => {
        h.deleteFailure = conflict();

        const err = await provision(makeEngine(h, { recreateViaCcApi: true }), {
          ...sameName,
          stateExtra: delivery,
          templateExtra: {
            Delivery: { Type: 'AWS::Logs::Delivery', Properties: { DeliverySourceName: 'other' } },
          },
        });

        expect(err!.message).toContain('Failed to destroy old resource Fn (src-1)');
        expect(err!.message).not.toContain('still depend on it');
      });

      it('adds nothing for a Cloud Control ResourceConflict (an operation in progress)', async () => {
        h.deleteFailure = new CloudControlOperationFailedError(
          'DELETE failed for Fn: Another operation is in progress',
          'AWS::Logs::DeliverySource',
          'Fn',
          'src-1',
          'ResourceConflict',
          'DELETE'
        );

        vi.useFakeTimers();
        const provisioned = provision(makeEngine(h, { recreateViaCcApi: true }), {
          ...sameName,
          stateExtra: delivery,
          templateExtra: deliveryTemplate,
        });
        await vi.advanceTimersByTimeAsync(300_000);
        vi.useRealTimers();
        const err = await provisioned;

        expect(err!.message).toContain('Failed to destroy old resource Fn (src-1)');
        expect(err!.message).not.toContain('still depend on it');
      });

      it('adds nothing for a ResourceConflictException (an operation in progress)', async () => {
        h.deleteFailure = new Error('Failed to delete Fn', {
          cause: awsSdkError('The operation cannot be performed at this time.'),
        });

        const err = await provision(makeEngine(h, { recreateViaCcApi: true }), {
          ...sameName,
          stateExtra: delivery,
          templateExtra: deliveryTemplate,
        });

        expect(err!.message).not.toContain('still depend on it');
      });

      it('adds nothing without a same-stack dependent', async () => {
        h.deleteFailure = conflict();

        const err = await provision(makeEngine(h, { recreateViaCcApi: true }), sameName);

        expect(err!.message).toContain('Failed to destroy old resource Fn (src-1)');
        expect(err!.message).not.toContain('still depend on it');
      });

      it('adds nothing for a delete failure that is not a conflict', async () => {
        h.deleteFailure = new Error('AccessDenied: logs:DeleteDeliverySource', {
          cause: awsSdkError('denied', 'AccessDeniedException'),
        });

        const err = await provision(makeEngine(h, { recreateViaCcApi: true }), {
          ...sameName,
          stateExtra: delivery,
          templateExtra: deliveryTemplate,
        });

        expect(err!.message).toContain('Failed to destroy old resource Fn (src-1)');
        expect(err!.message).not.toContain('still depend on it');
      });
    });

    it('creates first under --recreate-via-cc-api too', async () => {
      const err = await provision(makeEngine(h, { recreateViaCcApi: true }), {
        recorded: 'my-fn',
        desired: 'free-name',
      });

      expect(err).toBeNull();
      expect(h.callOrder).toEqual(['create', 'delete']);
    });

    it('surfaces a create failure that is not a collision raw, with nothing deleted', async () => {
      h.createFailures = [new Error('AccessDenied: lambda:CreateFunction')];

      const err = await provision(makeEngine(h, { recreateViaSdkProvider: true }), {
        recorded: 'my-fn',
        desired: 'free-name',
      });

      expect(err!.message).toContain('AccessDenied: lambda:CreateFunction');
      expect(err!.message).not.toContain('Nothing was deleted');
      expect(h.callOrder).toEqual(['create']);
    });

    it('refuses without deleting when the recreate create hands the old resource back', async () => {
      h.createIds = ['my-fn'];

      const err = await provision(makeEngine(h, { recreateViaSdkProvider: true }), {
        recorded: 'my-fn',
        desired: 'free-name',
      });

      expect(err!.code).toBe('NAMED_REPLACEMENT_IDEMPOTENT_CREATE');
      expect(h.callOrder).toEqual(['create']);
    });

    it('keeps the create-only Retain arm for a renamed recreate, recorded as a retention', async () => {
      const engine = makeEngine(h, { recreateViaSdkProvider: true });
      const err = await provision(engine, {
        recorded: 'my-fn',
        desired: 'free-name',
        policy: 'Retain',
      });

      expect(err).toBeNull();
      expect(h.callOrder).toEqual(['create']);
      // Issue #2603: what the rollback journal's `oldResourceRetained` reads.
      expect(
        (
          engine as unknown as { replacementRun: { retainedOldOnReplacement: Set<string> } }
        ).replacementRun.retainedOldOnReplacement.has('Fn')
      ).toBe(true);
      // go-to-k/cdkd#4438: the kept resource holds the stack's create token.
      expect(noteRetained).toHaveBeenCalledTimes(1);
      expect(
        warnLines().some(
          (l) =>
            l.includes('UpdateReplacePolicy: Retain') &&
            l.includes('--recreate-via-sdk-provider leaves the old physical resource (my-fn)')
        )
      ).toBe(true);
    });
  });
});

describe('DeployEngine — the final snapshot on a create-first replacement (#3931)', () => {
  const DB = 'AWS::RDS::DBInstance';
  let h: Harness;

  beforeEach(() => {
    h = makeHarness(DB, { withImport: false });
  });

  const db = (extra: Partial<Parameters<typeof provision>[1]> = {}): Parameters<typeof provision>[1] => ({
    type: DB,
    nameProperty: 'DBInstanceIdentifier',
    recorded: 'my-db',
    desired: 'new-db',
    ...extra,
  });

  const snapshotDelete = (): void => {
    expect(h.provider.delete).toHaveBeenCalledWith(
      'Fn',
      'my-db',
      DB,
      expect.anything(),
      expect.objectContaining({
        finalSnapshotIdentifier: expect.any(String),
        deletionPolicy: 'Snapshot',
      })
    );
  };

  it('hands the renamed recreate delete its final snapshot, after the create', async () => {
    const err = await provision(
      makeEngine(h, { recreateViaSdkProvider: true, forceStatefulRecreation: true }),
      db({ policy: 'Snapshot' })
    );

    expect(err).toBeNull();
    expect(h.callOrder).toEqual(['create', 'delete']);
    snapshotDelete();
  });

  it('hands the renamed fallback delete its final snapshot, after the create', async () => {
    const err = await provision(
      makeEngine(h, { forceStatefulRecreation: true }),
      db({ policy: 'Snapshot', replacement: false })
    );

    expect(err).toBeNull();
    expect(h.callOrder).toEqual(['update', 'create', 'delete']);
    snapshotDelete();
  });

  it("reads the fallback's Snapshot from state when the template declares none", async () => {
    const err = await provision(
      makeEngine(h, { forceStatefulRecreation: true }),
      db({ statePolicy: 'Snapshot', replacement: false })
    );

    expect(err).toBeNull();
    expect(h.callOrder).toEqual(['update', 'create', 'delete']);
    snapshotDelete();
  });
});

describe('DeployEngine — a rename onto a name a name-adopting create would take over (#3937)', () => {
  const QUEUE = 'AWS::SQS::Queue';
  const OLD_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/my-queue';
  const THEIRS = 'https://sqs.us-east-1.amazonaws.com/123456789012/their-queue';
  let h: Harness;

  beforeEach(() => {
    logger.info.mockClear();
    logger.warn.mockClear();
    h = makeHarness(QUEUE);
  });

  const queue = (
    desired: string,
    extra: Partial<Parameters<typeof provision>[1]> = {}
  ): Parameters<typeof provision>[1] => ({
    type: QUEUE,
    nameProperty: 'QueueName',
    recorded: 'my-queue',
    desired,
    physicalId: OLD_URL,
    ...extra,
  });

  it('refuses a property-driven rename BEFORE the create when another queue holds the name', async () => {
    h.importResult = { physicalId: THEIRS };

    const err = await provision(makeEngine(h), queue('their-queue'));

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(err!.message).toContain(`another existing resource (${THEIRS})`);
    expect(err!.message).toContain('would take that resource over');
    expect(err!.message).toContain('Nothing was created or deleted');
    expect(isMarkedNonRetryable(err)).toBe(true);
    // The feared shape: create (hands back theirs) -> delete ours.
    expect(h.callOrder).toEqual(['import']);
    expect(h.provider.import).toHaveBeenCalledWith(
      expect.objectContaining({
        logicalId: 'Fn',
        resourceType: QUEUE,
        stackName: 'MyStack',
        region: 'us-east-1',
        properties: expect.objectContaining({ QueueName: 'their-queue' }),
      })
    );
    // A name lookup, not a check of a known id.
    expect(
      (h.provider.import as ReturnType<typeof vi.fn>).mock.calls[0]![0].knownPhysicalId
    ).toBeUndefined();
  });

  // go-to-k/cdkd#5143: the holder is this resource's own copy an earlier
  // rolled-back deploy kept under UpdateReplacePolicy: Retain.
  const withRetainedCopies = (
    engine: ReturnType<typeof makeEngine>,
    copies: Array<{ logicalId: string; resourceType: string; physicalId: string }>
  ): { engine: ReturnType<typeof makeEngine>; asked: string[] } => {
    const asked: string[] = [];
    const original = engine.replacementDeps.bind(engine);
    vi.spyOn(engine, 'replacementDeps').mockImplementation(() => ({
      ...original(),
      rollbackRetainedCopies: async (stackName: string) => {
        asked.push(stackName);
        return copies;
      },
    }));
    return { engine, asked };
  };

  it("names the holder as this resource's own rollback-retained copy when the history shows it", async () => {
    h.importResult = { physicalId: THEIRS };
    const { engine, asked } = withRetainedCopies(makeEngine(h), [
      { logicalId: 'Fn', resourceType: QUEUE, physicalId: THEIRS },
    ]);

    const err = await provision(engine, queue('their-queue'));

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(asked).toEqual(['MyStack']);
    expect(err!.message).toContain(
      "This stack's event history records that a rolled-back deploy kept Fn's replacement under this name because of UpdateReplacePolicy: Retain"
    );
    // Conditional advice: the live holder may no longer be that copy.
    expect(err!.message).toContain('If the holder is that copy and you no longer need it, delete it');
    expect(err!.message).not.toContain('delete the resource holding it if it is yours');
    expect(h.callOrder).toEqual(['import']);
  });

  it.each([
    ['another logical id', { logicalId: 'Other', resourceType: QUEUE, physicalId: THEIRS }],
    ['another physical id', { logicalId: 'Fn', resourceType: QUEUE, physicalId: OLD_URL }],
    ['another type', { logicalId: 'Fn', resourceType: 'AWS::SNS::Topic', physicalId: THEIRS }],
  ])('keeps the generic remedy for a retained copy with %s', async (_n, copy) => {
    h.importResult = { physicalId: THEIRS };
    const { engine } = withRetainedCopies(makeEngine(h), [copy]);

    const err = await provision(engine, queue('their-queue'));

    expect(err!.message).toContain('delete the resource holding it if it is yours');
    expect(err!.message).not.toContain('rolled-back deploy');
  });

  it('keeps the generic remedy when the history cannot be read', async () => {
    h.importResult = { physicalId: THEIRS };
    const engine = makeEngine(h);
    const original = engine.replacementDeps.bind(engine);
    vi.spyOn(engine, 'replacementDeps').mockImplementation(() => ({
      ...original(),
      rollbackRetainedCopies: () => Promise.reject(new Error('AccessDenied')),
    }));

    const err = await provision(engine, queue('their-queue'));

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(err!.message).toContain('delete the resource holding it if it is yours');
  });

  // go-to-k/cdkd#8751: the holder is this stack's old copy an earlier deploy
  // replaced and keeps in `supersededResources` (a failed --no-rollback
  // rename, then the rename reverted in the template).
  const withSupersededCopies = (
    engine: ReturnType<typeof makeEngine>,
    copies: Array<{ logicalId: string; resourceType: string; physicalId: string }>
  ): ReturnType<typeof makeEngine> => {
    const original = engine.replacementDeps.bind(engine);
    vi.spyOn(engine, 'replacementDeps').mockImplementation(() => ({
      ...original(),
      ownStateRecords: () => ({
        resources: {},
        supersededResources: copies.map(({ logicalId, resourceType, physicalId }) => ({
          logicalId,
          supersededAt: 1,
          state: {
            physicalId,
            resourceType,
            properties: { QueueName: 'their-queue' },
            attributes: {},
            dependencies: [],
          },
        })),
      }),
    }));
    return engine;
  };

  it("names the holder as this stack's own superseded old copy and points to cdkd rollback", async () => {
    h.importResult = { physicalId: THEIRS };
    const engine = withSupersededCopies(makeEngine(h), [
      { logicalId: 'Fn', resourceType: QUEUE, physicalId: THEIRS },
    ]);

    const err = await provision(engine, queue('their-queue'));

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(err!.message).toContain("The holder is this stack's own old copy of Fn");
    expect(err!.message).toContain('cdkd rollback MyStack');
    expect(err!.message).toContain('Do not delete that copy by hand');
    expect(err!.message).not.toContain('another existing resource');
    expect(err!.message).not.toContain('delete the resource holding it if it is yours');
    // Refused before the create: the rollback must not ask to revert it.
    expect(isRefusedBeforeApplying(err, 'Fn')).toBe(true);
    expect(h.callOrder).toEqual(['import']);
  });

  it.each([
    ['names state orphan when that id has no record (#9266)', false],
    ['names the rollback when that id has a record', true],
  ])("another resource's old copy: %s", async (_name, recorded) => {
    h.importResult = { physicalId: THEIRS };
    const engine = withSupersededCopies(makeEngine(h), [
      { logicalId: 'Other', resourceType: QUEUE, physicalId: THEIRS },
    ]);
    engine.deployStateResources = recorded
      ? { Other: { physicalId: 'newer', resourceType: QUEUE, properties: {} } }
      : {};

    const { message } = (await provision(engine, queue('their-queue')))!;

    expect(message.includes('cdkd state orphan MyStack --resource Other')).toBe(!recorded);
    expect(message.includes('cdkd rollback MyStack')).toBe(recorded);
  });

  // go-to-k/cdkd#8751 class closure (recurrence of #5143): a holder found in
  // ANY container of this stack's state is named as the stack's own, never
  // as "another existing resource" to delete. Generated over the containers
  // `OWN_RECORD_READERS` must cover (a compile error until a new one is read).
  const holderRecord = (resourceType: string, physicalId: string) => ({
    physicalId,
    resourceType,
    properties: { QueueName: 'their-queue' },
    attributes: {},
    dependencies: [],
  });
  const hostWith = (container: string, record: ReturnType<typeof holderRecord>) => {
    const host: Record<string, unknown> = { resources: {}, supersededResources: [], orphans: [] };
    if (container === 'resources') host['resources'] = { Other: record };
    else if (container === 'supersededResources')
      host['supersededResources'] = [{ logicalId: 'Other', supersededAt: 1, state: record }];
    else if (container === 'orphans')
      host['orphans'] = [{ logicalId: 'Other', orphanedAt: 1, state: record }];
    else throw new Error(`no fixture for container ${container}`);
    return host as never;
  };
  const containers = Object.keys(OWN_RECORD_READERS);

  it('covers every container of the state record', () => {
    expect([...containers].sort()).toEqual(['orphans', 'resources', 'supersededResources']);
  });

  it.each(containers)('names a holder in %s as this stack\'s own', async (container) => {
    h.importResult = { physicalId: THEIRS };
    const engine = makeEngine(h);
    engine.replacementRun.supersededHost = hostWith(container, holderRecord(QUEUE, THEIRS));

    const err = await provision(engine, queue('their-queue'));

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(err!.message).toMatch(/The holder is|orphan record of Other/);
    expect(err!.message).toContain('Other');
    expect(err!.message).not.toContain('another existing resource');
    expect(err!.message).not.toContain('delete the resource holding it if it is yours');
    expect(isRefusedBeforeApplying(err, 'Fn')).toBe(true);
  });

  it.each(
    containers.flatMap((container) => [
      [container, 'another physical id', holderRecord(QUEUE, OLD_URL.replace('my-queue', 'x'))],
      [container, 'another type', holderRecord('AWS::SNS::Topic', THEIRS)],
    ])
  )('keeps the generic remedy for a record in %s with %s', async (container, _n, record) => {
    h.importResult = { physicalId: THEIRS };
    const engine = makeEngine(h);
    engine.replacementRun.supersededHost = hostWith(container as string, record as never);

    const err = await provision(engine, queue('their-queue'));

    expect(err!.message).toContain('another existing resource');
    expect(err!.message).toContain('delete the resource holding it if it is yours');
  });

  it("reads the superseded copies from the deploy's live state", async () => {
    h.importResult = { physicalId: THEIRS };
    const engine = makeEngine(h);
    engine.replacementRun.supersededHost = {
      resources: {},
      supersededResources: [
        {
          logicalId: 'Fn',
          supersededAt: 1,
          state: {
            physicalId: THEIRS,
            resourceType: QUEUE,
            properties: { QueueName: 'their-queue' },
            attributes: {},
            dependencies: [],
          },
        },
      ],
    };

    const err = await provision(engine, queue('their-queue'));

    expect(err!.message).toContain("The holder is this stack's own old copy of Fn");
  });

  it.each([
    ['another physical id', { logicalId: 'Fn', resourceType: QUEUE, physicalId: OLD_URL }],
    ['another type', { logicalId: 'Fn', resourceType: 'AWS::SNS::Topic', physicalId: THEIRS }],
  ])('keeps the generic remedy for a superseded copy with %s', async (_n, copy) => {
    h.importResult = { physicalId: THEIRS };
    const engine = withSupersededCopies(makeEngine(h), [copy]);

    const err = await provision(engine, queue('their-queue'));

    expect(err!.message).toContain('delete the resource holding it if it is yours');
    expect(err!.message).not.toContain("this stack's own old copy");
    // Every name refusal here is before the create (go-to-k/cdkd#8751).
    expect(isRefusedBeforeApplying(err, 'Fn')).toBe(true);
  });

  it('reads no history when no resource holds the new name', async () => {
    h.importResult = null;
    h.createIds = [THEIRS.replace('their-queue', 'free-queue')];
    const { engine, asked } = withRetainedCopies(makeEngine(h), []);

    expect(await provision(engine, queue('free-queue'))).toBeNull();
    expect(asked).toEqual([]);
  });

  it('proceeds when no resource holds the new name (negative control)', async () => {
    h.importResult = null;
    h.createIds = [THEIRS.replace('their-queue', 'free-queue')];

    const err = await provision(makeEngine(h), queue('free-queue'));

    expect(err).toBeNull();
    expect(h.callOrder).toEqual(['import', 'create', 'delete']);
  });

  it('refuses under Retain too, where nothing would have been deleted', async () => {
    h.importResult = { physicalId: THEIRS };

    const err = await provision(makeEngine(h), queue('their-queue', { policy: 'Retain' }));

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(h.callOrder).toEqual(['import']);
  });

  it('refuses in the UPDATE-not-supported fallback before deleting or creating', async () => {
    h.importResult = { physicalId: THEIRS };

    const err = await provision(makeEngine(h), queue('their-queue', { replacement: false }));

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(h.callOrder).toEqual(['update', 'import']);
  });

  it('keeps the old order when the probe finds the OLD queue under the name', async () => {
    h.importResult = { physicalId: OLD_URL };

    const err = await provision(makeEngine(h), queue('their-queue', { replacement: false }));

    expect(err).toBeNull();
    expect(h.callOrder).toEqual(['update', 'import', 'delete', 'create']);
  });

  it('refuses when the probe fails, with nothing created or deleted', async () => {
    h.importResult = new Error('AccessDenied: sqs:GetQueueUrl');

    const err = await provision(makeEngine(h), queue('their-queue'));

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(err!.message).toContain('could not check whether another resource already holds it');
    expect(err!.message).toContain('AccessDenied');
    expect(err!.message).toContain('Nothing was created or deleted');
    expect(h.callOrder).toEqual(['import']);
  });

  // go-to-k/cdkd#2319: the refusal is persisted, and AWS words a denial with
  // the caller's ARN. (Worded without "not authorized to perform", which the
  // probe's retry would wait out on the IAM-propagation schedule.)
  it('names an AWS-authored probe failure by its class, with its text in debug', async () => {
    logger.debug.mockClear();
    const denial = awsSdkError(
      'User: arn:aws:sts::123456789012:assumed-role/Deployer/s is denied sqs:GetQueueUrl',
      'AccessDenied'
    );
    h.importResult = denial;

    const err = await provision(makeEngine(h), queue('their-queue'));

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(err!.message).toContain(
      "already holds it: AccessDenied. Re-run with --verbose for AWS's own message. " +
        'Nothing was created or deleted.'
    );
    expect(err!.message).not.toContain('123456789012');
    expect(err!.message).not.toContain('Deployer');
    expect(err!.cause).toBe(denial);
    expect(hasRedactedCause(err)).toBe(true);
    expect(isMarkedNonRetryable(err)).toBe(true);
    const debugLine = debugLines().find((l) => l.includes('Deployer'));
    expect(debugLine).toContain('could not check whether another resource already holds it');
    expect(h.callOrder).toEqual(['import']);
  });

  it('keeps a transport probe failure text, unstamped', async () => {
    h.importResult = new Error('connect ECONNREFUSED 127.0.0.1:443');

    const err = await provision(makeEngine(h), queue('their-queue'));

    expect(err!.message).toContain('already holds it: connect ECONNREFUSED 127.0.0.1:443.');
    expect(err!.message).not.toContain('--verbose');
    expect(hasRedactedCause(err)).toBe(false);
  });

  it('refuses a Step Functions rename whose old id is not a state machine ARN', async () => {
    h = makeHarness('AWS::StepFunctions::StateMachine');

    const err = await provision(makeEngine(h), {
      type: 'AWS::StepFunctions::StateMachine',
      nameProperty: 'StateMachineName',
      recorded: 'my-sm',
      desired: 'their-sm',
      physicalId: 'not-an-arn',
    });

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(err!.message).toContain('cannot check whether another resource already holds it');
    expect(err!.message).toContain('Nothing was created or deleted');
    expect(h.callOrder).toEqual([]);
  });

  it('does not probe a Cloud Control create, which refuses a taken name itself', async () => {
    const err = await provision(
      makeEngine(h, { provisionedBy: 'cc-api' }),
      queue('free-queue', { provisionedBy: 'cc-api' })
    );

    expect(err).toBeNull();
    expect(h.provider.import).not.toHaveBeenCalled();
  });

  it('does not probe a same-name replacement', async () => {
    h.createIds = [OLD_URL.replace('my-queue', 'my-queue-2')];

    await provision(makeEngine(h), queue('my-queue'));

    expect(h.provider.import).not.toHaveBeenCalled();
  });

  it('probes a case-only rename, which a case-sensitive queue name makes a different name', async () => {
    h.importResult = { physicalId: THEIRS };

    const err = await provision(makeEngine(h), queue('My-Queue'));

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(h.callOrder).toEqual(['import']);
  });

  it('the fallback creates a renamed queue onto a free name before deleting the old one', async () => {
    h.importResult = null;
    h.createIds = [THEIRS.replace('their-queue', 'free-queue')];

    const err = await provision(makeEngine(h), queue('free-queue', { replacement: false }));

    expect(err).toBeNull();
    expect(h.callOrder).toEqual(['update', 'import', 'create', 'delete']);
  });

  it('refuses a renamed recreate onto a held queue before destroying anything', async () => {
    h.importResult = { physicalId: THEIRS };

    const err = await provision(makeEngine(h, { recreateViaSdkProvider: true }), queue('their-queue'));

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(h.callOrder).toEqual(['import']);
  });

  it('refuses an un-askable Step Functions rename even without an import() to call', async () => {
    h = makeHarness('AWS::StepFunctions::StateMachine', { withImport: false });

    const err = await provision(makeEngine(h), {
      type: 'AWS::StepFunctions::StateMachine',
      nameProperty: 'StateMachineName',
      recorded: 'my-sm',
      desired: 'their-sm',
      physicalId: 'not-an-arn',
    });

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(h.callOrder).toEqual([]);
  });

  it('masks a secret the failed lookup echoes before it is cut for display', async () => {
    // A control character INSIDE the value: rendering replaces it, so a mask
    // applied after the rendering no longer finds the value.
    const secret = 'hunter2\u0007secret-value';
    h.importResult = new Error(`AccessDenied for ${secret} on GetQueueUrl`);
    const engine = makeEngine(h);

    const err = (await checkedReplacementNameChange(engine.replacementDeps(), {
        logicalId: 'Fn',
        resourceType: QUEUE,
        oldResourceType: QUEUE,
        stackName: 'MyStack',
        currentResource: {
          physicalId: OLD_URL,
          resourceType: QUEUE,
          properties: { QueueName: 'my-queue' },
        },
        desiredProperties: { QueueName: 'their-queue' },
        createProvider: h.provider,
        createdVia: 'sdk',
        createProps: { QueueName: 'their-queue' },
        secrets: new Map([[secret, '{{resolve:secretsmanager:s}}']]),
      })
      .then(
        () => null,
        (e: unknown) => e
      )) as Error;

    expect(err.message).toContain('could not check whether another resource already holds it');
    expect(err.message).not.toContain(secret);
    expect(err.message).not.toContain('secret-value');
    expect(err.message).toContain('***');
  });

  describe('an EventBridge rule moving bus under the same Name', () => {
    const RULE = 'AWS::Events::Rule';
    const OLD_ARN = 'arn:aws:events:us-east-1:123456789012:rule/busA/my-rule';
    const THEIR_ARN = 'arn:aws:events:us-east-1:123456789012:rule/busB/my-rule';
    const rule = (
      oldBus: string | undefined,
      newBus: string | undefined
    ): Parameters<typeof provision>[1] => ({
      type: RULE,
      nameProperty: 'Name',
      recorded: 'my-rule',
      desired: 'my-rule',
      physicalId: OLD_ARN,
      ...(oldBus !== undefined && { oldExtra: { EventBusName: oldBus } }),
      ...(newBus !== undefined && { newExtra: { EventBusName: newBus } }),
    });

    beforeEach(() => {
      h = makeHarness(RULE);
    });

    it('refuses before PutRule when a rule of that name exists on the new bus', async () => {
      h.importResult = { physicalId: THEIR_ARN };

      const err = await provision(makeEngine(h), rule('busA', 'busB'));

      expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
      expect(err!.message).toContain('to bus "busB"');
      expect(h.callOrder).toEqual(['import']);
      expect(h.provider.import).toHaveBeenCalledWith(
        expect.objectContaining({
          properties: expect.objectContaining({ Name: 'my-rule', EventBusName: 'busB' }),
        })
      );
    });

    it('proceeds when the new bus holds no rule of that name', async () => {
      h.importResult = null;
      h.createIds = [THEIR_ARN];

      const err = await provision(makeEngine(h), rule('busA', 'busB'));

      expect(err).toBeNull();
      expect(h.callOrder).toEqual(['import', 'create', 'delete']);
    });

    it('says the rule name is held on the new bus, not that the bus is held', async () => {
      h.importResult = { physicalId: THEIR_ARN };

      const err = await provision(makeEngine(h), rule('busA', 'busB'));

      expect(err!.message).toContain(
        'moves rule "my-rule" from bus "busA" to bus "busB", where another rule already holds that name'
      );
      expect(err!.message).not.toContain('is held by ANOTHER existing resource');
    });

    it('creates first when a recreate moves the rule to a free bus', async () => {
      h.importResult = null;
      h.createIds = [THEIR_ARN];

      const err = await provision(makeEngine(h, { recreateViaSdkProvider: true }), rule('busA', 'busB'));

      expect(err).toBeNull();
      expect(h.callOrder).toEqual(['import', 'create', 'delete']);
    });

    it('reads a bus ARN as its name, and an absent bus as default (no move)', async () => {
      h.createIds = [THEIR_ARN];
      await provision(
        makeEngine(h),
        rule('arn:aws:events:us-east-1:123456789012:event-bus/busA', 'busA')
      );
      await provision(makeEngine(h), rule(undefined, 'default'));

      expect(h.provider.import).not.toHaveBeenCalled();
    });
  });

  it('refuses an ECS cluster rename onto an ACTIVE cluster before CreateCluster adopts it', async () => {
    h = makeHarness('AWS::ECS::Cluster');
    h.importResult = { physicalId: 'their-cluster' };

    const err = await provision(makeEngine(h), {
      type: 'AWS::ECS::Cluster',
      nameProperty: 'ClusterName',
      recorded: 'my-cluster',
      desired: 'their-cluster',
    });

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(err!.message).toContain('another existing resource (their-cluster)');
    expect(err!.message).toContain('Nothing was created or deleted');
    expect(h.callOrder).toEqual(['import']);
    expect(h.provider.import).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceType: 'AWS::ECS::Cluster',
        properties: expect.objectContaining({ ClusterName: 'their-cluster' }),
      })
    );
  });

  it('proceeds with an ECS cluster rename onto a free name (negative control)', async () => {
    h = makeHarness('AWS::ECS::Cluster');
    h.importResult = null;
    h.createIds = ['free-cluster'];

    const err = await provision(makeEngine(h), {
      type: 'AWS::ECS::Cluster',
      nameProperty: 'ClusterName',
      recorded: 'my-cluster',
      desired: 'free-cluster',
    });

    expect(err).toBeNull();
    expect(h.callOrder).toEqual(['import', 'create', 'delete']);
  });

  it('refuses an ELBv2 load balancer or target group rename onto an existing one', async () => {
    for (const [type, kind] of [
      ['AWS::ElasticLoadBalancingV2::LoadBalancer', 'loadbalancer/net'],
      ['AWS::ElasticLoadBalancingV2::TargetGroup', 'targetgroup'],
    ] as const) {
      h = makeHarness(type);
      const arn = (name: string): string =>
        `arn:aws:elasticloadbalancing:us-east-1:123456789012:${kind}/${name}/0123456789abcdef`;
      h.importResult = { physicalId: arn('theirs') };

      const err = await provision(makeEngine(h), {
        type,
        nameProperty: 'Name',
        recorded: 'mine',
        desired: 'theirs',
        physicalId: arn('mine'),
      });

      expect(err!.code, type).toBe('NAMED_REPLACEMENT_COLLISION');
      expect(err!.message, type).toContain(`another existing resource (${arn('theirs')})`);
      expect(err!.message, type).toContain('Nothing was created or deleted');
      expect(h.callOrder, type).toEqual(['import']);
      expect(h.provider.import, type).toHaveBeenCalledWith(
        expect.objectContaining({
          resourceType: type,
          properties: expect.objectContaining({ Name: 'theirs' }),
        })
      );
    }
  });

  it('proceeds with an ELBv2 rename the lookup finds free (negative control)', async () => {
    const type = 'AWS::ElasticLoadBalancingV2::TargetGroup';
    const arn = (name: string): string =>
      `arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/${name}/0123456789abcdef`;
    h = makeHarness(type);
    h.importResult = null;
    h.createIds = [arn('free')];

    const err = await provision(makeEngine(h), {
      type,
      nameProperty: 'Name',
      recorded: 'mine',
      desired: 'free',
      physicalId: arn('mine'),
    });

    expect(err).toBeNull();
    expect(h.callOrder).toEqual(['import', 'create', 'delete']);
  });

  // The deploy's own scope (stack name, prefix flag) decides the sent name,
  // so each case runs inside one, as `cdkd deploy` does.
  const inDeployScope = <T>(skipPrefix: boolean, fn: () => Promise<T>): Promise<T> =>
    withSkipPrefix(skipPrefix, () => withStackScope({ stackName: 'MyStack', stackInstanceId: undefined, nameGenerations: new Map() }, fn));
  const lbArn = (name: string): string =>
    `arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/net/${name}/0123456789abcdef`;

  it.each([
    // Created under --prefix-user-supplied-names, replaced under the default:
    // the create sends `lb`, which a stranger holds.
    { skipPrefix: true, held: 'MyStack-lb', sent: 'lb' },
    // The reverse: created unprefixed, replaced under the legacy flag.
    { skipPrefix: false, held: 'lb', sent: 'MyStack-lb' },
  ])(
    'probes an ELBv2 replacement whose Name is unchanged but whose SENT name ($sent) is not the held $held',
    async ({ skipPrefix, held, sent }) => {
      const type = 'AWS::ElasticLoadBalancingV2::LoadBalancer';
      h = makeHarness(type);
      h.importResult = { physicalId: lbArn(sent) };

      const err = await inDeployScope(skipPrefix, () =>
        provision(makeEngine(h), {
          type,
          nameProperty: 'Name',
          recorded: 'lb',
          desired: 'lb',
          physicalId: lbArn(held),
        })
      );

      expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
      expect(err!.message).toContain(`another existing resource (${lbArn(sent)})`);
      expect(h.callOrder).toEqual(['import']);
    }
  );

  it.each([
    { skipPrefix: true, held: 'lb' },
    { skipPrefix: false, held: 'MyStack-lb' },
  ])(
    'does not probe an ELBv2 replacement whose sent name is the held $held',
    async ({ skipPrefix, held }) => {
      const type = 'AWS::ElasticLoadBalancingV2::LoadBalancer';
      h = makeHarness(type);
      h.importResult = { physicalId: lbArn('other') };
      h.createIds = [lbArn(held)];

      const err = await inDeployScope(skipPrefix, () =>
        provision(makeEngine(h), {
          type,
          nameProperty: 'Name',
          recorded: 'lb',
          desired: 'lb',
          physicalId: lbArn(held),
        })
      );

      expect(h.callOrder).not.toContain('import');
      expect(err?.code).not.toBe('NAMED_REPLACEMENT_COLLISION');
    }
  );

  it('masks the spelling ELBv2 sends for a secret-derived Name in the replacement refusal', async () => {
    // `team_SECRETVALUE.x` is sent, and held, as `team-SECRETVALUE-x`.
    const type = 'AWS::ElasticLoadBalancingV2::TargetGroup';
    const arn = (name: string): string =>
      `arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/${name}/0123456789abcdef`;
    h = makeHarness(type);
    h.importResult = { physicalId: arn('team-SECRETVALUE-x') };

    const err = await provision(makeEngine(h), {
      type,
      nameProperty: 'Name',
      recorded: 'mine',
      desired: 'team_SECRETVALUE.x',
      physicalId: arn('mine'),
    });

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(err!.message).toContain('targetgroup/***/0123456789abcdef');
    expect(err!.message).not.toContain('SECRETVALUE');
  });

  it('masks the sent spelling of a secret-derived ELBv2 Name when the probe itself fails', async () => {
    // The lookup's error text names `team-SECRETVALUE-x`, the spelling the
    // provider sends for `team_SECRETVALUE.x`, which the literal mask misses.
    const type = 'AWS::ElasticLoadBalancingV2::TargetGroup';
    h = makeHarness(type);
    h.importResult = new Error('AccessDenied: not authorized to describe team-SECRETVALUE-x');

    const err = await provision(makeEngine(h), {
      type,
      nameProperty: 'Name',
      recorded: 'mine',
      desired: 'team_SECRETVALUE.x',
      physicalId:
        'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/mine/0123456789abcdef',
    });

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(err!.message).toContain('could not check whether another resource already holds it');
    expect(err!.message).toContain('not authorized to describe ***');
    expect(err!.message).not.toContain('SECRETVALUE');
    expect(h.callOrder).toEqual(['import']);
  });

  // go-to-k/cdkd#2319: an AWS-authored failure's text moves to `debug`, still
  // through the rewritten-spelling mask.
  it('masks the sent spelling of a secret-derived ELBv2 name in the probe failure debug line', async () => {
    logger.debug.mockClear();
    const type = 'AWS::ElasticLoadBalancingV2::TargetGroup';
    h = makeHarness(type);
    h.importResult = awsSdkError('Denied describing team-SECRETVALUE-x', 'AccessDenied');

    const err = await provision(makeEngine(h), {
      type,
      nameProperty: 'Name',
      recorded: 'mine',
      desired: 'team_SECRETVALUE.x',
      physicalId:
        'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/mine/0123456789abcdef',
    });

    expect(err!.message).toContain('already holds it: AccessDenied. Re-run with --verbose');
    expect(err!.message).not.toContain('SECRETVALUE');
    expect(debugLines().some((l) => l.includes('Denied describing ***'))).toBe(true);
    expect(debugLines().some((l) => l.includes('SECRETVALUE'))).toBe(false);
  });

  it('masks the other prefix spelling of a secret-derived ELBv2 name in the idempotent-create refusal', async () => {
    // The old group was created under --prefix-user-supplied-names, so its
    // ARN spells the secret as `MyStack-team-SECRETVALUE-x`; the default flag
    // sends `team-SECRETVALUE-x`. The create (the UPDATE-not-supported
    // fallback's create-first) hands the OLD group back, and the refusal
    // prints its physical id.
    const type = 'AWS::ElasticLoadBalancingV2::TargetGroup';
    const oldArn =
      'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/MyStack-team-SECRETVALUE-x/0123456789abcdef';
    h = makeHarness(type);
    h.importResult = null;
    h.createIds = [oldArn];

    const err = await inDeployScope(true, () =>
      provision(makeEngine(h), {
        type,
        nameProperty: 'Name',
        recorded: 'team_SECRETVALUE.x',
        desired: 'team_SECRETVALUE.x',
        physicalId: oldArn,
        replacement: false,
      })
    );

    expect(err!.code).toBe('NAMED_REPLACEMENT_IDEMPOTENT_CREATE');
    expect(err!.message).toContain('targetgroup/***/0123456789abcdef');
    expect(err!.message).not.toContain('SECRETVALUE');
    expect(h.provider.delete).not.toHaveBeenCalled();
  });

  // The create-first order's own collision refusal (createFirstThenDeleteOld),
  // reached when the probe found the name free and the create still collided
  // (another resource took it between the two calls): AWS echoes the name in
  // the spelling the provider SENT, which the literal mask does not match.
  it.each([
    ['the UPDATE-not-supported fallback', { replacement: false }, {}],
    ['the --recreate-via-sdk-provider recreate', {}, { recreateViaSdkProvider: true }],
  ] as const)(
    'masks the sent spelling of a secret-derived ELBv2 name in %s collision refusal',
    async (_label, provisionOpts, engineOpts) => {
      const type = 'AWS::ElasticLoadBalancingV2::TargetGroup';
      const sent = 'team-SECRETVALUE-x';
      h = makeHarness(type);
      h.importResult = null;
      h.createFailures = [
        new Error(`Failed to create TargetGroup Fn: target group ${sent} already exists`, {
          cause: awsSdkError(`A target group named ${sent} already exists`),
        }),
      ];

      const err = await provision(makeEngine(h, engineOpts), {
        type,
        nameProperty: 'Name',
        recorded: 'mine',
        desired: 'team_SECRETVALUE.x',
        physicalId:
          'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/mine/0123456789abcdef',
        ...provisionOpts,
      });

      expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
      expect(err!.message).toContain('created the new resource first because its name differs');
      expect(err!.message).not.toContain('SECRETVALUE');
      expect(h.provider.delete).not.toHaveBeenCalled();
    }
  );

  it('refuses an S3 bucket rename onto a bucket that already exists', async () => {
    h = makeHarness('AWS::S3::Bucket');
    h.importResult = { physicalId: 'their-bucket' };

    const err = await provision(makeEngine(h, { forceStatefulRecreation: true }), {
      type: 'AWS::S3::Bucket',
      nameProperty: 'BucketName',
      recorded: 'my-bucket',
      desired: 'their-bucket',
    });

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(err!.message).toContain('another existing resource (their-bucket)');
    expect(h.callOrder).toEqual(['import']);
  });

  it('probes a Type change onto a name-adopting type even under the same name', async () => {
    const topicArn = 'arn:aws:sns:us-east-1:123456789012:x';
    h.importResult = { physicalId: THEIRS.replace('their-queue', 'x') };

    // Consent to replacing the old topic so preflight runs the name check.
    const err = await provision(makeEngine(h, { forceStatefulRecreation: true }), {
      type: QUEUE,
      nameProperty: 'QueueName',
      oldType: 'AWS::SNS::Topic',
      oldNameProperty: 'TopicName',
      recorded: 'x',
      desired: 'x',
      physicalId: topicArn,
    });

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(h.callOrder).toEqual(['import']);
  });

  it('still refuses a Type change whose probe finds an id equal to the old resource of the other type', async () => {
    // Two namespaces: an equal id across two types is two resources.
    h.importResult = { physicalId: OLD_URL };

    const err = await provision(makeEngine(h, { forceStatefulRecreation: true }), {
      type: QUEUE,
      nameProperty: 'QueueName',
      oldType: 'AWS::SNS::Topic',
      oldNameProperty: 'TopicName',
      recorded: 'my-queue',
      desired: 'my-queue',
      physicalId: OLD_URL,
    });

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(h.callOrder).toEqual(['import']);
  });

  it('refuses an S3 rename onto a bucket another account owns as held, not as "re-run"', async () => {
    h = makeHarness('AWS::S3::Bucket');
    h.importResult = Object.assign(new Error('Forbidden'), {
      name: 'Forbidden',
      $metadata: { httpStatusCode: 403 },
    });

    const err = await provision(makeEngine(h, { forceStatefulRecreation: true }), {
      type: 'AWS::S3::Bucket',
      nameProperty: 'BucketName',
      recorded: 'my-bucket',
      desired: 'their-bucket',
    });

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(err!.message).toContain(
      'S3 answered 403 Forbidden for bucket their-bucket: another account owns that name, or a ' +
        'bucket of this account denies this identity `s3:ListBucket`, or the request\'s ' +
        'credentials were rejected. Nothing was created or deleted.'
    );
    expect(err!.message).not.toContain('held by ANOTHER existing resource');
    expect(err!.message).not.toContain('Re-run the deploy once the check can succeed');
    expect(h.callOrder).toEqual(['import']);
  });

  it('never advises deleting a refused bucket that may be the old copy state keeps (#9511)', async () => {
    h = makeHarness('AWS::S3::Bucket');
    h.importResult = Object.assign(new Error('Forbidden'), {
      name: 'Forbidden',
      $metadata: { httpStatusCode: 403 },
    });
    const engine = makeEngine(h, { forceStatefulRecreation: true });
    engine.replacementRun.supersededHost = {
      resources: {},
      supersededResources: [
        {
          logicalId: 'Fn',
          supersededAt: 1,
          state: {
            physicalId: 'their-bucket',
            resourceType: 'AWS::S3::Bucket',
            properties: { BucketName: 'their-bucket', x: 1 },
            attributes: {},
            dependencies: [],
          },
        },
      ],
    } as never;

    const err = await provision(engine, {
      type: 'AWS::S3::Bucket',
      nameProperty: 'BucketName',
      recorded: 'my-bucket',
      desired: 'their-bucket',
    });

    expect(err!.message).toContain('S3 answered 403 Forbidden');
    expect(err!.message).toContain('do not delete it by hand');
    expect(err!.message).not.toContain('(or delete it)');
  });

  it('sends an S3 credential failure to the "could not check … re-run" refusal', async () => {
    h = makeHarness('AWS::S3::Bucket');
    h.importResult = Object.assign(new Error('The provided token has expired.'), {
      name: 'ExpiredToken',
      $metadata: { httpStatusCode: 403 },
    });

    const err = await provision(makeEngine(h, { forceStatefulRecreation: true }), {
      type: 'AWS::S3::Bucket',
      nameProperty: 'BucketName',
      recorded: 'my-bucket',
      desired: 'their-bucket',
    });

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(err!.message).toContain('Re-run the deploy once the check can succeed');
    expect(err!.message).not.toContain('S3 answered 403 Forbidden');
    expect(h.callOrder).toEqual(['import']);
  });

  it('refuses a Type change onto Step Functions whose old ARN is in another region', async () => {
    h = makeHarness('AWS::StepFunctions::StateMachine');

    const err = await provision(makeEngine(h, { forceStatefulRecreation: true }), {
      type: 'AWS::StepFunctions::StateMachine',
      nameProperty: 'StateMachineName',
      oldType: 'AWS::SNS::Topic',
      oldNameProperty: 'TopicName',
      recorded: 'x',
      desired: 'x',
      physicalId: 'arn:aws:sns:eu-west-1:123456789012:x',
    });

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(err!.message).toContain('cannot check whether another resource already holds it');
    expect(h.callOrder).toEqual([]);
  });

  it('proceeds on a Type change onto an adopting type when the probe finds nothing', async () => {
    h.importResult = null;
    h.createIds = [THEIRS.replace('their-queue', 'x')];

    const err = await provision(makeEngine(h, { forceStatefulRecreation: true }), {
      type: QUEUE,
      nameProperty: 'QueueName',
      oldType: 'AWS::SNS::Topic',
      oldNameProperty: 'TopicName',
      recorded: 'x',
      desired: 'x',
      physicalId: 'arn:aws:sns:us-east-1:123456789012:x',
    });

    expect(err).toBeNull();
    expect(h.callOrder).toEqual(['import', 'create', 'delete']);
  });

  it('keeps a Type change onto a NON-adopting type in its old order under the same name', async () => {
    h = makeHarness('AWS::Lambda::Function');

    const err = await provision(makeEngine(h, { recreateViaSdkProvider: true }), {
      oldType: 'AWS::SNS::Topic',
      oldNameProperty: 'TopicName',
      recorded: 'x',
      desired: 'x',
      physicalId: 'arn:aws:sns:us-east-1:123456789012:x',
    });

    expect(err).toBeNull();
    expect(h.provider.import).not.toHaveBeenCalled();
    // No name change is read for a non-adopting type: destroy-then-create.
    expect(h.callOrder).toEqual(['delete', 'create']);
  });

  it('does not probe a Type change whose name is an unresolved reference', async () => {
    const err = await provision(makeEngine(h, { forceStatefulRecreation: true }), {
      type: QUEUE,
      nameProperty: 'QueueName',
      oldType: 'AWS::SNS::Topic',
      oldNameProperty: 'TopicName',
      recorded: 'x',
      desired: '{{resolve:ssm:queue-name}}',
      physicalId: 'arn:aws:sns:us-east-1:123456789012:x',
    });

    expect(err).toBeNull();
    expect(h.provider.import).not.toHaveBeenCalled();
  });

  it("derives a Type-changed state machine's ARN from the old resource's ARN", async () => {
    h = makeHarness('AWS::StepFunctions::StateMachine');
    h.importResult = null;
    h.createIds = ['arn:aws:states:us-east-1:123456789012:stateMachine:x'];

    const err = await provision(makeEngine(h, { forceStatefulRecreation: true }), {
      type: 'AWS::StepFunctions::StateMachine',
      nameProperty: 'StateMachineName',
      oldType: 'AWS::SNS::Topic',
      oldNameProperty: 'TopicName',
      recorded: 'x',
      desired: 'x',
      physicalId: 'arn:aws:sns:us-east-1:123456789012:x',
    });

    expect(err).toBeNull();
    expect(h.provider.import).toHaveBeenCalledWith(
      expect.objectContaining({
        knownPhysicalId: 'arn:aws:states:us-east-1:123456789012:stateMachine:x',
      })
    );
  });

  it('reads the legacy queue URL host of the OLD queue as the old queue', async () => {
    h.importResult = {
      physicalId: 'https://us-east-1.queue.amazonaws.com/123456789012/my-queue',
    };

    const err = await provision(makeEngine(h), queue('their-queue', { replacement: false }));

    expect(err).toBeNull();
    // The old order: the name was the old queue's after all.
    expect(h.callOrder).toEqual(['update', 'import', 'delete', 'create']);
  });

  it("asks Step Functions by the ARN the new name takes in the old one's account", async () => {
    h = makeHarness('AWS::StepFunctions::StateMachine');
    const oldArn = 'arn:aws:states:us-east-1:123456789012:stateMachine:my-sm';
    const theirArn = 'arn:aws:states:us-east-1:123456789012:stateMachine:their-sm';
    h.importResult = { physicalId: theirArn };

    const err = await provision(makeEngine(h), {
      type: 'AWS::StepFunctions::StateMachine',
      nameProperty: 'StateMachineName',
      recorded: 'my-sm',
      desired: 'their-sm',
      physicalId: oldArn,
    });

    expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
    expect(h.provider.import).toHaveBeenCalledWith(
      expect.objectContaining({ knownPhysicalId: theirArn })
    );
    expect(h.callOrder).toEqual(['import']);
  });
});

// Issue #2422: the guard row of a create-first replacement's delete names the
// layer that delete was ROUTED to. The record says `sdk`; every route here is
// Cloud Control, so a site that reads the record's layer instead is caught.
describe('DeployEngine — the routed layer on a create-first replacement guard row (#2422)', () => {
  let h: Harness;

  beforeEach(() => {
    h = makeHarness('AWS::Lambda::Function', { withImport: false });
    (h.provider.delete as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      h.callOrder.push('delete');
      return {
        outcome: 'deleted',
        indeterminateGuards: [{ guard: 'g', reason: 'probe could not be answered' }],
      };
    });
  });

  function guardRoutes(
    events: Array<{ eventType: string; provisionedBy?: string; operation?: string }>
  ): string[] {
    return events
      .filter((e) => e.eventType === 'RESOURCE_GUARD_INDETERMINATE')
      .map((e) => `${e.operation}|${e.provisionedBy}`);
  }

  it('the UPDATE-not-supported fallback, creating first for a rename', async () => {
    const events: Array<{ eventType: string; provisionedBy?: string; operation?: string }> = [];
    const err = await provision(makeEngine(h, { provisionedBy: 'cc-api', events }), {
      recorded: 'my-fn',
      desired: 'free-name',
      replacement: false,
    });

    expect(err).toBeNull();
    expect(h.callOrder).toEqual(['update', 'create', 'delete']);
    expect(guardRoutes(events)).toEqual(['DELETE|cc-api']);
  });

  it('the --recreate-via-cc-api recreate, creating first for a rename', async () => {
    const events: Array<{ eventType: string; provisionedBy?: string; operation?: string }> = [];
    const err = await provision(
      makeEngine(h, { recreateViaCcApi: true, provisionedBy: 'cc-api', events }),
      { recorded: 'my-fn', desired: 'free-name' }
    );

    expect(err).toBeNull();
    expect(h.callOrder).toEqual(['create', 'delete']);
    expect(guardRoutes(events)).toEqual(['DELETE|cc-api']);
  });
});
