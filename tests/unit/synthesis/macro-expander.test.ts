import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// ---- Hoisted mocks ----

const waitUntilChangeSetCreateCompleteMock = vi.hoisted(() => vi.fn());

class FakeCommand {
  constructor(
    public readonly _name: string,
    public readonly input: Record<string, unknown>
  ) {}
}

const cfnCommands = vi.hoisted(() => {
  class FakeCfnCommand {
    constructor(
      public readonly _name: string,
      public readonly input: Record<string, unknown>
    ) {}
  }
  return {
    CreateChangeSetCommand: class extends FakeCfnCommand {
      constructor(input: Record<string, unknown>) {
        super('CreateChangeSet', input);
      }
    },
    DescribeChangeSetCommand: class extends FakeCfnCommand {
      constructor(input: Record<string, unknown>) {
        super('DescribeChangeSet', input);
      }
    },
    GetTemplateCommand: class extends FakeCfnCommand {
      constructor(input: Record<string, unknown>) {
        super('GetTemplate', input);
      }
    },
    DeleteChangeSetCommand: class extends FakeCfnCommand {
      constructor(input: Record<string, unknown>) {
        super('DeleteChangeSet', input);
      }
    },
    DeleteStackCommand: class extends FakeCfnCommand {
      constructor(input: Record<string, unknown>) {
        super('DeleteStack', input);
      }
    },
  };
});

vi.mock('@aws-sdk/client-cloudformation', () => ({
  CloudFormationClient: vi.fn(),
  CreateChangeSetCommand: cfnCommands.CreateChangeSetCommand,
  DescribeChangeSetCommand: cfnCommands.DescribeChangeSetCommand,
  GetTemplateCommand: cfnCommands.GetTemplateCommand,
  DeleteChangeSetCommand: cfnCommands.DeleteChangeSetCommand,
  DeleteStackCommand: cfnCommands.DeleteStackCommand,
  waitUntilChangeSetCreateComplete: waitUntilChangeSetCreateCompleteMock,
}));

// S3 mocks for the >51,200-byte TemplateURL fallback path.
const s3SendMock = vi.hoisted(() => vi.fn(async (_cmd: unknown) => ({})));
const s3DestroyMock = vi.hoisted(() => vi.fn());
const s3Commands = vi.hoisted(() => {
  class FakeS3Command {
    constructor(
      public readonly _name: string,
      public readonly input: Record<string, unknown>
    ) {}
  }
  return {
    PutObjectCommand: class extends FakeS3Command {
      constructor(input: Record<string, unknown>) {
        super('PutObject', input);
      }
    },
    DeleteObjectCommand: class extends FakeS3Command {
      constructor(input: Record<string, unknown>) {
        super('DeleteObject', input);
      }
    },
    // `uploadCfnTemplate`'s `cleanup()` also purges the transient key's
    // noncurrent versions (issue #2346 site 7), which reaches for these two.
    // Omitting them from the factory is NOT neutral: the shared helper catches
    // its own construction failure and WARNS, so the suite would keep running
    // while an extra warning appeared on the cleanup path — which is exactly
    // how this file's `s3Cleanup failure` test started matching the purge's
    // warning instead of macro-expander's own.
    ListObjectVersionsCommand: class extends FakeS3Command {
      constructor(input: Record<string, unknown>) {
        super('ListObjectVersions', input);
      }
    },
    DeleteObjectsCommand: class extends FakeS3Command {
      constructor(input: Record<string, unknown>) {
        super('DeleteObjects', input);
      }
    },
    // Issue #2447: the purge closes with a `GetBucketReplication` probe.
    // Omitting it is NOT neutral for the same reason the two above are not --
    // the missing export throws inside the probe's own try, the probe issues
    // no call, and every replication assertion in this file would read as
    // "cdkd does not probe" whether or not it does.
    GetBucketReplicationCommand: class extends FakeS3Command {
      constructor(input: Record<string, unknown>) {
        super('GetBucketReplication', input);
      }
    },
  };
});
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: vi.fn(() => ({ send: s3SendMock, destroy: s3DestroyMock })),
  PutObjectCommand: s3Commands.PutObjectCommand,
  DeleteObjectCommand: s3Commands.DeleteObjectCommand,
  ListObjectVersionsCommand: s3Commands.ListObjectVersionsCommand,
  DeleteObjectsCommand: s3Commands.DeleteObjectsCommand,
  GetBucketReplicationCommand: s3Commands.GetBucketReplicationCommand,
}));

const resolveBucketRegionMock = vi.hoisted(() => vi.fn(async () => 'us-east-1'));
vi.mock('../../../src/utils/aws-region-resolver.js', () => ({
  resolveBucketRegion: resolveBucketRegionMock,
}));

// Logger mock — surface `warn` / `debug` calls so tests can assert
// on cleanup-failure WARN paths (TR-MJ4) and other diagnostic logs.
const loggerWarnMock = vi.hoisted(() => vi.fn());
const loggerDebugMock = vi.hoisted(() => vi.fn());
const loggerInfoMock = vi.hoisted(() => vi.fn());
const loggerErrorMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: loggerDebugMock,
    info: loggerInfoMock,
    warn: loggerWarnMock,
    error: loggerErrorMock,
    child: () => ({
      debug: loggerDebugMock,
      info: loggerInfoMock,
      warn: loggerWarnMock,
      error: loggerErrorMock,
    }),
  }),
}));

import { expandMacros, retryDelays } from '../../../src/synthesis/macro-expander.js';
import { foreignStateBucketKeys } from '../../../src/cli/commands/state-bucket-ownership.js';
import { MacroExpansionError } from '../../../src/utils/error-handler.js';
import { clearReplicationProbeCache } from '../../../src/state/s3-replication-purge-gap.js';

interface SendCall {
  name: string;
  input: Record<string, unknown>;
}

function buildCfnClient(
  responses: Partial<Record<string, unknown | (() => unknown) | Error>>
): { client: { send: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> }; calls: SendCall[] } {
  const calls: SendCall[] = [];
  const send = vi.fn(async (cmd: FakeCommand) => {
    calls.push({ name: cmd._name, input: cmd.input });
    const r = responses[cmd._name];
    if (r instanceof Error) throw r;
    if (typeof r === 'function') return (r as () => unknown)();
    if (r === undefined) {
      // Tolerate cleanup calls without an explicit response.
      if (cmd._name === 'DeleteChangeSet' || cmd._name === 'DeleteStack') return {};
      throw new Error(`Unexpected CFn command: ${cmd._name}`);
    }
    return r;
  });
  return { client: { send, destroy: vi.fn() } as never, calls };
}

const SAM_TEMPLATE = {
  Transform: ['AWS::Serverless-2016-10-31'],
  Resources: {
    Fn: {
      Type: 'AWS::Serverless::Function',
      Properties: {
        Runtime: 'nodejs20.x',
        Handler: 'index.handler',
        InlineCode: 'exports.handler = async () => ({ statusCode: 200 });',
      },
    },
  },
};

const EXPANDED_TEMPLATE = {
  Resources: {
    Fn: { Type: 'AWS::Lambda::Function', Properties: {} },
    FnRole: { Type: 'AWS::IAM::Role', Properties: {} },
  },
};

const OPTS = {
  region: 'us-east-1',
  stateBucket: 'cdkd-state-123456789012',
};

beforeEach(() => {
  // Issue #2447: the purge closes with a replication probe cached per bucket
  // for the process lifetime. Cleared so this file's command streams do not
  // depend on which test ran first.
  clearReplicationProbeCache();
  waitUntilChangeSetCreateCompleteMock.mockReset();
  s3SendMock.mockReset();
  s3SendMock.mockResolvedValue({});
  s3DestroyMock.mockReset();
  resolveBucketRegionMock.mockReset();
  resolveBucketRegionMock.mockResolvedValue('us-east-1');
  loggerWarnMock.mockReset();
  loggerDebugMock.mockReset();
  loggerInfoMock.mockReset();
  loggerErrorMock.mockReset();
});

