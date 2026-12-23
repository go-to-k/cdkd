/**
 * go-to-k/cdkd#7635: a deploy or rollback delete AWS refused for the
 * resource's deletion protection says so, since every retry fails the same way
 * while the flag is on. `protectionRefusalNote` is checked over its input
 * space, then each of the five sites that append it is entered through its
 * real entry point (a protection error shows the clause, any other does not).
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { executeDeployment } from '../../../src/deployment/deploy-engine/execute.js';
import { retryCarriedSupersededResources } from '../../../src/deployment/deploy-engine/superseded-retry.js';
import { warnUnretriedReplacedDeletes } from '../../../src/deployment/deploy-engine/replacement/deferred-deletes.js';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { provisionResource } from '../../../src/deployment/deploy-engine/provision.js';
import { ccUpdateUnsupportedRejection } from '../_cc-unsupported-action.js';
import { maskedFailureText } from '../../../src/deployment/rollback-executor/failed-line.js';
import { protectionRefusalNote } from '../../../src/provisioning/protection-refusal.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import type { ResourceUpdateResult } from '../../../src/types/resource.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';

const printed = vi.hoisted(() => ({
  info: [] as string[],
  warn: [] as string[],
  error: [] as string[],
}));
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn((m: unknown) => {
      printed.info.push(String(m));
    }),
    warn: vi.fn((m: unknown) => {
      printed.warn.push(String(m));
    }),
    error: vi.fn((m: unknown) => {
      printed.error.push(String(m));
    }),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((value: unknown) => Promise.resolve(value)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  withResourceDeadline: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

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

/** The clause the note adds; every case asserts this one fragment. */
const NOTE_FRAGMENT = 'AWS refused the delete because deletion protection is on for this resource';

/** An SDK service error: `$metadata.httpStatusCode` is what marks AWS-authored text. */
function awsError(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  (error as Error & { $metadata: unknown }).$metadata = { httpStatusCode: 400 };
  return error;
}

/** The shape a provider throws: cdkd's wrapper around the SDK error, as `cause`. */
function wrapped(resourceType: string, logicalId: string, cause: Error): ProvisioningError {
  return new ProvisioningError(
    `Failed to delete ${logicalId}: ${cause.name}. Re-run with --verbose for AWS's own message.`,
    resourceType,
    logicalId,
    'phys',
    cause
  );
}

// AWS's own texts, as measured on real AWS (see destroy-protection-refusal-hint.test.ts).
const COGNITO = () =>
  awsError(
    'InvalidParameterException',
    'The user pool cannot be deleted because deletion protection is activated. Deletion protection must be inactivated first.'
  );
const ALB = () =>
  awsError(
    'OperationNotPermittedException',
    "Load balancer 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/x/y' cannot be deleted because deletion protection is enabled"
  );
const EC2 = () =>
  awsError(
    'OperationNotPermitted',
    "The instance 'i-0123456789abcdef0' may not be terminated. Modify its 'disableApiTermination' instance attribute and try again."
  );
const LOG_GROUP = () =>
  awsError(
    'InvalidParameterException',
    'LogGroup has delete protection enabled. Disable delete protection before attempting to delete the resource.'
  );
const DDB = () =>
  awsError(
    'ResourceInUseException',
    'Resource cannot be deleted as it is currently protected against deletion. Disable deletion protection first.'
  );
const PROTECTION_FORMS: Array<[string, () => Error]> = [
  ['Cognito', COGNITO],
  ['ALB', ALB],
  ['EC2 disableApiTermination', EC2],
  ['log group', LOG_GROUP],
  ['DynamoDB', DDB],
];

/** A non-protection AWS error: the control every site must leave unchanged. */
const OTHER = () =>
  awsError('AccessDeniedException', 'User is not authorized to perform: logs:DeleteLogGroup on this resource.');

/** Wrap `base` `depth` times (0 = the bare SDK error) as ProvisioningError causes. */
function wrapDepth(base: Error, depth: number): Error {
  let error: Error = base;
  for (let i = 0; i < depth; i++) error = wrapped('AWS::Logs::LogGroup', 'X', error);
  return error;
}

describe('protectionRefusalNote', () => {
  const cases = PROTECTION_FORMS.flatMap(([label, make]) =>
    [0, 1, 2].map((depth) => [label, depth, make] as const)
  );

  it.each(cases)('names the protection for %s wrapped %i time(s)', (_label, depth, make) => {
    const note = protectionRefusalNote(wrapDepth(make(), depth), 'phys');
    expect(note).toContain(NOTE_FRAGMENT);
    // It fits after any failure text: a leading space, no closing period.
    expect(note.startsWith(' (')).toBe(true);
    expect(note.endsWith(')')).toBe(true);
  });

  it.each([0, 1, 2])('is empty for a non-protection AWS error wrapped %i time(s)', (depth) => {
    expect(protectionRefusalNote(wrapDepth(OTHER(), depth), 'phys')).toBe('');
  });

  it.each([0, 1, 2])(
    'is empty for a cdkd-authored error (no $metadata) saying "deletion protection", wrapped %i time(s)',
    (depth) => {
      const own = new Error('deletion protection is on for the resource named in the template');
      expect(protectionRefusalNote(wrapDepth(own, depth), 'phys')).toBe('');
    }
  );

  it('is empty when the phrase appears only inside the physical id AWS echoed', () => {
    const error = awsError(
      'ResourceInUseException',
      "Table 'deletion-protection-demo' is in use by another resource"
    );
    expect(protectionRefusalNote(error, 'deletion-protection-demo')).toBe('');
    expect(protectionRefusalNote(wrapped('AWS::DynamoDB::Table', 'T', error), 'deletion-protection-demo')).toBe('');
  });

  it('is empty when the phrase appears only inside an ARN', () => {
    const error = awsError(
      'ResourceInUseException',
      'Cannot delete arn:aws:dynamodb:us-east-1:123456789012:table/deletion-protection-demo: it is in use'
    );
    expect(protectionRefusalNote(error, 'other-id')).toBe('');
  });

  it('is empty for a non-error value', () => {
    expect(protectionRefusalNote('deletion protection', 'phys')).toBe('');
    expect(protectionRefusalNote(undefined)).toBe('');
  });
});

