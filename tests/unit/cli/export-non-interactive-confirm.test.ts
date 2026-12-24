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
  loadCdkJson: vi.fn(() => null),
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
  resolveApp: vi.fn(() => undefined),
  resolveUseCdkBootstrapAssets: vi.fn(() => false),
}));

const cfnCalls = vi.hoisted(() => [] as string[]);
const cfnSend = vi.hoisted(() =>
  vi.fn(async (cmd: { constructor: { name: string } }) => {
    cfnCalls.push(cmd.constructor.name);
    throw new Error('Stack with id Exported does not exist');
  })
);
vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get cloudFormation() {
      return { send: cfnSend };
    },
    get ec2() {
      return { send: vi.fn() };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(() => ({ sts: { send: vi.fn() } })),
}));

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

const readlineQuestion = vi.hoisted(() => vi.fn<(p: string) => Promise<string>>());
const readlineClose = vi.hoisted(() => vi.fn());
const createInterfaceMock = vi.hoisted(() =>
  vi.fn(() => ({ question: readlineQuestion, close: readlineClose }))
);
vi.mock('node:readline/promises', () => ({ createInterface: createInterfaceMock }));

import { createExportCommand } from '../../../src/cli/commands/export.js';
import { PREVIOUS_RUN_OUTCOME } from '../../../src/deployment/previous-run-outcome.js';
import type { RollbackSegmentReason } from '../../../src/types/rollback-journal.js';

const STACK = 'Exported';
const REGION = 'us-east-1';

let tmp: string;
let templatePath: string;

const TEMPLATE = {
  AWSTemplateFormatVersion: '2010-09-09',
  Resources: { MyBucket: { Type: 'AWS::S3::Bucket', Properties: {} } },
};

