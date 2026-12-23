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
import {
  isMarkedNonRetryable,
  isMarkedRefusedForGood,
} from '../../../../src/deployment/retryable-errors.js';
import { failedRollbackTail } from '../../../../src/cli/commands/rollback/render.js';
import { compareDriftReadback } from '../../../../src/cli/commands/drift/compare.js';
import type { DriftOutcome } from '../../../../src/cli/commands/drift/outcome.js';
import { revertDriftedOutcome } from '../../../../src/cli/commands/drift/revert-outcome.js';
import type { RevertDriftedOutcomeArgs } from '../../../../src/cli/commands/drift/revert.js';
import { DriftSecretResolvers } from '../../../../src/cli/commands/drift/secret-resolution.js';
import { withCurrentResourceSecrets, withPrintingSecrets } from '../../../../src/deployment/resource-secrets-scope.js';
import { createSecretMasker } from '../../../../src/deployment/secret-redaction.js';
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
  getLevel: () => 'info',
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

/** Reads the live document, detects the drift and reverts it, as `cdkd drift --revert` does. */
async function driftRevert(properties: Record<string, unknown>): Promise<Record<string, unknown>> {
  const region = 'us-east-1';
  const producerRegions = { regions: [region], complete: true };
  const live = aws.defaultVersion;
  aws.defaultVersion = 1;
  const observedProperties = (await provider.readCurrentState(DOC, 'Doc', TYPE)) as Record<string, unknown>;
  aws.defaultVersion = live;
  const resource = { ...record(properties), observedProperties };
  const outcomes: DriftOutcome[] = [];
  await compareDriftReadback({
    region,
    resource,
    aws: await provider.readCurrentState(DOC, 'Doc', TYPE),
    provider,
    logicalId: 'Doc',
    outcomes,
    logger,
    producerRegions,
    secretResolvers: new DriftSecretResolvers(region),
    stackSecretNames: new Map(),
    printing: new Map(),
    secrets: new Map(),
    resolvePrincipalUniqueId: async () => undefined,
    readOnlyPathsLookup: Promise.resolve([]),
  } as unknown as Parameters<typeof compareDriftReadback>[0]);
  expect(outcomes[0]!.kind).toBe('drifted');
  const tally = {
    totalFailed: 0,
    totalSucceeded: 0,
    totalUnsupported: 0,
    totalUnresolvable: 0,
    totalSiblingRefused: 0,
    reverted: [],
  };
  await revertDriftedOutcome({
    logger,
    tally,
    outcome: outcomes[0]!,
    stackTypes: new Set([TYPE]),
    report: {
      stackName: 'S',
      region,
      outcomes,
      producerRegions,
      etag: 'etag',
      migrationPending: false,
      warnings: [],
      state: { version: 18, stackName: 'S', region, resources: { Doc: resource }, outputs: {}, lastModified: 0 },
    },
    scope: { registry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } },
    revertSecretResolvers: new DriftSecretResolvers(region),
    revertProducerRegions: producerRegions,
    narrowedByLogicalId: new Map(),
    reRecordedByLogicalId: new Map(),
    settledByRevert: new Map(),
    writeOnlyResend: [],
    writeOnlyLookupFailed: false,
    createOnlyDrift: [],
    unsetKeys: undefined,
  } as unknown as RevertDriftedOutcomeArgs);
  return tally;
}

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

  it('cdkd drift --revert after the default moved outside cdkd', async () => {
    expect(await driftRevert(REL_ONE)).toMatchObject({ totalFailed: 0, totalSucceeded: 1 });
    expect(aws.defaultVersion).toBe(1);
    expect(aws.versions).toHaveLength(2);
  });

  it('cdkd drift --revert, whose readback Content is an object where the template had a string', async () => {
    aws.versions[0]!.text = JSON.stringify(content('v1'));
    const tally = await driftRevert({ ...REL_ONE, Content: aws.versions[0]!.text });
    expect(tally).toMatchObject({ totalFailed: 0, totalSucceeded: 1 });
    expect(aws.defaultVersion).toBe(1);
    expect(aws.versions).toHaveLength(2);
  });
});

/**
 * UpdateMethod is CloudFormation's, not the document's: it picks replace or new version for a
 * deploy. A revert goes back over a change already made in place, so it stays in place.
 */
