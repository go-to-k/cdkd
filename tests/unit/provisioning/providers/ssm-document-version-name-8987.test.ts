/**
 * go-to-k/cdkd#8987: UpdateDocument refuses a VersionName another version of the document has, so
 * the version a rollback needs is already there. The fake answers as measured in us-east-1:
 * $LATEST is compared first (DuplicateDocumentContent on the same content and TargetType, whatever
 * the name), then the name; TargetType belongs to the document, so every version reads the last one.
 */
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  DescribeDocumentCommand,
  GetDocumentCommand,
  UpdateDocumentCommand,
  UpdateDocumentDefaultVersionCommand,
} from '@aws-sdk/client-ssm';

const send = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ ssm: { send, config: { region: () => Promise.resolve('us-east-1') } } }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

import { SSMDocumentProvider } from '../../../../src/provisioning/providers/ssm-document-provider.js';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../../src/deployment/rollback-executor.js';
import {
  forgetRevertRefusals,
  revertsRefusedAsInvalid,
} from '../../../../src/deployment/rollback-executor/invalid-refusals.js';
import { isMarkedNonRetryable } from '../../../../src/deployment/retryable-errors.js';
import { failedRollbackTail } from '../../../../src/cli/commands/rollback/render.js';
import { applyRevertUpdate } from '../../../../src/cli/commands/drift/revert-apply.js';
import type { ApplyRevertUpdateArgs } from '../../../../src/cli/commands/drift/revert-outcome.js';
import type { ResourceState } from '../../../../src/types/state.js';

const TYPE = 'AWS::SSM::Document';
const DOC = 'my-doc';

interface Version {
  text: string;
  name?: string;
  format: string;
  status?: string;
  hashType?: string;
  attachments?: string[];
}

const content = (marker: string) => ({
  schemaVersion: '2.2',
  mainSteps: [{ action: 'aws:runShellScript', name: 's', inputs: { runCommand: [marker] } }],
});
const pretty = (marker: string): string => JSON.stringify(content(marker), null, 2);

class FakeDocument {
  versions: Version[] = [];
  defaultVersion = 1;
  targetType: string | undefined;
  describeByNameFails: Error | undefined;

  private error(name: string, message: string): Error {
    return Object.assign(new Error(message), { name, $fault: 'client', $metadata: {} });
  }

  private describe(index: number) {
    const v = this.versions[index]!;
    return {
      Name: DOC,
      Status: v.status ?? 'Active',
      DocumentVersion: String(index + 1),
      LatestVersion: String(this.versions.length),
      DefaultVersion: String(this.defaultVersion),
      DocumentFormat: v.format,
      HashType: v.hashType ?? 'Sha256',
      Hash: createHash('sha256').update(v.text).digest('hex'),
      ...(v.name !== undefined && { VersionName: v.name }),
      ...(this.targetType !== undefined && { TargetType: this.targetType }),
      ...(v.attachments && { AttachmentsInformation: v.attachments.map((Name) => ({ Name })) }),
    };
  }

