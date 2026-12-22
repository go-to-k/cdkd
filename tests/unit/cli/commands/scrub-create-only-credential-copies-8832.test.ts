/**
 * go-to-k/cdkd#8832 in `cdkd scrub`: a state an older cdkd wrote with an
 * access key's secret in the clear, copied into a reader (`Fn::Join`), an
 * orphan, a superseded copy and a base64 `UserData`, is reported (not clean)
 * and saved with no copy left. `--dry-run` reports the same and writes
 * nothing. Driven through the REAL `S3StateBackend` over an in-memory S3, so
 * the load notes the needle as it does in a real run.
 */
import { PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { StackState, ResourceState } from '../../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../../src/types/resource.js';
import { S3StateBackend } from '../../../../src/state/s3-state-backend.js';
import { resetCreateOnlyCredentialNeedles } from '../../../../src/deployment/secret-redaction/create-only-credential-copies.js';
import { JournalS3, type Proc } from '../../state/_journal-s3.js';

vi.mock('../../../../src/utils/logger.js', () => {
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

vi.mock('../../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    ssm: { send: vi.fn() },
  }),
}));

vi.mock('../../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));

import { scrubStack } from '../../../../src/cli/commands/scrub.js';

const STACK = 'Scrub8832';
const REGION = 'us-east-1';
// An obvious fake of an access key secret's length (40).
const OLD = 'fake/unit-test/secret/value/0123456789AB';
const GA = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };
const JOIN = { 'Fn::Join': ['', ['{"id":"', { Ref: 'Key' }, '","secret":"', GA, '"}']] };
const template = {
  Resources: {
    Key: { Type: 'AWS::IAM::AccessKey', Properties: { UserName: 'u' } },
    Obj: { Type: 'AWS::SecretsManager::Secret', Properties: { Name: 'o', SecretString: JOIN } },
    Inst: {
      Type: 'AWS::EC2::Instance',
      Properties: { UserData: { 'Fn::Base64': { 'Fn::Join': ['', ['k=', GA]] } } },
    },
  },
  Outputs: { J: { Value: { 'Fn::Join': ['', ['x=', GA]] } } },
} as unknown as CloudFormationTemplate;

function spellings(value: string): string[] {
  const out = [value];
  for (let pad = 0; pad < 3; pad++) {
    const b64 = Buffer.from(`${'a'.repeat(pad)}${value}`).toString('base64');
    out.push(b64.slice(Math.ceil((8 * pad) / 6), Math.floor((8 * (pad + value.length)) / 6)));
  }
  return out;
}

const objRecord = (): ResourceState => ({
  physicalId: 'arn:fake:o',
  resourceType: 'AWS::SecretsManager::Secret',
  properties: { Name: 'o', SecretString: `{"id":"AKIAFAKEOLD","secret":"${OLD}"}` },
});

function legacyState(): StackState {
  return {
    version: 18 as never,
    region: REGION,
    stackName: STACK,
    resources: {
      Key: {
        physicalId: 'AKIAFAKEOLD',
        resourceType: 'AWS::IAM::AccessKey',
        properties: { UserName: 'u' },
        attributes: { SecretAccessKey: OLD, Id: 'AKIAFAKEOLD' },
      },
      Obj: objRecord(),
      Inst: {
        physicalId: 'i-fake',
        resourceType: 'AWS::EC2::Instance',
        properties: { UserData: Buffer.from(`k=${OLD}`).toString('base64') },
      },
    },
    outputs: { J: `x=${OLD}` },
    orphans: [
      {
        logicalId: 'Gone',
        orphanedAt: 1,
        state: {
          physicalId: 'arn:fake:g',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Type: 'String', Value: `v=${OLD}` },
        },
      },
    ],
    supersededResources: [{ logicalId: 'Obj', supersededAt: 1, state: objRecord() }],
    lastModified: 0,
  } as unknown as StackState;
}

