/**
 * go-to-k/cdkd#7436: phase 1's IMPORT template leaves out the `Outputs` (an
 * IMPORT refuses them), the `AWS::CDK::Metadata` resource, and adds
 * `DeletionPolicy: Delete`. Phase 2's UPDATE submits the full template, so it
 * runs for a stack with no phase-2 resources too — otherwise CloudFormation
 * ends with no outputs or exports — and skips only when phase 1 already
 * submitted the full template. Harness of
 * `export-phase1-references-wiring-7445.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { setStdinIsTty } from '../../stdin-tty.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const errorSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: infoSpy,
    warn: vi.fn(),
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

/** `StatusReason` DescribeChangeSet answers; `undefined` = the default `{}`. */
const changeSetReason = vi.hoisted(() => ({ value: undefined as string | undefined }));
const cfnInputs = vi.hoisted(() => [] as { name: string; input: Record<string, unknown> }[]);
const cfnSend = vi.hoisted(() =>
  vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
    cfnInputs.push({ name: cmd.constructor.name, input: cmd.input });
    // `assertCfnStackAbsent` reads "does not exist" as free to create.
    if (cmd.constructor.name === 'DescribeStacksCommand') {
      throw new Error('Stack with id Exported does not exist');
    }
    if (cmd.constructor.name === 'DescribeChangeSetCommand' && changeSetReason.value) {
      return { StatusReason: changeSetReason.value };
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
      return { send: vi.fn() };
    },
    get ec2() {
      return { send: vi.fn() };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(() => ({ sts: { send: vi.fn() } })),
}));

// go-to-k/cdkd#7435: assets are published only for a phase 2 creating a
// custom resource; an UPDATE that creates none needs no publish.
const publishAssets = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../../../src/cli/commands/export/phase2-assets.js', () => ({
  publishAssetsForExport: publishAssets,
}));

const mockGetState = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
const mockDeleteState = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    verifyBucketExists: vi.fn(async () => undefined),
    listStacks: vi.fn(async () => [{ stackName: STACK, region: REGION }]),
    getState: mockGetState,
    loadRollbackJournal: vi.fn(async () => null),
    deleteState: mockDeleteState,
    saveState: vi.fn(async () => 'etag-1'),
  })),
}));

vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => null),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

import { createExportCommand } from '../../../src/cli/commands/export.js';
import { phase2UpdateNeeded } from '../../../src/cli/commands/export/template-overlay.js';
import { PHASE2_UPDATE_ONLY_PLAN_LINE } from '../../../src/cli/commands/export/phase2-recovery.js';
import { type ImportPlanEntry } from '../../../src/cli/commands/export/plan-types.js';

const STACK = 'Exported';
const REGION = 'us-east-1';
const QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/q-name';

let tmp: string;
let templatePath: string;

/** A queue and a CDK metadata row, with an output and an export: nothing phase 2 creates. */
function template(queue: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Resources: { Queue: { Type: 'AWS::SQS::Queue', ...queue } },
    ...extra,
  };
}
const OUTPUTS = {
  QueueUrl: { Value: { Ref: 'Queue' }, Export: { Name: 'ExportedQueueUrl' } },
};
const METADATA = { Type: 'AWS::CDK::Metadata', Properties: { Analytics: 'v2:deflate64:x' } };