  answer(command: unknown): unknown {
    if (command instanceof UpdateDocumentCommand) {
      const { Content, VersionName, TargetType, DocumentFormat } = command.input;
      const latest = this.versions.at(-1)!;
      if (latest.text === Content && (TargetType ?? this.targetType) === this.targetType) {
        throw this.error('DuplicateDocumentContent', 'has the same metadata and content as document version provided in request');
      }
      if (VersionName !== undefined && this.versions.some((v) => v.name === VersionName)) {
        throw this.error('DuplicateDocumentVersionName', `Document version name ${VersionName} has already been used for another version of this document`);
      }
      this.targetType = TargetType ?? this.targetType;
      this.versions.push({
        text: Content!,
        format: DocumentFormat ?? 'JSON',
        ...(VersionName !== undefined && { name: VersionName }),
      });
      return { DocumentDescription: this.describe(this.versions.length - 1) };
    }
    if (command instanceof UpdateDocumentDefaultVersionCommand) {
      this.defaultVersion = Number(command.input.DocumentVersion);
      return {};
    }
    if (command instanceof DescribeDocumentCommand || command instanceof GetDocumentCommand) {
      const { VersionName, DocumentVersion } = command.input;
      if (VersionName !== undefined && this.describeByNameFails) throw this.describeByNameFails;
      const index =
        VersionName !== undefined
          ? this.versions.findIndex((v) => v.name === VersionName)
          : DocumentVersion === '$LATEST'
            ? this.versions.length - 1
            : Number(DocumentVersion ?? this.defaultVersion) - 1;
      if (index < 0) {
        throw this.error('InvalidDocument', `Document with name ${DOC} with version ${VersionName} does not exist.`);
      }
      return command instanceof GetDocumentCommand
        ? { Content: this.versions[index]!.text, DocumentFormat: this.versions[index]!.format }
        : { Document: this.describe(index) };
    }
    throw new Error(`unexpected ${(command as object).constructor.name}`);
  }
}

const REL_ONE = { UpdateMethod: 'NewVersion', VersionName: 'rel-one', Content: content('v1') };
const REL_TWO = { UpdateMethod: 'NewVersion', VersionName: 'rel-two', Content: content('v2') };

let aws: FakeDocument;
let provider: SSMDocumentProvider;
const sent = (): string[] =>
  send.mock.calls.map((c) => (c[0] as object).constructor.name.replace('Command', ''));
const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

const update = (desired: Record<string, unknown>, previous: Record<string, unknown>) =>
  provider.update('Doc', DOC, TYPE, desired, previous);
const failureOf = (p: Promise<unknown>): Promise<Error> =>
  p.then(
    () => Promise.reject(new Error('expected a refusal')),
    (e: unknown) => e as Error
  );

const record = (properties: Record<string, unknown>): ResourceState =>
  ({ physicalId: DOC, resourceType: TYPE, properties, attributes: {}, dependencies: [] }) as ResourceState;
const context = (): RollbackExecutorContext =>
  ({
    region: 'us-east-1',
    logger,
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
  }) as unknown as RollbackExecutorContext;
const operation = (previous: Record<string, unknown>) => ({
  logicalId: 'Doc',
  changeType: 'UPDATE',
  resourceType: TYPE,
  physicalId: DOC,
  previousState: record(previous),
});

/** The document after a deploy of `one` and then `two`. */
function afterBoth(one: Version, two: Version): void {
  aws.versions = [one, two];
  aws.defaultVersion = 2;
}

beforeEach(() => {
  aws = new FakeDocument();
  send.mockImplementation((command: unknown) =>
    Promise.resolve().then(() => aws.answer(command))
  );
  provider = new SSMDocumentProvider();
  provider.statusWait = { pollIntervalMs: 1, timeoutMs: 1_000, sleep: () => Promise.resolve() };
  forgetRevertRefusals('S', 'us-east-1');
  afterBoth(
    { text: pretty('v1'), name: 'rel-one', format: 'JSON' },
    { text: pretty('v2'), name: 'rel-two', format: 'JSON' }
  );
});