describe('site 4: rollback maskedFailureText', () => {
  const identity = (text: string): string => text;
  const PREFIX = 'Rollback failed for X: ';

  it('appends the clause after the masked text for a protection refusal', () => {
    const text = maskedFailureText(PREFIX, wrapDepth(LOG_GROUP(), 1), identity, 'phys');
    expect(text.startsWith(PREFIX)).toBe(true);
    expect(text).toContain(NOTE_FRAGMENT);
    expect(text.endsWith(')')).toBe(true);
  });

  it('leaves any other failure as prefix plus masked text', () => {
    const error = wrapDepth(OTHER(), 1);
    const text = maskedFailureText(PREFIX, error, (t) => t.toUpperCase(), 'phys');
    expect(text).not.toContain(NOTE_FRAGMENT);
    const plain = maskedFailureText(PREFIX, error, identity, 'phys');
    expect(text).toBe(PREFIX + plain.slice(PREFIX.length).toUpperCase());
    expect(plain).not.toContain('deletion protection');
  });

  it('adds no clause without the op physical id, even for a protection refusal', () => {
    const text = maskedFailureText(PREFIX, wrapDepth(LOG_GROUP(), 1), identity);
    expect(text).not.toContain(NOTE_FRAGMENT);
  });

  it('adds no clause when the phrase is only inside the physical id AWS echoed', () => {
    const error = awsError(
      'ResourceNotFoundException',
      'Requested resource not found: Table: app-deletion-protection-demo not found'
    );
    const text = maskedFailureText(PREFIX, error, identity, 'app-deletion-protection-demo');
    expect(text).not.toContain(NOTE_FRAGMENT);
    expect(text).toContain('app-deletion-protection-demo not found');
  });

  it('does not mask the clause itself', () => {
    const text = maskedFailureText(PREFIX, LOG_GROUP(), () => 'MASKED', 'phys');
    expect(text.startsWith(`${PREFIX}MASKED (`)).toBe(true);
    expect(text).toContain(NOTE_FRAGMENT);
  });
});

describe('site 1: a removed resource whose delete is refused (DeployEngine.deploy)', () => {
  const TYPE = 'AWS::SQS::QueuePolicy';
  const STACK = 'protection-note-removal';

  async function deployWithFailingDelete(failure: Error): Promise<void> {
    const record = (physicalId: string): ResourceState => ({
      physicalId,
      resourceType: TYPE,
      properties: { v: 1 },
      attributes: {},
      dependencies: [],
    });
    const provider = {
      create: vi.fn(),
      update: vi.fn().mockImplementation((_l: string, physicalId: string) =>
        Promise.resolve({ physicalId, wasReplaced: false })
      ),
      delete: vi.fn().mockImplementation((logicalId: string) =>
        logicalId === 'Failing' ? Promise.reject(failure) : Promise.resolve(undefined)
      ),
    };
    const currentState: StackState = {
      version: 8,
      stackName: STACK,
      region: 'us-east-1',
      resources: { Updated: record('phys-Updated'), Failing: record('phys-Failing') },
      outputs: {},
      lastModified: Date.now(),
    };
    const changes = new Map<string, ResourceChange>([
      [
        'Updated',
        {
          logicalId: 'Updated',
          changeType: 'UPDATE',
          resourceType: TYPE,
          currentProperties: { v: 1 },
          desiredProperties: { v: 2 },
          propertyChanges: [{ path: 'v', oldValue: 1, newValue: 2, requiresReplacement: false }],
        } as unknown as ResourceChange,
      ],
      [
        'Failing',
        { logicalId: 'Failing', changeType: 'DELETE', resourceType: TYPE, propertyChanges: [] } as unknown as ResourceChange,
      ],
    ]);
    const engine = new DeployEngine(
      {
        getState: vi.fn().mockResolvedValue({ state: currentState, etag: 'e0' }),
        saveState: vi.fn().mockResolvedValue('etag-1'),
        appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
        deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
        loadRollbackJournal: vi.fn().mockResolvedValue(null),
        purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
        rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
        warmConnections: vi.fn().mockResolvedValue(undefined),
        popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
      } as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([['Updated']]),
        getDirectDependencies: vi.fn().mockReturnValue([]),
      } as never,
      {
        calculateDiff: vi.fn().mockResolvedValue(changes),
        hasChanges: vi.fn().mockReturnValue(true),
        filterByType: vi
          .fn()
          .mockImplementation((all: Map<string, ResourceChange>, type: string) =>
            [...all.values()].filter((c) => c.changeType === type)
          ),
      } as never,
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        getCloudControlProvider: vi.fn(),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      { concurrency: 4, noRollback: false },
      'us-east-1'
    );
    const template: CloudFormationTemplate = {
      Resources: { Updated: { Type: TYPE, Properties: { v: 2 } } },
    };
    await engine.deploy(STACK, template);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    printed.info.length = 0;
    printed.warn.length = 0;
  });

  function keptWarning(): string {
    const hit = printed.warn.find((w) => w.includes('was removed from the template, but its delete failed'));
    expect(hit, printed.warn.join('\n')).toBeDefined();
    return hit!;
  }

  it('names the deletion protection in the kept-record warning', async () => {
    await deployWithFailingDelete(wrapped(TYPE, 'Failing', LOG_GROUP()));
    const warning = keptWarning();
    expect(warning).toContain(NOTE_FRAGMENT);
    expect(warning).toContain('so it stays in AWS');
  });

  it('adds nothing for a delete refused for another reason', async () => {
    await deployWithFailingDelete(wrapped(TYPE, 'Failing', OTHER()));
    const warning = keptWarning();
    expect(warning).not.toContain(NOTE_FRAGMENT);
    expect(warning).toContain('its delete failed, so it stays in AWS');
  });
});