function stateRecord(): { state: Record<string, unknown>; etag: string } {
  return {
    state: {
      version: 9,
      stackName: STACK,
      region: REGION,
      resources: {
        Queue: {
          physicalId: QUEUE_URL,
          resourceType: 'AWS::SQS::Queue',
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

async function runExport(tpl: Record<string, unknown>): Promise<string | undefined> {
  writeFileSync(templatePath, JSON.stringify(tpl), 'utf-8');
  const cmd = createExportCommand();
  cmd.exitOverride();
  await cmd
    .parseAsync(
      [
        STACK,
        '--template',
        templatePath,
        '--state-bucket',
        'test-bucket',
        '--stack-region',
        REGION,
        '--skip-import-support-preflight',
        '-y',
      ],
      { from: 'user' }
    )
    .catch((e: unknown) => {
      if (!(e instanceof Error) || e.message !== 'process.exit-mock') throw e;
    });
  const logged = errorSpy.mock.calls.map((c) => String(c[0]));
  return logged.length > 0 ? logged.join('\n') : undefined;
}

/** Each CreateChangeSet's type and parsed template body, in order. */
function changeSets(): { type: unknown; body: Record<string, unknown> }[] {
  return cfnInputs
    .filter((c) => c.name === 'CreateChangeSetCommand')
    .map((c) => ({
      type: c.input['ChangeSetType'],
      body: JSON.parse(String(c.input['TemplateBody'])) as Record<string, unknown>,
    }));
}

let originalIsTTY: boolean | undefined;
let exitSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  cfnInputs.length = 0;
  changeSetReason.value = undefined;
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('process.exit-mock');
  }) as never);
  originalIsTTY = process.stdin.isTTY;
  setStdinIsTty(true);
  tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-7436-'));
  templatePath = join(tmp, 'template.json');
  mockGetState.mockResolvedValue(stateRecord());
  mockDeleteState.mockResolvedValue(undefined);
});

afterEach(() => {
  exitSpy.mockRestore();
  setStdinIsTty(originalIsTTY);
  rmSync(tmp, { recursive: true, force: true });
});

describe('cdkd export restores what phase 1 leaves out without phase-2 resources (go-to-k/cdkd#7436)', () => {
  it('submits the full template, Outputs included, in an UPDATE after the IMPORT', async () => {
    const tpl = template({}, { Outputs: OUTPUTS });

    const message = await runExport(tpl);

    expect(message).toBeUndefined();
    const sets = changeSets();
    expect(sets.map((s) => s.type)).toEqual(['IMPORT', 'UPDATE']);
    expect(sets[0]!.body['Outputs']).toBeUndefined();
    expect(sets[1]!.body['Outputs']).toEqual(OUTPUTS);
    // Nothing is created, so nothing is published.
    expect(publishAssets).not.toHaveBeenCalled();
    expect(mockDeleteState).toHaveBeenCalled();
    const info = infoSpy.mock.calls.map((c) => String(c[0]));
    expect(info).toContain(
      "✓ Phase 2: the stack's Outputs and the rest of the synthesized template applied."
    );
    // The plan says so before anything runs.
    expect(info).toContain(PHASE2_UPDATE_ONLY_PLAN_LINE);
  });

  it('takes the injected DeletionPolicy back out, so CloudFormation holds the synthesized template', async () => {
    const tpl = template({ Properties: { VisibilityTimeout: 30 } });

    expect(await runExport(tpl)).toBeUndefined();

    const sets = changeSets();
    expect(sets.map((s) => s.type)).toEqual(['IMPORT', 'UPDATE']);
    const queueIn = (s: { body: Record<string, unknown> }) =>
      (s.body['Resources'] as Record<string, Record<string, unknown>>)['Queue']!;
    expect(queueIn(sets[0]!)['DeletionPolicy']).toBe('Delete');
    expect(queueIn(sets[1]!)).not.toHaveProperty('DeletionPolicy');
  });

  it('creates the CDK metadata row phase 1 leaves out', async () => {
    const tpl = template({ DeletionPolicy: 'Retain', Properties: {} });
    (tpl.Resources as Record<string, unknown>)['CDKMetadata'] = METADATA;

    expect(await runExport(tpl)).toBeUndefined();

    const sets = changeSets();
    expect(sets.map((s) => s.type)).toEqual(['IMPORT', 'UPDATE']);
    expect(sets[0]!.body['Resources']).not.toHaveProperty('CDKMetadata');
    expect(sets[1]!.body['Resources']).toHaveProperty('CDKMetadata', METADATA);
  });

  it('submits no UPDATE when phase 1 already submitted the full template', async () => {
    const tpl = template({ DeletionPolicy: 'Retain', Properties: {} });

    expect(await runExport(tpl)).toBeUndefined();

    expect(changeSets().map((s) => s.type)).toEqual(['IMPORT']);
    expect(infoSpy.mock.calls.map((c) => String(c[0]))).not.toContain(PHASE2_UPDATE_ONLY_PLAN_LINE);
    expect(mockDeleteState).toHaveBeenCalled();
  });

  it.each([
    "The submitted information didn't contain changes. Submit different information to create a change set.",
    'No updates are to be performed.',
  ])('finishes when CloudFormation finds the UPDATE has no changes: %s', async (reason) => {
    waiters.changeSetCreate.mockImplementation(async () => {
      // The IMPORT's change set is created; the UPDATE's has no changes.
      if (changeSets().length > 1) throw new Error('Waiter has timed out');
      return undefined;
    });
    changeSetReason.value = reason;

    const message = await runExport(template({}, { Outputs: OUTPUTS }));

    expect(message).toBeUndefined();
    // Only the IMPORT's change set is executed.
    expect(cfnInputs.filter((c) => c.name === 'ExecuteChangeSetCommand')).toHaveLength(1);
    expect(mockDeleteState).toHaveBeenCalled();
  });

  it('a failed UPDATE says the stack holds every resource, with nothing to delete first', async () => {
    let updates = 0;
    waiters.stackUpdate.mockImplementation(async () => {
      updates++;
      throw new Error('UPDATE_ROLLBACK_COMPLETE: Export ExportedQueueUrl is already exported');
    });

    const message = await runExport(template({}, { Outputs: OUTPUTS }));

    expect(updates).toBe(1);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(message).toContain('phase 2 (UPDATE) failed');
    expect(message).toContain(
      "now holds every resource, but not yet the template's Outputs"
    );
    expect(message).not.toContain('missing 0 resource(s)');
    expect(message).not.toContain('onCreate');
    expect(message).not.toContain('aws iam delete');
    expect(message).toContain('cdkd-phase2-retry');
    expect(mockDeleteState).not.toHaveBeenCalled();
  });
});