describe('UpdateMethod before / after, per path', () => {
  const METHODS = [undefined, 'Replace', 'NewVersion'] as const;
  const under = (bag: Record<string, unknown>, method: string | undefined) => {
    const { UpdateMethod: _dropped, ...rest } = bag;
    return method === undefined ? rest : { ...rest, UpdateMethod: method };
  };
  const PAIRS = METHODS.flatMap((before) => METHODS.map((after) => [before, after] as const));

  it.each(PAIRS)('deploy %s -> %s: in place only under the new NewVersion', async (before, after) => {
    aws.versions.pop();
    aws.defaultVersion = 1;
    const run = update(under(REL_TWO, after), under(REL_ONE, before));
    if (after === 'NewVersion') {
      await run;
      expect(aws.defaultVersion).toBe(2);
    } else {
      expect((await failureOf(run)).message).toMatch(/replaces the document unless UpdateMethod is NewVersion/);
      expect(send).not.toHaveBeenCalled();
    }
  });

  it.each(PAIRS)('rollback of %s -> %s goes back in place', async (before, after) => {
    const state = { Doc: record(under(REL_TWO, after)) };
    const op = operation(under(REL_ONE, before)) as CompletedOperation;
    expect((await replayRollback([op], state, 'S', context(), {})).failures).toBe(0);
    expect(aws.defaultVersion).toBe(1);
    expect(aws.versions).toHaveLength(2);
    expect(state.Doc.properties).toEqual(under(REL_ONE, before));
  });

  it.each(PAIRS)('--revert-failed of %s -> %s goes back in place', async (before, after) => {
    const failed = {
      ...operation(under(REL_ONE, before)),
      attemptedProperties: under(REL_TWO, after),
    } as FailedOperation;
    const state = { Doc: record(under(REL_ONE, before)) };
    expect((await replayFailedOperations([failed], state, 'S', context())).failures).toBe(0);
    expect(aws.defaultVersion).toBe(1);
    expect(aws.versions).toHaveLength(2);
  });

  it.each(METHODS)('drift --revert of a document recorded under %s goes back in place', async (method) => {
    expect(await driftRevert(under(REL_ONE, method))).toMatchObject({ totalFailed: 0, totalSucceeded: 1 });
    expect(aws.defaultVersion).toBe(1);
    expect(aws.versions).toHaveLength(2);
  });

  it('a revert still refuses a change to what AWS fixes at creation', async () => {
    const error = await failureOf(
      provider.update('Doc', DOC, TYPE, { ...REL_ONE, DocumentType: 'Automation' }, { ...REL_TWO, DocumentType: 'Command' }, { replayingState: true })
    );
    expect(error.message).toMatch(/a change to DocumentType replaces the document/);
    expect(send).not.toHaveBeenCalled();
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
    ['a version being deleted', {}, () => (aws.versions[0]!.status = 'Deleting'), /\(Status \(Deleting\)\)/],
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

  it('an unpromoted $LATEST has the same rules: attachments cannot be proven equal', async () => {
    aws.defaultVersion = 1;
    aws.versions[1]!.attachments = ['a'];
    const Attachments = [{ Key: 'SourceUrl', Values: ['s3://b/other'], Name: 'a' }];
    const error = await failureOf(update({ ...REL_TWO, Attachments }, REL_ONE));
    expect(error.message).toMatch(/version 2, .*\(Attachments\).*refused too: change Content as well\.$/);
    expect(aws.defaultVersion).toBe(1);
  });

  it('says another name alone does not help when $LATEST already has the content', async () => {
    aws.versions.push({ text: pretty('v9'), name: 'rel-three', format: 'JSON' });
    const error = await failureOf(update({ ...REL_ONE, Content: content('v9') }, REL_TWO));
    expect((error.cause as Error).name).toBe('DuplicateDocumentContent');
    expect(error.message).toMatch(
      /The latest version already has this Content, so another VersionName alone is refused too: change Content as well, or declare that version's own VersionName\./
    );
  });
});

describe('a VersionName too short to mask inside a longer text', () => {
  const masked = (properties: Record<string, unknown>) =>
    provider.update('Doc', DOC, TYPE, properties, REL_TWO, {
      maskSecrets: createSecretMasker(new Map([['zq', '{{resolve:ssm-secure:/name}}']])),
    });
  const printed = (): string =>
    ['debug', 'info', 'warn', 'error']
      .flatMap((level) => vi.mocked(logger[level as 'debug']).mock.calls.flat())
      .join('\n');

  beforeEach(() => {
    aws.versions[0]!.name = 'zq';
    provider['logger'] = logger as never;
  });

  it('is masked when its version is promoted', async () => {
    await masked({ ...REL_ONE, VersionName: 'zq' });
    expect(aws.defaultVersion).toBe(1);
    expect(printed()).toMatch(/already has its VersionName/);
    expect(printed()).not.toContain('zq');
  });

  it('is masked when its version is refused, in the message and in its cause', async () => {
    const error = await failureOf(masked({ ...REL_ONE, VersionName: 'zq', Content: content('v9') }));
    expect(error.message).toMatch(/: its VersionName is already used/);
    for (let link: unknown = error; link instanceof Error; link = link.cause) {
      expect(link.message).not.toContain('zq');
    }
    expect(printed()).not.toContain('zq');
  });
});

describe('a secret under four characters inside a longer text', () => {
  const secrets = new Map([['zq', '{{resolve:ssm-secure:/part}}']]);
  const scoped = (properties: Record<string, unknown>, bind = withCurrentResourceSecrets): Promise<Error> =>
    failureOf(
      bind(secrets, () =>
        provider.update('Doc', DOC, TYPE, properties, REL_TWO, { maskSecrets: createSecretMasker(secrets) })
      )
    );
  const chain = (error: unknown): string =>
    error instanceof Error ? `${error.message}\n${chain(error.cause)}` : '';

  it('in Content leaves the re-run open: it may read the recorded version', async () => {
    const error = await scoped({ ...REL_ONE, Content: content('echo zq') });
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(isMarkedRefusedForGood(error)).toBe(false);
  });

  it('of another resource hides the name but leaves the refusal final', async () => {
    const error = await scoped({ ...REL_ONE, Content: content('v9') }, withPrintingSecrets);
    expect(error.message).toMatch(/its VersionName is already used/);
    expect(isMarkedRefusedForGood(error)).toBe(true);
  });

  it('in the document name does not stay in the cause of an unpromoted version', async () => {
    aws.versions = [
      { text: pretty('v2'), format: 'JSON' },
      { text: pretty('v1'), format: 'JSON', attachments: ['k'] },
    ];
    aws.defaultVersion = 1;
    const { VersionName: _name, ...unnamed } = REL_ONE;
    const error = await scoped(unnamed);
    expect(error.message).toMatch(/version 2, which is not the default/);
    expect(error.cause).toBeUndefined();
  });

  it('in a VersionName no version has: no advice about permissions', async () => {
    const error = await scoped({ ...REL_TWO, VersionName: 'release-zq' });
    expect(error.message).toMatch(/no version has its VersionName\. Change Content as well\.$/);
    expect(chain(error)).not.toContain('zq');
  });

  it.each([
    ['zq', withCurrentResourceSecrets],
    ['release-zq', withCurrentResourceSecrets],
    ['release-zq', withPrintingSecrets],
  ])('in the VersionName %s is not shown, whether the version reads or not (%o)', async (name, bind) => {
    aws.versions[0]!.name = name;
    const refused = await scoped({ ...REL_ONE, VersionName: name, Content: content('v9') }, bind);
    expect(refused.message).toMatch(/its VersionName is already used by version 1/);
    aws.describeByNameFails = Object.assign(new Error('no'), { name: 'AccessDeniedException' });
    const unread = await scoped({ ...REL_ONE, VersionName: name }, bind);
    expect(unread.message).toMatch(/refused the update \(DuplicateDocumentVersionName\)/);
    const logged = ['debug', 'info', 'warn', 'error']
      .flatMap((level) => vi.mocked(logger[level as 'debug']).mock.calls.flat())
      .join('\n');
    expect(chain(refused) + chain(unread) + logged).not.toContain('zq');
  });
});

describe('a document with Attachments', () => {
  const ATTACHED = { ...REL_ONE, Attachments: [{ Key: 'SourceUrl', Values: ['s3://b/k'] }] };

  it.each(['Replace', 'NewVersion'])('is not reverted by drift to a version without them (%s)', async (method) => {
    const { VersionName: _name, ...unnamed } = ATTACHED;
    aws.versions = [
      { text: pretty('v1'), format: 'JSON', attachments: ['k'] },
      { text: pretty('v2'), format: 'JSON' },
    ];
    expect(await driftRevert({ ...unnamed, UpdateMethod: method })).toMatchObject({ totalFailed: 1, totalSucceeded: 0 });
    expect(sent().filter((name) => /^(Update|Add|Remove)/.test(name))).toEqual([]);
    expect(aws.defaultVersion).toBe(2);
  });

  it('names a way out when an earlier deploy stopped before it promoted the version', async () => {
    const { VersionName: _name, ...unnamed } = ATTACHED;
    const { VersionName: _two, ...two } = REL_TWO;
    aws.versions = [
      { text: pretty('v2'), format: 'JSON' },
      { text: pretty('v1'), format: 'JSON', attachments: ['k'] },
    ];
    aws.defaultVersion = 1;
    const error = await failureOf(update(unnamed, two));
    expect(error.message).toMatch(/version 2, which is not the default, already has this Content.*\(Attachments\)\. Change Content\.$/);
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

  it('a version being deleted may be gone on a re-run', async () => {
    aws.versions[0]!.status = 'Deleting';
    expect(await revert(REL_ONE)).toMatch(/\nRe-run with: cdkd rollback S$/);
  });

  it('Content a dynamic reference feeds may be the recorded one on a re-run', async () => {
    const secret = 'current-value';
    const error = await failureOf(
      provider.update('Doc', DOC, TYPE, { ...REL_ONE, Content: content(`echo ${secret}`) }, REL_TWO, {
        replayingState: true,
        maskSecrets: createSecretMasker(new Map([[secret, '{{resolve:secretsmanager:s}}']])),
      })
    );
    expect(error.message).toMatch(/\(Content\)/);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(isMarkedRefusedForGood(error)).toBe(false);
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