describe('site 2: the old copy of a replaced resource (executeDeployment)', () => {
  const REVISION = 'AWS::IAM::Policy';
  const ENDPOINT = 'AWS::Lambda::WebFunctionEndpoint';
  let failure: Error;
  let provider: ResourceProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    printed.info.length = 0;
    printed.warn.length = 0;
    provider = {
      create: vi.fn(async () => ({ physicalId: 'rev-new', attributes: {} })),
      update: vi.fn(async (_l: string, physicalId: string) => ({
        physicalId,
        wasReplaced: false,
        attributes: {},
      })),
      delete: vi.fn(async () => {
        throw failure;
      }),
      getAttribute: vi.fn(),
      disableOuterRetry: true,
    } as unknown as ResourceProvider;
  });

  async function deploy(): Promise<void> {
    const registry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'cc-api' as const }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    };
    const engine = new DeployEngine(
      {
        getState: vi.fn(),
        saveState: vi.fn().mockResolvedValue('etag'),
        loadRollbackJournal: vi.fn().mockResolvedValue(null),
        purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
        rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
        warmConnections: vi.fn().mockResolvedValue(undefined),
      } as never,
      {} as never,
      {
        getDirectDependencies: (_d: unknown, id: string) => (id === 'Endpoint' ? ['Revision'] : []),
      } as never,
      {} as never,
      registry as never,
      { concurrency: 4, eventRecorder: { record: vi.fn() } } as never,
      'us-east-1'
    );
    const template = {
      Resources: {
        Revision: { Type: REVISION, Properties: { FunctionName: 'todo-api', Code: 'v2' } },
        Endpoint: { Type: ENDPOINT, Properties: { FunctionName: 'todo-api', RevisionId: 'rev-new' } },
      },
    } as unknown as CloudFormationTemplate;
    const record = (physicalId: string, resourceType: string, properties: Record<string, unknown>) =>
      ({
        physicalId,
        resourceType,
        properties,
        attributes: {},
        dependencies: [],
        provisionedBy: 'cc-api',
      }) as ResourceState;
    const currentState = {
      version: 12,
      stackName: 'MyStack',
      region: 'us-east-1',
      resources: {
        Revision: record('rev-old', REVISION, { FunctionName: 'todo-api', Code: 'v1' }),
        Endpoint: record('prod', ENDPOINT, { FunctionName: 'todo-api', RevisionId: 'rev-old' }),
      },
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    const changes = new Map<string, ResourceChange>([
      [
        'Revision',
        {
          logicalId: 'Revision',
          changeType: 'UPDATE',
          resourceType: REVISION,
          currentProperties: { FunctionName: 'todo-api', Code: 'v1' },
          desiredProperties: { FunctionName: 'todo-api', Code: 'v2' },
          propertyChanges: [{ path: 'Code', oldValue: 'v1', newValue: 'v2', requiresReplacement: true }],
        } as unknown as ResourceChange,
      ],
      [
        'Endpoint',
        {
          logicalId: 'Endpoint',
          changeType: 'UPDATE',
          resourceType: ENDPOINT,
          currentProperties: { FunctionName: 'todo-api', RevisionId: 'rev-old' },
          desiredProperties: { FunctionName: 'todo-api', RevisionId: 'rev-new' },
          propertyChanges: [
            { path: 'RevisionId', oldValue: 'rev-old', newValue: 'rev-new', requiresReplacement: false },
          ],
        } as unknown as ResourceChange,
      ],
    ]);
    await executeDeployment(
      engine,
      template,
      currentState,
      changes,
      {} as never,
      [['Revision'], ['Endpoint']],
      'MyStack',
      template
    );
  }

  const oldCopyWarnings = (): string[] =>
    printed.warn.filter((l) => l.includes('Failed to delete old resource Revision (rev-old)'));

  it('names the deletion protection when the old copy delete is refused for it', async () => {
    failure = wrapped(REVISION, 'Revision', LOG_GROUP());
    await deploy();
    const warned = oldCopyWarnings();
    expect(warned.length, printed.warn.join('\n')).toBeGreaterThan(0);
    for (const line of warned) expect(line).toContain(NOTE_FRAGMENT);
  });

  it('adds nothing for another refusal', async () => {
    failure = wrapped(REVISION, 'Revision', OTHER());
    await deploy();
    const warned = oldCopyWarnings();
    expect(warned.length, printed.warn.join('\n')).toBeGreaterThan(0);
    for (const line of warned) expect(line).not.toContain(NOTE_FRAGMENT);
  });
});