describe('expandMacros — happy path', () => {
  it('CreateChangeSet → wait → GetTemplate Processed → DeleteChangeSet → DeleteStack', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const { client, calls } = buildCfnClient({
      CreateChangeSet: { Id: 'cs-arn', StackId: 's-arn' },
      GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
    });
    const result = await expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never });
    expect(result.Resources).toEqual(EXPANDED_TEMPLATE.Resources);
    // Major 3: cleanup is DeleteStack only (no DeleteChangeSet —
    // DeleteStack CASCADE-deletes the changeset, so an explicit
    // DeleteChangeSet would race on DELETE_PENDING under load).
    expect(calls.map((c) => c.name)).toEqual(['CreateChangeSet', 'GetTemplate', 'DeleteStack']);
    const createCmd = calls[0]!;
    expect(createCmd.input['StackName']).toMatch(/^cdkd-macro-expand-/);
    expect(createCmd.input['ChangeSetType']).toBe('CREATE');
    expect(createCmd.input['Capabilities']).toEqual([
      'CAPABILITY_AUTO_EXPAND',
      'CAPABILITY_NAMED_IAM',
      'CAPABILITY_IAM',
    ]);
    // No Parameters block on the input template, so no Parameters input
    // forwarded.
    expect(createCmd.input['Parameters']).toBeUndefined();
    expect(createCmd.input['TemplateBody']).toBeTypeOf('string');
  });

  it('accepts a TemplateBody returned as a JSON string', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const { client } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: { TemplateBody: JSON.stringify(EXPANDED_TEMPLATE) },
    });
    const result = await expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never });
    expect(result.Resources).toEqual(EXPANDED_TEMPLATE.Resources);
  });

  it('passes synthetic placeholder values for declared no-Default parameters', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const { client, calls } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
    });
    const tpl = {
      Transform: ['AWS::Serverless-2016-10-31'],
      Parameters: {
        EnvName: { Type: 'String' }, // no Default → placeholder
        StageName: { Type: 'String', Default: 'prod' }, // Default → use it
      },
      Resources: {
        Fn: { Type: 'AWS::Serverless::Function', Properties: {} },
      },
    };
    await expandMacros(tpl, { ...OPTS, cfnClient: client as never });
    const params = calls[0]!.input['Parameters'] as Array<{
      ParameterKey: string;
      ParameterValue: string;
    }>;
    expect(params).toEqual([
      { ParameterKey: 'EnvName', ParameterValue: expect.stringMatching(/^cdkdmx[0-9a-f]{16}p0x$/) },
      { ParameterKey: 'StageName', ParameterValue: 'prod' },
    ]);
  });

  it('turns the transient stack name, stack ID and parameter sentinels back into references', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    let processed: unknown;
    const { client, calls } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: () => ({ TemplateBody: processed }),
    });
    client.send.mockImplementationOnce(async (cmd: FakeCommand) => {
      calls.push({ name: cmd._name, input: cmd.input });
      const name = cmd.input['StackName'] as string;
      const params = cmd.input['Parameters'] as Array<{ ParameterKey: string; ParameterValue: string }>;
      const v = (k: string) => params.find((p) => p.ParameterKey === k)!.ParameterValue;
      const id = `arn:aws:cloudformation:us-east-1:123456789012:stack/${name}/34182080-0065-11f2-a9f7-0ee6188a468b`;
      processed = {
        Parameters: { Ref1: { Type: 'String' } },
        Resources: {
          Q: {
            Type: 'AWS::SQS::Queue',
            Properties: {
              QueueName: `${name}-Alpha`,
              Whole: name,
              Id: `${id}|${name}`,
              Secret: v('Secret'),
              Child: `x${v('Ref1')}y`,
              Count: Number(v('Count')),
              Sub: { 'Fn::Sub': [`{"s":"${name}","p":"${v('Ref1')}","a":"\${H}"}`, { H: 'h' }] },
              Keep: 'cdkd-macro-expand',
              Default: v('Plain'),
            },
          },
        },
      };
      return { Id: 'cs', StackId: id };
    });
    const tpl = {
      Transform: 'AWS::LanguageExtensions',
      Parameters: {
        Ref1: { Type: 'String' },
        Secret: { Type: 'String', NoEcho: true, Default: 'hunter2' },
        Count: { Type: 'Number' },
        Plain: { Type: 'String', Default: 'dev' },
      },
      Resources: { Q: { Type: 'AWS::SQS::Queue', Properties: {} } },
    };
    const result = await expandMacros(tpl, { ...OPTS, cfnClient: client as never });
    const sent = calls[0]!.input['Parameters'] as Array<{ ParameterKey: string; ParameterValue: string }>;
    expect(sent.find((p) => p.ParameterKey === 'Secret')!.ParameterValue).not.toBe('hunter2');
    expect(result.Resources!['Q']!.Properties).toEqual({
      QueueName: { 'Fn::Join': ['', [{ Ref: 'AWS::StackName' }, '-Alpha']] },
      Whole: { Ref: 'AWS::StackName' },
      Id: { 'Fn::Join': ['', [{ Ref: 'AWS::StackId' }, '|', { Ref: 'AWS::StackName' }]] },
      Secret: { Ref: 'Secret' },
      Child: { 'Fn::Join': ['', ['x', { Ref: 'Ref1' }, 'y']] },
      Count: { Ref: 'Count' },
      Sub: { 'Fn::Sub': ['{"s":"${AWS::StackName}","p":"${Ref1}","a":"${H}"}', { H: 'h' }] },
      Keep: 'cdkd-macro-expand',
      Default: 'dev',
    });
    expect(result.Parameters).toEqual({ Ref1: { Type: 'String' } });
  });

  async function expandWith(
    tpl: Record<string, unknown>,
    build: (name: string, v: (k: string) => string, id: string) => unknown,
    opts: Record<string, unknown> = {}
  ) {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    let processed: unknown;
    const { client, calls } = buildCfnClient({ GetTemplate: () => ({ TemplateBody: processed }) });
    client.send.mockImplementationOnce(async (cmd: FakeCommand) => {
      calls.push({ name: cmd._name, input: cmd.input });
      const name = cmd.input['StackName'] as string;
      const params = (cmd.input['Parameters'] ?? []) as Array<{
        ParameterKey: string;
        ParameterValue: string;
      }>;
      const v = (k: string) => params.find((p) => p.ParameterKey === k)!.ParameterValue;
      const id = `arn:aws:cloudformation:us-east-1:123456789012:stack/${name}/34182080-0065-11f2-a9f7-0ee6188a468b`;
      processed = build(name, v, id);
      return { Id: 'cs', StackId: id };
    });
    return {
      run: () => expandMacros(tpl, { ...OPTS, ...opts, cfnClient: client as never }),
      calls,
    };
  }

  const LE = { Transform: 'AWS::LanguageExtensions', Resources: {} };
  const one = (value: unknown) => ({ Resources: { Q: { Type: 'T', Properties: { V: value } } } });

  it.each([
    { name: 'a quote', secret: 'pa"ss' },
    { name: 'a backslash', secret: 'pa\\ss' },
    { name: 'a newline', secret: 'pa\nss' },
  ])('refuses a NoEcho value with $name inside a JSON document', async ({ secret }) => {
    const tpl = { ...LE, Parameters: { Pw: { Type: 'String', NoEcho: true, Default: secret } } };
    for (const shape of [
      (s: string) => `{"password":"${s}"}`,
      (s: string) => ({ 'Fn::Sub': [`[{"p":"${s}","a":"\${A}"}]`, { A: 'x' }] }),
    ]) {
      const { run } = await expandWith(tpl, (_n, v) => one(shape(v('Pw'))));
      await expect(run()).rejects.toThrow(/parameter Pw into the JSON document at Resources\.Q\.Properties\.V/);
    }
  });

  it('restores a NoEcho value inside JSON when it needs no escaping, or outside JSON', async () => {
    const tpl = { ...LE, Parameters: { Pw: { Type: 'String', NoEcho: true, Default: 'pa"ss' } } };
    let built = await expandWith(tpl, (_n, v) => one(`prefix-${v('Pw')}`));
    expect((await built.run()).Resources!['Q']!.Properties).toEqual({
      V: { 'Fn::Join': ['', ['prefix-', { Ref: 'Pw' }]] },
    });
    const safe = { ...LE, Parameters: { Pw: { Type: 'String', NoEcho: true, Default: 'plain' } } };
    built = await expandWith(safe, (_n, v) => one(`{"password":"${v('Pw')}"}`));
    expect((await built.run()).Resources!['Q']!.Properties).toEqual({
      V: { 'Fn::Join': ['', ['{"password":"', { Ref: 'Pw' }, '"}']] },
    });
  });

  it.each([
    { what: "the transient name's random part", pick: (n: string, _id: string) => n.slice(18) },
    { what: "the transient stack ID's GUID", pick: (_n: string, id: string) => id.split('/')[2]! },
  ])('refuses a value derived from $what', async ({ pick }) => {
    const { run } = await expandWith(LE, (n, _v, id) => one(`x-${pick(n, id)}`));
    await expect(run()).rejects.toThrow(/derived from cdkd's transient expansion stack .* into Resources/);
  });

  it('refuses a value derived from a parameter sentinel', async () => {
    const tpl = { ...LE, Parameters: { P: { Type: 'String' } } };
    const { run } = await expandWith(tpl, (_n, v) => one(v('P').slice(0, 22)));
    await expect(run()).rejects.toThrow(/derived from cdkd's transient expansion stack/);
  });

  it.each([
    { name: 'AllowedValues', extra: { AllowedValues: ['hunter22'] } },
    { name: 'an AllowedPattern no stand-in matches', extra: { AllowedPattern: '[a-z0-9]{8}' } },
    { name: 'a MaxLength', extra: { MaxLength: 8 } },
  ])('refuses a NoEcho Default the transform wrote in, constrained by $name', async ({ extra }) => {
    const tpl = {
      ...LE,
      Parameters: { Pw: { Type: 'String', NoEcho: true, Default: 'hunter22', ...extra } },
    };
    const { run, calls } = await expandWith(tpl, (_n, v) => one(`token=${v('Pw')}`));
    const err = (await run().catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(MacroExpansionError);
    expect(err.message).toMatch(/value of NoEcho parameter Pw into the template/);
    expect(err.message).not.toContain('hunter22');
    const sent = calls[0]!.input['Parameters'] as Array<{ ParameterValue: string }>;
    expect(sent[0]!.ParameterValue).toBe('hunter22');
  });

  it('accepts a constrained NoEcho Default the transform did not write in', async () => {
    const tpl = {
      ...LE,
      Parameters: { Pw: { Type: 'String', NoEcho: true, Default: 'hunter22', MaxLength: 8 } },
    };
    const { run } = await expandWith(tpl, () => one({ Ref: 'Pw' }));
    expect((await run()).Resources!['Q']!.Properties).toEqual({ V: { Ref: 'Pw' } });
  });

  it('sends a sentinel for a NoEcho parameter whose AllowedPattern accepts one', async () => {
    const tpl = {
      ...LE,
      Parameters: { Pw: { Type: 'String', NoEcho: true, Default: 'hunter22', AllowedPattern: '[a-z0-9]+' } },
    };
    const { run } = await expandWith(tpl, (_n, v) => one(`token=${v('Pw')}`));
    expect((await run()).Resources!['Q']!.Properties).toEqual({
      V: { 'Fn::Join': ['', ['token=', { Ref: 'Pw' }]] },
    });
  });

  it('sends every unconstrained parameter of a nested template as a sentinel', async () => {
    const tpl = {
      ...LE,
      Parameters: {
        Env: { Type: 'String', Default: 'dev' },
        Size: { Type: 'Number', Default: 3 },
        Picked: { Type: 'String', Default: 'a', AllowedValues: ['a', 'b'] },
      },
    };
    const { run, calls } = await expandWith(
      tpl,
      (_n, v) => one(`${v('Env')}-${v('Size')}-${v('Picked')}`),
      { nested: new Set(['Env', 'Size', 'Picked']) }
    );
    expect((await run()).Resources!['Q']!.Properties).toEqual({
      V: { 'Fn::Join': ['', [{ Ref: 'Env' }, '-', { Ref: 'Size' }, '-a']] },
    });
    const sent = calls[0]!.input['Parameters'] as Array<{ ParameterKey: string; ParameterValue: string }>;
    expect(sent.find((p) => p.ParameterKey === 'Picked')!.ParameterValue).toBe('a');
    const root = await expandWith(tpl, (_n, v) => one(v('Env')));
    expect((await root.run()).Resources!['Q']!.Properties).toEqual({ V: 'dev' });
    const notPassed = await expandWith(tpl, (_n, v) => one(v('Env')), { nested: new Set(['Size']) });
    expect((await notPassed.run()).Resources!['Q']!.Properties).toEqual({ V: 'dev' });
    const unknown = await expandWith(tpl, (_n, v) => one(v('Env')), { nested: 'unknown' });
    expect((await unknown.run()).Resources!['Q']!.Properties).toEqual({ V: { Ref: 'Env' } });
  });

  it('refuses a JSON-unsafe NoEcho value between quotes in a piece that is not a whole document', async () => {
    const tpl = { ...LE, Parameters: { Pw: { Type: 'String', NoEcho: true, Default: 'pa"ss' } } };
    const { run } = await expandWith(tpl, (_n, v) =>
      one({ 'Fn::Join': ['', [`{"password":"${v('Pw')}","arn":"`, { 'Fn::GetAtt': ['X', 'Arn'] }, '"}']] })
    );
    await expect(run()).rejects.toThrow(/parameter Pw into the JSON document/);
  });

  it('refuses a value derived from a Number parameter sentinel', async () => {
    const tpl = { ...LE, Parameters: { N: { Type: 'Number' } } };
    const { run } = await expandWith(tpl, (_n, v) => one(`x${v('N').slice(1, 12)}`));
    await expect(run()).rejects.toThrow(/derived from cdkd's transient expansion stack/);
  });

  it('refuses a constrained NoEcho Default only where the expansion wrote it in, under any transform', async () => {
    const params = { Pw: { Type: 'String', NoEcho: true, Default: 'admin', AllowedValues: ['admin'] } };
    const already = {
      Transform: 'AWS::Serverless-2016-10-31',
      Parameters: params,
      Resources: { Q: { Type: 'T', Properties: { V: '/admin' } } },
    };
    const kept = await expandWith(already, () => one('/admin'));
    expect((await kept.run()).Resources!['Q']!.Properties).toEqual({ V: '/admin' });
    const sam = await expandWith(
      { Transform: ['AWS::Serverless-2016-10-31', 'Custom'], Resources: {}, Parameters: params },
      () => one('/admin')
    );
    await expect(sam.run()).rejects.toThrow(
      /NoEcho parameter Pw .* out of what AWS::Serverless-2016-10-31, Custom resolves/
    );
  });

  it('refuses a processed template that wrote the transient stack name into a key', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    let processed: unknown;
    const { client, calls } = buildCfnClient({
      GetTemplate: () => ({ TemplateBody: processed }),
    });
    client.send.mockImplementationOnce(async (cmd: FakeCommand) => {
      calls.push({ name: cmd._name, input: cmd.input });
      const name = cmd.input['StackName'] as string;
      processed = { Resources: { Q: { Type: 'T', Properties: { Tags: { [name]: 'v' } } } } };
      return { Id: 'cs', StackId: 's' };
    });
    await expect(
      expandMacros(
        { Transform: 'AWS::LanguageExtensions', Resources: {} },
        { ...OPTS, cfnClient: client as never }
      )
    ).rejects.toThrow(/value of AWS::StackName into a key under Resources\.Q\.Properties\.Tags/);
  });

  it('returns the template unchanged when no macro is detected (no-op short-circuit)', async () => {
    const { client, calls } = buildCfnClient({});
    const plain = { Resources: { B: { Type: 'AWS::S3::Bucket', Properties: {} } } };
    const result = await expandMacros(plain, { ...OPTS, cfnClient: client as never });
    expect(result).toBe(plain); // identity preserved
    expect(calls).toEqual([]);
  });

  // TR-MF1: STRING form Transform (not array). The detector already
  // accepts both `Transform: '...'` and `Transform: ['...']` shapes;
  // this test pins the expander's behavior end-to-end on the string
  // form so a future detector refactor cannot silently change it.
  it('expands a template with STRING-form Transform (Transform: "AWS::Serverless-...")', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const { client, calls } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
    });
    const tpl = {
      Transform: 'AWS::Serverless-2016-10-31', // STRING, not array
      Resources: {
        Fn: {
          Type: 'AWS::Serverless::Function',
          Properties: {
            Runtime: 'nodejs20.x',
            Handler: 'index.handler',
            InlineCode: 'exports.handler = async () => ({ statusCode: 200 });',
          },
        },
      },
    };
    const result = await expandMacros(tpl, { ...OPTS, cfnClient: client as never });
    expect(result.Resources).toEqual(EXPANDED_TEMPLATE.Resources);
    // Same flow as the array-form happy path: 3 calls in order.
    expect(calls.map((c) => c.name)).toEqual(['CreateChangeSet', 'GetTemplate', 'DeleteStack']);
  });

  // TR-MJ3: nested Fn::Transform ONLY (no top-level Transform). The
  // detector returns true on this shape too (Fn::Transform anywhere
  // under Resources / Outputs / Mappings / Conditions / Rules), so
  // the expander should still kick in.
  it('expands a template with nested Fn::Transform but no top-level Transform', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const { client, calls } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
    });
    const tpl = {
      // NO top-level Transform.
      Resources: {
        IncludedBucket: {
          'Fn::Transform': {
            Name: 'AWS::Include',
            Parameters: { Location: 's3://bucket/snippets/bucket.json' },
          },
        },
      },
    };
    const result = await expandMacros(tpl, { ...OPTS, cfnClient: client as never });
    expect(result.Resources).toEqual(EXPANDED_TEMPLATE.Resources);
    expect(calls.map((c) => c.name)).toEqual(['CreateChangeSet', 'GetTemplate', 'DeleteStack']);
  });
});