describe('cdkd scrub masks every legacy copy of a create-only credential (go-to-k/cdkd#8832)', () => {
  let s3: JournalS3;
  let puts: Array<{ key: string; body: string }>;
  let backend: S3StateBackend;
  const lock = {
    acquireLockWithRetry: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  beforeEach(() => {
    resetCreateOnlyCredentialNeedles();
    s3 = new JournalS3(() => undefined);
    const proc: Proc = { id: 'p', dead: false, deletesFailed: 0 };
    const client = s3.clientFor(proc);
    puts = [];
    const send = client.send.bind(client) as (c: unknown) => Promise<unknown>;
    (client as unknown as { send: (c: unknown) => Promise<unknown> }).send = (command) => {
      if (command instanceof PutObjectCommand) {
        puts.push({ key: String(command.input.Key), body: String(command.input.Body) });
      }
      return send(command);
    };
    backend = new S3StateBackend(client as S3Client, {
      bucket: `scrub-${Math.random().toString(36).slice(2)}`,
      prefix: 'cdkd',
    });
    s3.objects.set(backend.getStateKey(STACK, REGION), {
      body: JSON.stringify(legacyState(), null, 2),
      etag: 900,
      lastModified: 1,
    });
  });

  const run = (dryRun: boolean) =>
    scrubStack({ stackName: STACK, template } as never, REGION, backend, lock as never, {
      dryRun,
      logger: logger as never,
    });

  it('reports the copies and saves a state with none left', async () => {
    const result = await run(false);
    expect(result.secretsFound).toBeGreaterThan(0);
    expect(result.recordsChanged).toBeGreaterThan(0);
    const statePuts = puts.filter((p) => p.key === backend.getStateKey(STACK, REGION));
    expect(statePuts).toHaveLength(1);
    const stored = s3.body(backend.getStateKey(STACK, REGION))!;
    for (const s of spellings(OLD)) {
      for (const p of puts) expect({ key: p.key, leaked: p.body.includes(s) }).toEqual({ key: p.key, leaked: false });
      expect(stored.includes(s)).toBe(false);
    }
    const saved = JSON.parse(stored) as StackState;
    expect(saved.resources['Key']!.attributes?.['SecretAccessKey']).toBe('***');
    expect(saved.resources['Key']!.physicalId).toBe('AKIAFAKEOLD');
    expect(saved.resources['Inst']!.physicalId).toBe('i-fake');
    expect(saved.orphans?.[0]?.state.physicalId).toBe('arn:fake:g');
  });

  it('hands the exports-index repair the outputs as the save writes them, so the entry converges onto the mask', async () => {
    // An output fed by another record's legacy copy: its template value reads
    // no secret, so only the backend's needle set masks it.
    const state = legacyState();
    (state.resources['Inst'] as ResourceState).attributes = { Tag: `x=${OLD}` };
    state.outputs = { Tag: `x=${OLD}` };
    s3.objects.set(backend.getStateKey(STACK, REGION), {
      body: JSON.stringify(state, null, 2),
      etag: 901,
      lastModified: 1,
    });
    const tagged = {
      ...template,
      Outputs: { Tag: { Value: { 'Fn::GetAtt': ['Inst', 'Tag'] } } },
    };
    const result = await scrubStack(
      { stackName: STACK, template: tagged } as never,
      REGION,
      backend,
      lock as never,
      { dryRun: false, logger: logger as never }
    );
    const outputs = (result as unknown as { outputs?: Record<string, unknown> }).outputs ?? {};
    expect(outputs['Tag']).toBe('***');
  });

  it('later scrubs converge: the next positions the masked leaves, then the record is clean', async () => {
    // The first scrub masks each copy WHOLE; the next one, seeing the key
    // masked, records the positional form (`noEchoLeaves`) as it does for any
    // leaf an older binary masked by containment (go-to-k/cdkd#7189).
    await run(false);
    resetCreateOnlyCredentialNeedles();
    await run(false);
    resetCreateOnlyCredentialNeedles();
    const writes = puts.length;
    const third = await run(false);
    expect(third.recordsChanged).toBe(0);
    expect(puts.length).toBe(writes);
    for (const s of spellings(OLD)) for (const p of puts) expect(p.body.includes(s)).toBe(false);
  });

  it('--dry-run reports the copies and writes nothing', async () => {
    const before = s3.body(backend.getStateKey(STACK, REGION));
    const result = await run(true);
    expect(result.secretsFound).toBeGreaterThan(0);
    expect(result.recordsChanged).toBeGreaterThan(0);
    expect(puts).toEqual([]);
    expect(s3.body(backend.getStateKey(STACK, REGION))).toBe(before);
  });
});