describe('every caller that sends the update takes up the version that has the name', () => {
  it('a deploy of the old template, then of the new one again', async () => {
    await update(REL_ONE, REL_TWO);
    expect(aws.defaultVersion).toBe(1);
    await update(REL_TWO, REL_ONE);
    expect(aws.defaultVersion).toBe(2);
    expect(aws.versions).toHaveLength(2);
  });

  it('cdkd rollback and the rollback of a failed deploy', async () => {
    const state = { Doc: record(REL_TWO) };
    const result = await replayRollback(
      [operation(REL_ONE) as CompletedOperation],
      state,
      'S',
      context(),
      {}
    );
    expect(result.failures).toBe(0);
    expect(aws.defaultVersion).toBe(1);
    expect(aws.versions).toHaveLength(2);
    expect(state.Doc.properties).toEqual(REL_ONE);
  });

  it('cdkd rollback --revert-failed', async () => {
    const failed = { ...operation(REL_ONE), attemptedProperties: REL_TWO } as FailedOperation;
    const state = { Doc: record(REL_ONE) };
    const result = await replayFailedOperations([failed], state, 'S', context());
    expect(result.failures).toBe(0);
    expect(aws.defaultVersion).toBe(1);
  });

  it('cdkd drift --revert, whose readback Content is an object where the template had a string', async () => {
    aws.versions[0]!.text = JSON.stringify(content('v1'));
    const observed = { VersionName: 'rel-one', Content: content('v1'), DocumentFormat: 'JSON' };
    const tally = { totalFailed: 0, totalSucceeded: 0, reverted: [] };
    await applyRevertUpdate({
      logger,
      tally,
      report: { stackName: 'S', region: 'us-east-1', state: { resources: {} } },
      narrowedByLogicalId: new Map(),
      reRecordedByLogicalId: new Map(),
      settledByRevert: new Map(),
      outcome: {
        kind: 'drifted',
        logicalId: 'Doc',
        resourceType: TYPE,
        changes: [],
        awsProperties: { VersionName: 'rel-two', Content: content('v2'), DocumentFormat: 'JSON' },
        uncertifiedPaths: [],
      },
      stateResource: {
        ...record({ ...REL_ONE, Content: aws.versions[0]!.text }),
        observedProperties: observed,
      },
      provider,
      secrets: new Map<string, string>(),
      revertBaseline: observed,
      newProperties: { ...observed, UpdateMethod: 'NewVersion' },
    } as unknown as ApplyRevertUpdateArgs);
    expect(tally).toMatchObject({ totalFailed: 0, totalSucceeded: 1 });
    expect(aws.defaultVersion).toBe(1);
    expect(aws.versions).toHaveLength(2);
  });
});

describe('the calls', () => {
  it('asks nothing more on an ordinary update', async () => {
    await update({ ...REL_TWO, VersionName: 'rel-three', Content: content('v3') }, REL_TWO);
    expect(sent()).toEqual(['UpdateDocument', 'UpdateDocumentDefaultVersion']);
  });

  it('reads the version by name and promotes it, with no content read when the hash is equal', async () => {
    await update(REL_ONE, REL_TWO);
    expect(sent()).toEqual(['UpdateDocument', 'DescribeDocument', 'UpdateDocumentDefaultVersion']);
    expect((send.mock.calls[1]![0] as DescribeDocumentCommand).input).toEqual({
      Name: DOC,
      VersionName: 'rel-one',
    });
  });

  it('writes nothing when that version already is the default', async () => {
    aws.defaultVersion = 1;
    await update(REL_ONE, REL_TWO);
    expect(sent()).toEqual(['UpdateDocument', 'DescribeDocument']);
  });

  it('waits for a version still being made before promoting it', async () => {
    aws.versions[0]!.status = 'Updating';
    provider.statusWait.sleep = () => {
      aws.versions[0]!.status = 'Active';
      return Promise.resolve();
    };
    await update(REL_ONE, REL_TWO);
    expect(aws.defaultVersion).toBe(1);
  });
});

it.each([
  ['the default version', 3],
  ['an unpromoted version', 2],
])('takes up the named version when AWS names the content instead: %s has it under another name', async (_label, live) => {
  aws.versions.push({ text: pretty('v1'), name: 'rel-three', format: 'JSON' });
  aws.defaultVersion = live;
  await update(REL_ONE, live === 3 ? { ...REL_ONE, VersionName: 'rel-three' } : REL_TWO);
  expect(aws.defaultVersion).toBe(1);
  expect(aws.versions).toHaveLength(3);
});