describe('expandMacros — error paths', () => {
  it('CreateChangeSet rejection wraps as MacroExpansionError', async () => {
    const { client, calls } = buildCfnClient({
      CreateChangeSet: new Error('User: arn:aws:iam::123:user/x is not authorized'),
    });
    await expect(
      expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never })
    ).rejects.toThrow(MacroExpansionError);
    // Cleanup still runs — only DeleteStack (Major 3 fix: DeleteStack
    // CASCADE-deletes the changeset, so an explicit DeleteChangeSet
    // before this would race on DELETE_PENDING under load).
    expect(calls.map((c) => c.name)).toEqual(['CreateChangeSet', 'DeleteStack']);
  });

  it('FAILED status surfaces StatusReason from DescribeChangeSet verbatim', async () => {
    waitUntilChangeSetCreateCompleteMock.mockRejectedValue(new Error('waiter failed'));
    const { client } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      DescribeChangeSet: {
        Status: 'FAILED',
        StatusReason: 'Transform AWS::Serverless-2016-10-31 returned: foo error',
      },
    });
    await expect(
      expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never })
    ).rejects.toThrow(/Transform AWS::Serverless-2016-10-31 returned: foo error/);
  });

  it('GetTemplate returning empty TemplateBody surfaces a clear error', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const { client } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: {},
    });
    await expect(
      expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never })
    ).rejects.toThrow(/no Processed-stage template body/);
  });

  it('multi-stage macros (expanded template still contains a macro) reject explicitly', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const stillContainsMacro = {
      Resources: {
        R: { Type: 'AWS::Foo', Properties: { 'Fn::Transform': { Name: 'NestedMacro' } } },
      },
    };
    const { client } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: { TemplateBody: stillContainsMacro },
    });
    await expect(
      expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never })
    ).rejects.toThrow(/Multi-stage macros/);
  });

  it('cleanup runs (DeleteStack only) even when GetTemplate throws', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const { client, calls } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: new Error('boom'),
    });
    await expect(
      expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never })
    ).rejects.toThrow();
    expect(calls.map((c) => c.name)).toContain('DeleteStack');
    // Major 3: no explicit DeleteChangeSet (DeleteStack CASCADEs).
    expect(calls.map((c) => c.name)).not.toContain('DeleteChangeSet');
  });

  it('cleanup-call failures (DeleteStack throwing) do not mask the outer error', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const { client } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
      DeleteStack: new Error('not found'),
    });
    // Should still resolve successfully — cleanup failures are
    // logged-and-swallowed, not propagated.
    const result = await expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never });
    expect(result.Resources).toEqual(EXPANDED_TEMPLATE.Resources);
  });

  // TR-MJ5: waiter fails AND the follow-up DescribeChangeSet also
  // throws. The expander's existing `.catch(() => undefined)` swallows
  // the describe failure, the StatusReason falls back to
  // 'unknown (DescribeChangeSet failed)', and the outer error names it.
  it('waiter failure with DescribeChangeSet also failing surfaces "unknown (DescribeChangeSet failed)"', async () => {
    waitUntilChangeSetCreateCompleteMock.mockRejectedValue(new Error('waiter timeout'));
    const { client } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      DescribeChangeSet: new Error('AccessDenied: cloudformation:DescribeChangeSet'),
    });
    await expect(
      expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never })
    ).rejects.toThrow(/status=UNKNOWN.*unknown \(DescribeChangeSet failed\)/);
  });

  // TR-MJ6: realistic AWS SDK error shape (carries `name` +
  // `$metadata`) propagates through MacroExpansionError's `cause`
  // field. CR-MJ4 — operators rely on the `cause` chain to surface
  // the underlying SDK error class + httpStatusCode.
  it('preserves an AWS SDK-shaped error as MacroExpansionError.cause on CreateChangeSet rejection', async () => {
    // Mimic the wire shape of an aws-sdk-js-v3 ServiceException.
    const awsErr = Object.assign(new Error('ChangeSet [cs] failed validation'), {
      name: 'ValidationException',
      $metadata: { httpStatusCode: 400, requestId: 'abc-123' },
    });
    const { client } = buildCfnClient({
      CreateChangeSet: awsErr,
    });
    try {
      await expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never });
      throw new Error('expected MacroExpansionError but no error was thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(MacroExpansionError);
      // The MacroExpansionError must carry the original AWS error as
      // its `cause` — operators trace through to inspect $metadata.
      const cause = (err as Error).cause;
      expect(cause).toBe(awsErr);
      expect((cause as { name?: string }).name).toBe('ValidationException');
      expect(
        (cause as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
      ).toBe(400);
    }
  });

  // TR-MJ6 (companion): waiter timeout also propagates through
  // MacroExpansionError.cause so operators can distinguish bounded
  // waiter timeout vs CFn-side FAILED status.
  it('preserves the waiter error as MacroExpansionError.cause on waiter timeout', async () => {
    const waiterTimeoutErr = Object.assign(new Error('Waiter has timed out'), {
      name: 'TimeoutError',
    });
    waitUntilChangeSetCreateCompleteMock.mockRejectedValue(waiterTimeoutErr);
    const { client } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      DescribeChangeSet: { Status: 'CREATE_IN_PROGRESS', StatusReason: 'Still expanding' },
    });
    try {
      await expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never });
      throw new Error('expected MacroExpansionError but no error was thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(MacroExpansionError);
      const cause = (err as Error).cause;
      expect(cause).toBe(waiterTimeoutErr);
      expect((cause as { name?: string }).name).toBe('TimeoutError');
    }
  });

  // CR-M2: malformed Processed-stage body (non-object at top level)
  // surfaces a structural-sanity-check error instead of being silently
  // cast to `CloudFormationTemplate` and crashing downstream.
  it('rejects a malformed Processed-stage body (non-object top level)', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const { client } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      // CFn-side regression: TemplateBody is a string but not a JSON object.
      GetTemplate: { TemplateBody: '"a-string-not-an-object"' },
    });
    await expect(
      expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never })
    ).rejects.toThrow(/malformed Processed-stage template body.*expected a JSON object/);
  });

  // CR-M2: malformed `Resources` (string instead of object map) is
  // caught at the structural sanity check rather than producing a
  // crash deep in the analyzer pipeline.
  it('rejects a Processed-stage body whose Resources is not an object map', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const { client } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: { TemplateBody: { Resources: 'not-an-object' } },
    });
    await expect(
      expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never })
    ).rejects.toThrow(/'Resources' must be an object map/);
  });
});

