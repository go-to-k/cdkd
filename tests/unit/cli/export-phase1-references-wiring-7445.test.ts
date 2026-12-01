/**
 * go-to-k/cdkd#7445, the WIRING half: `cdkd export` refuses, before the lock
 * and `--dry-run` included, an imported resource's property reading a
 * resource the phase-1 IMPORT template leaves out when cdkd state records no
 * writable value for it; the helper's own cases are in
 * `export-phase1-references-7445.test.ts`. Harness of
 * `export-ssm-parameter-preflight-wiring-6410.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { setStdinIsTty } from '../../stdin-tty.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const errorSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: infoSpy,
    warn: warnSpy,
    error: errorSpy,
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  // No cdk.json "tags" (go-to-k/cdkd#6909).
  loadCdkJson: vi.fn(() => null),
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
  resolveApp: vi.fn(() => undefined),
  resolveUseCdkBootstrapAssets: vi.fn(() => false),
}));

// `assertCfnStackAbsent` treats a "does not exist" rejection as "free to
// create", which is the shape a real DescribeStacks returns for an absent
// stack. `ec2` is consulted by `buildImportPlan` only for rows cdkd state
// cannot answer for (issue #1791), which this fixture has none of.
const cfnCalls = vi.hoisted(() => [] as string[]);
const cfnInputs = vi.hoisted(() => [] as { name: string; input: Record<string, unknown> }[]);
const cfnSend = vi.hoisted(() =>
  vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
    cfnCalls.push(cmd.constructor.name);
    cfnInputs.push({ name: cmd.constructor.name, input: cmd.input });
    // `assertCfnStackAbsent` reads "does not exist" as free to create; every
    // other call (the change sets of a real run) succeeds.
    if (cmd.constructor.name === 'DescribeStacksCommand') {
      throw new Error('Stack with id Exported does not exist');
    }
    return {};
  })
);
const waiters = vi.hoisted(() => ({
  changeSetCreate: vi.fn(async () => undefined),
  stackImport: vi.fn(async () => undefined),
  stackUpdate: vi.fn(async () => undefined),
}));
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-cloudformation')>()),
  waitUntilChangeSetCreateComplete: waiters.changeSetCreate,
  waitUntilStackImportComplete: waiters.stackImport,
  waitUntilStackUpdateComplete: waiters.stackUpdate,
}));
vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get cloudFormation() {
      return { send: cfnSend };
    },
    get ssm() {
      return { send: ssmSend };
    },
    get ec2() {
      return { send: vi.fn() };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(() => ({ sts: { send: vi.fn() } })),
}));


/** SSM parameter names that exist; every other GetParameter is ParameterNotFound. */
const ssmExisting = vi.hoisted(() => new Set<string>());
const ssmNames = vi.hoisted(() => [] as string[]);
const ssmSend = vi.hoisted(() =>
  vi.fn(async (cmd: { input: { Name: string } }) => {
    ssmNames.push(cmd.input.Name);
    if (ssmExisting.has(cmd.input.Name)) {
      return { Parameter: { Value: '30', Type: 'String' } };
    }
    throw Object.assign(new Error('ParameterNotFound'), { name: 'ParameterNotFound' });
  })
);
const mockVerifyBucketExists = vi.hoisted(() => vi.fn<() => Promise<void>>());
const mockListStacks = vi.hoisted(() => vi.fn<() => Promise<unknown[]>>());
const mockGetState = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
const mockLoadRollbackJournal = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
const mockDeleteState = vi.hoisted(() => vi.fn<() => Promise<void>>());
const mockSaveState = vi.hoisted(() => vi.fn<() => Promise<string>>());
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    verifyBucketExists: mockVerifyBucketExists,
    listStacks: mockListStacks,
    getState: mockGetState,
    loadRollbackJournal: mockLoadRollbackJournal,
    deleteState: mockDeleteState,
    saveState: mockSaveState,
  })),
}));

const mockAcquireLock = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
const mockGetLockInfo = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
const mockReleaseLock = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: mockAcquireLock,
    getLockInfo: mockGetLockInfo,
    releaseLock: mockReleaseLock,
  })),
}));

// readline: mocked so a REGRESSION (guard removed) fails as an assertion here
// rather than hanging. The hang itself is fenced, against real readline, in
// `non-interactive-confirm-guards.test.ts`.
const readlineQuestion = vi.hoisted(() => vi.fn<(p: string) => Promise<string>>());
const readlineClose = vi.hoisted(() => vi.fn());
const createInterfaceMock = vi.hoisted(() =>
  vi.fn(() => ({ question: readlineQuestion, close: readlineClose }))
);
vi.mock('node:readline/promises', () => ({ createInterface: createInterfaceMock }));

import { createExportCommand } from '../../../src/cli/commands/export.js';

const STACK = 'Exported';
const REGION = 'us-east-1';

let tmp: string;
let templatePath: string;