describe('site 3: a later deploy retries a kept superseded old copy', () => {
  let failure: Error;
  const routed = {
    delete: vi.fn(async () => {
      throw failure;
    }),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    printed.info.length = 0;
    printed.warn.length = 0;
    routed.delete.mockImplementation(async () => {
      throw failure;
    });
  });

  async function carry(): Promise<void> {
    const engine = new DeployEngine(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        getProvider: () => ({}),
        getProviderFor: () => ({ provider: routed, provisionedBy: 'cc-api' }),
      } as never,
      { concurrency: 1 } as never,
      'us-east-1'
    );
    const entry = {
      logicalId: 'Group',
      supersededAt: 1,
      state: { physicalId: 'group-old', resourceType: 'AWS::Logs::LogGroup', properties: {} },
    };
    const host: Pick<StackState, 'supersededResources'> = { supersededResources: [entry] };
    await retryCarriedSupersededResources(engine, host, [entry], {});
  }

  const failedLines = (): string[] =>
    printed.warn.filter((l) => l.includes('Failed to delete old resource Group (group-old)'));

  it('names the deletion protection in the kept-entry warning', async () => {
    failure = wrapped('AWS::Logs::LogGroup', 'Group', LOG_GROUP());
    await carry();
    expect(routed.delete).toHaveBeenCalled();
    expect(failedLines().length, printed.warn.join('\n')).toBe(1);
    expect(failedLines()[0]).toContain(NOTE_FRAGMENT);
  });

  it('names --remove-protection in the kept remedy, never a plain cdkd destroy (go-to-k/cdkd#8636)', async () => {
    failure = wrapped('AWS::Logs::LogGroup', 'Group', LOG_GROUP());
    await carry();
    expect(failedLines()[0]).toContain('`cdkd destroy --remove-protection` turns the protection off');
    expect(failedLines()[0]).not.toContain('`cdkd destroy` deletes it');
  });

  it('adds nothing for another refusal', async () => {
    failure = wrapped('AWS::Logs::LogGroup', 'Group', OTHER());
    await carry();
    expect(failedLines().length, printed.warn.join('\n')).toBe(1);
    expect(failedLines()[0]).not.toContain(NOTE_FRAGMENT);
    expect(failedLines()[0]).toContain('and `cdkd destroy` deletes it');
  });

  it('a deferred delete a failed deploy never retried names --remove-protection when kept (go-to-k/cdkd#8636)', () => {
    for (const [error, flagged] of [
      [wrapped('AWS::Logs::LogGroup', 'Group', LOG_GROUP()), true],
      [wrapped('AWS::Logs::LogGroup', 'Group', OTHER()), false],
    ] as const) {
      printed.warn.length = 0;
      const engine = new DeployEngine(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        { getProvider: () => ({}), getProviderFor: () => ({}) } as never,
        { concurrency: 1 } as never,
        'us-east-1'
      );
      const run = engine.replacementRun;
      run.supersededEntries.set('Group', {} as never);
      run.deferredReplacedDeletes = new Map([
        [
          'Group',
          {
            physicalId: 'group-old',
            resourceType: 'AWS::Logs::LogGroup',
            provisionedBy: 'sdk',
            failureMessage: 'refused',
            failureError: error,
          } as never,
        ],
      ]);
      warnUnretriedReplacedDeletes(run, engine.replacementDeps(), 'failed');
      const line = printed.warn.find((l) => l.includes('Failed to delete old resource Group'));
      expect(line, printed.warn.join('\n')).toBeDefined();
      expect(line!.includes('--remove-protection')).toBe(flagged);
      expect(line!.includes('the next deploy retries the delete)')).toBe(!flagged);
    }
  });
});

describe('site 5: a delete-first replacement whose old copy delete is refused', () => {
  const LINK = 'AWS::EC2::VPCGatewayAttachment';
  let failure: Error;
  let provider: ResourceProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    printed.info.length = 0;
    printed.warn.length = 0;
    provider = {
      create: vi.fn(async () => ({ physicalId: 'link-b', attributes: {} })),
      update: vi.fn(),
      delete: vi.fn(async () => {
        throw failure;
      }),
      readCurrentState: vi.fn(),
      getAttribute: vi.fn(),
      disableOuterRetry: true,
    } as unknown as ResourceProvider;
  });

  /** The text the deploy fails with. */
  async function deployFailureText(): Promise<string> {
    const registry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' as const }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    };
    const engine = new DeployEngine(
      {
        getState: vi.fn(),
        saveState: vi.fn().mockResolvedValue('etag'),
        loadRollbackJournal: vi.fn().mockResolvedValue(null),
        saveRollbackJournal: vi.fn().mockResolvedValue(undefined),
        deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
        purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
        rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
        warmConnections: vi.fn().mockResolvedValue(undefined),
      } as never,
      {} as never,
      { getDirectDependencies: () => [] } as never,
      {} as never,
      registry as never,
      { concurrency: 4, noRollback: true } as never,
      'us-east-1'
    );
    const oldProps = { InternetGatewayId: 'h-1', VpcId: 'a' };
    const newProps = { InternetGatewayId: 'h-1', VpcId: 'b' };
    const template = {
      Resources: { Link: { Type: LINK, Properties: newProps } },
    } as unknown as CloudFormationTemplate;
    const currentState = {
      version: 12,
      stackName: 'MyStack',
      region: 'us-east-1',
      resources: {
        Link: {
          physicalId: 'link-a',
          resourceType: LINK,
          properties: oldProps,
          attributes: {},
          dependencies: [],
          provisionedBy: 'sdk',
        },
      },
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    const changes = new Map<string, ResourceChange>([
      [
        'Link',
        {
          logicalId: 'Link',
          changeType: 'UPDATE',
          resourceType: LINK,
          currentProperties: oldProps,
          desiredProperties: newProps,
          propertyChanges: [{ path: 'VpcId', oldValue: 'a', newValue: 'b', requiresReplacement: true }],
        } as unknown as ResourceChange,
      ],
    ]);
    try {
      await executeDeployment(
        engine,
        template,
        currentState,
        changes,
        {} as never,
        [['Link']],
        'MyStack',
        template,
        undefined,
        undefined,
        'etag-0'
      );
    } catch (error) {
      // The deploy wraps the failure; the delete text sits on the cause chain.
      const texts: string[] = [];
      for (let e: unknown = error; e instanceof Error; e = e.cause) texts.push(e.message);
      return texts.join('\n');
    }
    throw new Error('the deploy was expected to fail');
  }

  it('names the deletion protection in the failure text, before the colon', async () => {
    failure = wrapped(LINK, 'Link', LOG_GROUP());
    const text = await deployFailureText();
    expect(text).toContain('Failed to delete old resource Link (link-a) during');
    expect(text).toContain(NOTE_FRAGMENT);
    // The clause sits before the colon that introduces AWS's own text.
    expect(text).toMatch(/during [^:]*deletion protection is on[^:]*: /);
  });

  it('adds nothing for another refusal', async () => {
    failure = wrapped(LINK, 'Link', OTHER());
    const text = await deployFailureText();
    expect(text).toContain('Failed to delete old resource Link (link-a) during');
    expect(text).not.toContain(NOTE_FRAGMENT);
  });
});