describe('expandMacros — AWS::Include snippets that are local file assets', () => {
  const include = (location: string) => ({
    'Fn::Transform': { Name: 'AWS::Include', Parameters: { Location: location } },
  });
  const template = {
    Resources: {
      A: { Type: 'AWS::ApiGateway::RestApi', Properties: { Body: include('s3://assets/a.yaml') } },
      B: { Type: 'AWS::ApiGateway::RestApi', Properties: { Body: include('s3://assets/b.json') } },
      C: { Type: 'AWS::ApiGateway::RestApi', Properties: { Body: include('s3://mine/c.yaml') } },
    },
  };
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cdkd-expander-'));
    writeFileSync(join(dir, 'a.yaml'), 'openapi: "3.0.1"');
    writeFileSync(join(dir, 'b.json'), '{"openapi":"3.0.1"}');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const includeAsset = (location: string) =>
    location.startsWith('s3://assets/') ? join(dir, location.slice(12)) : undefined;
  const sent = (name: string) =>
    s3SendMock.mock.calls
      .map((c) => c[0] as { _name: string; input: Record<string, unknown> })
      .filter((c) => c._name === name)
      .map((c) => c.input);

  it('sends temporary copies, restores nothing into the caller template, and deletes them', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const { client, calls } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
    });
    const before = structuredClone(template);
    await expandMacros(template, { ...OPTS, cfnClient: client as never, includeAsset });
    expect(template).toEqual(before);

    const puts = sent('PutObject');
    expect(puts.map((p) => p['Body'])).toEqual(['openapi: "3.0.1"', '{"openapi":"3.0.1"}']);
    expect(new Set(puts.map((p) => p['Key'])).size).toBe(2);
    expect(foreignStateBucketKeys(puts.map((p) => String(p['Key'])))).toEqual([]);
    const body = JSON.parse(calls[0]!.input['TemplateBody'] as string) as typeof template;
    expect(body.Resources.A.Properties.Body).toEqual(
      include(`s3://${String(puts[0]!['Bucket'])}/${String(puts[0]!['Key'])}`)
    );
    expect(body.Resources.B.Properties.Body).toEqual(
      include(`s3://${String(puts[1]!['Bucket'])}/${String(puts[1]!['Key'])}`)
    );
    expect(body.Resources.C.Properties.Body).toEqual(include('s3://mine/c.yaml'));
    expect(sent('DeleteObject').map((d) => d['Key'])).toEqual(puts.map((p) => p['Key']));
  });

  it('expands with the original location of a snippet it cannot read, and deletes the other copy', async () => {
    rmSync(join(dir, 'b.json'));
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const { client, calls } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
    });
    await expandMacros(template, { ...OPTS, cfnClient: client as never, includeAsset });
    const body = JSON.parse(calls[0]!.input['TemplateBody'] as string) as typeof template;
    expect(body.Resources.B.Properties.Body).toEqual(include('s3://assets/b.json'));
    expect(sent('PutObject')).toHaveLength(1);
    expect(sent('DeleteObject').map((d) => d['Key'])).toEqual(
      sent('PutObject').map((p) => p['Key'])
    );
  });

  it('expands an already published snippet when the state bucket refuses the copy', async () => {
    s3SendMock.mockRejectedValue(new Error('The specified bucket does not exist'));
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const { client, calls } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
    });
    await expandMacros(template, { ...OPTS, cfnClient: client as never, includeAsset });
    expect(JSON.parse(calls[0]!.input['TemplateBody'] as string)).toEqual(template);
  });

  it('names the refused copy when the expansion then fails, and deletes copies made', async () => {
    s3SendMock.mockResolvedValueOnce({});
    s3SendMock.mockRejectedValueOnce(new Error('The specified bucket does not exist'));
    waitUntilChangeSetCreateCompleteMock.mockRejectedValue(new Error('FAILURE'));
    const { client } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      DescribeChangeSet: { Status: 'FAILED', StatusReason: 'S3 key [b.json] does not exist.' },
    });
    await expect(
      expandMacros(template, { ...OPTS, cfnClient: client as never, includeAsset })
    ).rejects.toThrow(
      /S3 key \[b\.json\] does not exist[\s\S]*could not upload the AWS::Include snippet .*b\.json.*The specified bucket does not exist/
    );
    expect(sent('DeleteObject').map((d) => d['Key'])).toEqual([sent('PutObject')[0]!['Key']]);
  });

  it('uploads nothing when no location is an asset', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const { client } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
    });
    await expandMacros(template, {
      ...OPTS,
      cfnClient: client as never,
      includeAsset: () => undefined,
    });
    expect(s3SendMock).not.toHaveBeenCalled();
  });
});