describe('a version that is not the one being sent is never promoted', () => {
  it.each<[string, Record<string, unknown>, () => void, RegExp]>([
    ['another Content', { Content: content('v9') }, () => {}, /version 1, .*\(Content\)/],
    ['another string Content', { Content: JSON.stringify(content('v1')) }, () => {}, /\(Content\)/],
    [
      'a hash that is not SHA-256, for a string Content',
      { Content: pretty('v1') },
      () => (aws.versions[0]!.hashType = 'Sha1'),
      /\(Content\)/,
    ],
    ['another DocumentFormat', { Content: pretty('v1') }, () => (aws.versions[0]!.format = 'YAML'), /\(DocumentFormat\)/],
    [
      'another TargetType, which every version reads from the document',
      { TargetType: '/AWS::EC2::Instance' },
      () => (aws.targetType = '/AWS::SSM::ManagedInstance'),
      /\(TargetType\)/,
    ],
    [
      'declared Attachments, whose source AWS does not return',
      { Attachments: [{ Key: 'SourceUrl', Values: ['s3://b/p'], Name: 'a' }] },
      () => (aws.versions[0]!.attachments = ['a']),
      /\(Attachments\)/,
    ],
    ['attachments nothing declares', {}, () => (aws.versions[0]!.attachments = ['a']), /\(Attachments\)/],
    ['a failed version', {}, () => (aws.versions[0]!.status = 'Failed'), /\(Status \(Failed\)\)/],
  ])('%s', async (_label, declared, arrange, named) => {
    arrange();
    const error = await failureOf(update({ ...REL_ONE, ...declared }, REL_TWO));
    expect(error.message).toMatch(/VersionName rel-one is already used by version 1/);
    expect(error.message).toMatch(named);
    expect(error.message).toMatch(/declare another VersionName/);
    expect((error.cause as Error).name).toBe('DuplicateDocumentVersionName');
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(aws.defaultVersion).toBe(2);
    expect(aws.versions).toHaveLength(2);
  });

  it('masks a VersionName a secret feeds', async () => {
    const error = await failureOf(
      provider.update('Doc', DOC, TYPE, { ...REL_ONE, Content: content('v9') }, REL_TWO, {
        maskSecrets: (text: string) => text.replaceAll('rel-one', '***'),
      })
    );
    expect(error.message).toMatch(/VersionName \*\*\* is already used/);
  });
});

describe('what the rollback says of a refusal', () => {
  const revert = async (previous: Record<string, unknown>): Promise<string> => {
    const result = await replayRollback(
      [operation(previous) as CompletedOperation],
      { Doc: record(REL_TWO) },
      'S',
      context(),
      {}
    );
    expect(result.failures).toBe(1);
    return failedRollbackTail('S', 'us-east-1', [], result.failures);
  };

  it('another Content under the name: the two ways out, no re-run', async () => {
    const tail = await revert({ ...REL_ONE, Content: content('v9') });
    expect(tail).not.toMatch(/re-run the rollback|Re-run with:/);
    expect(tail).toMatch(/\nFix forward with: cdkd deploy S\nOr orphan with: cdkd rollback S --orphan Doc$/);
  });

  it("the named version could not be read: AWS's own refusal, and the re-run stays", async () => {
    aws.describeByNameFails = Object.assign(new Error('no'), { name: 'AccessDeniedException' });
    const tail = await revert(REL_ONE);
    expect(tail).toMatch(/\nRe-run with: cdkd rollback S$/);
    expect(revertsRefusedAsInvalid('S', 'us-east-1')).toEqual([]);
    expect(aws.defaultVersion).toBe(2);
  });

  it('keeps the refusal of a VersionName change alone, whose name no version has', async () => {
    const error = await failureOf(update({ ...REL_TWO, VersionName: 'rel-new' }, REL_TWO));
    expect(error.message).toMatch(/^Failed to update SSM document Doc: /);
    expect((error.cause as Error).name).toBe('DuplicateDocumentContent');
  });
});
