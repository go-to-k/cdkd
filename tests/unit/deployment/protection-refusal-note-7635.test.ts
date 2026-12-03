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
import { maskedFailureText } from '../../../src/deployment/rollback-executor/messages.js';
import { protectionRefusalNote } from '../../../src/provisioning/protection-refusal.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

const printed = vi.hoisted(() => ({ info: [] as string[], warn: [] as string[] }));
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
    error: vi.fn(),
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

vi.mock('../../../src/deployment/resource-deadline.js', () => ({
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
    const text = maskedFailureText(PREFIX, wrapDepth(LOG_GROUP(), 1), identity);
    expect(text.startsWith(PREFIX)).toBe(true);
    expect(text).toContain(NOTE_FRAGMENT);
    expect(text.endsWith(')')).toBe(true);
  });

  it('leaves any other failure as prefix plus masked text', () => {
    const error = wrapDepth(OTHER(), 1);
    const text = maskedFailureText(PREFIX, error, (t) => t.toUpperCase());
    expect(text).not.toContain(NOTE_FRAGMENT);
    const plain = maskedFailureText(PREFIX, error, identity);
    expect(text).toBe(PREFIX + plain.slice(PREFIX.length).toUpperCase());
    expect(plain).not.toContain('deletion protection');
  });

  it('does not mask the clause itself', () => {
    const text = maskedFailureText(PREFIX, LOG_GROUP(), () => 'MASKED');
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

  it('adds nothing for another refusal', async () => {
    failure = wrapped('AWS::Logs::LogGroup', 'Group', OTHER());
    await carry();
    expect(failedLines().length, printed.warn.join('\n')).toBe(1);
    expect(failedLines()[0]).not.toContain(NOTE_FRAGMENT);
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