describe('expandMacros — TemplateURL fallback (over 51,200 bytes)', () => {
  it('uploads to S3 and submits TemplateURL when template exceeds the inline ceiling', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    // Build a template > 51,200 bytes by inflating a property string.
    const big = {
      Transform: ['AWS::Serverless-2016-10-31'],
      Resources: {
        Fn: {
          Type: 'AWS::Serverless::Function',
          Properties: {
            Runtime: 'nodejs20.x',
            Handler: 'index.handler',
            InlineCode: 'x'.repeat(60_000),
          },
        },
      },
    };
    const { client, calls } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
    });
    await expandMacros(big, { ...OPTS, cfnClient: client as never });
    // S3 PutObject ran during upload.
    expect(s3SendMock.mock.calls.length).toBeGreaterThanOrEqual(1);
    const putCmd = s3SendMock.mock.calls[0]?.[0] as { _name: string; input: Record<string, unknown> };
    expect(putCmd._name).toBe('PutObject');
    expect(putCmd.input['Key']).toMatch(/^cdkd-migrate-tmp\/cdkd-macro-expand-/);
    // CreateChangeSet input used TemplateURL, not TemplateBody.
    expect(calls[0]!.input['TemplateBody']).toBeUndefined();
    expect(calls[0]!.input['TemplateURL']).toMatch(/^https:\/\//);
  });

  // TR-MJ4: cleanup-failure WARN on the TemplateURL upload path.
  // S3 PutObject succeeds (template uploaded; CreateChangeSet
  // consumes the URL), then `s3Cleanup` (DeleteObjectCommand) throws
  // during the finally block. The expander logs a WARN with the
  // recovery-prefix `cdkd-migrate-tmp/` and the offending bucket
  // name, then continues to surface the SUCCESSFUL expansion result.
  it('s3Cleanup failure → WARN with recovery hint, expansion still succeeds', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const big = {
      Transform: ['AWS::Serverless-2016-10-31'],
      Resources: {
        Fn: {
          Type: 'AWS::Serverless::Function',
          Properties: { InlineCode: 'x'.repeat(60_000) },
        },
      },
    };
    // Sequence the S3 client: first call (PutObject) succeeds, second
    // call (DeleteObject from cleanup) throws.
    s3SendMock.mockReset();
    // `mockReset` drops the implementation as well as the queue, so the BASE
    // has to be re-established before the two `Once` primers: cleanup's third
    // call is the version listing of the noncurrent-version purge (#2346), and
    // without a base it resolves `undefined`, the helper throws reading
    // `.Versions`, and its own warning lands on the same cleanup path this test
    // reads. An empty listing is the honest answer here — the purge finds
    // nothing to remove and stays silent, leaving exactly one cleanup warning.
    s3SendMock.mockImplementation(async (cmd: unknown) =>
      (cmd as { _name?: string })._name === 'ListObjectVersions'
        ? { Versions: [], DeleteMarkers: [], IsTruncated: false }
        : {}
    );
    s3SendMock
      .mockResolvedValueOnce({}) // PutObject succeeds
      .mockRejectedValueOnce(new Error('S3 AccessDenied'));
    const { client } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
    });
    // Expansion SUCCEEDS — cleanup failure must not mask the outcome.
    const result = await expandMacros(big, { ...OPTS, cfnClient: client as never });
    expect(result.Resources).toEqual(EXPANDED_TEMPLATE.Resources);
    // WARN was logged, naming the bucket + recovery-prefix.
    const warns = loggerWarnMock.mock.calls.map((c) => String(c[0]));
    // Selected by macro-expander's OWN opening phrase, not by the
    // `cdkd-migrate-tmp/` substring both this warning and the #2346 purge
    // warning contain. The substring form silently re-targeted this assertion
    // at the purge's message the moment a second warner appeared on this path,
    // and `find` returns the FIRST match, which is the purge's.
    const cleanupWarn = warns.find((w) =>
      w.includes('Failed to delete transient macro-expand template upload')
    );
    expect(cleanupWarn).toBeDefined();
    expect(cleanupWarn).toContain('cdkd-state-123456789012'); // the bucket name from OPTS
    expect(cleanupWarn).toContain('S3 AccessDenied'); // the underlying error message
    // And the recovery command's `aws s3 rm` form is present.
    expect(cleanupWarn).toContain('aws s3 rm');
  });

  // CR-MJ1: oversize template + no stateBucket → MacroExpansionError
  // with an actionable recovery hint, instead of leaking a sentinel
  // string into the S3 upload helper (the pre-PR behavior threaded
  // `'cdkd-state-unresolved-not-needed-for-inline'` and waited for
  // the underlying SDK call to reject).
  it('refuses oversize templates when stateBucket is undefined', async () => {
    const big = {
      Transform: ['AWS::Serverless-2016-10-31'],
      Resources: {
        Fn: {
          Type: 'AWS::Serverless::Function',
          Properties: { InlineCode: 'x'.repeat(60_000) },
        },
      },
    };
    const { client } = buildCfnClient({});
    await expect(
      expandMacros(big, {
        region: 'us-east-1',
        // NO stateBucket — testing that the upload branch rejects with
        // a clear MacroExpansionError naming --state-bucket.
        cfnClient: client as never,
      })
    ).rejects.toThrow(/cdkd needs a state bucket to upload.*--state-bucket '<name>'.*\('cdkd-state-<accountId>'\)/s);
  });

  // CR-MJ1 (companion): sub-51 KB templates DON'T need stateBucket,
  // so passing `undefined` should run the inline path cleanly.
  it('inline path (sub-51 KB) accepts undefined stateBucket without consulting it', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const { client, calls } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
    });
    const result = await expandMacros(SAM_TEMPLATE, {
      region: 'us-east-1',
      // NO stateBucket.
      cfnClient: client as never,
    });
    expect(result.Resources).toEqual(EXPANDED_TEMPLATE.Resources);
    // Inline TemplateBody was used; no S3 PutObject ran.
    expect(calls[0]!.input['TemplateBody']).toBeTypeOf('string');
    expect(calls[0]!.input['TemplateURL']).toBeUndefined();
    expect(s3SendMock).not.toHaveBeenCalled();
  });

  it('refuses templates over the 1 MB TemplateURL ceiling with an actionable error', async () => {
    const huge = {
      Transform: ['AWS::Serverless-2016-10-31'],
      Resources: {
        Fn: {
          Type: 'AWS::Serverless::Function',
          Properties: { InlineCode: 'x'.repeat(1_500_000) },
        },
      },
    };
    const { client } = buildCfnClient({});
    await expect(
      expandMacros(huge, { ...OPTS, cfnClient: client as never })
    ).rejects.toThrow(/exceeds CloudFormation's 1048576-byte TemplateURL ceiling/);
  });
});