/** A Lambda reading a custom resource's attribute: the custom resource is phase 2's. */
const TEMPLATE = {
  AWSTemplateFormatVersion: '2010-09-09',
  Resources: {
    Deployment: { Type: 'Custom::CDKBucketDeployment', Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h' } },
    Fn: {
      Type: 'AWS::SQS::Queue',
      Properties: { QueueName: { 'Fn::GetAtt': ['Deployment', 'DestinationBucketArn'] } },
    },
  },
};

function stateRecord(fnProperties: Record<string, unknown>): { state: Record<string, unknown>; etag: string } {
  return {
    state: {
      version: 9,
      stackName: STACK,
      region: REGION,
      resources: {
        Deployment: {
          physicalId: 'dep',
          resourceType: 'Custom::CDKBucketDeployment',
          properties: {},
          attributes: { DestinationBucketArn: 'q-name' },
          dependencies: [],
        },
        Fn: {
          physicalId: 'https://sqs.us-east-1.amazonaws.com/123456789012/q-name',
          resourceType: 'AWS::SQS::Queue',
          properties: fnProperties,
          attributes: {},
          dependencies: ['Deployment'],
        },
      },
      outputs: {},
      lastModified: 1,
    },
    etag: 'e0',
  };
}

async function runExport(args: string[]): Promise<string | undefined> {
  const cmd = createExportCommand();
  cmd.exitOverride();
  await cmd.parseAsync(args, { from: 'user' }).catch((e: unknown) => {
    if (!(e instanceof Error) || e.message !== 'process.exit-mock') throw e;
  });
  const logged = errorSpy.mock.calls.map((c) => String(c[0]));
  return logged.length > 0 ? logged.join('\n') : undefined;
}

let originalIsTTY: boolean | undefined;
let exitSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  cfnCalls.length = 0;
  cfnInputs.length = 0;
  ssmNames.length = 0;
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('process.exit-mock');
  }) as never);
  originalIsTTY = process.stdin.isTTY;
  setStdinIsTty(true);
  tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-7445-'));
  templatePath = join(tmp, 'template.json');
  writeFileSync(templatePath, JSON.stringify(TEMPLATE), 'utf-8');

  mockVerifyBucketExists.mockResolvedValue(undefined);
  mockListStacks.mockResolvedValue([{ stackName: STACK, region: REGION }]);
  mockLoadRollbackJournal.mockResolvedValue(null);
  mockAcquireLock.mockResolvedValue(true);
  mockGetLockInfo.mockResolvedValue(null);
  mockReleaseLock.mockResolvedValue(undefined);
  mockDeleteState.mockResolvedValue(undefined);
  mockSaveState.mockResolvedValue('etag-1');
});

afterEach(() => {
  exitSpy.mockRestore();
  setStdinIsTty(originalIsTTY);
  rmSync(tmp, { recursive: true, force: true });
});

function args(...extra: string[]): string[] {
  return [
    STACK,
    '--template',
    templatePath,
    '--state-bucket',
    'test-bucket',
    '--stack-region',
    REGION,
    '--skip-import-support-preflight',
    ...extra,
  ];
}

describe('cdkd export refuses an unwritable phase-1 property reference before the lock (go-to-k/cdkd#7445)', () => {
  it('refuses a --dry-run naming the resource, the property and the reference', async () => {
    mockGetState.mockResolvedValue(stateRecord({}));

    const message = await runExport(args('--dry-run'));

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(message).toContain('1 property reference(s) block migration');
    expect(message).toContain(
      'Fn (AWS::SQS::Queue): QueueName reads Deployment.DestinationBucketArn, which the phase-1 IMPORT template leaves out'
    );
    expect(infoSpy.mock.calls.map((c) => String(c[0]))).not.toContain(
      '--dry-run: no CloudFormation changeset will be created.'
    );
  });

  it('refuses a real run before the lock and before any changeset', async () => {
    mockGetState.mockResolvedValue(stateRecord({}));

    const message = await runExport(args('-y'));

    expect(message).toContain('property reference(s) block migration');
    expect(mockAcquireLock).not.toHaveBeenCalled();
    expect(cfnCalls).not.toContain('CreateChangeSetCommand');
    expect(mockDeleteState).not.toHaveBeenCalled();
  });

  it('submits the recorded value in the IMPORT template and the intrinsic in phase 2', async () => {
    mockGetState.mockResolvedValue(stateRecord({ QueueName: 'q-name' }));

    const message = await runExport(args('--include-non-importable', '-y'));

    expect(message).toBeUndefined();
    const bodies = cfnInputs
      .filter((c) => c.name === 'CreateChangeSetCommand')
      .map((c) => ({
        type: c.input['ChangeSetType'],
        fn: (JSON.parse(String(c.input['TemplateBody'])) as {
          Resources: Record<string, { Properties: Record<string, unknown> }>;
        }).Resources['Fn']!.Properties,
      }));
    expect(bodies).toEqual([
      { type: 'IMPORT', fn: { QueueName: 'q-name' } },
      { type: 'UPDATE', fn: { QueueName: { 'Fn::GetAtt': ['Deployment', 'DestinationBucketArn'] } } },
    ]);
    // Listed once: by the template build, not again by the pre-flight.
    expect(
      infoSpy.mock.calls.filter((c) =>
        String(c[0]).startsWith('Phase 1 writes the value cdkd state records in place of 1 reference(s)')
      )
    ).toHaveLength(1);
  });

  it('lets the --dry-run through once state records the value', async () => {
    mockGetState.mockResolvedValue(stateRecord({ QueueName: 'q-name' }));

    const message = await runExport(args('--dry-run'));

    expect(message).toBeUndefined();
    const info = infoSpy.mock.calls.map((c) => String(c[0]));
    expect(info).toContain('--dry-run: no CloudFormation changeset will be created.');
    // The dry run lists the position it would write, never the value.
    const listings = info.filter((l) => l.startsWith('Phase 1 writes the value cdkd state records'));
    expect(listings).toHaveLength(1);
    const listed = listings[0];
    expect(listed).toContain('Fn: QueueName (reads Deployment.DestinationBucketArn)');
    expect(listed).not.toContain('q-name');
  });
});