function stateRecord(): { state: Record<string, unknown>; etag: string } {
  return {
    state: {
      version: 9,
      stackName: STACK,
      region: REGION,
      resources: {
        MyBucket: {
          physicalId: 'my-bucket-phys',
          resourceType: 'AWS::S3::Bucket',
          properties: {},
          attributes: {},
          dependencies: [],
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
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('process.exit-mock');
  }) as never);
  originalIsTTY = process.stdin.isTTY;
  setStdinIsTty(true);
  tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-confirm-'));
  templatePath = join(tmp, 'template.json');
  writeFileSync(templatePath, JSON.stringify(TEMPLATE), 'utf-8');

  mockVerifyBucketExists.mockResolvedValue(undefined);
  mockListStacks.mockResolvedValue([{ stackName: STACK, region: REGION }]);
  mockGetState.mockResolvedValue(stateRecord());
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

function baseArgs(): string[] {
  return [
    STACK,
    '--template',
    templatePath,
    '--state-bucket',
    'test-bucket',
    '--stack-region',
    REGION,
    '--skip-import-support-preflight',
  ];
}

describe('cdkd export prompts REFUSE a non-interactive stdin (issue #2275)', () => {
  describe('the rollback-journal override ("Export anyway?")', () => {
    function withJournal(): void {
      mockLoadRollbackJournal.mockResolvedValue({
        journalVersion: 1,
        stackName: STACK,
        region: REGION,
        segments: [
          { timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [] },
        ],
      });
    }

    it('REFUSES before the lock is taken', async () => {
      setStdinIsTty(undefined);
      withJournal();

      const message = await runExport(baseArgs());

      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(message).toContain('CdkdError');
      expect(message).toContain('The cdkd export confirmation prompt cannot run');
      expect(message).toContain('-y / --yes');
      expect(createInterfaceMock).not.toHaveBeenCalled();
      expect(mockAcquireLock).not.toHaveBeenCalled();
      expect(mockDeleteState).not.toHaveBeenCalled();
    });

    it('refuses a rollback that never saved its result, even with --yes (#8841)', async () => {
      mockLoadRollbackJournal.mockResolvedValue({
        journalVersion: 1,
        stackName: STACK,
        region: REGION,
        segments: [
          {
            timestamp: 1,
            reason: 'auto-rollback-started',
            initialDeploy: false,
            operations: [
              {
                logicalId: 'Key',
                changeType: 'UPDATE',
                resourceType: 'AWS::IAM::AccessKey',
                physicalId: 'AKIANEWEXAMPLE',
                readersPresent: true,
                readerStarted: true,
                startedReaders: ['Fn'],
                previousState: { physicalId: 'AKIAOLDEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: {} },
              },
            ],
          },
        ],
      });

      const record = stateRecord();
      const key = { physicalId: 'AKIANEWEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: {} };
      record.state['resources'] = { Key: key };
      record.state['supersededResources'] = [
        { logicalId: 'Key', supersededAt: 1, state: key, heldForCredentialReaders: { holders: [] } },
      ];
      mockGetState.mockResolvedValue(record);

      const message = await runExport([...baseArgs(), '--yes']);

      expect(exitSpy).toHaveBeenCalled();
      expect(message).toContain('Not running cdkd export');
      expect(message).toContain('AKIANEWEXAMPLE (Key)');
      expect(mockAcquireLock).not.toHaveBeenCalled();
      expect(mockDeleteState).not.toHaveBeenCalled();
    });

    it('stops under its lock when the state changed since it was read (#9008)', async () => {
      const args = [...baseArgs(), '--yes'];
      mockGetState.mockImplementation((async () => ({
        ...stateRecord(),
        etag: mockAcquireLock.mock.calls.length > 0 ? 'e1' : 'e0',
      })) as never);
      const message = await runExport(args);
      expect(message).toContain('changed while cdkd export was starting');
      expect(mockAcquireLock).toHaveBeenCalled();
      expect(mockReleaseLock).toHaveBeenCalled();
      expect(cfnCalls.filter((name) => /Create|Execute|Update/.test(name))).toEqual([]);
      expect(mockDeleteState).not.toHaveBeenCalled();
    });

    it("refuses a nested stack whose last rollback never saved its result (#9008)", async () => {
      const row = { physicalId: 'arn:child', resourceType: 'AWS::CloudFormation::Stack', properties: {}, attributes: {}, dependencies: [] };
      const parent = stateRecord();
      parent.state['resources'] = { ...(parent.state['resources'] as object), Child: row };
      const child = stateRecord();
      const key = { physicalId: 'AKIANEWEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: {} };
      Object.assign(child.state, {
        stackName: `${STACK}~Child`,
        parentStack: STACK,
        parentLogicalId: 'Child',
        parentRegion: REGION,
        resources: { Key: key },
        supersededResources: [
          { logicalId: 'Key', supersededAt: 1, state: key, heldForCredentialReaders: { holders: [] } },
        ],
      });
      mockGetState.mockImplementation((async (name: string) => (name === STACK ? parent : child)) as never);
      mockLoadRollbackJournal.mockImplementation((async (name: string) =>
        name === STACK
          ? null
          : {
              journalVersion: 1,
              stackName: name,
              region: REGION,
              segments: [
                {
                  timestamp: 1,
                  reason: 'auto-rollback-started',
                  initialDeploy: false,
                  operations: [
                    {
                      logicalId: 'Key', changeType: 'UPDATE', resourceType: 'AWS::IAM::AccessKey', physicalId: 'AKIANEWEXAMPLE',
                      readersPresent: true, readerStarted: true, startedReaders: ['Fn'],
                      previousState: { physicalId: 'AKIAOLDEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: {} },
                    },
                  ],
                },
              ],
            }) as never);
      writeFileSync(
        templatePath,
        JSON.stringify({
          ...TEMPLATE,
          Resources: { ...TEMPLATE.Resources, Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'https://example.com/t.json' } } },
        })
      );

      const message = await runExport([...baseArgs(), '--yes']);

      expect(message).toContain('Not running cdkd export');
      expect(message).toContain('AKIANEWEXAMPLE (Key)');
      expect(cfnSend.mock.calls.filter((c) => /Create|Execute|Update/.test((c[0] as object).constructor.name))).toEqual([]);
      expect(mockDeleteState).not.toHaveBeenCalled();
    });

    it.each([
      ['refuses cleanly while the state records an access key', true],
      ['fails as before on a key-less stack', false],
    ])('a journal it cannot read %s (#8841)', async (_l, keyed) => {
      const record = stateRecord();
      if (keyed) {
        (record.state['resources'] as Record<string, unknown>)['Key'] = {
          physicalId: 'AKIANEWEXAMPLE',
          resourceType: 'AWS::IAM::AccessKey',
          properties: {},
        };
      }
      mockGetState.mockResolvedValue(record);
      mockLoadRollbackJournal.mockRejectedValue(new Error('SlowDown'));

      const message = await runExport([...baseArgs(), '--yes']);

      expect(exitSpy).toHaveBeenCalled();
      expect(message).toContain('SlowDown');
      if (keyed) expect(message).toContain('could not read its rollback journal');
      else expect(message).not.toContain('could not read its rollback journal');
      expect(mockAcquireLock).not.toHaveBeenCalled();
      expect(mockDeleteState).not.toHaveBeenCalled();
    });

    it('still PROMPTS on a TTY, and a decline stops the export', async () => {
      withJournal();
      readlineQuestion.mockResolvedValue('n');

      const message = await runExport(baseArgs());

      expect(message).toBeUndefined();
      expect(exitSpy).not.toHaveBeenCalled();
      expect(readlineQuestion).toHaveBeenCalledTimes(1);
      expect(readlineQuestion).toHaveBeenCalledWith('Export anyway? [y/N] ');
      expect(mockAcquireLock).not.toHaveBeenCalled();
    });

    it.each(Object.keys(PREVIOUS_RUN_OUTCOME) as RollbackSegmentReason[])(
      'names the recorded outcome of a %s segment',
      async (reason) => {
        mockLoadRollbackJournal.mockResolvedValue({
          journalVersion: 1,
          stackName: STACK,
          region: REGION,
          segments: [{ timestamp: 1, reason, initialDeploy: false, operations: [] }],
        });
        readlineQuestion.mockResolvedValue('n');
        await runExport(baseArgs());
        const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain(`a previous deploy ${PREVIOUS_RUN_OUTCOME[reason]},`);
        expect(warned.includes('automatically rolled back')).toBe(reason === 'auto-rollback-clean');
      }
    );
  });

  describe('the single-stack migration confirm', () => {
    it('REFUSES after the lock is taken, and releases it on the way out', async () => {
      setStdinIsTty(undefined);

      const message = await runExport(baseArgs());

      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(message).toContain('CdkdError');
      expect(message).toContain('The cdkd export confirmation prompt cannot run');
      expect(createInterfaceMock).not.toHaveBeenCalled();
      expect(mockAcquireLock).toHaveBeenCalledTimes(1);
      expect(mockReleaseLock).toHaveBeenCalledTimes(1);
      expect(cfnCalls).not.toContain('CreateChangeSetCommand');
      expect(cfnCalls).not.toContain('ExecuteChangeSetCommand');
      expect(mockDeleteState).not.toHaveBeenCalled();
    });

    it('still PROMPTS on a TTY, and a decline stops the export', async () => {
      readlineQuestion.mockResolvedValue('n');

      const message = await runExport(baseArgs());

      expect(message).toBeUndefined();
      expect(exitSpy).not.toHaveBeenCalled();
      expect(readlineQuestion).toHaveBeenCalledTimes(1);
      expect(readlineQuestion.mock.calls[0]?.[0]).toContain(
        `Create CloudFormation stack '${STACK}' by importing 1 resource(s)`
      );
      expect(mockDeleteState).not.toHaveBeenCalled();
    });
  });
});

describe('the drift-baseline report receives the LOADED identity (go-to-k/cdkd#3018)', () => {
  it('advises migrating for a record loaded from a legacy key', async () => {
    mockGetState.mockResolvedValue({ ...stateRecord(), migrationPending: true });

    await runExport([...baseArgs(), '--yes']);

    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('this record has no region');
    expect(warned).not.toMatch(/cdkd state refresh-observed \S/);
  });

  it('prints the refresh command, with its region, for a region-scoped record', async () => {
    const record = stateRecord();
    record.state['stackName'] = 'OtherStack';
    record.state['region'] = 'eu-west-1';
    mockGetState.mockResolvedValue(record);

    await runExport([...baseArgs(), '--yes']);

    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain(`cdkd state refresh-observed ${STACK} --stack-region ${REGION}`);
    expect(warned).not.toContain('OtherStack');
    expect(warned).not.toContain('eu-west-1');
  });

  function nestedTree(root: { stackName: string; region: string }, migrationPending: boolean): string[] {
    const nestedTemplatePath = join(tmp, 'nested-template.json');
    writeFileSync(
      nestedTemplatePath,
      JSON.stringify({
        AWSTemplateFormatVersion: '2010-09-09',
        Resources: {
          MyBucket: { Type: 'AWS::S3::Bucket', Properties: {} },
          Child: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'https://example.com/child.json' },
          },
        },
      }),
      'utf-8'
    );
    const rootRecord = stateRecord();
    rootRecord.state['stackName'] = root.stackName;
    rootRecord.state['region'] = root.region;
    (rootRecord.state['resources'] as Record<string, unknown>)['Child'] = {
      physicalId: `arn:aws:cloudformation:${REGION}:123456789012:stack/${STACK}-Child/x`,
      resourceType: 'AWS::CloudFormation::Stack',
      properties: {},
      attributes: {},
      dependencies: [],
    };
    const childRecord = {
      state: {
        version: 9,
        stackName: `${STACK}~Child`,
        region: REGION,
        parentStack: STACK,
        parentLogicalId: 'Child',
        parentRegion: REGION,
        resources: {},
        outputs: {},
        lastModified: 1,
      },
      etag: 'c0',
    };
    mockGetState.mockImplementation((async (name: string) =>
      name === STACK
        ? { ...rootRecord, ...(migrationPending && { migrationPending: true }) }
        : childRecord) as never);
    return [
      STACK,
      '--template',
      nestedTemplatePath,
      '--state-bucket',
      'test-bucket',
      '--stack-region',
      REGION,
      '--skip-import-support-preflight',
      '--yes',
    ];
  }

  it('NESTED tree: advises migrating for a record loaded from a legacy key', async () => {
    await runExport(nestedTree({ stackName: STACK, region: REGION }, true));

    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('this record has no region');
    expect(warned).not.toMatch(/cdkd state refresh-observed \S/);
  });

  it('NESTED tree: prints the refresh command from the LOADED identity, not the body', async () => {
    await runExport(nestedTree({ stackName: 'OtherStack', region: 'eu-west-1' }, false));

    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain(`cdkd state refresh-observed ${STACK} --stack-region ${REGION}`);
    expect(warned).not.toContain('OtherStack');
    expect(warned).not.toContain('eu-west-1');
  });
});

describe('the no-app refusal quotes its --template hole (go-to-k/cdkd#4295)', () => {
  it("names --template '<path>'", async () => {
    const logged = await runExport(['MyStack', '--yes']);
    expect(logged).toContain("OR a pre-rendered CFn template (--template '<path>').");
  });
});