/**
 * Type-aware Parameter placeholders (BLOCKER 2 fix): CFn validates
 * Parameter Type BEFORE the macro Lambda runs, so a bare-string
 * placeholder against a `Number` / `List<Number>` / `AWS::EC2::*::Id`
 * Parameter rejects `CreateChangeSet` with a type error. The
 * Type-aware placeholder table emits a value CFn's pre-macro
 * validator accepts.
 */
describe('expandMacros — Type-aware Parameter placeholders', () => {
  type ParamCase = {
    name: string;
    type: string;
    expected: string;
  };

  // TR-MN8 (per feedback_codify_with_calibration_set.md): exhaustive
  // table covering every entry in PARAMETER_TYPE_PLACEHOLDERS plus the
  // SSM Parameter::Value<*> shape detection. A missing row in this
  // table on the next provider-extension PR fires a regression here
  // instead of surfacing at deploy time against AWS's pre-macro
  // validator.
  // Sent as the plain inner type, so that no name is looked up while the template expands.
  const STAND_IN = expect.stringMatching(/^cdkdmx[0-9a-f]{16}p0x$/) as string;
  const CASES: ParamCase[] = [
    // Scalar / list scalar.
    { name: 'List<Number>', type: 'List<Number>', expected: '0' },
    { name: 'CommaDelimitedList', type: 'CommaDelimitedList', expected: '' },
    { name: 'List<String>', type: 'List<String>', expected: '' },
    // AWS-specific scalars.
    {
      name: 'AWS::EC2::AvailabilityZone::Name',
      type: 'AWS::EC2::AvailabilityZone::Name',
      expected: 'us-east-1a',
    },
    { name: 'AWS::EC2::Image::Id', type: 'AWS::EC2::Image::Id', expected: 'ami-00000000' },
    { name: 'AWS::EC2::Instance::Id', type: 'AWS::EC2::Instance::Id', expected: 'i-00000000' },
    {
      name: 'AWS::EC2::KeyPair::KeyName',
      type: 'AWS::EC2::KeyPair::KeyName',
      expected: 'placeholder-key',
    },
    {
      name: 'AWS::EC2::SecurityGroup::GroupName',
      type: 'AWS::EC2::SecurityGroup::GroupName',
      expected: 'placeholder-sg',
    },
    {
      name: 'AWS::EC2::SecurityGroup::Id',
      type: 'AWS::EC2::SecurityGroup::Id',
      expected: 'sg-00000000',
    },
    { name: 'AWS::EC2::Subnet::Id', type: 'AWS::EC2::Subnet::Id', expected: 'subnet-00000000' },
    { name: 'AWS::EC2::Volume::Id', type: 'AWS::EC2::Volume::Id', expected: 'vol-00000000' },
    { name: 'AWS::EC2::VPC::Id', type: 'AWS::EC2::VPC::Id', expected: 'vpc-00000000' },
    {
      name: 'AWS::Route53::HostedZone::Id',
      type: 'AWS::Route53::HostedZone::Id',
      expected: 'Z00000000000000000000',
    },
    { name: 'AWS::SSM::Parameter::Name', type: 'AWS::SSM::Parameter::Name', expected: 'placeholder' },
    // AWS-specific lists.
    {
      name: 'List<AWS::EC2::AvailabilityZone::Name>',
      type: 'List<AWS::EC2::AvailabilityZone::Name>',
      expected: 'us-east-1a',
    },
    {
      name: 'List<AWS::EC2::Image::Id>',
      type: 'List<AWS::EC2::Image::Id>',
      expected: 'ami-00000000',
    },
    {
      name: 'List<AWS::EC2::Instance::Id>',
      type: 'List<AWS::EC2::Instance::Id>',
      expected: 'i-00000000',
    },
    {
      name: 'List<AWS::EC2::SecurityGroup::GroupName>',
      type: 'List<AWS::EC2::SecurityGroup::GroupName>',
      expected: 'placeholder-sg',
    },
    {
      name: 'List<AWS::EC2::SecurityGroup::Id>',
      type: 'List<AWS::EC2::SecurityGroup::Id>',
      expected: 'sg-00000000',
    },
    {
      name: 'List<AWS::EC2::Subnet::Id>',
      type: 'List<AWS::EC2::Subnet::Id>',
      expected: 'subnet-00000000',
    },
    {
      name: 'List<AWS::EC2::Volume::Id>',
      type: 'List<AWS::EC2::Volume::Id>',
      expected: 'vol-00000000',
    },
    {
      name: 'List<AWS::EC2::VPC::Id>',
      type: 'List<AWS::EC2::VPC::Id>',
      expected: 'vpc-00000000',
    },
    {
      name: 'List<AWS::Route53::HostedZone::Id>',
      type: 'List<AWS::Route53::HostedZone::Id>',
      expected: 'Z00000000000000000000',
    },
    // SSM Parameter::Value<...> fallbacks (CR-MJ3): scalar inner → single
    // placeholder, list inner → comma-delimited placeholder so CFn's
    // pre-macro Type validator accepts both forms.
    {
      name: 'AWS::SSM::Parameter::Value<String>',
      type: 'AWS::SSM::Parameter::Value<String>',
      expected: STAND_IN,
    },
    {
      name: 'AWS::SSM::Parameter::Value<AWS::EC2::VPC::Id>',
      type: 'AWS::SSM::Parameter::Value<AWS::EC2::VPC::Id>',
      expected: STAND_IN,
    },
    {
      name: 'AWS::SSM::Parameter::Value<List<String>>',
      type: 'AWS::SSM::Parameter::Value<List<String>>',
      expected: 'placeholder,placeholder',
    },
    {
      name: 'AWS::SSM::Parameter::Value<List<AWS::EC2::Subnet::Id>>',
      type: 'AWS::SSM::Parameter::Value<List<AWS::EC2::Subnet::Id>>',
      expected: 'placeholder,placeholder',
    },
    {
      name: 'AWS::SSM::Parameter::Value<CommaDelimitedList>',
      type: 'AWS::SSM::Parameter::Value<CommaDelimitedList>',
      expected: 'placeholder,placeholder',
    },
    // Issue #2347, the THREE intended divergences from the predicate this site
    // used to spell inline -- enumerated, because "the one divergence" was
    // wrong: the shared `isListParameterType` requires a closing `>` AND a
    // non-empty inner type, so every malformed `inner` beginning `List<`
    // flips list -> scalar here, and there are three such spellings.
    //
    // Requiring the bracket is what keeps the DEPLOY-side coercion
    // byte-identical to its pre-#2347 answer for malformed input, which is the
    // side that writes state; this placeholder path is the side that pays for
    // it. Bounded to templates CFn rejects either way.
    {
      name: 'AWS::SSM::Parameter::Value<List<String> (malformed: unclosed)',
      type: 'AWS::SSM::Parameter::Value<List<String>',
      expected: STAND_IN,
    },
    {
      name: 'AWS::SSM::Parameter::Value<List<>> (malformed: empty inner)',
      type: 'AWS::SSM::Parameter::Value<List<>>',
      expected: STAND_IN,
    },
    {
      name: 'AWS::SSM::Parameter::Value<List<> (malformed: bare List<)',
      type: 'AWS::SSM::Parameter::Value<List<>',
      expected: STAND_IN,
    },
  ];

  it.each([
    { def: { Type: 'String' }, sent: /^cdkdmx[0-9a-f]{16}p0x$/ },
    { def: { Type: 'Number' }, sent: /^9\d{14}$/ },
    { def: { Type: 'String', NoEcho: 'true', Default: 's3cret' }, sent: /^cdkdmx[0-9a-f]{16}p0x$/ },
    { def: { Type: 'Number', NoEcho: true, Default: 7 }, sent: /^9\d{14}$/ },
    { def: { Type: 'String', AllowedValues: ['a'] }, sent: /^cdkd-macro-expand-placeholder$/ },
    { def: { Type: 'String', AllowedPattern: '.*' }, sent: /^cdkdmx[0-9a-f]{16}p0x$/ },
    { def: { Type: 'String', AllowedPattern: '[a-z]{3}' }, sent: /^cdkd-macro-expand-placeholder$/ },
    { def: { Type: 'String', AllowedPattern: '(' }, sent: /^cdkd-macro-expand-placeholder$/ },
    { def: { Type: 'Number', AllowedPattern: '.*' }, sent: /^0$/ },
    { def: { Type: 'String', MaxLength: 5 }, sent: /^cdkd-macro-expand-placeholder$/ },
    { def: { Type: 'Number', MinValue: 1 }, sent: /^0$/ },
    { def: { Type: 'String', NoEcho: true, Default: 'x', MaxLength: 5 }, sent: /^x$/ },
    { def: { Type: 'String', Default: 'dev' }, sent: /^dev$/ },
  ])('sends $def as a value matching $sent', async ({ def, sent }) => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const { client, calls } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
    });
    const tpl = {
      Transform: ['AWS::LanguageExtensions'],
      Parameters: { P: def },
      Resources: { Fn: { Type: 'AWS::SQS::Queue', Properties: {} } },
    };
    await expandMacros(tpl, { ...OPTS, cfnClient: client as never });
    const params = calls[0]!.input['Parameters'] as Array<{ ParameterValue: string }>;
    expect(params[0]!.ParameterValue).toMatch(sent);
  });

  it.each(CASES)(
    'emits the right placeholder for $name when no Default is set',
    async ({ type, expected }) => {
      waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
      const { client, calls } = buildCfnClient({
        CreateChangeSet: { Id: 'cs', StackId: 's' },
        GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
      });
      const tpl = {
        Transform: ['AWS::Serverless-2016-10-31'],
        Parameters: { P: { Type: type } },
        Resources: { Fn: { Type: 'AWS::Serverless::Function', Properties: {} } },
      };
      await expandMacros(tpl, { ...OPTS, cfnClient: client as never });
      const params = calls[0]!.input['Parameters'] as Array<{
        ParameterKey: string;
        ParameterValue: string;
      }>;
      expect(params).toEqual([{ ParameterKey: 'P', ParameterValue: expected }]);
    }
  );

  const SSM = 'AWS::SSM::Parameter::Value<String>';
  const SSM_LIST = 'AWS::SSM::Parameter::Value<List<String>>';
  it.each(
    [['AWS::LanguageExtensions'], ['AWS::Serverless-2016-10-31']].flatMap((macros) => [
      { macros, def: { Type: SSM, Default: '/own' }, passed: false, sent: SSM },
      { macros, def: { Type: SSM_LIST, Default: '/own' }, passed: false, sent: SSM_LIST },
      { macros, def: { Type: SSM, Default: '/own' }, passed: true, sent: 'String' },
      { macros, def: { Type: SSM }, passed: true, sent: 'String' },
      { macros, def: { Type: SSM, Default: '/own', AllowedPattern: '/.*' }, passed: true, sent: 'String' },
      { macros, def: { Type: SSM_LIST, Default: '/own' }, passed: true, sent: 'CommaDelimitedList' },
      { macros, def: { Type: SSM }, passed: false, sent: 'String' },
      { macros, def: { Type: SSM, Default: '/own', NoEcho: true }, passed: false, sent: 'String' },
    ])
  )(
    'looks an SSM name up only where the deploy uses it ($macros, $def, passed: $passed)',
    async ({ macros, def, passed, sent }) => {
      waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
      let body: Record<string, unknown> = {};
      const send = vi.fn(async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
        if (command.constructor.name === 'CreateChangeSetCommand') {
          body = JSON.parse(command.input['TemplateBody'] as string) as Record<string, unknown>;
          return { Id: 'cs', StackId: 's' };
        }
        if (command.constructor.name !== 'GetTemplateCommand') return {};
        const { Transform: _transform, ...processed } = body;
        return { TemplateBody: processed };
      });
      const Parameters = { P: def };
      const expanded = await expandMacros(
        {
          Transform: macros,
          Parameters,
          Resources: { Q: { Type: 'AWS::SQS::Queue', Properties: { QueueName: { Ref: 'P' } } } },
        },
        { ...OPTS, cfnClient: { send } as never, ...(passed && { nested: new Set(['P']) }) }
      );
      expect(body['Parameters']).toMatchObject({ P: { Type: sent } });
      if (sent !== def.Type) {
        expect(JSON.stringify(send.mock.calls.map(([c]) => c.input))).not.toContain('/own');
      }
      expect(expanded).toMatchObject({
        Parameters,
        Resources: { Q: { Properties: { QueueName: { Ref: 'P' } } } },
      });
      expect(expanded.Parameters).toEqual(Parameters);
    }
  );

  it('emits a generic placeholder + warn for an unknown Type', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const { client, calls } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
    });
    const tpl = {
      Transform: ['AWS::Serverless-2016-10-31'],
      Parameters: { Bogus: { Type: 'AWS::Made::Up::Type' } },
      Resources: { Fn: { Type: 'AWS::Serverless::Function', Properties: {} } },
    };
    await expandMacros(tpl, { ...OPTS, cfnClient: client as never });
    const params = calls[0]!.input['Parameters'] as Array<{
      ParameterKey: string;
      ParameterValue: string;
    }>;
    // Falls back to the generic string placeholder rather than crashing.
    expect(params).toEqual([
      { ParameterKey: 'Bogus', ParameterValue: 'cdkd-macro-expand-placeholder' },
    ]);
  });

  it('a Parameter with Default takes precedence over the Type-aware placeholder', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const { client, calls } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
    });
    const tpl = {
      Transform: ['AWS::Serverless-2016-10-31'],
      Parameters: {
        Count: { Type: 'Number', Default: 42 }, // explicit Default → '42'
      },
      Resources: { Fn: { Type: 'AWS::Serverless::Function', Properties: {} } },
    };
    await expandMacros(tpl, { ...OPTS, cfnClient: client as never });
    const params = calls[0]!.input['Parameters'] as Array<{
      ParameterKey: string;
      ParameterValue: string;
    }>;
    expect(params).toEqual([{ ParameterKey: 'Count', ParameterValue: '42' }]);
  });
});

