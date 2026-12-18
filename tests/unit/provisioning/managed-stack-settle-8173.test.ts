/**
 * go-to-k/cdkd#8173: a Cloud Control CREATE of a type whose service owns a
 * CloudFormation stack behind the resource (Elastic Beanstalk's
 * `awseb-<EnvironmentId>-stack`) is confirmed against that stack after the
 * handler's SUCCESS. Measured: an operations role lacking ec2:CreateTags left
 * the stack CREATE_FAILED while Cloud Control reported SUCCESS; CloudFormation
 * failed the same create (InvalidRequest) and rolled the environment back.
 *
 * The confirmation is driven two ways: directly (every stack status, injected
 * reads), and through `create()` with mocked Cloud Control, Elastic Beanstalk
 * and CloudFormation clients, so the remnant cleanup that terminates the
 * environment is the real one.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import fc from 'fast-check';
import { StackStatus } from '@aws-sdk/client-cloudformation';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const mockCloudControlSend = vi.fn();
const mockEbSend = vi.fn();
const mockCfnSend = vi.fn();
const mockLoggerWarn = vi.fn();
const clientConfigs: Array<{ client: string; config: Record<string, unknown> }> = [];
const mockDeadlineRemaining = vi.fn(() => Number.POSITIVE_INFINITY);
const mockDeadlineExpired = vi.fn(() => false);

vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  enclosingDeadlineRemainingMs: () => mockDeadlineRemaining(),
  enclosingDeadlineExpired: () => mockDeadlineExpired(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: vi.fn(() => Promise.reject(new Error('no schema in this test'))) },
    lambda: { send: vi.fn() },
  }),
}));

vi.mock('@aws-sdk/client-elastic-beanstalk', () => ({
  ElasticBeanstalkClient: class {
    send = mockEbSend;
    constructor(config: Record<string, unknown>) {
      clientConfigs.push({ client: 'eb', config });
    }
    destroy(): void {}
  },
  DescribeEnvironmentsCommand: class {
    constructor(public input: Record<string, unknown>) {}
  },
}));

vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: class {
      send = mockCfnSend;
      constructor(config: Record<string, unknown>) {
        clientConfigs.push({ client: 'cfn', config });
      }
      destroy(): void {}
    },
  };
});

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: mockLoggerWarn,
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control/shared.js';
import { isMarkedNonRetryable, isRetryableTransientError } from '../../../src/deployment/retryable-errors.js';
import {
  MANAGED_STACK_CREATE_TYPES,
  MANAGED_STACK_FAILED_STATUSES,
  MANAGED_STACK_IN_PROGRESS_STATUSES,
  MANAGED_STACK_LOCATORS,
  MANAGED_STACK_POLL_MS,
  MANAGED_STACK_SETTLED_STATUSES,
  classifyManagedStackStatus,
  confirmManagedStackAfterCreate,
  type ManagedStackLocator,
  type ManagedStackRead,
} from '../../../src/provisioning/cloud-control/managed-stack-settle.js';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  resetInterruptWatchLatch,
} from '../../../src/provisioning/interrupt-watch.js';

const EB = 'AWS::ElasticBeanstalk::Environment';
const ENV = 'i8173-cc';
const STACK = 'awseb-e-h66quz8mqk-stack';
// Copied from the live repro (us-east-1, 2026-12-12), account masked.
const STACK_REASON = 'The following resource(s) failed to create: [AWSEBSecurityGroup]. ';
const SG_REASON =
  'Resource handler returned message: "You are not authorized to perform this operation. User: ' +
  'arn:aws:sts::123456789012:assumed-role/i8173-ebops/CreateEnvironment is not authorized to perform: ' +
  'ec2:CreateTags on resource: arn:aws:ec2:us-east-1:123456789012:security-group/* because no ' +
  'identity-based policy allows the ec2:CreateTags action. Encoded authorization failure message: ' +
  'Xq7Zk2Lm9PbVnR4tWy8sHc1dFg6jKa0eQo3uIrTx5vYzNbM"';

const ALL_STATUSES = Object.values(StackStatus) as string[];

describe('stack status classification (#8173)', () => {
  it('classifies every CloudFormation StackStatus in exactly one set', () => {
    // A status AWS adds fails here until it is classified (it reads
    // 'unknown' at run time, which accepts the create with a warning).
    expect(ALL_STATUSES.length).toBeGreaterThanOrEqual(23);
    for (const status of ALL_STATUSES) {
      const memberships = [
        MANAGED_STACK_SETTLED_STATUSES.has(status),
        MANAGED_STACK_IN_PROGRESS_STATUSES.has(status),
        MANAGED_STACK_FAILED_STATUSES.has(status),
      ].filter(Boolean).length;
      expect(memberships, status).toBe(1);
    }
    const classified = [
      ...MANAGED_STACK_SETTLED_STATUSES,
      ...MANAGED_STACK_IN_PROGRESS_STATUSES,
      ...MANAGED_STACK_FAILED_STATUSES,
    ];
    expect(classified.filter((s) => !ALL_STATUSES.includes(s))).toEqual([]);
  });

  // The whole classification, written out: a status that moves class (a
  // usable stack read as failed would TERMINATE a working environment) must
  // fail here, whatever the property test derives from the classifier.
  it('classifies every StackStatus exactly as written here', () => {
    const expected: Record<string, string> = {
      CREATE_IN_PROGRESS: 'in-progress',
      CREATE_FAILED: 'failed',
      CREATE_COMPLETE: 'settled',
      ROLLBACK_IN_PROGRESS: 'failed',
      ROLLBACK_FAILED: 'failed',
      ROLLBACK_COMPLETE: 'failed',
      DELETE_IN_PROGRESS: 'failed',
      DELETE_FAILED: 'failed',
      DELETE_COMPLETE: 'failed',
      UPDATE_IN_PROGRESS: 'in-progress',
      UPDATE_COMPLETE_CLEANUP_IN_PROGRESS: 'settled',
      UPDATE_COMPLETE: 'settled',
      UPDATE_FAILED: 'failed',
      UPDATE_ROLLBACK_IN_PROGRESS: 'in-progress',
      UPDATE_ROLLBACK_FAILED: 'failed',
      UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS: 'in-progress',
      UPDATE_ROLLBACK_COMPLETE: 'settled',
      REVIEW_IN_PROGRESS: 'in-progress',
      IMPORT_IN_PROGRESS: 'in-progress',
      IMPORT_COMPLETE: 'settled',
      IMPORT_ROLLBACK_IN_PROGRESS: 'failed',
      IMPORT_ROLLBACK_FAILED: 'failed',
      IMPORT_ROLLBACK_COMPLETE: 'failed',
    };
    expect(Object.fromEntries(ALL_STATUSES.map((s) => [s, classifyManagedStackStatus(s)]))).toEqual(
      expected
    );
  });

  it('reads the measured statuses as measured', () => {
    expect(classifyManagedStackStatus('CREATE_FAILED')).toBe('failed');
    expect(classifyManagedStackStatus('CREATE_COMPLETE')).toBe('settled');
    expect(classifyManagedStackStatus('CREATE_IN_PROGRESS')).toBe('in-progress');
    expect(classifyManagedStackStatus('SOMETHING_NEW')).toBe('unknown');
    // A failed EB update rolls its stack back and leaves a working environment
    // (measured; CloudFormation reports that update UPDATE_COMPLETE).
    expect(classifyManagedStackStatus('UPDATE_ROLLBACK_COMPLETE')).toBe('settled');
    expect(classifyManagedStackStatus('UPDATE_ROLLBACK_IN_PROGRESS')).toBe('in-progress');
  });

  // Ratchet over the coverage refresh's create-verb snapshot: a type whose
  // create handler may create or execute CloudFormation stacks / change sets
  // (`cloudformation:CreateStack*`, `CreateChangeSet`, `ExecuteChangeSet`
  // collapse to these two verbs) must have a row, so a type AWS adds fails
  // here until someone decides whether its SUCCESS waits for that stack.
  it('every type whose create handler creates CloudFormation stacks has a row (ratchet)', () => {
    const fixture = JSON.parse(
      readFileSync(join(__dirname, '..', '..', 'fixtures', 'cfn-create-handler-verbs.json'), 'utf8')
    ) as { createVerbs: Record<string, string[]> };
    const stackCreating = Object.entries(fixture.createVerbs)
      // `cloudformation:*`, or a bare `*` (`*:*`), may send either (#8583).
      .filter(([, verbs]) =>
        ['cloudformation:Create', 'cloudformation:Execute', 'cloudformation:*', '*:*'].some((v) => verbs.includes(v))
      )
      .map(([type]) => type)
      .sort();
    // The scan of 2026-12-12 found nine; a fixture that lost the namespace
    // would pass vacuously.
    expect(stackCreating.length).toBeGreaterThanOrEqual(9);
    expect(stackCreating).toContain('AWS::ServiceCatalog::CloudFormationProvisionedProduct');
    const missing = stackCreating.filter((type) => !(type in MANAGED_STACK_CREATE_TYPES));
    expect(missing, 'decide confirm / not-confirmed (with why) for each in MANAGED_STACK_CREATE_TYPES').toEqual([]);
  });

  it('the type table and the locators name the same confirm types', () => {
    const confirmRows = Object.entries(MANAGED_STACK_CREATE_TYPES)
      .filter(([, row]) => row.verdict === 'confirm')
      .map(([type]) => type)
      .sort();
    expect([...MANAGED_STACK_LOCATORS.keys()].sort()).toEqual(confirmRows);
    expect(confirmRows).toContain(EB);
    for (const [type, row] of Object.entries(MANAGED_STACK_CREATE_TYPES)) {
      if (row.verdict !== 'confirm') expect(row.why.length, type).toBeGreaterThan(40);
    }
  });
});

interface Harness {
  warnings: string[];
  debug: string[];
  sleeps: number[];
  reads: number;
}

function harness(
  reads: Array<ManagedStackRead | undefined | Error>,
  locate: ManagedStackLocator['stackName'] = () => Promise.resolve(STACK)
): { input: Parameters<typeof confirmManagedStackAfterCreate>[0]; h: Harness } {
  const h: Harness = { warnings: [], debug: [], sleeps: [], reads: 0 };
  let clock = 0;
  const locator: ManagedStackLocator = {
    stackName: locate,
    readPermissions: ['elasticbeanstalk:DescribeEnvironments', 'cloudformation:DescribeStacks'],
    boundMs: 600_000,
  };
  return {
    h,
    input: {
      logicalId: 'Env',
      resourceType: EB,
      physicalId: ENV,
      region: () => Promise.resolve('us-east-1'),
      warn: (m) => h.warnings.push(m),
      debug: (m) => h.debug.push(m),
      sleep: (ms) => {
        h.sleeps.push(ms);
        clock += ms;
        return Promise.resolve();
      },
      now: () => clock,
      locators: new Map([[EB, locator]]),
      reader: {
        readStack: () => {
          const next = reads[Math.min(h.reads, reads.length - 1)];
          h.reads++;
          return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
        },
      },
    },
  };
}

const read = (status: string, failedResourceReasons: string[] = []): ManagedStackRead => ({
  status,
  failedResources: [],
  failedResourceReasons,
});

describe('confirmManagedStackAfterCreate (#8173)', () => {
  beforeEach(() => {
    disarmInterruptWatchForTests();
    resetInterruptWatchLatch();
    clearResolvedResourceTimeouts();
  });
  afterEach(() => {
    delete interruptWatchTestSeam.commandOwnsInterrupts;
    clearResolvedResourceTimeouts();
  });

  it('a type without a locator is not read at all', async () => {
    const { input, h } = harness([read('CREATE_FAILED')]);
    await confirmManagedStackAfterCreate({ ...input, resourceType: 'AWS::SQS::Queue' });
    expect(h.reads).toBe(0);
  });

  it('a settled stack accepts the create silently, with one read', async () => {
    const { input, h } = harness([read('CREATE_COMPLETE')]);
    await confirmManagedStackAfterCreate(input);
    expect(h.reads).toBe(1);
    expect(h.warnings).toEqual([]);
  });

  it('a failed stack fails the create as a non-retryable FAILED create carrying the identifier', async () => {
    const { input, h } = harness([
      {
        status: 'CREATE_FAILED',
        reason: STACK_REASON,
        failedResources: ['AWSEBSecurityGroup'],
        failedResourceReasons: [SG_REASON],
      },
    ]);
    const error = await confirmManagedStackAfterCreate(input).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(CloudControlOperationFailedError);
    const failed = error as CloudControlOperationFailedError;
    expect(failed.physicalId).toBe(ENV);
    expect(failed.ccOperation).toBe('CREATE');
    expect(failed.ccErrorCode).toBe('InvalidRequest');
    expect(isMarkedNonRetryable(failed)).toBe(true);
    expect(isRetryableTransientError(failed, failed.message)).toBe(false);
    expect(failed.message).toContain(STACK);
    expect(failed.message).toContain('CREATE_FAILED');
    expect(failed.message).toContain('(failed: AWSEBSecurityGroup)');
    // AWS's reasons go to debug only (go-to-k/cdkd#2319), masked and without
    // the encoded authorization blob.
    expect(failed.message).not.toContain('not authorized');
    expect(failed.message).not.toContain('123456789012');
    const reasonLine = h.debug.find((line) => line.includes('failure reasons'));
    expect(reasonLine).toContain('ec2:CreateTags');
    expect(reasonLine).not.toContain('123456789012');
    expect(reasonLine).not.toContain('Encoded authorization');
  });

  it('waits out a stack in progress, then judges what it settled to', async () => {
    const { input, h } = harness([read('CREATE_IN_PROGRESS'), read('CREATE_IN_PROGRESS'), read('CREATE_FAILED')]);
    await expect(confirmManagedStackAfterCreate(input)).rejects.toBeInstanceOf(
      CloudControlOperationFailedError
    );
    expect(h.reads).toBe(3);
    expect(h.sleeps.reduce((a, b) => a + b, 0)).toBe(2 * MANAGED_STACK_POLL_MS);
  });

  it('at the bound, a stack still in progress is accepted with a warning', async () => {
    const { input, h } = harness([read('CREATE_IN_PROGRESS')]);
    await confirmManagedStackAfterCreate(input);
    expect(h.sleeps.reduce((a, b) => a + b, 0)).toBe(600_000);
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toContain('still CREATE_IN_PROGRESS');
  });

  it('an explicit --resource-timeout below two polls: the last sleep is cut to the bound', async () => {
    setResolvedResourceTimeouts({ globalMs: 15_000 });
    const { input, h } = harness([read('CREATE_IN_PROGRESS')]);
    await confirmManagedStackAfterCreate(input);
    expect(h.sleeps.reduce((a, b) => a + b, 0)).toBe(7_500);
  });

  it('never waits past the per-resource deadline around the create', async () => {
    mockDeadlineRemaining.mockReturnValue(25_000);
    try {
      const { input, h } = harness([read('CREATE_IN_PROGRESS')]);
      await confirmManagedStackAfterCreate(input);
      expect(h.sleeps.reduce((a, b) => a + b, 0)).toBe(25_000);
      expect(h.warnings[0]).toContain('still CREATE_IN_PROGRESS');
    } finally {
      mockDeadlineRemaining.mockReturnValue(Number.POSITIVE_INFINITY);
    }
  });

  it('an explicit --resource-timeout caps the bound at half of it', async () => {
    setResolvedResourceTimeouts({ globalMs: 120_000 });
    const { input, h } = harness([read('CREATE_IN_PROGRESS')]);
    await confirmManagedStackAfterCreate(input);
    expect(h.sleeps.reduce((a, b) => a + b, 0)).toBe(60_000);
  });

  it('a Ctrl-C during the wait accepts the create with a warning, never fails it', async () => {
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    const { input, h } = harness([read('CREATE_IN_PROGRESS')]);
    let first = true;
    await confirmManagedStackAfterCreate({
      ...input,
      sleep: (ms) => {
        h.sleeps.push(ms);
        if (first) {
          first = false;
          process.emit('SIGINT');
        }
        return Promise.resolve();
      },
    });
    expect(h.reads).toBe(1);
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toContain('interrupted');
  });

  it.each([
    [
      'access denied on the environment read',
      () =>
        Promise.reject(
          Object.assign(new Error('User: arn:aws:sts::123456789012:assumed-role/deployer/session is not authorized to perform: elasticbeanstalk:DescribeEnvironments'), {
            name: 'AccessDeniedException',
          })
        ),
    ],
    [
      'access denied (UnauthorizedOperation) on the environment read',
      () =>
        Promise.reject(
          Object.assign(new Error('User: arn:aws:sts::123456789012:assumed-role/deployer/session is not authorized to perform: elasticbeanstalk:DescribeEnvironments'), {
            name: 'UnauthorizedOperation',
          })
        ),
    ],
    [
      'a throttled environment read',
      () => Promise.reject(Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })),
    ],
    ['the environment no longer listed', () => Promise.resolve(undefined)],
  ])('%s: accepted with a warning naming the permissions', async (_label, locate) => {
    const { input, h } = harness([read('CREATE_FAILED')], locate as ManagedStackLocator['stackName']);
    await confirmManagedStackAfterCreate(input);
    expect(h.reads).toBe(0);
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toContain('cloudformation:DescribeStacks');
    expect(h.warnings[0]).toContain('Recorded as created');
    // The caller's principal and account never reach the warning.
    expect(h.warnings[0]).not.toContain('123456789012');
    // The error name once: no "access denied: AccessDeniedException: ..." doubling.
    if (_label === 'access denied on the environment read') {
      expect(h.warnings[0]).toContain('AccessDeniedException:');
      expect(h.warnings[0]).not.toContain('access denied: AccessDenied');
    }
    if (!_label.startsWith('access denied')) expect(h.warnings[0]).not.toContain('access denied');
    if (_label.includes('UnauthorizedOperation')) {
      expect(h.warnings[0]).toContain('access denied: UnauthorizedOperation:');
    }
  });

  it.each([
    [
      'access denied on the stack read',
      Object.assign(new Error('User: arn:aws:sts::123456789012:assumed-role/deployer/session is not authorized to perform: cloudformation:DescribeStacks'), { name: 'AccessDenied' }),
    ],
    ['a stack that is not found', undefined],
    ['a status cdkd does not classify', read('SOMETHING_NEW')],
  ])('%s: accepted with a warning', async (_label, outcome) => {
    const { input, h } = harness([outcome as ManagedStackRead | undefined | Error]);
    await confirmManagedStackAfterCreate(input);
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toContain(STACK);
    expect(h.warnings[0]).not.toContain('123456789012');
  });

  it('no read starts once the per-resource deadline has passed', async () => {
    mockDeadlineExpired.mockReturnValue(true);
    try {
      const { input, h } = harness([read('CREATE_FAILED')]);
      await confirmManagedStackAfterCreate(input);
      expect(h.reads).toBe(0);
      expect(h.warnings[0]).toContain('deadline passed');
    } finally {
      mockDeadlineExpired.mockReturnValue(false);
    }
  });

  it('a status cdkd does not classify is accepted at once, never waited on', async () => {
    const { input, h } = harness([read('SOMETHING_NEW')]);
    await confirmManagedStackAfterCreate(input);
    expect(h.reads).toBe(1);
    expect(h.sleeps).toEqual([]);
    expect(h.warnings[0]).toContain('does not classify');
  });

  it('an explicit --resource-timeout above twice the bound keeps the 10-minute bound', async () => {
    setResolvedResourceTimeouts({ globalMs: 3_600_000 });
    const { input, h } = harness([read('CREATE_IN_PROGRESS')]);
    await confirmManagedStackAfterCreate(input);
    expect(h.sleeps.reduce((a, b) => a + b, 0)).toBe(600_000);
  });

  it('a failed resource reason longer than the cap is cut in the debug line', async () => {
    const long = `Resource handler returned message: "${'x'.repeat(900)}"`;
    const { input, h } = harness([
      { status: 'CREATE_FAILED', failedResources: ['R'], failedResourceReasons: [long] },
    ]);
    await expect(confirmManagedStackAfterCreate(input)).rejects.toBeInstanceOf(
      CloudControlOperationFailedError
    );
    const line = h.debug.find((l) => l.includes('failure reasons'))!;
    expect(line).toContain('...');
    expect(line.length).toBeLessThan(600);
  });

  // Property twin of specs/tla/managed-stack-settle (CdkdManagedStackSettle.tla),
  // generated over every stack status x waits x readability:
  //   NoFailedStackRecorded   -> a create accepted with no warning never read a failed stack
  //   DeleteOnlyOnReadFailure -> the FAILED create (whose catch deletes) only on a failed READ
  //   HealthyNeverFailed      -> a settled stack, or one never read, is never failed
  it('for every status, wait length and readability: the model invariants hold', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...ALL_STATUSES),
        fc.integer({ min: 0, max: 5 }),
        fc.boolean(),
        async (status, waits, readable) => {
          const denied = Object.assign(new Error('not authorized to perform: cloudformation:DescribeStacks'), {
            name: 'AccessDenied',
          });
          const { input, h } = harness([
            ...Array.from({ length: waits }, () => read('CREATE_IN_PROGRESS')),
            readable ? read(status) : denied,
          ]);
          const outcome = await confirmManagedStackAfterCreate(input).then(
            () => 'accepted',
            (e: unknown) => (e instanceof CloudControlOperationFailedError ? 'failed' : 'other')
          );
          const verdict = classifyManagedStackStatus(status);
          expect(outcome).not.toBe('other');
          if (outcome === 'failed') expect(readable && verdict === 'failed').toBe(true);
          if (outcome === 'accepted' && h.warnings.length === 0) {
            expect(readable && verdict === 'settled').toBe(true);
          }
          if (readable && verdict === 'failed') expect(outcome).toBe('failed');
          if (readable && verdict === 'settled') {
            expect(outcome).toBe('accepted');
            expect(h.warnings).toEqual([]);
            expect(h.reads).toBe(waits + 1);
          }
          if (!readable || verdict === 'in-progress' || verdict === 'unknown') {
            expect(outcome).toBe('accepted');
            expect(h.warnings).toHaveLength(1);
          }
        }
      ),
      { numRuns: 200, seed: Number(process.env['CDKD_PBT_SEED'] ?? 8173) }
    );
  });
});

describe('through create(): an Elastic Beanstalk environment whose stack failed (#8173)', () => {
  let provider: CloudControlProvider;

  function scriptCloudControl(): { deleteCalls: () => number } {
    let deletes = 0;
    mockCloudControlSend.mockImplementation((command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const kind = command.constructor.name;
      if (kind === 'CreateResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'create-token', OperationStatus: 'IN_PROGRESS' } });
      }
      if (kind === 'DeleteResourceCommand') {
        deletes++;
        return Promise.resolve({ ProgressEvent: { RequestToken: 'delete-token', OperationStatus: 'IN_PROGRESS' } });
      }
      if (kind === 'GetResourceRequestStatusCommand') {
        const token = String(command.input['RequestToken']);
        return Promise.resolve({
          ProgressEvent: {
            Operation: token === 'create-token' ? 'CREATE' : 'DELETE',
            OperationStatus: 'SUCCESS',
            Identifier: ENV,
            ...(token === 'create-token' && { ResourceModel: JSON.stringify({ EnvironmentName: ENV }) }),
          },
        });
      }
      if (kind === 'GetResourceCommand') {
        return Promise.resolve({
          ResourceDescription: { Identifier: ENV, Properties: JSON.stringify({ EnvironmentName: ENV }) },
        });
      }
      return Promise.resolve({});
    });
    return { deleteCalls: () => deletes };
  }

  let eventsDenied = false;
  function scriptStack(status: string): void {
    mockEbSend.mockResolvedValue({
      Environments: [{ EnvironmentName: ENV, EnvironmentId: 'e-h66quz8mqk', Status: 'Ready', Health: 'Grey' }],
    });
    mockCfnSend.mockImplementation((command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      if (command.constructor.name === 'DescribeStacksCommand') {
        expect(command.input['StackName']).toBe(STACK);
        return Promise.resolve({ Stacks: [{ StackName: STACK, StackStatus: status, StackStatusReason: STACK_REASON }] });
      }
      if (command.constructor.name === 'DescribeStackEventsCommand') {
        if (eventsDenied) {
          return Promise.reject(
            Object.assign(new Error('not authorized to perform: cloudformation:DescribeStackEvents'), { name: 'AccessDenied' })
          );
        }
        return Promise.resolve({
          StackEvents: [
            { StackName: STACK, LogicalResourceId: STACK, ResourceStatus: 'CREATE_FAILED', ResourceStatusReason: STACK_REASON },
            { StackName: STACK, LogicalResourceId: 'AWSEBEIP', ResourceStatus: 'CREATE_IN_PROGRESS', ResourceStatusReason: 'Resource creation Initiated' },
            { StackName: STACK, LogicalResourceId: 'AWSEBInstanceLaunchWaitCondition', ResourceStatus: 'CREATE_FAILED', ResourceStatusReason: 'Resource creation cancelled' },
            { StackName: STACK, LogicalResourceId: 'AWSEBSecurityGroup', ResourceStatus: 'CREATE_FAILED', ResourceStatusReason: SG_REASON },
            { StackName: STACK, LogicalResourceId: 'AWSEBSecurityGroupIngress', ResourceStatus: 'CREATE_FAILED', ResourceStatusReason: SG_REASON },
            { StackName: STACK, LogicalResourceId: 'AWSEBSecurityGroup', ResourceStatus: 'UPDATE_FAILED', ResourceStatusReason: 'another reason' },
          ],
        });
      }
      return Promise.reject(new Error(`unexpected ${command.constructor.name}`));
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    clientConfigs.length = 0;
    disarmInterruptWatchForTests();
    resetInterruptWatchLatch();
    provider = new CloudControlProvider();
    vi.spyOn(provider, 'sleep').mockResolvedValue(undefined);
  });

  it('fails the create, naming the stack and its cause, and terminates the environment', async () => {
    const cc = scriptCloudControl();
    scriptStack('CREATE_FAILED');
    const error = await provider.create('Env', EB, { EnvironmentName: ENV, ApplicationName: 'app' }).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain(`${STACK} that ${EB} ${ENV} depends on is CREATE_FAILED`);
    // Each failed resource once, a cancelled sibling not at all.
    expect(error!.message).toContain('is CREATE_FAILED (failed: AWSEBSecurityGroup, AWSEBSecurityGroupIngress).');
    expect(error!.message).toContain('--verbose');
    expect(error!.message).not.toContain('AWSEBInstanceLaunchWaitCondition');
    expect(error!.message).not.toContain('ec2:CreateTags');
    expect(isMarkedNonRetryable(error!)).toBe(true);
    expect(isRetryableTransientError(error!, error!.message)).toBe(false);
    // The remnant cleanup deleted it, as CloudFormation's rollback terminates it.
    expect(cc.deleteCalls()).toBe(1);
    const ebCall = mockEbSend.mock.calls[0]![0] as { input: Record<string, unknown> };
    expect(ebCall.input['EnvironmentNames']).toEqual([ENV]);
    expect(ebCall.input['IncludeDeleted']).toBe(false);
    // Both reads in the create's region.
    expect(clientConfigs.map((c) => [c.client, c.config['region']])).toEqual([
      ['eb', 'us-east-1'],
      ['cfn', 'us-east-1'],
    ]);
  });

  it('DescribeStackEvents denied: still a failed create (the events are diagnostics only)', async () => {
    const cc = scriptCloudControl();
    scriptStack('CREATE_FAILED');
    eventsDenied = true;
    try {
      const error = await provider.create('Env', EB, { EnvironmentName: ENV, ApplicationName: 'app' }).then(
        () => undefined,
        (e: unknown) => e as Error
      );
      expect(error).toBeInstanceOf(CloudControlOperationFailedError);
      expect((error as CloudControlOperationFailedError).physicalId).toBe(ENV);
      expect(cc.deleteCalls()).toBe(1);
    } finally {
      eventsDenied = false;
    }
  });

  it('DescribeEnvironments listing only another environment: kept, warned', async () => {
    const cc = scriptCloudControl();
    scriptStack('CREATE_FAILED');
    mockEbSend.mockResolvedValue({ Environments: [{ EnvironmentName: 'someone-else', EnvironmentId: 'e-zzz' }] });
    await provider.create('Env', EB, { EnvironmentName: ENV, ApplicationName: 'app' });
    expect(cc.deleteCalls()).toBe(0);
    expect(mockCfnSend).not.toHaveBeenCalled();
    expect(String(mockLoggerWarn.mock.calls[0]?.[0])).toContain('no longer lists');
  });

  it('a stack DescribeStacks says does not exist (ValidationError): kept, warned', async () => {
    const cc = scriptCloudControl();
    scriptStack('CREATE_FAILED');
    mockCfnSend.mockImplementation(() =>
      Promise.reject(Object.assign(new Error(`Stack with id ${STACK} does not exist`), { name: 'ValidationError' }))
    );
    await provider.create('Env', EB, { EnvironmentName: ENV, ApplicationName: 'app' });
    expect(cc.deleteCalls()).toBe(0);
    expect(String(mockLoggerWarn.mock.calls[0]?.[0])).toContain('does not exist');
    expect(String(mockLoggerWarn.mock.calls[0]?.[0])).not.toContain('access denied');
  });

  it('a settled stack: created, and nothing deleted', async () => {
    const cc = scriptCloudControl();
    scriptStack('CREATE_COMPLETE');
    const result = await provider.create('Env', EB, { EnvironmentName: ENV, ApplicationName: 'app' });
    expect(result.physicalId).toBe(ENV);
    expect(cc.deleteCalls()).toBe(0);
    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });

  // Driven directly: the engine never offers EB this path (its identifier is the
  // sent EnvironmentName, not AWS-minted, so ccIdentifierIsUnique refuses it).
  // The guard is for a later locator type whose identifier is minted.
  it('resumeCreatedResource (#3252) confirms the stack too: a failed one is not taken', async () => {
    scriptCloudControl();
    scriptStack('CREATE_FAILED');
    const error = await provider
      .resumeCreatedResource('Env', EB, ENV, { EnvironmentName: ENV, ApplicationName: 'app' })
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );
    expect(error).toBeInstanceOf(CloudControlOperationFailedError);
    expect((error as { resumedResourceGone?: unknown }).resumedResourceGone).toBeUndefined();
    expect(clientConfigs.map((c) => [c.client, c.config['region']])).toEqual([
      ['eb', 'us-east-1'],
      ['cfn', 'us-east-1'],
    ]);
  });

  it('resume: a warning goes through the create\'s secret masker', async () => {
    scriptCloudControl();
    mockEbSend.mockResolvedValue({ Environments: [] });
    await provider.resumeCreatedResource('Env', EB, ENV, { EnvironmentName: ENV }, {
      maskSecrets: (text: string) => text.split(ENV).join('<masked>'),
    });
    const warning = String(mockLoggerWarn.mock.calls[0]?.[0]);
    expect(warning).toContain('no longer lists');
    expect(warning).not.toContain(ENV);
  });

  it('another type pays no Elastic Beanstalk or CloudFormation read', async () => {
    scriptCloudControl();
    await provider.create('Q', 'AWS::SQS::Queue', { QueueName: 'q' });
    expect(mockEbSend).not.toHaveBeenCalled();
    expect(mockCfnSend).not.toHaveBeenCalled();
  });
});
