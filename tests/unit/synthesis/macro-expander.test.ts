import { jsonTextNode } from '../../../src/utils/json-text-mark.js';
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
      { ParameterKey: 'EnvName', ParameterValue: expect.stringMatching(/^cdkdmx[0-9a-f]{16}p[0-9a-f]{16}x$/) },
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

  describe('with a macro that reads what it is sent', () => {
    const SAM = 'AWS::Serverless-2016-10-31';
    const template = (Transform: unknown) => ({
      ...one({ Ref: 'P' }),
      Transform,
      Parameters: {
        P: { Type: 'String', AllowedValues: ['a', 'b'], Description: 'd' },
        S: { Type: 'String', NoEcho: true, MinLength: 1 },
      },
    });
    const ORDERS = [SAM, ['AWS::LanguageExtensions', SAM], [SAM, 'AWS::LanguageExtensions'], 'Custom'];
    const sentOf = (calls: Array<{ input: Record<string, unknown> }>) => {
      const { Parameters, TemplateBody } = calls[0]!.input as {
        Parameters: Array<{ ParameterKey: string; ParameterValue: string }>;
        TemplateBody: string;
      };
      const values = Object.fromEntries(Parameters.map((p) => [p.ParameterKey, p.ParameterValue]));
      return { values, body: JSON.parse(TemplateBody) as { Parameters: Record<string, object> } };
    };

    it.each(ORDERS)('sends another value for an unknown parameter on each run, under its name (%s)', async (order) => {
      const seen = new Set<string>();
      for (let i = 0; i < 2; i++) {
        const { run, calls } = await expandWith(template(order), () => one('x'));
        await run();
        const { values, body } = sentOf(calls);
        expect(Object.keys(body.Parameters)).toEqual(Object.keys(values));
        seen.add(values['P']!);
      }
      expect(seen.size).toBe(2);
      expect([...seen].join()).not.toContain('undefined');
    });

    it.each(ORDERS)('keeps what the macro changed in a declaration (%s)', async (order) => {
      const tpl = template(order);
      const { run, calls } = await expandWith(tpl, () => {
        const { Parameters } = sentOf(calls).body as { Parameters: Record<string, Record<string, unknown>> };
        const { NoEcho: _dropped, ...S } = Parameters['S']!;
        return {
          ...one('x'),
          Parameters: {
            ...Parameters,
            P: { ...Parameters['P'], NoEcho: true, Default: 'a' },
            S,
            Added: { Type: 'String', Default: 'n' },
          },
        };
      });
      expect((await run()).Parameters).toEqual({
        P: { ...tpl.Parameters.P, NoEcho: true, Default: 'a' },
        S: tpl.Parameters.S,
        Added: { Type: 'String', Default: 'n' },
      });
    });

    it('puts back a name a macro copied into a declaration, and refuses a value', async () => {
      const order = ['AWS::LanguageExtensions', SAM];
      const added = async (text: (values: Record<string, string>, stack: string) => string) => {
        const { run, calls } = await expandWith(template(order), (stack) => {
          const Default = text(sentOf(calls).values, stack);
          return { ...one('x'), Parameters: { Added: { Type: 'String', Default } } };
        });
        return (await run()).Parameters;
      };
      const alias = (values: Record<string, string>) =>
        Object.keys(values).find((name) => name.startsWith('PCdkd'))!;
      expect(await added(alias)).toEqual({ Added: { Type: 'String', Default: 'P' } });
      await expect(added((values) => values['P']!)).rejects.toThrow(/transient expansion stack.*Parameters/s);
      await expect(added((_values, stack) => stack)).rejects.toThrow(/transient expansion stack.*Parameters/s);
    });

    const LE_NAME = 'AWS::LanguageExtensions';
    const warnings = (): string[] => loggerWarnMock.mock.calls.map(String);

    it.each(ORDERS)('warns of a stand-in only where a custom macro met it (%s)', async (order) => {
      const { run } = await expandWith(template(order), () => one('x'));
      await run();
      expect(warnings()).toHaveLength(order === 'Custom' ? 1 : 0);
      if (order === 'Custom') expect(warnings()[0]).toMatch(/Custom.*stand-in for "?P"?: cdkd does not know the value/);
    });

    it.each([SAM, [LE_NAME, SAM], 'Custom'])('never warns of the name or ID of the stack (%s)', async (order) => {
      const V = { a: { Ref: 'AWS::StackId' }, b: { Ref: 'AWS::StackName' } };
      const { run } = await expandWith({ ...one(V), Transform: order }, () => one('x'));
      await run();
      expect(warnings()).toEqual([]);
    });

    describe('members AWS::Serverless reads to choose what it generates', () => {
      const put = (path: string, value: unknown): unknown =>
        path.split('.').reduceRight<unknown>((inner, key) => ({ [key]: inner }), value);
      const serverless = (type: string, Properties: unknown, order: unknown) => ({
        Transform: order,
        Parameters: template(order).Parameters,
        Resources: { R: { Type: `AWS::Serverless::${type}`, Properties } },
      });
      const warnedOf = async (tpl: unknown): Promise<string[]> => {
        loggerWarnMock.mockReset();
        const { run } = await expandWith(tpl as never, () => one('x'));
        await run();
        return warnings();
      };
      const schedule = (value: unknown, Type = 'Schedule') => ({
        Events: { E: { Type, Properties: { Enabled: value } } },
      });
      const EVERY: [string, string][] = [
        ['Function', 'Tracing'],
        ['Function', 'AutoPublishCodeSha256'],
        ['Function', 'DeploymentPreference.Enabled'],
        ['Function', 'DeploymentPreference.Type'],
        ['Api', 'BinaryMediaTypes'],
        ['LayerVersion', 'LayerName'],
      ];
      const LATER: [string, string][] = [
        ...['Api', 'HttpApi', 'WebSocketApi'].flatMap((type): [string, string][] => [
          [type, 'Domain.Route53.IpV6'],
        ]),
        ['Api', 'Domain.NormalizeBasePath'],
        ['HttpApi', 'CorsConfiguration'],
        ['HttpApi', 'CorsConfiguration.AllowCredentials'],
        ['LayerVersion', 'ContentUri.Key'],
        ['StateMachine', 'Tracing.Enabled'],
      ];

      it.each(EVERY)('warns of an unknown value at %s %s, in Globals too', async (type, path) => {
        for (const order of [SAM, [LE_NAME, SAM], [SAM, LE_NAME]]) {
          const [text, ...more] = await warnedOf(serverless(type, put(path, { Ref: 'P' }), order));
          expect(more).toEqual([]);
          expect(text).toMatch(/AWS::Serverless received a stand-in for "?P"? at "?Resources\.R\.Properties\./);
          const Globals = { [type]: put(path, { Ref: 'P' }) };
          const [shared] = await warnedOf({ ...serverless(type, {}, order), Globals });
          expect(shared).toContain(`Globals.${type}.${path.split('.')[0]}`);
          expect(await warnedOf(serverless(type, put(path, { Ref: 'S' }), order))).toEqual([]);
          expect(await warnedOf(serverless(type, put(path, 'x'), order))).toEqual([]);
        }
      });

      it.each(LATER)('warns of an unknown value at %s %s only behind another transform', async (type, path) => {
        const at = (order: unknown) => serverless(type, put(path, { Ref: 'P' }), order);
        expect(await warnedOf(at([LE_NAME, SAM]))).toHaveLength(1);
        expect(await warnedOf(at(SAM))).toEqual([]);
      });

      it.each([[SAM], [LE_NAME, SAM], [SAM, LE_NAME]])('sends a domain the same stand-in on every run (%s, %s)', async (...order) => {
        const Parameters = { P: { Type: 'Number' }, Q: { Type: 'CommaDelimitedList' } };
        const Domain = { DomainName: { Ref: 'P' }, SecurityPolicy: { 'Fn::Select': [0, { Ref: 'Q' }] } };
        const sent = async () => {
          const tpl = { ...serverless('Api', { Domain }, order.filter(Boolean)), Parameters };
          const { calls, run } = await expandWith(tpl as never, () => one('x'));
          await run();
          const { values, body } = sentOf(calls);
          const of = (ref: string) =>
            Object.keys(values).filter((k) => k.startsWith(`${ref}Cdkd`)).map((k) => [k, values[k], body.Parameters[k]]);
          return { constant: [...of('P'), ...of('Q')], own: values['P'] };
        };
        const [first, second] = [await sent(), await sent()];
        expect(first.constant.map(([, , declared]) => declared)).toEqual([
          { Type: 'String', NoEcho: true },
          { Type: 'CommaDelimitedList', NoEcho: true },
        ]);
        expect(second.constant).toEqual(first.constant);
        expect(second.own).not.toBe(first.own);
      });

      it('warns of the Enabled of a schedule, not of a queue', async () => {
        for (const type of ['Function', 'StateMachine']) {
          const of = (properties: unknown, order: unknown) => warnedOf(serverless(type, properties, order));
          expect(await of(schedule({ Ref: 'P' }), [LE_NAME, SAM])).toHaveLength(1);
          expect(await of(schedule({ Ref: 'P' }), SAM)).toEqual([]);
          expect(await of(schedule({ Ref: 'P' }, 'SQS'), [LE_NAME, SAM])).toEqual([]);
        }
      });

      it('warns of the code of a function only where a version is published', async () => {
        const Code = { CodeUri: { Bucket: 'b', Key: { Ref: 'P' } } };
        expect(await warnedOf(serverless('Function', Code, SAM))).toEqual([]);
        expect(await warnedOf(serverless('Function', { ...Code, AutoPublishAlias: 'live' }, SAM))).toHaveLength(1);
        const Globals = { Function: { AutoPublishAlias: 'live' } };
        expect(await warnedOf({ ...serverless('Function', Code, SAM), Globals })).toHaveLength(1);
        const alias = { AutoPublishAlias: 'live' };
        const shared = { ...serverless('Function', alias, SAM), Globals: { Function: Code } };
        expect((await warnedOf(shared))[0]).toContain('Globals.Function.CodeUri');
        expect(await warnedOf({ ...serverless('Function', {}, SAM), Globals: { Function: Code } })).toEqual([]);
        const Image = { PackageType: 'Image', ImageUri: { Ref: 'P' } };
        expect(await warnedOf(serverless('Function', Image, SAM))).toEqual([]);
        expect((await warnedOf(serverless('Function', { ...Image, ...alias }, SAM)))[0]).toContain('.ImageUri');
      });

      it('warns of what else a version follows only behind another transform', async () => {
        const alias = { AutoPublishAlias: 'live' };
        const Environment = { Variables: { A: { Ref: 'P' } } };
        for (const member of [{ Environment }, { MemorySize: { Ref: 'P' } }, { SnapStart: { ApplyOn: { Ref: 'P' } } }]) {
          const at = (order: unknown, more: object) => warnedOf(serverless('Function', { ...member, ...more }, order));
          expect(await at([LE_NAME, SAM], alias)).toHaveLength(1);
          expect(await at([LE_NAME, SAM], {})).toEqual([]);
          expect(await at(SAM, alias)).toEqual([]);
        }
        const every = { ...alias, Role: { Ref: 'P' }, AutoPublishAliasAllProperties: true };
        expect(await warnedOf(serverless('Function', every, [LE_NAME, SAM]))).toHaveLength(1);
        expect(await warnedOf(serverless('Function', every, SAM))).toEqual([]);
        const { Role, ...rest } = every;
        const shared = { ...serverless('Function', rest, [LE_NAME, SAM]), Globals: { Function: { Description: Role } } };
        expect(await warnedOf(shared)).toHaveLength(1);
      });

      it.each([
        ['Function', 'VpcConfig'],
        ['Function', 'DurableConfig'],
        ['Function', 'EventInvokeConfig'],
        ['Api', 'Cors'],
        ['Api', 'EndpointConfiguration'],
      ])('warns of a condition that can leave out %s %s', async (type, member) => {
        const Conditions = { C: { 'Fn::Equals': [{ Ref: 'P' }, 'a'] } };
        const value = { A: [{ Ref: 'P' }] };
        const either = (other: unknown) => ({ [member]: { 'Fn::If': ['C', value, other] } });
        const none = { Ref: 'AWS::NoValue' };
        const later = [LE_NAME, SAM];
        expect(await warnedOf({ ...serverless(type, either(none), later), Conditions })).toHaveLength(1);
        const Globals = { [type]: either(none) };
        expect(await warnedOf({ ...serverless(type, {}, later), Conditions, Globals })).toHaveLength(1);
        expect(await warnedOf({ ...serverless(type, either(value), later), Conditions })).toEqual([]);
        expect(await warnedOf(serverless(type, { [member]: value }, later))).toEqual([]);
        expect(await warnedOf({ ...serverless(type, either(none), SAM), Conditions })).toEqual([]);
      });

      it.each(['Api', 'HttpApi', 'WebSocketApi'])('refuses an unknown base path of %s that is one value', async (type) => {
        const run = async (BasePath: unknown, order: unknown, more: object = {}) =>
          warnedOf({ ...serverless(type, { Domain: { BasePath } }, order), ...more });
        const refusal = /Domain\.BasePath: it reads parameter "?P.*root of the domain.*literal value from the parent stack/s;
        const Conditions = { C: { 'Fn::Equals': [{ Ref: 'P' }, 'a'] } };
        for (const value of [{ Ref: 'P' }, { 'Fn::Sub': '${P}/x' }, { 'Fn::If': ['C', 'a', 'b'] }]) {
          await expect(run(value, [LE_NAME, SAM], { Conditions })).rejects.toThrow(refusal);
        }
        const Globals = { [type]: { Domain: { BasePath: { Ref: 'P' } } } };
        await expect(warnedOf({ ...serverless(type, {}, [LE_NAME, SAM]), Globals })).rejects.toThrow(/Globals\..*root of the domain/s);
        for (const value of ['v1', ['v1'], [{ Ref: 'P' }], { Ref: 'S' }]) await run(value, [LE_NAME, SAM]);
        for (const order of [SAM, [SAM, LE_NAME]]) await run({ 'Fn::Sub': '${P}/x' }, order);
      });

      it('warns of a condition only behind another transform', async () => {
        const at = (order: unknown) => ({
          ...serverless('Function', { Tracing: { 'Fn::If': ['C', 'Active', 'Disabled'] } }, order),
          Conditions: { C: { 'Fn::Equals': [{ Ref: 'P' }, 'a'] } },
        });
        expect(await warnedOf(at(SAM))).toEqual([]);
        expect(await warnedOf(at([LE_NAME, SAM]))).toHaveLength(1);
      });

      it.each([SAM, [LE_NAME, SAM], [SAM, LE_NAME]])('is silent for what it only copies (%s)', async (order) => {
        const properties = {
          ...(order === SAM || order[0] === SAM ? { AutoPublishAlias: 'live' } : {}),
          Environment: { Variables: { A: { Ref: 'P' } } },
          VpcConfig: { SubnetIds: [{ Ref: 'P' }] },
          Policies: [{ Ref: 'P' }],
          Role: { Ref: 'P' },
          DeploymentPreference: { Type: 'AllAtOnce', Role: { Ref: 'P' } },
        };
        expect(await warnedOf(serverless('Function', properties, order))).toEqual([]);
        const Named = { DomainName: { Ref: 'P' }, Route53: { HostedZoneId: { Ref: 'P' }, HostedZoneName: { Ref: 'P' } } };
        expect(await warnedOf(serverless('Api', { StageName: { Ref: 'P' }, Domain: Named }, order))).toEqual([]);
        const Auth = { Authorizers: { A: { UserPoolArn: { Ref: 'P' } } } };
        const Domain = { 'Fn::Transform': { Name: 'AWS::Include', Parameters: { Location: 's3://b/k' } } };
        expect(await warnedOf(serverless('Api', { Auth, Domain, StageName: 's' }, order))).toEqual([]);
      });
    });

    describe('a declaration cdkd added for an unknown value', () => {
      const order = ['Custom', LE_NAME, SAM];
      const edited = async (
        edit: (alias: Record<string, unknown>) => Record<string, unknown>,
        keep = true
      ) => {
        const { run, calls } = await expandWith(template(order), () => {
          const { Parameters } = sentOf(calls).body as { Parameters: Record<string, Record<string, unknown>> };
          const name = Object.keys(Parameters).find((key) => key.startsWith('PCdkd'))!;
          const { P, ...rest } = Parameters;
          return { ...one('x'), Parameters: { [name]: edit(rest[name]!), ...(keep && { P }) } };
        });
        return (await run()).Parameters;
      };
      const { P } = template(order).Parameters;

      it('is put back as the parameter, also where the macro dropped the other one', async () => {
        for (const keep of [true, false]) expect(await edited((alias) => alias, keep)).toEqual({ P });
      });

      it('keeps a NoEcho a macro writes into every declaration', async () => {
        const { run, calls } = await expandWith(template(order), () => {
          const { Parameters } = sentOf(calls).body;
          const marked = Object.entries(Parameters).map(([name, own]) => [name, { ...own, NoEcho: 'true' }]);
          return { ...one('x'), Parameters: Object.fromEntries(marked) };
        });
        expect((await run()).Parameters!['P']).toEqual({ ...P, NoEcho: 'true' });
      });

      it('refuses any other change', async () => {
        for (const change of [{ Description: 'x' }, { Type: 'Number' }, { NoEcho: false }]) {
          await expect(edited((alias) => ({ ...alias, ...change }))).rejects.toThrow(/changed .*declaration.*"?P"?/);
        }
        await expect(edited(({ Type: _type, ...alias }) => alias)).rejects.toThrow(/changed "?Type/);
      });

      it('refuses a key that becomes one the template holds', async () => {
        const { run, calls } = await expandWith(template(order), () => {
          const name = Object.keys(sentOf(calls).values).find((key) => key.startsWith('PCdkd'))!;
          return { ...one({ [`x${name}`]: 1, xP: 2 }) };
        });
        await expect(run()).rejects.toThrow(/two keys under.*"?xP"?/);
        const other = await expandWith(template(order), () => {
          const name = Object.keys(sentOf(other.calls).values).find((key) => key.startsWith('PCdkd'))!;
          const Parameters = { xP: { Type: 'String', NoEcho: true }, [`x${name}`]: { Type: 'String' } };
          return { ...one('x'), Parameters };
        });
        await expect(other.run()).rejects.toThrow(/two keys under "?Parameters.*"?xP"?/);
      });
    });

    it.each(ORDERS)('warns of nothing where the parent passes a literal (%s)', async (order) => {
      const { run } = await expandWith(template(order), () => one('x'), {
        nested: new Set(['P']),
        nestedValues: new Map([['P', 'a']]),
      });
      await run();
      expect(loggerWarnMock).not.toHaveBeenCalled();
    });

    it('refuses JSON text a custom macro may or may not have escaped', async () => {
      const tpl = template(['AWS::LanguageExtensions', 'Custom']);
      const { run } = await expandWith(tpl, (_n, v) => one(`{"a":"${v('P')}"}`));
      await expect(run()).rejects.toThrow(/parameter "?P"? into the JSON document/);
      const inside = await expandWith(template(['Custom']), (_n, v) => one(`see {"a":"${v('P')}"}`));
      await expect(inside.run()).rejects.toThrow(/parameter "?P"? into the JSON document/);
      const escaped = await expandWith(template(['Custom']), (_n, v) => one(`{"a":"${v('P')}"}`));
      expect(JSON.stringify(await escaped.run())).toContain('cdkd-json-text:1');
      const raw = await expandWith(template([SAM, 'AWS::LanguageExtensions']), (_n, v) => one(`{"a":"${v('P')}"}`));
      expect((await raw.run()).Resources!['Q']!.Properties).toEqual({
        V: { 'Fn::Join': ['', ['{"a":"', { Ref: 'P' }, '"}']] },
      });
    });
  });

  it.each(['pa"ss', 'pa\\ss', 'pa\nss'])('inserts a NoEcho value as it is inside a JSON document (%j)', async (secret) => {
    for (const extra of [{}, { AllowedValues: [secret] }]) {
      const tpl = { ...LE, Parameters: { Pw: { Type: 'String', NoEcho: true, Default: secret, ...extra } } };
      const { run } = await expandWith(tpl, (_n, v) => one({ 'Fn::Sub': `{"p":"${v('Pw')}"}` }));
      expect((await run()).Resources!['Q']!.Properties).toEqual({ V: { 'Fn::Sub': '{"p":"${Pw}"}' } });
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
    { name: 'AllowedPattern', extra: { AllowedPattern: '[a-z0-9]{8}' } },
    { name: 'MaxLength', extra: { MaxLength: 8 } },
  ])('never sends a NoEcho Default constrained by $name', async ({ extra }) => {
    const Pw = { Type: 'String', NoEcho: true, Default: 'hunter22', ...extra };
    const { run, calls } = await expandWith({ ...LE, Parameters: { Pw } }, (_n, v) => ({
      Parameters: { Pw: { Type: 'String', NoEcho: true } },
      ...one(`token=${v('Pw')}`),
    }));
    const expanded = await run();
    expect(expanded.Resources!['Q']!.Properties).toEqual({
      V: { 'Fn::Join': ['', ['token=', { Ref: 'Pw' }]] },
    });
    expect(expanded.Parameters).toEqual({ Pw });
    expect(JSON.stringify(calls)).not.toContain('hunter22');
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

  it('sends every parameter of a nested template as a sentinel', async () => {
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
      V: { 'Fn::Join': ['', [{ Ref: 'Env' }, '-', { Ref: 'Size' }, '-', { Ref: 'Picked' }]] },
    });
    expect(calls[0]!.input['TemplateBody']).not.toContain('AllowedValues');
    const root = await expandWith(tpl, (_n, v) => one(v('Env')));
    expect((await root.run()).Resources!['Q']!.Properties).toEqual({ V: 'dev' });
    const notPassed = await expandWith(tpl, (_n, v) => one(v('Env')), { nested: new Set(['Size']) });
    expect((await notPassed.run()).Resources!['Q']!.Properties).toEqual({ V: 'dev' });
    const unknown = await expandWith(tpl, (_n, v) => one(v('Env')), { nested: 'unknown' });
    expect((await unknown.run()).Resources!['Q']!.Properties).toEqual({ V: { Ref: 'Env' } });
  });

  it('sends SAM the constrained value the parent passes', async () => {
    const Alias = { Type: 'String', Default: 'dev', AllowedValues: ['dev', 'prod'] };
    const tpl = { Transform: 'AWS::Serverless-2016-10-31', Resources: {}, Parameters: { Alias } };
    const given = { nested: new Set(['Alias']), nestedValues: new Map([['Alias', 'prod']]) };
    const { run } = await expandWith(tpl, (_n, v) => ({ Resources: { [`Fn${v('Alias')}`]: { Type: 'T' } } }), given);
    expect(Object.keys((await run()).Resources!)).toEqual(['Fnprod']);
    const unknown = await expandWith(tpl, (_n, v) => ({ Resources: { [`Fn${v('Alias')}`]: { Type: 'T' } } }), { nested: new Set(['Alias']) });
    await expect(unknown.run()).rejects.toThrow(/wrote the value of Alias into a key/);
  });

  it('refuses a stand-in another macro wrote where the deploy cannot place its value', async () => {
    const sam = { Transform: 'AWS::Serverless-2016-10-31', Resources: {} };
    const text = { ...sam, Parameters: { P: { Type: 'String' } } };
    const json = await expandWith(text, (_n, v) => one(`{"a":"${v('P')}"}`));
    expect((await json.run()).Resources!['Q']!.Properties).toEqual({
      V: { 'Fn::Join': ['', ['{"a":"', jsonTextNode({ Ref: 'P' }, 1), '"}']] },
    });
    const deep = await expandWith(text, (_n, v) => one(JSON.stringify({ a: JSON.stringify({ b: v('P') }) })));
    await expect(deep.run()).rejects.toThrow(/cannot escape the value/);
    const sub = await expandWith(text, (_n, v) => one({ 'Fn::Sub': `{"a":"${v('P')}","b":"x"}` }));
    await expect(sub.run()).rejects.toThrow(/cannot escape the value/);
    const list = { ...sam, Parameters: { P: { Type: 'CommaDelimitedList' } } };
    const joined = await expandWith(list, (_n, v) => one(`a,${v('P')}`));
    await expect(joined.run()).rejects.toThrow(/wrote list parameter P into the text/);
  });

  it('refuses a value derived from a Number parameter sentinel', async () => {
    const tpl = { ...LE, Parameters: { N: { Type: 'Number' } } };
    const { run } = await expandWith(tpl, (_n, v) => one(`x${v('N').slice(1, 12)}`));
    await expect(run()).rejects.toThrow(/derived from cdkd's transient expansion stack/);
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


  it.each([
    { def: { Type: 'String' }, sent: /^cdkdmx[0-9a-f]{16}p[0-9a-f]{16}x$/ },
    { def: { Type: 'Number' }, sent: /^9\d{14}$/ },
    { def: { Type: 'String', NoEcho: 'true', Default: 's3cret' }, sent: /^cdkdmx[0-9a-f]{16}p[0-9a-f]{16}x$/ },
    { def: { Type: 'Number', NoEcho: true, Default: 7 }, sent: /^9\d{14}$/ },
    { def: { Type: 'String', AllowedValues: ['a'] }, sent: /^cdkdmx[0-9a-f]{16}p[0-9a-f]{16}x$/ },
    { def: { Type: 'String', AllowedPattern: '.*' }, sent: /^cdkdmx[0-9a-f]{16}p[0-9a-f]{16}x$/ },
    { def: { Type: 'String', AllowedPattern: '[a-z]{3}' }, sent: /^cdkdmx[0-9a-f]{16}p[0-9a-f]{16}x$/ },
    { def: { Type: 'String', AllowedPattern: '(' }, sent: /^cdkdmx[0-9a-f]{16}p[0-9a-f]{16}x$/ },
    { def: { Type: 'Number', AllowedPattern: '.*' }, sent: /^9\d{14}$/ },
    { def: { Type: 'String', MaxLength: 5 }, sent: /^cdkdmx[0-9a-f]{16}p[0-9a-f]{16}x$/ },
    { def: { Type: 'Number', MinValue: 1 }, sent: /^9\d{14}$/ },
    { def: { Type: 'String', NoEcho: true, Default: 'x', MaxLength: 5 }, sent: /^cdkdmx[0-9a-f]{16}p[0-9a-f]{16}x$/ },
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

  it.each([
    ['List<Number>', 'CommaDelimitedList'],
    ['CommaDelimitedList', 'CommaDelimitedList'],
    ['List<String>', 'CommaDelimitedList'],
    ['AWS::EC2::VPC::Id', 'String'],
    ['List<AWS::EC2::Subnet::Id>', 'CommaDelimitedList'],
    ['AWS::SSM::Parameter::Name', 'String'],
    ['AWS::SSM::Parameter::Value<String>', 'String'],
    ['AWS::SSM::Parameter::Value<List<AWS::EC2::Subnet::Id>>', 'CommaDelimitedList'],
    ['AWS::SSM::Parameter::Value<List<>', 'String'],
    ['AWS::Made::Up::Type', 'String'],
  ])('sends a stand-in no declaration refuses for %s', async (type, plain) => {
    const tpl = {
      Transform: ['AWS::Serverless-2016-10-31'],
      Parameters: { P: { Type: type, AllowedPattern: 'x' } },
      Resources: {},
    };
    const list = plain === 'CommaDelimitedList';
    const { run, calls } = await expandWith(tpl, (_n, v) => one(list ? [v('P')] : v('P')));
    expect((await run()).Resources!['Q']!.Properties).toEqual({ V: { Ref: 'P' } });
    expect(JSON.parse(calls[0]!.input['TemplateBody'] as string)).toMatchObject({
      Parameters: { P: { Type: plain } },
    });
    expect(calls[0]!.input['TemplateBody']).not.toContain('AllowedPattern');
  });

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