/**
 * Concurrent-call UUID independence: each `expandMacros(...)` call
 * computes `randomUUID().slice(0, 16)` AT call time (not at module
 * load), so two concurrent invocations produce different transient
 * stack names. Regression guard against accidental hoisting of the
 * UUID into a module-level constant. CR-MJ2 widened the slice from
 * 8 to 16 chars for stronger collision resistance; the test stays
 * unchanged because it only asserts the canonical `cdkd-macro-expand-`
 * prefix + distinct-suffix invariant.
 */
describe('expandMacros — concurrent UUID independence', () => {
  it('two concurrent calls produce different transient stack names', async () => {
    waitUntilChangeSetCreateCompleteMock.mockResolvedValue({});
    const { client: clientA, calls: callsA } = buildCfnClient({
      CreateChangeSet: { Id: 'csA', StackId: 'sA' },
      GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
    });
    const { client: clientB, calls: callsB } = buildCfnClient({
      CreateChangeSet: { Id: 'csB', StackId: 'sB' },
      GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
    });
    await Promise.all([
      expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: clientA as never }),
      expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: clientB as never }),
    ]);
    const nameA = callsA[0]!.input['StackName'] as string;
    const nameB = callsB[0]!.input['StackName'] as string;
    expect(nameA).toMatch(/^cdkd-macro-expand-/);
    expect(nameB).toMatch(/^cdkd-macro-expand-/);
    expect(nameA).not.toBe(nameB);
  });
});