// ---------------------------------------------------------------------------
// Sites 6, 7, 10: `provisionResource` entered directly (harness shape of
// deploy-engine-same-name-idempotent-create.test.ts).
// ---------------------------------------------------------------------------

type ProvisionInput = {
  type: string;
  changeType: 'CREATE' | 'UPDATE';
  provider: Partial<Record<'create' | 'update' | 'delete', unknown>>;
  /** The old record (UPDATE only). */
  old?: { physicalId: string; attributes?: Record<string, unknown> };
  options?: Record<string, unknown>;
  /** Whether the property change forces a replacement. */
  replacement?: boolean;
  /** Run under the stack's records view, which the same-id guard reads. */
  withRecords?: boolean;
};

/** Runs one resource through `provisionResource`; returns the failure's message chain. */
async function provision(input: ProvisionInput): Promise<string> {
  const provider = { getAttribute: vi.fn(), ...input.provider } as unknown as ResourceProvider;
  const engine = new DeployEngine(
    { getState: vi.fn(), saveState: vi.fn().mockResolvedValue('etag') } as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    } as never,
    {
      calculateDiff: vi.fn().mockResolvedValue(new Map()),
      hasChanges: vi.fn().mockReturnValue(false),
      filterByType: vi.fn().mockReturnValue([]),
    } as never,
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' as const }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    } as never,
    { noRollback: true, ...input.options } as never,
    'us-east-1'
  );
  const oldProps = { Name: 'a', Tag: 'old' };
  const newProps = { Name: 'a', Tag: 'new' };
  const change: ResourceChange = {
    logicalId: 'R',
    changeType: input.changeType,
    resourceType: input.type,
    ...(input.changeType === 'UPDATE' && { currentProperties: oldProps }),
    desiredProperties: newProps,
    propertyChanges: [
      { path: 'Tag', oldValue: 'old', newValue: 'new', requiresReplacement: input.replacement === true },
    ],
  } as ResourceChange;
  const stateResources: Record<string, unknown> =
    input.changeType === 'UPDATE' && input.old
      ? {
          R: {
            physicalId: input.old.physicalId,
            resourceType: input.type,
            properties: oldProps,
            attributes: input.old.attributes ?? {},
            dependencies: [],
            provisionedBy: 'sdk',
          },
        }
      : {};
  const template: CloudFormationTemplate = {
    Resources: { R: { Type: input.type, Properties: newProps } },
  };
  try {
    if (input.withRecords) {
      engine.stackRecordsView = {
        live: () => Object.entries(stateResources),
        survivors: () => Object.entries(stateResources),
      } as unknown as typeof engine.stackRecordsView;
    }
    await provisionResource(engine, 'R', change, stateResources as never, 'MyStack', template);
  } catch (error) {
    const texts: string[] = [];
    for (let e: unknown = error; e instanceof Error; e = e.cause) texts.push(e.message);
    return texts.join('\n');
  }
  return '';
}

/**
 * The most times the clause appears on any ONE rendered line: every logged
 * error/warn line and every link of the thrown chain. (A line and the chain
 * legitimately carry the same text once each; a line carrying it twice is the
 * double print.)
 */
function noteCount(thrown: string): number {
  const lines = [...printed.error, ...printed.warn, ...thrown.split('\n')];
  return Math.max(0, ...lines.map((l) => l.split(NOTE_FRAGMENT).length - 1));
}