describe('phase2UpdateNeeded on a nested-stack parent (go-to-k/cdkd#7436)', () => {
  const entry = {
    logicalId: 'Bucket',
    resourceType: 'AWS::S3::Bucket',
    resourceIdentifier: { BucketName: 'b1' },
  } as unknown as ImportPlanEntry;
  const records = {
    Bucket: { physicalId: 'b1', resourceType: 'AWS::S3::Bucket', properties: {}, attributes: {} },
    Child: {
      physicalId: 'arn:x',
      resourceType: 'AWS::CloudFormation::Stack',
      properties: {},
      attributes: { 'Outputs.Name': 'child-name' },
    },
  };
  const row = { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'https://x/c.json' } };

  it('leaves the adopted rows out of the comparison: Phase 1B adds them back', () => {
    const template = {
      Resources: { Bucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain' }, Child: row },
    };
    const args = { template, phase1Imports: [entry], records, phase2Count: 0 };
    expect(phase2UpdateNeeded({ ...args, adoptedRows: ['Child'] })).toBe(false);
    // Without them, the row reads as something phase 1 leaves out.
    expect(phase2UpdateNeeded(args)).toBe(true);
  });

  it('runs to restore a reference to an adopted row phase 1 replaced by its recorded value', () => {
    const template = {
      Resources: {
        Bucket: {
          Type: 'AWS::S3::Bucket',
          DeletionPolicy: 'Retain',
          Properties: { Tags: [{ Key: 'c', Value: { 'Fn::GetAtt': ['Child', 'Outputs.Name'] } }] },
        },
        Child: row,
      },
    };
    const recorded = {
      ...records,
      Bucket: { ...records.Bucket, properties: { Tags: [{ Key: 'c', Value: 'child-name' }] } },
    };
    expect(
      phase2UpdateNeeded({
        template,
        phase1Imports: [entry],
        records: recorded,
        phase2Count: 0,
        adoptedRows: ['Child'],
      })
    ).toBe(true);
  });

  it('always runs with resources to create', () => {
    const template = { Resources: { Bucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain' } } };
    expect(phase2UpdateNeeded({ template, phase1Imports: [entry], records, phase2Count: 1 })).toBe(true);
  });
});