describe('expandMacros — EarlyValidation hook retry (issue #1151)', () => {
  const EARLY_VALIDATION_REASON =
    'The following hook(s)/validation failed: [AWS::EarlyValidation::ResourceExistenceCheck]. ' +
    'To troubleshoot Early Validation errors, use the DescribeEvents API for detailed failure information.';

  it('retries an EarlyValidation-rejected changeset with a fresh transient stack and succeeds', async () => {
    const sleepSpy = vi.spyOn(retryDelays, 'sleep').mockResolvedValue(undefined);
    try {
      // Attempt 1: waiter fails, DescribeChangeSet reports the hook
      // rejection, and the failed changeset serves no Processed template
      // (#6077 reads it when it does). Attempt 2: waiter passes, GetTemplate
      // returns the expanded template.
      waitUntilChangeSetCreateCompleteMock
        .mockRejectedValueOnce(new Error('waiter saw FAILED'))
        .mockResolvedValueOnce({});
      let getTemplateCalls = 0;
      const { client, calls } = buildCfnClient({
        CreateChangeSet: { Id: 'cs', StackId: 's' },
        DescribeChangeSet: { Status: 'FAILED', StatusReason: EARLY_VALIDATION_REASON },
        GetTemplate: () => {
          getTemplateCalls++;
          if (getTemplateCalls === 1) throw new Error('ChangeSetNotFound');
          return { TemplateBody: EXPANDED_TEMPLATE };
        },
      });
      const result = await expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never });
      expect(result.Resources).toEqual(EXPANDED_TEMPLATE.Resources);
      const creates = calls.filter((c) => c.name === 'CreateChangeSet');
      expect(creates).toHaveLength(2);
      // Each attempt mints a FRESH transient stack name.
      expect(creates[0]!.input['StackName']).not.toBe(creates[1]!.input['StackName']);
      // The failed attempt's transient stack was cleaned up too (one
      // DeleteStack per attempt).
      expect(calls.filter((c) => c.name === 'DeleteStack')).toHaveLength(2);
      expect(sleepSpy).toHaveBeenCalledTimes(1);
      expect(sleepSpy).toHaveBeenCalledWith(2000);
    } finally {
      sleepSpy.mockRestore();
    }
  });

  it('gives up after 3 consecutive EarlyValidation rejections with the original error', async () => {
    const sleepSpy = vi.spyOn(retryDelays, 'sleep').mockResolvedValue(undefined);
    try {
      waitUntilChangeSetCreateCompleteMock.mockRejectedValue(new Error('waiter saw FAILED'));
      const { client, calls } = buildCfnClient({
        CreateChangeSet: { Id: 'cs', StackId: 's' },
        DescribeChangeSet: { Status: 'FAILED', StatusReason: EARLY_VALIDATION_REASON },
      });
      await expect(
        expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never })
      ).rejects.toThrow(/AWS::EarlyValidation::ResourceExistenceCheck/);
      expect(calls.filter((c) => c.name === 'CreateChangeSet')).toHaveLength(3);
      // Exponential backoff: 2s then 4s.
      expect(sleepSpy).toHaveBeenCalledTimes(2);
      expect(sleepSpy).toHaveBeenNthCalledWith(1, 2000);
      expect(sleepSpy).toHaveBeenNthCalledWith(2, 4000);
    } finally {
      sleepSpy.mockRestore();
    }
  });

  it('does NOT retry a FAILED changeset whose reason is not an EarlyValidation hook', async () => {
    const sleepSpy = vi.spyOn(retryDelays, 'sleep').mockResolvedValue(undefined);
    try {
      waitUntilChangeSetCreateCompleteMock.mockRejectedValue(new Error('waiter saw FAILED'));
      const { client, calls } = buildCfnClient({
        CreateChangeSet: { Id: 'cs', StackId: 's' },
        DescribeChangeSet: {
          Status: 'FAILED',
          StatusReason: 'No updates are to be performed.',
        },
      });
      await expect(
        expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never })
      ).rejects.toThrow(MacroExpansionError);
      expect(calls.filter((c) => c.name === 'CreateChangeSet')).toHaveLength(1);
      expect(sleepSpy).not.toHaveBeenCalled();
    } finally {
      sleepSpy.mockRestore();
    }
  });
});

describe('expandMacros — EarlyValidation rejection still serves the Processed template (issue #6077)', () => {
  const EARLY_VALIDATION_REASON =
    'The following hook(s)/validation failed: [AWS::EarlyValidation::ResourceExistenceCheck]. ' +
    'To troubleshoot Early Validation errors, use the DescribeEvents API for detailed failure information.';

  it('reads the Processed template from the FAILED changeset instead of retrying', async () => {
    const sleepSpy = vi.spyOn(retryDelays, 'sleep').mockResolvedValue(undefined);
    try {
      waitUntilChangeSetCreateCompleteMock.mockRejectedValueOnce(new Error('waiter saw FAILED'));
      const { client, calls } = buildCfnClient({
        CreateChangeSet: { Id: 'cs', StackId: 's' },
        DescribeChangeSet: { Status: 'FAILED', StatusReason: EARLY_VALIDATION_REASON },
        GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
      });
      const result = await expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never });
      expect(result.Resources).toEqual(EXPANDED_TEMPLATE.Resources);
      expect(calls.filter((c) => c.name === 'CreateChangeSet')).toHaveLength(1);
      const getTemplate = calls.find((c) => c.name === 'GetTemplate');
      expect(getTemplate?.input).toEqual({
        StackName: calls[0]!.input['StackName'],
        ChangeSetName: calls[0]!.input['ChangeSetName'],
        TemplateStage: 'Processed',
      });
      expect(calls.filter((c) => c.name === 'DeleteStack')).toHaveLength(1);
      expect(sleepSpy).not.toHaveBeenCalled();
    } finally {
      sleepSpy.mockRestore();
    }
  });

  it('treats a Processed template that still carries the macro as the rejection, not a multi-stage macro', async () => {
    const sleepSpy = vi.spyOn(retryDelays, 'sleep').mockResolvedValue(undefined);
    try {
      waitUntilChangeSetCreateCompleteMock.mockRejectedValue(new Error('waiter saw FAILED'));
      const { client, calls } = buildCfnClient({
        CreateChangeSet: { Id: 'cs', StackId: 's' },
        DescribeChangeSet: { Status: 'FAILED', StatusReason: EARLY_VALIDATION_REASON },
        GetTemplate: { TemplateBody: SAM_TEMPLATE },
      });
      const err = await expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never }).catch(
        (e: unknown) => e
      );
      expect(err).toBeInstanceOf(MacroExpansionError);
      expect((err as Error).message).toMatch(/AWS::EarlyValidation::ResourceExistenceCheck/);
      expect((err as Error).message).not.toMatch(/Multi-stage/);
      expect(calls.filter((c) => c.name === 'CreateChangeSet')).toHaveLength(3);
    } finally {
      sleepSpy.mockRestore();
    }
  });

  it('treats a FAILED changeset with no Processed body as the rejection and retries', async () => {
    const sleepSpy = vi.spyOn(retryDelays, 'sleep').mockResolvedValue(undefined);
    try {
      waitUntilChangeSetCreateCompleteMock.mockRejectedValue(new Error('waiter saw FAILED'));
      const { client, calls } = buildCfnClient({
        CreateChangeSet: { Id: 'cs', StackId: 's' },
        DescribeChangeSet: { Status: 'FAILED', StatusReason: EARLY_VALIDATION_REASON },
        GetTemplate: {},
      });
      await expect(
        expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never })
      ).rejects.toThrow(/AWS::EarlyValidation::ResourceExistenceCheck/);
      expect(calls.filter((c) => c.name === 'CreateChangeSet')).toHaveLength(3);
    } finally {
      sleepSpy.mockRestore();
    }
  });

  it('never reads the template of a changeset that is not FAILED, even when its reason names the hook', async () => {
    // A waiter timeout leaves the changeset CREATE_IN_PROGRESS; its template is
    // not settled, so it must not be read whatever StatusReason says.
    const sleepSpy = vi.spyOn(retryDelays, 'sleep').mockResolvedValue(undefined);
    try {
      waitUntilChangeSetCreateCompleteMock.mockRejectedValue(new Error('waiter timed out'));
      const { client, calls } = buildCfnClient({
        CreateChangeSet: { Id: 'cs', StackId: 's' },
        DescribeChangeSet: { Status: 'CREATE_IN_PROGRESS', StatusReason: EARLY_VALIDATION_REASON },
        GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
      });
      await expect(
        expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never })
      ).rejects.toThrow(/status=CREATE_IN_PROGRESS/);
      expect(calls.some((c) => c.name === 'GetTemplate')).toBe(false);
    } finally {
      sleepSpy.mockRestore();
    }
  });

  it('surfaces the hook rejection, not the GetTemplate error, when the failed changeset serves no template', async () => {
    const sleepSpy = vi.spyOn(retryDelays, 'sleep').mockResolvedValue(undefined);
    try {
      waitUntilChangeSetCreateCompleteMock.mockRejectedValue(new Error('waiter saw FAILED'));
      const { client, calls } = buildCfnClient({
        CreateChangeSet: { Id: 'cs', StackId: 's' },
        DescribeChangeSet: { Status: 'FAILED', StatusReason: EARLY_VALIDATION_REASON },
        GetTemplate: new Error('ChangeSetNotFound: no template for this changeset'),
      });
      const err = await expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never }).catch(
        (e: unknown) => e
      );
      expect(err).toBeInstanceOf(MacroExpansionError);
      expect((err as Error).message).toMatch(/AWS::EarlyValidation::ResourceExistenceCheck/);
      expect((err as Error).message).not.toMatch(/ChangeSetNotFound/);
      expect(calls.filter((c) => c.name === 'GetTemplate')).toHaveLength(3);
    } finally {
      sleepSpy.mockRestore();
    }
  });

  it('never reads the template of a changeset FAILED for any other reason', async () => {
    waitUntilChangeSetCreateCompleteMock.mockRejectedValueOnce(new Error('waiter saw FAILED'));
    const { client, calls } = buildCfnClient({
      CreateChangeSet: { Id: 'cs', StackId: 's' },
      DescribeChangeSet: { Status: 'FAILED', StatusReason: 'Transform failed: macro Lambda threw' },
      GetTemplate: { TemplateBody: EXPANDED_TEMPLATE },
    });
    await expect(
      expandMacros(SAM_TEMPLATE, { ...OPTS, cfnClient: client as never })
    ).rejects.toThrow(/macro Lambda threw/);
    expect(calls.some((c) => c.name === 'GetTemplate')).toBe(false);
  });
});