describe('site 6: the generic "Failed to update" error line (provisionResource)', () => {
  // A type with no data to lose, so the replacement fallback's stateful guard never fires.
  const TYPE = 'AWS::Glue::SecurityConfiguration';
  /** An UPDATE the provider refuses as unsupported, so the fallback deletes first and `failure` rejects that delete. */
  const viaFallback = (failure: Error, physicalId = 'phys-R') =>
    provision({
      type: TYPE,
      changeType: 'UPDATE',
      old: { physicalId },
      provider: {
        update: vi.fn().mockRejectedValue(ccUpdateUnsupportedRejection(TYPE, 'R')),
        delete: vi.fn().mockRejectedValue(failure),
        create: vi.fn().mockResolvedValue({ physicalId: 'phys-new', attributes: {} }),
      },
    });
  const failedLine = (verb: string): string => {
    const hit = printed.error.find((l) => l.includes(`Failed to ${verb} R:`));
    expect(hit, printed.error.join('\n')).toBeDefined();
    return hit!;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    printed.error.length = 0;
  });

  it('a replace-fallback delete refused for deletion protection names it once in the error line', async () => {
    const thrown = await viaFallback(wrapped(TYPE, 'R', LOG_GROUP()));
    expect(failedLine('update')).toContain(NOTE_FRAGMENT);
    expect(noteCount(thrown)).toBe(1);
  });

  it('a replace-fallback delete refused for another reason adds nothing', async () => {
    const thrown = await viaFallback(wrapped(TYPE, 'R', OTHER()));
    expect(failedLine('update')).toContain('Failed to update R:');
    expect(noteCount(thrown)).toBe(0);
  });

  it('an update() itself rejected with a protection-phrased AWS error (not the fallback) gets no note', async () => {
    const thrown = await provision({
      type: TYPE,
      changeType: 'UPDATE',
      old: { physicalId: 'phys-R' },
      provider: { update: vi.fn().mockRejectedValue(wrapped(TYPE, 'R', LOG_GROUP())) },
    });
    expect(failedLine('update')).not.toContain(NOTE_FRAGMENT);
    expect(noteCount(thrown)).toBe(0);
  });

  it('an UPDATE failing for another reason adds nothing', async () => {
    await provision({
      type: TYPE,
      changeType: 'UPDATE',
      old: { physicalId: 'phys-R' },
      provider: { update: vi.fn().mockRejectedValue(wrapped(TYPE, 'R', OTHER())) },
    });
    expect(failedLine('update')).not.toContain(NOTE_FRAGMENT);
  });

  it('an UPDATE whose AWS text carries the phrase only inside the record physical id adds nothing', async () => {
    const echoed = awsError(
      'AccessDeniedException',
      'User is not authorized to delete app-deletion-protection-demo'
    );
    const thrown = await viaFallback(wrapped(TYPE, 'R', echoed), 'app-deletion-protection-demo');
    expect(failedLine('update')).toContain('Failed to update R:');
    expect(noteCount(thrown)).toBe(0);
  });

  it('a CREATE refused with a protection-phrased AWS error gets no note', async () => {
    await provision({
      type: TYPE,
      changeType: 'CREATE',
      provider: { create: vi.fn().mockRejectedValue(wrapped(TYPE, 'R', LOG_GROUP())) },
    });
    expect(failedLine('create')).not.toContain(NOTE_FRAGMENT);
  });
});

describe('site 7: a --recreate-via-* destroy that AWS refuses (provisionResource)', () => {
  const TYPE = 'AWS::Logs::LogGroup';
  const options = {
    recreateTargets: {
      stackName: 'MyStack',
      viaCcApi: new Set(['R']),
      viaSdkProvider: new Set<string>(),
    },
  };
  const run = (failure: Error) =>
    provision({
      type: TYPE,
      changeType: 'UPDATE',
      old: { physicalId: 'phys-R' },
      options,
      replacement: true,
      provider: {
        create: vi.fn().mockResolvedValue({ physicalId: 'phys-new', attributes: {} }),
        delete: vi.fn().mockRejectedValue(failure),
      },
    });

  beforeEach(() => {
    vi.clearAllMocks();
    printed.error.length = 0;
  });

  it('names the deletion protection between the flag and the colon', async () => {
    const text = await run(wrapped(TYPE, 'R', LOG_GROUP()));
    expect(text).toContain('Failed to destroy old resource R (phys-R) during --recreate-via-cc-api');
    expect(text).toMatch(/during --recreate-via-cc-api \(AWS refused[^:]*deletion protection[^:]*: /);
    // Present, and once on any one rendered line.
    expect(noteCount(text)).toBe(1);
  });

  it('adds nothing for another refusal', async () => {
    const text = await run(wrapped(TYPE, 'R', OTHER()));
    expect(text).toContain('Failed to destroy old resource R (phys-R) during --recreate-via-cc-api: ');
    expect(text).not.toContain(NOTE_FRAGMENT);
    expect(noteCount(text)).toBe(0);
  });
});

describe('site 5 via provisionResource: a delete-first replacement whose delete is refused', () => {
  const LINK = 'AWS::EC2::VPCGatewayAttachment';
  const run = (failure: Error) =>
    provision({
      type: LINK,
      changeType: 'UPDATE',
      old: { physicalId: 'link-a' },
      replacement: true,
      provider: {
        create: vi.fn().mockResolvedValue({ physicalId: 'link-b', attributes: {} }),
        delete: vi.fn().mockRejectedValue(failure),
      },
    });

  beforeEach(() => {
    vi.clearAllMocks();
    printed.error.length = 0;
    printed.warn.length = 0;
  });

  it('prints the clause once on any rendered line', async () => {
    const text = await run(wrapped(LINK, 'R', LOG_GROUP()));
    expect(text).toContain('Failed to delete old resource R (link-a) during');
    expect(noteCount(text)).toBe(1);
  });

  it('adds nothing for another refusal', async () => {
    const text = await run(wrapped(LINK, 'R', OTHER()));
    expect(text).toContain('Failed to delete old resource R (link-a) during');
    expect(noteCount(text)).toBe(0);
  });
});

describe('site 10: create-first made another resource whose delete AWS refuses (provisionResource)', () => {
  const TYPE = 'AWS::EC2::SecurityGroupIngress';
  const OLD_ID = 'sg-1|tcp|80|80';
  const del = vi.fn();
  const run = (failure: Error) =>
    provision({
      type: TYPE,
      changeType: 'UPDATE',
      old: { physicalId: OLD_ID, attributes: { Id: 'sgr-0123456789abcdef0' } },
      replacement: true,
      withRecords: true,
      provider: {
        // The same physical id, but another rule id: a new resource the compare could not tell apart.
        create: vi
          .fn()
          .mockResolvedValue({ physicalId: OLD_ID, attributes: { Id: 'sgr-0fedcba987654321a' } }),
        delete: del.mockRejectedValue(failure),
      },
    });

  it('names the deletion protection after "its delete failed"', async () => {
    const text = await run(wrapped(TYPE, 'R', LOG_GROUP()));
    expect(text).toContain('was left in place: its delete failed (');
    expect(text).toContain(NOTE_FRAGMENT);
    expect(del.mock.calls[0]![4]).toMatchObject({ recordNamesAnother: true });
  });

  it('adds nothing for another refusal', async () => {
    const text = await run(wrapped(TYPE, 'R', OTHER()));
    expect(text).toContain('was left in place: its delete failed (');
    expect(text).not.toContain(NOTE_FRAGMENT);
  });
});

// ---------------------------------------------------------------------------
// Sites 8, 9, 11, 12c: the rollback replay (harness shape of
// rollback-delete-retry-7532.test.ts).
// ---------------------------------------------------------------------------

describe('rollback replay sites', () => {
  const TYPE = 'AWS::S3::Bucket';
  const warnings: string[] = [];
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((m: unknown) => warnings.push(String(m))),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];

  const res = (physicalId: string, overrides: Partial<ResourceState> = {}): ResourceState => ({
    physicalId,
    resourceType: TYPE,
    properties: {},
    attributes: {},
    dependencies: [],
    ...overrides,
  });

  const ctxFor = (provider: Record<string, unknown>): RollbackExecutorContext => ({
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: () => undefined,
  });

  /** A delete refusing only `target`; every other id deletes. */
  const deleteRefusing = (target: string, failure: () => Error) =>
    vi.fn(async (_logicalId: string, physicalId: string) => {
      if (physicalId === target) throw failure();
      return undefined;
    });

  const protectionFailure = () => wrapped(TYPE, 'B', LOG_GROUP());
  const otherFailure = () => wrapped(TYPE, 'B', OTHER());
  const FAILURES: Array<[string, () => Error, boolean]> = [
    ['a deletion-protection refusal', protectionFailure, true],
    ['another refusal', otherFailure, false],
  ];

  beforeEach(() => {
    warnings.length = 0;
  });

  describe('site 8: the new copy delete after the old one was re-created (finish)', () => {
    const ops = (): CompletedOperation[] => [
      {
        logicalId: 'B',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'new-b',
        previousState: res('old-b', { properties: { a: 1 } }),
      },
    ];
    it.each(FAILURES)('%s', async (_label, failure, hasNote) => {
      const ctx = ctxFor({
        delete: deleteRefusing('new-b', failure),
        create: vi.fn().mockResolvedValue({ physicalId: 'old-b', attributes: {} }),
      });
      await replayRollback(ops(), { B: res('new-b') }, 'S', ctx);
      const line = warnings.find((l) => l.includes('re-created, but deleting the new resource (new-b) failed'));
      expect(line, warnings.join('\n')).toBeDefined();
      if (hasNote) {
        // After AWS's detail, before the constant remedy.
        expect(line).toMatch(/failed: .*deletion protection is on[^.]*\)\. /s);
        expect(line).toContain(NOTE_FRAGMENT);
      } else {
        expect(line).not.toContain(NOTE_FRAGMENT);
        expect(line).toMatch(/failed: .*\. (Delete it manually|.*)/s);
      }
    });
  });

  describe('site 9: the physical id a rollback Update moved off (moved-id cleanup)', () => {
    const CR = 'Custom::Thing';
    const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:handler';
    const OLD = { ServiceToken: TOKEN, Name: 'name-1' };
    const NEW = { ServiceToken: TOKEN, Name: 'name-2' };
    const ops = (): CompletedOperation[] => [
      {
        logicalId: 'Res',
        changeType: 'UPDATE',
        resourceType: CR,
        provisionedBy: 'sdk',
        physicalId: 'name-2',
        properties: NEW,
        previousState: res('name-1', { resourceType: CR, properties: OLD, provisionedBy: 'sdk' }),
        previousResourceType: CR,
        oldResourceRetained: false,
        oldDeletedBeforeCreate: false,
        wasReplaced: true,
        oldPhysicalIdLeftForCleanup: true,
      },
    ];
    it.each(FAILURES)('%s', async (_label, failure, hasNote) => {
      const ctx = ctxFor({
        delete: deleteRefusing('name-2', failure),
        update: vi.fn(
          async (): Promise<ResourceUpdateResult> => ({
            physicalId: 'name-1',
            wasReplaced: true,
            oldPhysicalIdLeftForCleanup: true,
            attributes: {},
          })
        ),
      });
      const live = { Res: res('name-2', { resourceType: CR, properties: NEW, provisionedBy: 'sdk' }) };
      await replayRollback(ops(), live, 'S', ctx);
      const line = warnings.find((l) => l.includes('deleting the physical id it moved off'));
      expect(line, warnings.join('\n')).toBeDefined();
      if (hasNote) {
        expect(line).toMatch(/failed: .*deletion protection is on[^.]*\)\. /s);
      } else {
        expect(line).not.toContain(NOTE_FRAGMENT);
      }
    });
  });

  describe('site 11: what a failed re-create made before failing (failures)', () => {
    const ops = (): CompletedOperation[] => [
      {
        logicalId: 'B',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'new-b',
        previousState: res('old-b', { properties: { a: 1 } }),
      },
    ];
    it.each(FAILURES)('%s', async (_label, failure, hasNote) => {
      const ctx = ctxFor({
        delete: deleteRefusing('made-by-recreate', failure),
        create: vi
          .fn()
          .mockRejectedValue(
            markCreatedBeforeFailure(new Error('tagging failed'), 'B', TYPE, 'made-by-recreate')
          ),
      });
      await replayRollback(ops(), { B: res('new-b') }, 'S', ctx);
      const line = warnings.find((l) => l.includes('could not delete') && l.includes('made-by-recreate'));
      expect(line, warnings.join('\n')).toBeDefined();
      if (hasNote) {
        expect(line).toContain("the service's own API); no record holds it");
      } else {
        expect(line).not.toContain(NOTE_FRAGMENT);
        expect(line).toContain('); no record holds it');
      }
    });
  });

  describe('site 12c: the "Rollback failed for" line is keyed on the op type', () => {
    const rollbackFailed = (): string[] => warnings.filter((l) => l.includes('Rollback failed for'));

    it('a completed CREATE whose rollback delete is refused for protection carries the note', async () => {
      const ops: CompletedOperation[] = [
        { logicalId: 'B', changeType: 'CREATE', resourceType: TYPE, physicalId: 'phys-B' },
      ];
      const ctx = ctxFor({ delete: deleteRefusing('phys-B', protectionFailure) });
      await replayRollback(ops, { B: res('phys-B') }, 'S', ctx);
      expect(rollbackFailed()).toHaveLength(1);
      expect(rollbackFailed()[0]).toContain(NOTE_FRAGMENT);
    });

    it('a completed CREATE refused for another reason carries none', async () => {
      const ops: CompletedOperation[] = [
        { logicalId: 'B', changeType: 'CREATE', resourceType: TYPE, physicalId: 'phys-B' },
      ];
      const ctx = ctxFor({ delete: deleteRefusing('phys-B', otherFailure) });
      await replayRollback(ops, { B: res('phys-B') }, 'S', ctx);
      expect(rollbackFailed()).toHaveLength(1);
      expect(rollbackFailed()[0]).not.toContain(NOTE_FRAGMENT);
    });

    it('a failed CREATE (replay-failed) whose delete is refused for protection carries the note', async () => {
      const failed: FailedOperation[] = [
        {
          logicalId: 'B',
          changeType: 'CREATE',
          resourceType: TYPE,
          physicalId: 'phys-B',
          attemptedProperties: {},
        },
      ];
      const ctx = ctxFor({ delete: deleteRefusing('phys-B', protectionFailure) });
      await replayFailedOperations(failed, { B: res('phys-B') }, 'S', ctx, {});
      expect(rollbackFailed()).toHaveLength(1);
      expect(rollbackFailed()[0]).toContain(NOTE_FRAGMENT);
    });

    // go-to-k/cdkd#8636: a replacement's reversal deletes the new copy, first
    // (delete-first: recreate.ts) or to re-adopt a retained old copy
    // (replay-revert.ts); that delete's refusal reaches the op's line marked.
    const REFUSALS_8636 = [
      ['a deletion-protection refusal', 'new-b', protectionFailure, true],
      ['another refusal', 'new-b', otherFailure, false],
      [
        'the phrase only inside the new copy id',
        'deletion-protection-demo',
        () => wrapped(TYPE, 'B', awsError('ResourceInUseException', 'deletion-protection-demo is in use')),
        false,
      ],
    ] as const;
    const PATHS_8636 = [
      ['delete-first', { oldResourceRetained: false, oldDeletedBeforeCreate: true }],
      ['re-adopt', { oldResourceRetained: true }],
    ] as const;
    it.each(PATHS_8636.flatMap(([path, shape]) => REFUSALS_8636.map((r) => [path, shape, ...r] as const)))(
      "a %s reversal's refused delete of the new copy: %s (go-to-k/cdkd#8636)",
      async (_path, shape, _label, newId, failure, hasNote) => {
        const ops: CompletedOperation[] = [
          {
            logicalId: 'B',
            changeType: 'UPDATE',
            resourceType: TYPE,
            provisionedBy: 'sdk',
            physicalId: newId,
            previousState: res('old-b'),
            ...shape,
          },
        ];
        const ctx = ctxFor({
          delete: deleteRefusing(newId, failure),
          create: vi.fn().mockResolvedValue({ physicalId: 'old-b', attributes: {} }),
        });
        await replayRollback(ops, { B: res(newId) }, 'S', { ...ctx, removeProtectionCommand: 'rollback' });
        expect(rollbackFailed(), warnings.join('\n')).toHaveLength(1);
        expect(rollbackFailed()[0]!.includes(NOTE_FRAGMENT)).toBe(hasNote);
        expect(rollbackFailed()[0]).not.toContain('--remove-protection');
      }
    );

    it('an UPDATE whose revert fails with a protection-phrased error carries none', async () => {
      const ops: CompletedOperation[] = [
        {
          logicalId: 'B',
          changeType: 'UPDATE',
          resourceType: TYPE,
          physicalId: 'phys-B',
          properties: { a: 2 },
          previousState: res('phys-B', { properties: { a: 1 } }),
        },
      ];
      const ctx = ctxFor({
        update: vi.fn().mockRejectedValue(protectionFailure()),
        delete: vi.fn(),
      });
      await replayRollback(ops, { B: res('phys-B', { properties: { a: 2 } }) }, 'S', ctx);
      expect(rollbackFailed()).toHaveLength(1);
      expect(rollbackFailed()[0]).not.toContain(NOTE_FRAGMENT);
    });
  });
});
