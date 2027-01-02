import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { clearReplicationProbeCache } from '../../../src/state/s3-replication-purge-gap.js';
/**
 * Issue [#2275](https://github.com/go-to-k/cdkd/issues/2275): the confirmation
 * prompt this file drives now REFUSES a non-interactive stdin
 * (`CdkdError` / `NON_INTERACTIVE_CONFIRM`, from the shared
 * `confirmOrRefuse` helper) instead of hanging on a `question` an EOF stdin
 * can never settle. Vitest's stdin is NOT a TTY, so every case that exercises
 * the PROMPT has to present as interactive; the refusal cases set it back.
 */
import { setStdinIsTty } from '../../stdin-tty.js';

const infoSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());
const errorSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: infoSpy,
    warn: warnSpy,
    error: errorSpy,
  }),
}));

const waitUpdateMock = vi.hoisted(() => vi.fn(async () => undefined));
const waitDeleteMock = vi.hoisted(() => vi.fn(async () => undefined));

// Type-only mirror of the FakeCommand shape constructed inside the vi.hoisted
// factory below. The concrete class lives in the hoisted closure (so it is
// available when vi.mock's factory runs), which is invisible to tsc at
// test-body scope; this alias lets the `send` mocks annotate `cmd` without
// reaching into that closure. Erased at runtime -> no TDZ interaction.
type FakeCommand = { readonly _name: string; readonly input: Record<string, unknown> };

const cfnCommands = vi.hoisted(() => {
  // Defined inside vi.hoisted so they are available when vi.mock's factory
  // is called (vi.mock is hoisted above the rest of the module).
  class FakeCommand {
    constructor(
      public readonly _name: string,
      public readonly input: Record<string, unknown>
    ) {}
  }
  return {
    DescribeStacksCommand: class extends FakeCommand {
      constructor(input: Record<string, unknown>) {
        super('DescribeStacks', input);
      }
    },
    GetTemplateCommand: class extends FakeCommand {
      constructor(input: Record<string, unknown>) {
        super('GetTemplate', input);
      }
    },
    UpdateStackCommand: class extends FakeCommand {
      constructor(input: Record<string, unknown>) {
        super('UpdateStack', input);
      }
    },
    DeleteStackCommand: class extends FakeCommand {
      constructor(input: Record<string, unknown>) {
        super('DeleteStack', input);
      }
    },
    DescribeStackResourcesCommand: class extends FakeCommand {
      constructor(input: Record<string, unknown>) {
        super('DescribeStackResources', input);
      }
    },
  };
});

vi.mock('@aws-sdk/client-cloudformation', () => ({
  CloudFormationClient: vi.fn(),
  DescribeStacksCommand: cfnCommands.DescribeStacksCommand,
  DescribeStackResourcesCommand: cfnCommands.DescribeStackResourcesCommand,
  GetTemplateCommand: cfnCommands.GetTemplateCommand,
  UpdateStackCommand: cfnCommands.UpdateStackCommand,
  DeleteStackCommand: cfnCommands.DeleteStackCommand,
  waitUntilStackUpdateComplete: waitUpdateMock,
  waitUntilStackDeleteComplete: waitDeleteMock,
}));

// S3 mocks for the >51,200-byte TemplateURL fallback path. The
// `s3SendCalls` array captures every command's `_name` + `input` so each
// test can assert the upload + delete sequence without re-mocking S3.
const s3SendCalls = vi.hoisted(
  () => [] as { name: string; input: Record<string, unknown> }[]
);
const s3DestroyMock = vi.hoisted(() => vi.fn());
const s3SendMock = vi.hoisted(() =>
  vi.fn(async (cmd: { _name: string; input: Record<string, unknown> }) => {
    s3SendCalls.push({ name: cmd._name, input: cmd.input });
    // One noncurrent body per key, plus the delete marker the bare
    // DeleteObject just wrote — the post-delete shape of issue #2346 site 7.
    if (cmd._name === 'ListObjectVersions') {
      // The delete marker goes under `DeleteMarkers`, which is where S3 puts
      // it; an earlier revision of this stub listed it under `Versions`, a
      // response shape S3 never produces. The helper merges the two arrays so
      // the assertions were unaffected, but "the post-delete shape" has to
      // actually be the post-delete shape.
      return {
        Versions: [{ Key: cmd.input['Prefix'], VersionId: 'v-body', IsLatest: false }],
        DeleteMarkers: [{ Key: cmd.input['Prefix'], VersionId: 'dm', IsLatest: true }],
        IsTruncated: false,
      };
    }
    return {};
  })
);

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
    // Issue #2346 site 7: `cleanup()` now also purges the transient template's
    // noncurrent versions (the state bucket is versioned). Omitting these two
    // from the mock is NOT neutral — the shared helper catches its own
    // construction failure and warns, so the purge would silently no-op and
    // every wire-sequence assertion below would keep asserting the PRE-FIX
    // sequence while reading as green.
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

const resolveBucketRegionMock = vi.hoisted(() => vi.fn(async () => 'eu-west-1'));
vi.mock('../../../src/utils/aws-region-resolver.js', () => ({
  resolveBucketRegion: resolveBucketRegionMock,
}));

const readlineQuestion = vi.hoisted(() => vi.fn<(p: string) => Promise<string>>());
const readlineClose = vi.hoisted(() => vi.fn());
vi.mock('node:readline/promises', () => ({
  createInterface: vi.fn(() => ({ question: readlineQuestion, close: readlineClose })),
}));

import {
  prepareCloudFormationStackRetirement,
  deleteRetiredCloudFormationStack,
  findReplacedCfnResources,
  RetainUpdateFailedError,
  SUPERSEDED_COPY_HINT,
  MANUAL_RETIREMENT_ROUTE,
  describeStackWaiterFailure,
  injectRetainPolicies,
  injectRetainPoliciesRecursive,
  getCloudFormationResourceTree,
  RecursiveRetainInjectionError,
  type CfnStackResourceTree,
} from '../../../src/cli/commands/retire-cfn-stack.js';

/**
 * The retirement as `cdkd import --migrate-from-cloudformation` drives it:
 * steps 1-3, then step 4 when the operator did not decline. The import writes
 * state between the two (issue #4873); these tests cover the CFn call
 * sequence, which the split does not change.
 */
async function retireCloudFormationStack(
  options: Parameters<typeof prepareCloudFormationStackRetirement>[0]
): ReturnType<typeof prepareCloudFormationStackRetirement> {
  const preparation = await prepareCloudFormationStackRetirement(options);
  if (preparation.outcome === 'ready') {
    await deleteRetiredCloudFormationStack(options.cfnStackName, options.cfnClient);
  }
  return preparation;
}

const UPDATED = { outcome: 'ready', templateUpdated: true } as const;
const NOT_UPDATED = { outcome: 'ready', templateUpdated: false } as const;

interface SendCall {
  name: string;
  input: Record<string, unknown>;
}

function buildCfnClient(
  responses: Partial<Record<string, unknown | (() => unknown)>>
): { client: { send: ReturnType<typeof vi.fn> }; calls: SendCall[] } {
  const calls: SendCall[] = [];
  const send = vi.fn(async (cmd: FakeCommand) => {
    calls.push({ name: cmd._name, input: cmd.input });
    const r = responses[cmd._name];
    if (typeof r === 'function') return (r as () => unknown)();
    if (r === undefined) {
      throw new Error(`Unexpected CFn command: ${cmd._name}`);
    }
    return r;
  });
  return { client: { send }, calls };
}

const TEMPLATE_NO_RETAIN = JSON.stringify({
  AWSTemplateFormatVersion: '2010-09-09',
  Resources: {
    Bucket: { Type: 'AWS::S3::Bucket', Properties: {} },
    Func: { Type: 'AWS::Lambda::Function', Properties: {} },
  },
});

const TEMPLATE_ALL_RETAIN = JSON.stringify({
  AWSTemplateFormatVersion: '2010-09-09',
  Resources: {
    Bucket: {
      Type: 'AWS::S3::Bucket',
      Properties: {},
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
    },
  },
});

let originalIsTTY: boolean | undefined;
beforeEach(() => {
  originalIsTTY = process.stdin.isTTY;
  setStdinIsTty(true);
});
afterEach(() => {
  setStdinIsTty(originalIsTTY);
});

import { holdInterrupts, lockInterruptGuardTestSeam } from '../../../src/state/lock-interrupt-guard.js';

describe('injectRetainPolicies', () => {
  it('adds DeletionPolicy and UpdateReplacePolicy on every resource', () => {
    // UpdateReplacePolicy: Retain keeps the copy a replacing Retain update
    // supersedes, so cdkd's own update never deletes a user's resource (#4873).
    const { body, modified } = injectRetainPolicies(TEMPLATE_NO_RETAIN, 'S');
    expect(modified).toBe(true);
    const parsed = JSON.parse(body);
    expect(parsed.Resources.Bucket.DeletionPolicy).toBe('Retain');
    expect(parsed.Resources.Bucket.UpdateReplacePolicy).toBe('Retain');
    expect(parsed.Resources.Func.DeletionPolicy).toBe('Retain');
    expect(parsed.Resources.Func.UpdateReplacePolicy).toBe('Retain');
  });

  it('overrides a source UpdateReplacePolicy: Delete, so the update cannot delete a replaced copy', () => {
    const tpl = JSON.stringify({
      Resources: {
        Doc: { Type: 'AWS::SSM::Document', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Delete' },
      },
    });
    const { body, modified } = injectRetainPolicies(tpl, 'S');
    expect(modified).toBe(true);
    expect(JSON.parse(body).Resources.Doc.UpdateReplacePolicy).toBe('Retain');
  });

  it('reports modified=false when every resource already has both policies', () => {
    const { modified } = injectRetainPolicies(TEMPLATE_ALL_RETAIN, 'S');
    expect(modified).toBe(false);
  });

  it('preserves a user-set DeletionPolicy: Retain (no spurious modified flag)', () => {
    const tpl = JSON.stringify({
      Resources: {
        Bucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' },
        Func: { Type: 'AWS::Lambda::Function' },
      },
    });
    const { body, modified } = injectRetainPolicies(tpl, 'S');
    expect(modified).toBe(true); // Func still needed mutation
    const parsed = JSON.parse(body);
    // Bucket policies untouched
    expect(parsed.Resources.Bucket.DeletionPolicy).toBe('Retain');
    expect(parsed.Resources.Func.DeletionPolicy).toBe('Retain');
  });

  it('overwrites a non-Retain DeletionPolicy (e.g. Delete) — that is the whole point', () => {
    const tpl = JSON.stringify({
      Resources: {
        Bucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Delete' },
      },
    });
    const { body, modified } = injectRetainPolicies(tpl, 'S');
    expect(modified).toBe(true);
    expect(JSON.parse(body).Resources.Bucket.DeletionPolicy).toBe('Retain');
  });

  it('accepts a YAML template body (CFn-aware codec preserves shorthand intrinsics)', () => {
    const { body, modified, format } = injectRetainPolicies(
      'Resources:\n  Bucket:\n    Type: AWS::S3::Bucket\n',
      'S'
    );
    expect(modified).toBe(true);
    expect(format).toBe('yaml');
    // YAML output retains YAML shape (key: value, not braces / quotes).
    expect(body).toContain('Type: AWS::S3::Bucket');
    expect(body).toContain('DeletionPolicy: Retain');
    expect(body).toContain('UpdateReplacePolicy: Retain');
  });

  it('throws on a body that is neither valid JSON nor valid YAML', () => {
    // Unbalanced flow-map inside a YAML block-collection — sniffs as
    // YAML (first byte is `a`, not `{` / `[`), then fails the YAML
    // parse with a clear syntax error.
    expect(() => injectRetainPolicies('a: { foo: bar', 'S')).toThrow(/not a valid CloudFormation/);
  });

  it('throws on a template with no Resources section', () => {
    expect(() => injectRetainPolicies(JSON.stringify({ Outputs: {} }), 'S'))
      .toThrow(/no Resources section/);
  });
});

describe('retireCloudFormationStack', () => {
  beforeEach(() => {
    // Issue #2447: the purge closes with a replication probe cached per
    // bucket for the process lifetime. Cleared so this file's command
    // streams do not depend on which test ran first.
    clearReplicationProbeCache();
    infoSpy.mockReset();
    warnSpy.mockReset();
    errorSpy.mockReset();
    waitUpdateMock.mockReset();
    waitUpdateMock.mockResolvedValue(undefined);
    waitDeleteMock.mockReset();
    waitDeleteMock.mockResolvedValue(undefined);
    readlineQuestion.mockReset();
    readlineClose.mockReset();
    s3SendCalls.length = 0;
    s3SendMock.mockClear();
    s3DestroyMock.mockClear();
    resolveBucketRegionMock.mockClear();
    resolveBucketRegionMock.mockResolvedValue('eu-west-1');
  });

  it('runs the full Describe → GetTemplate → UpdateStack → DeleteStack flow', async () => {
    const { client, calls } = buildCfnClient({
      DescribeStacks: {
        Stacks: [{ StackStatus: 'CREATE_COMPLETE', Capabilities: ['CAPABILITY_IAM'] }],
      },
      GetTemplate: { TemplateBody: TEMPLATE_NO_RETAIN },
      UpdateStack: { StackId: 'arn:aws:cloudformation:...' },
      DeleteStack: {},
    });

    const result = await retireCloudFormationStack({
      cfnStackName: 'MyStack',
      // Cast: the helper only uses .send().
      cfnClient: client as never,
      yes: true,
      stateBucket: 'test-state-bucket',
    });

    expect(result).toEqual(UPDATED);
    expect(calls.map((c) => c.name)).toEqual([
      'DescribeStacks',
      'GetTemplate',
      'UpdateStack',
      'DeleteStack',
    ]);
    // Capabilities forwarded.
    expect(calls[2]!.input['Capabilities']).toEqual(['CAPABILITY_IAM']);
    // TemplateBody contains both Retain policies on Bucket and Func.
    const updatedBody = String(calls[2]!.input['TemplateBody']);
    expect(updatedBody).toContain('"DeletionPolicy": "Retain"');
    expect(updatedBody).toContain('"UpdateReplacePolicy": "Retain"');
    expect(waitUpdateMock).toHaveBeenCalledTimes(1);
    expect(waitDeleteMock).toHaveBeenCalledTimes(1);
  });

  it('runs the full flow inline when the source template is small YAML', async () => {
    // Small YAML template that fits inline (51,200-byte limit). Mirrors
    // the JSON inline test above to cover the small-YAML branch.
    const smallYaml = 'Resources:\n  Bucket:\n    Type: AWS::S3::Bucket\n';
    const { client, calls } = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'CREATE_COMPLETE', Capabilities: [] }] },
      GetTemplate: { TemplateBody: smallYaml },
      UpdateStack: { StackId: 'arn:aws:cloudformation:...' },
      DeleteStack: {},
    });

    const result = await retireCloudFormationStack({
      cfnStackName: 'SmallYamlStack',
      cfnClient: client as never,
      yes: true,
      stateBucket: 'test-state-bucket',
    });

    expect(result).toEqual(UPDATED);
    expect(calls.map((c) => c.name)).toEqual([
      'DescribeStacks',
      'GetTemplate',
      'UpdateStack',
      'DeleteStack',
    ]);
    // Confirm inline path (TemplateBody set, no TemplateURL — no S3 upload).
    const updateCmd = calls.find((c) => c.name === 'UpdateStack')!;
    expect(updateCmd.input['TemplateBody']).toBeDefined();
    expect(updateCmd.input['TemplateURL']).toBeUndefined();
    // The body is the modified YAML (with Retain policies), NOT JSON.
    const body = String(updateCmd.input['TemplateBody']);
    expect(body.trimStart().startsWith('{')).toBe(false);
    expect(body).toContain('Type: AWS::S3::Bucket');
    expect(body).toContain('DeletionPolicy: Retain');
    expect(body).toContain('UpdateReplacePolicy: Retain');
    // S3 was NOT touched on the inline path.
    expect(s3SendCalls).toEqual([]);
  });

  it('forwards existing stack Parameters via UsePreviousValue on UpdateStack', async () => {
    // Real cdkd bug surfaced by the migrate-from-bare-cfn integ on
    // 2026-05-22 (that fixture was retired with `cdkd migrate`, issue #2572,
    // and this test is now the only guard on the behaviour): when
    // the source CFn stack has declared Parameters, UpdateStack without a
    // Parameters argument falls back to CFn template defaults. If a
    // parameter has no default the call validates-fails; if a parameter has
    // a default that differs from the current value, the metadata-only
    // Retain injection accidentally re-evaluates Fn::Sub references and
    // rolls back. The fix forwards each existing parameter via
    // UsePreviousValue: true so the retire is truly metadata-only.
    const { client, calls } = buildCfnClient({
      DescribeStacks: {
        Stacks: [
          {
            StackStatus: 'CREATE_COMPLETE',
            Capabilities: [],
            Parameters: [
              { ParameterKey: 'ResourceSuffix', ParameterValue: '0725000' },
              { ParameterKey: 'Environment', ParameterValue: 'integ' },
            ],
          },
        ],
      },
      GetTemplate: { TemplateBody: TEMPLATE_NO_RETAIN },
      UpdateStack: { StackId: 'arn:aws:cloudformation:...' },
      DeleteStack: {},
    });

    const result = await retireCloudFormationStack({
      cfnStackName: 'ParameterizedStack',
      cfnClient: client as never,
      yes: true,
      stateBucket: 'test-state-bucket',
    });

    expect(result).toEqual(UPDATED);
    const updateCmd = calls.find((c) => c.name === 'UpdateStack')!;
    expect(updateCmd.input['Parameters']).toEqual([
      { ParameterKey: 'ResourceSuffix', UsePreviousValue: true },
      { ParameterKey: 'Environment', UsePreviousValue: true },
    ]);
  });

  it('omits Parameters entirely when the source stack declared none', async () => {
    // A stack without Parameters should not surface an empty Parameters
    // array on UpdateStack — leave the field absent so the SDK does not
    // serialize Parameters: [] on the wire.
    const { client, calls } = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'CREATE_COMPLETE', Capabilities: [] }] },
      GetTemplate: { TemplateBody: TEMPLATE_NO_RETAIN },
      UpdateStack: { StackId: 'arn:aws:cloudformation:...' },
      DeleteStack: {},
    });

    await retireCloudFormationStack({
      cfnStackName: 'NoParamStack',
      cfnClient: client as never,
      yes: true,
      stateBucket: 'test-state-bucket',
    });

    const updateCmd = calls.find((c) => c.name === 'UpdateStack')!;
    expect(updateCmd.input['Parameters']).toBeUndefined();
  });

  it('skips UpdateStack when the template already has Retain everywhere', async () => {
    const { client, calls } = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'UPDATE_COMPLETE', Capabilities: [] }] },
      GetTemplate: { TemplateBody: TEMPLATE_ALL_RETAIN },
      DeleteStack: {},
    });

    const result = await retireCloudFormationStack({
      cfnStackName: 'AllRetainStack',
      cfnClient: client as never,
      yes: true,
      stateBucket: 'test-state-bucket',
    });

    expect(result).toEqual(NOT_UPDATED);
    expect(calls.map((c) => c.name)).toEqual(['DescribeStacks', 'GetTemplate', 'DeleteStack']);
    expect(waitUpdateMock).not.toHaveBeenCalled();
    expect(waitDeleteMock).toHaveBeenCalledTimes(1);
  });

  it('treats CFn "No updates are to be performed" as a successful skip', async () => {
    const { client, calls } = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'CREATE_COMPLETE', Capabilities: [] }] },
      GetTemplate: { TemplateBody: TEMPLATE_NO_RETAIN },
      UpdateStack: () => {
        throw new Error('ValidationError: No updates are to be performed.');
      },
      DeleteStack: {},
    });

    const result = await retireCloudFormationStack({
      cfnStackName: 'S',
      cfnClient: client as never,
      yes: true,
      stateBucket: 'test-state-bucket',
    });

    // No update completed, so CloudFormation replaced nothing and the caller
    // need not re-read the ids.
    expect(result).toEqual(NOT_UPDATED);
    // UpdateStack was attempted; waitUpdate should NOT have been called when CFn rejected.
    expect(calls.map((c) => c.name)).toEqual([
      'DescribeStacks',
      'GetTemplate',
      'UpdateStack',
      'DeleteStack',
    ]);
    expect(waitUpdateMock).not.toHaveBeenCalled();
    expect(waitDeleteMock).toHaveBeenCalledTimes(1);
  });

  it('errors when stack is in an in-progress state', async () => {
    const { client } = buildCfnClient({
      DescribeStacks: {
        Stacks: [{ StackStatus: 'UPDATE_IN_PROGRESS', Capabilities: [] }],
      },
    });

    await expect(
      retireCloudFormationStack({
        cfnStackName: 'X',
        cfnClient: client as never,
        yes: true,
        stateBucket: 'test-state-bucket',
      })
    ).rejects.toThrow(/UPDATE_IN_PROGRESS.*not a stable terminal state/);
  });

  it('errors with a clear message when stack does not exist', async () => {
    const { client } = buildCfnClient({
      DescribeStacks: { Stacks: [] },
    });

    await expect(
      retireCloudFormationStack({
        cfnStackName: 'GhostStack',
        cfnClient: client as never,
        yes: true,
        stateBucket: 'test-state-bucket',
      })
    ).rejects.toThrow(/'GhostStack' not found/);
  });

  it('cancels (no UpdateStack/DeleteStack) when user declines confirmation', async () => {
    const { client, calls } = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'CREATE_COMPLETE', Capabilities: [] }] },
      GetTemplate: { TemplateBody: TEMPLATE_NO_RETAIN },
    });
    readlineQuestion.mockResolvedValue('n');

    const result = await retireCloudFormationStack({
      cfnStackName: 'X',
      cfnClient: client as never,
      yes: false,
      stateBucket: 'test-state-bucket',
    });

    expect(result).toEqual({ outcome: 'cancelled' });
    expect(calls.map((c) => c.name)).toEqual(['DescribeStacks', 'GetTemplate']);
  });

  it('the confirmation prompt flattens control characters in the stack name and keeps its quotes', async () => {
    const { client } = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'CREATE_COMPLETE', Capabilities: [] }] },
      GetTemplate: { TemplateBody: TEMPLATE_NO_RETAIN },
    });
    readlineQuestion.mockResolvedValue('n');

    await retireCloudFormationStack({
      cfnStackName: 'X\n\x1b[2J',
      cfnClient: client as never,
      yes: false,
      stateBucket: 'test-state-bucket',
    });

    const prompt = readlineQuestion.mock.calls[0]?.[0] ?? '';
    expect(prompt).toContain("CloudFormation stack 'X ', and delete the stack");
    expect(prompt).not.toContain('\x1b');
  });

  /**
   * Issue [#2275](https://github.com/go-to-k/cdkd/issues/2275), the ROUTING
   * half. `tests/unit/cli/non-interactive-confirm-guards.test.ts` probes this
   * command's prompt HELPER directly (the `NON_INTERACTIVE_CONFIRM` code, the
   * refusal wording, the never-settling-question hang fence); what a
   * helper-level probe cannot see is whether the COMMAND's own call site
   * still reaches it, or has grown a second `readline.createInterface` of its
   * own. This case drives the real command path with no confirmation flag and
   * a non-TTY stdin, and asserts the refusal surfaces with nothing mutated.
   */
  it('REFUSES a non-interactive run, naming -y / --yes, before any UpdateStack', async () => {
    setStdinIsTty(undefined);
    const { client, calls } = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'CREATE_COMPLETE', Capabilities: [] }] },
      GetTemplate: { TemplateBody: TEMPLATE_NO_RETAIN },
    });

    // This entry point is called directly (no `withErrorHandling` in the
    // way), so the raw error is observable here as well as its message.
    const error = await retireCloudFormationStack({
      cfnStackName: 'X',
      cfnClient: client as never,
      yes: false,
      stateBucket: 'test-state-bucket',
    }).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe('NON_INTERACTIVE_CONFIRM');
    expect((error as Error).message).toContain(
      'The CloudFormation stack retirement confirmation prompt cannot run'
    );
    expect((error as Error).message).toContain('-y / --yes');
    expect(readlineQuestion).not.toHaveBeenCalled();
    // Refused after the read-only calls and before any mutation.
    expect(calls.map((c) => c.name)).toEqual(['DescribeStacks', 'GetTemplate']);
  });

  it('uploads to the state bucket and uses TemplateURL when the modified template exceeds 51,200 bytes', async () => {
    // Build a template whose Retain-injected re-serialization is comfortably
    // above the 51,200-byte inline limit. Padding lives in a non-special
    // property to avoid tripping any validation.
    const big = JSON.stringify({
      Resources: Object.fromEntries(
        Array.from({ length: 200 }, (_, i) => [
          `R${i}`,
          { Type: 'AWS::S3::Bucket', Properties: { Tag: 'x'.repeat(400) } },
        ])
      ),
    });
    const { client, calls } = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'CREATE_COMPLETE', Capabilities: [] }] },
      GetTemplate: { TemplateBody: big },
      UpdateStack: { StackId: 'arn:...' },
      DeleteStack: {},
    });

    const result = await retireCloudFormationStack({
      cfnStackName: 'BigStack',
      cfnClient: client as never,
      yes: true,
      stateBucket: 'state-bucket',
    });

    expect(result).toEqual(UPDATED);

    // S3: PutObject then DeleteObject — both against the cdkd state bucket
    // under the canonical migrate-tmp prefix.
    // The purge pair is part of `cleanup()`'s contract since issue #2346 site 7:
    // the state bucket is versioned, so the DeleteObject alone leaves the
    // uploaded template body readable by VersionId.
    expect(s3SendCalls.map((c) => c.name)).toEqual([
      'PutObject',
      'DeleteObject',
      'ListObjectVersions',
      'DeleteObjects',
      // Issue #2447: the purge closes by asking whether a replica kept what it
      // just removed. It fires HERE and not in every sibling suite because
      // this fixture's listing actually returns a noncurrent version -- the
      // probe is scoped to keys a body was really removed for.
      'GetBucketReplication',
    ]);
    const put = s3SendCalls[0]!;
    expect(put.input['Bucket']).toBe('state-bucket');
    expect(String(put.input['Key'])).toMatch(/^cdkd-migrate-tmp\/BigStack\/\d+\.json$/);
    expect(put.input['ContentType']).toBe('application/json');

    // UpdateStack should use TemplateURL (NOT TemplateBody) and the URL must
    // point at the bucket's actual region returned by resolveBucketRegion.
    const updateCmd = calls.find((c) => c.name === 'UpdateStack')!;
    expect(updateCmd.input['TemplateBody']).toBeUndefined();
    const url = String(updateCmd.input['TemplateURL']);
    expect(url).toMatch(
      /^https:\/\/state-bucket\.s3\.eu-west-1\.amazonaws\.com\/cdkd-migrate-tmp\/BigStack\/\d+\.json$/
    );
    // DeleteObject targets the same key uploaded by PutObject.
    expect(s3SendCalls[1]!.input['Key']).toBe(put.input['Key']);
    // Region resolution actually ran (cached or not).
    expect(resolveBucketRegionMock).toHaveBeenCalledWith('state-bucket', expect.anything());
  });

  it('uses a .yaml key suffix and YAML content-type when the source template is YAML', async () => {
    // Big YAML template — same shape as the JSON variant above but
    // written in YAML so the format-aware upload stamps `.yaml` /
    // `application/x-yaml` on the transient S3 object.
    const big =
      'Resources:\n' +
      Array.from({ length: 200 }, (_, i) =>
        `  R${i}:\n    Type: AWS::S3::Bucket\n    Properties:\n      Tag: ${'x'.repeat(400)}\n`
      ).join('');
    const { client, calls } = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'CREATE_COMPLETE', Capabilities: [] }] },
      GetTemplate: { TemplateBody: big },
      UpdateStack: { StackId: 'arn:...' },
      DeleteStack: {},
    });

    const result = await retireCloudFormationStack({
      cfnStackName: 'BigYamlStack',
      cfnClient: client as never,
      yes: true,
      stateBucket: 'state-bucket',
    });

    expect(result).toEqual(UPDATED);
    const put = s3SendCalls.find((c) => c.name === 'PutObject')!;
    expect(String(put.input['Key'])).toMatch(/^cdkd-migrate-tmp\/BigYamlStack\/\d+\.yaml$/);
    expect(put.input['ContentType']).toBe('application/x-yaml');
    const updateCmd = calls.find((c) => c.name === 'UpdateStack')!;
    const url = String(updateCmd.input['TemplateURL']);
    expect(url).toMatch(
      /^https:\/\/state-bucket\.s3\.eu-west-1\.amazonaws\.com\/cdkd-migrate-tmp\/BigYamlStack\/\d+\.yaml$/
    );
  });

  it('still deletes the uploaded template when UpdateStack fails (cleanup is in finally)', async () => {
    const big = JSON.stringify({
      Resources: Object.fromEntries(
        Array.from({ length: 200 }, (_, i) => [
          `R${i}`,
          { Type: 'AWS::S3::Bucket', Properties: { Tag: 'x'.repeat(400) } },
        ])
      ),
    });
    const { client } = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'CREATE_COMPLETE', Capabilities: [] }] },
      GetTemplate: { TemplateBody: big },
      UpdateStack: () => {
        throw new Error('AccessDenied: nope');
      },
    });

    await expect(
      retireCloudFormationStack({
        cfnStackName: 'BigFail',
        cfnClient: client as never,
        yes: true,
        stateBucket: 'state-bucket',
      })
    ).rejects.toThrow(/AccessDenied/);

    // Even though UpdateStack threw, the upload must have been deleted.
    // The purge pair is part of `cleanup()`'s contract since issue #2346 site 7:
    // the state bucket is versioned, so the DeleteObject alone leaves the
    // uploaded template body readable by VersionId.
    expect(s3SendCalls.map((c) => c.name)).toEqual([
      'PutObject',
      'DeleteObject',
      'ListObjectVersions',
      'DeleteObjects',
      // Issue #2447: the purge closes by asking whether a replica kept what it
      // just removed. It fires HERE and not in every sibling suite because
      // this fixture's listing actually returns a noncurrent version -- the
      // probe is scoped to keys a body was really removed for.
      'GetBucketReplication',
    ]);
    expect(s3DestroyMock).toHaveBeenCalled();
  });

  it('logs a warning instead of throwing when DeleteObject cleanup itself fails', async () => {
    const big = JSON.stringify({
      Resources: Object.fromEntries(
        Array.from({ length: 200 }, (_, i) => [
          `R${i}`,
          { Type: 'AWS::S3::Bucket', Properties: { Tag: 'x'.repeat(400) } },
        ])
      ),
    });
    s3SendMock.mockImplementation(async (cmd) => {
      s3SendCalls.push({ name: cmd._name, input: cmd.input });
      if (cmd._name === 'DeleteObject') throw new Error('S3 access denied on delete');
      return {};
    });
    const { client } = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'CREATE_COMPLETE', Capabilities: [] }] },
      GetTemplate: { TemplateBody: big },
      UpdateStack: { StackId: 'arn:...' },
      DeleteStack: {},
    });

    // The retire flow should still succeed — cleanup failure is best-effort.
    const result = await retireCloudFormationStack({
      cfnStackName: 'BigStack',
      cfnClient: client as never,
      yes: true,
      stateBucket: 'state-bucket',
    });
    expect(result).toEqual(UPDATED);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringMatching(/Failed to delete temporary template upload.*cdkd-migrate-tmp/)
    );
  });

  it('rejects templates over the 1 MB CloudFormation TemplateURL limit with a clear error', async () => {
    // Force injectRetainPolicies to produce a template larger than the
    // 1,048,576-byte TemplateURL ceiling. The exact size doesn't matter — we
    // just need the re-serialized output to exceed that.
    const huge = JSON.stringify({
      Resources: Object.fromEntries(
        Array.from({ length: 1500 }, (_, i) => [
          `R${i}`,
          { Type: 'AWS::S3::Bucket', Properties: { Tag: 'x'.repeat(800) } },
        ])
      ),
    });
    const { client } = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'CREATE_COMPLETE', Capabilities: [] }] },
      GetTemplate: { TemplateBody: huge },
    });

    await expect(
      retireCloudFormationStack({
        cfnStackName: 'HugeStack',
        cfnClient: client as never,
        yes: true,
        stateBucket: 'state-bucket',
      })
    ).rejects.toThrow(/exceeds the CloudFormation UpdateStack TemplateURL limit \(1048576\)/);
    // The same route, in the same order, as RetainUpdateFailedError (#4873).
    await expect(
      retireCloudFormationStack({
        cfnStackName: 'HugeStack',
        cfnClient: client as never,
        yes: true,
        stateBucket: 'state-bucket',
      })
    ).rejects.toThrow(MANUAL_RETIREMENT_ROUTE);

    // No S3 round-trips when we reject up front.
    expect(s3SendCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// PR for issue #464 — recursive nested-stack support tests
// ---------------------------------------------------------------------------

describe('injectRetainPolicies (skip rule for nested-stack rows)', () => {
  it('skips AWS::CloudFormation::Stack rows from Retain injection', () => {
    // Retain on a nested-stack row would tell CFn's parent DeleteStack to
    // NOT cascade-delete the child stack record — leaving a stranded
    // child stack on AWS. The recursive flow relies on this skip so
    // cascade-delete propagates into each child where the child's OWN
    // leaf resources are Retain-marked (preventing AWS resource deletion
    // without preventing CFn record cleanup).
    const tpl = JSON.stringify({
      Resources: {
        Bucket: { Type: 'AWS::S3::Bucket', Properties: {} },
        Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
      },
    });
    const { body, modified } = injectRetainPolicies(tpl, 'P');
    expect(modified).toBe(true);
    const parsed = JSON.parse(body);
    expect(parsed.Resources.Bucket.DeletionPolicy).toBe('Retain');
    expect(parsed.Resources.Bucket.UpdateReplacePolicy).toBe('Retain');
    // Child row stays untouched — no DeletionPolicy / UpdateReplacePolicy.
    expect(parsed.Resources.Child.DeletionPolicy).toBeUndefined();
    expect(parsed.Resources.Child.UpdateReplacePolicy).toBeUndefined();
  });
});

describe('getCloudFormationResourceTree', () => {
  beforeEach(() => {
    infoSpy.mockReset();
    warnSpy.mockReset();
    errorSpy.mockReset();
  });

  it('returns a single-node tree when the root has no nested children', async () => {
    const { client, calls } = buildCfnClient({
      DescribeStackResources: {
        StackResources: [
          { LogicalResourceId: 'B', PhysicalResourceId: 'b-phys', ResourceType: 'AWS::S3::Bucket' },
        ],
      },
    });
    const tree = await getCloudFormationResourceTree('Root', client as never);
    expect(tree.stackName).toBe('Root');
    expect(tree.physicalId).toBe('Root');
    expect([...tree.resources.entries()]).toEqual([['B', 'b-phys']]);
    expect(tree.nested.size).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it('walks a 3-level tree (parent → child → grandchild) recursively', async () => {
    const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid1';
    const grandchildArn = 'arn:aws:cloudformation:us-east-1:123:stack/Grandchild/uuid2';
    // Each level returns a different response based on StackName input.
    const responses: Record<string, { StackResources: unknown[] }> = {
      Root: {
        StackResources: [
          { LogicalResourceId: 'BucketA', PhysicalResourceId: 'a', ResourceType: 'AWS::S3::Bucket' },
          { LogicalResourceId: 'Child', PhysicalResourceId: childArn, ResourceType: 'AWS::CloudFormation::Stack' },
        ],
      },
      [childArn]: {
        StackResources: [
          { LogicalResourceId: 'BucketB', PhysicalResourceId: 'b', ResourceType: 'AWS::S3::Bucket' },
          { LogicalResourceId: 'Grandchild', PhysicalResourceId: grandchildArn, ResourceType: 'AWS::CloudFormation::Stack' },
        ],
      },
      [grandchildArn]: {
        StackResources: [
          { LogicalResourceId: 'BucketC', PhysicalResourceId: 'c', ResourceType: 'AWS::S3::Bucket' },
        ],
      },
    };
    const calls: { StackName: string }[] = [];
    const send = vi.fn(async (cmd: FakeCommand) => {
      const stackName = cmd.input['StackName'] as string;
      calls.push({ StackName: stackName });
      const r = responses[stackName];
      if (!r) throw new Error(`Unexpected DescribeStackResources for '${stackName}'`);
      return r;
    });
    const client = { send };

    const tree = await getCloudFormationResourceTree('Root', client as never);

    // 3 round-trips total (one per stack).
    expect(calls.map((c) => c.StackName).sort()).toEqual([childArn, grandchildArn, 'Root'].sort());
    expect(tree.stackName).toBe('Root');
    expect(tree.nested.size).toBe(1);
    const childNode = tree.nested.get('Child')!;
    expect(childNode.stackName).toBe(childArn);
    expect(childNode.physicalId).toBe(childArn);
    expect(childNode.nested.size).toBe(1);
    const grandNode = childNode.nested.get('Grandchild')!;
    expect(grandNode.stackName).toBe(grandchildArn);
    expect([...grandNode.resources.keys()]).toEqual(['BucketC']);
    expect(grandNode.nested.size).toBe(0);
  });

  it('fetches sibling children in parallel (single nesting level)', async () => {
    // Two children at the parent level: the walker should issue both
    // DescribeStackResources calls without serializing on the first.
    const childAArn = 'arn:aws:cloudformation:...:stack/A/u1';
    const childBArn = 'arn:aws:cloudformation:...:stack/B/u2';
    const inflight = { count: 0, max: 0 };
    const send = vi.fn(async (cmd: FakeCommand) => {
      const stackName = cmd.input['StackName'] as string;
      inflight.count++;
      inflight.max = Math.max(inflight.max, inflight.count);
      // Tiny delay so concurrency is observable on the counter.
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
      inflight.count--;
      if (stackName === 'Root') {
        return {
          StackResources: [
            { LogicalResourceId: 'A', PhysicalResourceId: childAArn, ResourceType: 'AWS::CloudFormation::Stack' },
            { LogicalResourceId: 'B', PhysicalResourceId: childBArn, ResourceType: 'AWS::CloudFormation::Stack' },
          ],
        };
      }
      return { StackResources: [] };
    });

    await getCloudFormationResourceTree('Root', { send } as never);
    expect(inflight.max).toBeGreaterThanOrEqual(2);
  });

  it('propagates child-level DescribeStackResources failures via Promise.all rejection', async () => {
    // Sibling children are fetched via `Promise.all` for parallelism —
    // if ANY child-level DescribeStackResources rejects, the rejection
    // must propagate out of the walker (caller's `cdkd import
    // --migrate-from-cloudformation` flow aborts before any state write
    // / Retain injection runs). Without this, a transient child-level
    // AWS failure would silently produce a partial tree and downstream
    // `validateNestedStackShape` would surface as a confusing
    // "BOnly was reported by AWS but the synth template only lists
    // AOnly" mismatch.
    const childAArn = 'arn:aws:cloudformation:...:stack/ChildA/uuid-a';
    const childBArn = 'arn:aws:cloudformation:...:stack/ChildB/uuid-b';
    const send = vi.fn(async (cmd: FakeCommand) => {
      const stackName = cmd.input['StackName'] as string;
      if (stackName === 'Root') {
        return {
          StackResources: [
            {
              LogicalResourceId: 'ChildA',
              PhysicalResourceId: childAArn,
              ResourceType: 'AWS::CloudFormation::Stack',
            },
            {
              LogicalResourceId: 'ChildB',
              PhysicalResourceId: childBArn,
              ResourceType: 'AWS::CloudFormation::Stack',
            },
          ],
        };
      }
      if (stackName === childAArn) {
        return { StackResources: [] };
      }
      if (stackName === childBArn) {
        throw new Error('AWS: ChildB disappeared');
      }
      throw new Error(`Unexpected DescribeStackResources for '${stackName}'`);
    });

    await expect(
      getCloudFormationResourceTree('Root', { send } as never)
    ).rejects.toThrow(/AWS: ChildB disappeared/);
  });
});

describe('injectRetainPoliciesRecursive', () => {
  beforeEach(() => {
    s3SendCalls.length = 0;
    s3SendMock.mockClear();
    s3DestroyMock.mockClear();
    resolveBucketRegionMock.mockClear();
    resolveBucketRegionMock.mockResolvedValue('eu-west-1');
  });

  it('flat (no nested children) → no GetTemplate / no S3 upload, modified template only', async () => {
    const tpl = JSON.stringify({
      Resources: { B: { Type: 'AWS::S3::Bucket', Properties: {} } },
    });
    const tree: CfnStackResourceTree = {
      stackName: 'P',
      physicalId: 'P',
      resources: new Map([['B', 'b']]),
      nested: new Map(),
    };
    const send = vi.fn();
    const result = await injectRetainPoliciesRecursive(tpl, 'P', tree, {
      cfnClient: { send } as never,
      stateBucket: 'state-bucket',
    });
    expect(send).not.toHaveBeenCalled();
    expect(s3SendCalls).toHaveLength(0);
    expect(result.cleanups).toHaveLength(0);
    expect(result.modified).toBe(true);
    const parsed = JSON.parse(result.body);
    expect(parsed.Resources.B.DeletionPolicy).toBe('Retain');
  });

  it('one nested child → GetTemplate on child, recursive injection, child upload, parent URL rewrite', async () => {
    const childArn = 'arn:aws:cloudformation:...:stack/Child/uuid';
    const parentBody = JSON.stringify({
      Resources: {
        ParentBucket: { Type: 'AWS::S3::Bucket' },
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'https://example.com/old-child.json' },
        },
      },
    });
    const childBody = JSON.stringify({
      Resources: { ChildBucket: { Type: 'AWS::S3::Bucket' } },
    });
    const tree: CfnStackResourceTree = {
      stackName: 'P',
      physicalId: 'P',
      resources: new Map([['ParentBucket', 'pb'], ['Child', childArn]]),
      nested: new Map([
        [
          'Child',
          {
            stackName: childArn,
            physicalId: childArn,
            resources: new Map([['ChildBucket', 'cb']]),
            nested: new Map(),
          },
        ],
      ]),
    };

    const cfnCalls: { name: string; StackName: string }[] = [];
    const send = vi.fn(async (cmd: FakeCommand) => {
      cfnCalls.push({ name: cmd._name, StackName: cmd.input['StackName'] as string });
      if (cmd._name === 'GetTemplate') return { TemplateBody: childBody };
      throw new Error(`Unexpected CFn command: ${cmd._name}`);
    });

    const result = await injectRetainPoliciesRecursive(parentBody, 'P', tree, {
      cfnClient: { send } as never,
      stateBucket: 'state-bucket',
    });

    // CFn: GetTemplate on the child (Original stage).
    expect(cfnCalls).toEqual([{ name: 'GetTemplate', StackName: childArn }]);
    // S3: one PutObject for the modified child body. cleanup callback
    // returned for the caller to drain in `finally`.
    const puts = s3SendCalls.filter((c) => c.name === 'PutObject');
    expect(puts).toHaveLength(1);
    expect(puts[0]!.input['Bucket']).toBe('state-bucket');
    expect(String(puts[0]!.input['Key'])).toContain('P__nested__Child');
    expect(result.cleanups).toHaveLength(1);

    // Parent body: Retain on ParentBucket, NOT on Child (skip rule),
    // TemplateURL rewritten to point at our uploaded child body.
    const parsedParent = JSON.parse(result.body);
    expect(parsedParent.Resources.ParentBucket.DeletionPolicy).toBe('Retain');
    expect(parsedParent.Resources.Child.DeletionPolicy).toBeUndefined();
    expect(parsedParent.Resources.Child.Properties.TemplateURL).toMatch(/^https:\/\//);
    expect(parsedParent.Resources.Child.Properties.TemplateURL).not.toBe(
      'https://example.com/old-child.json'
    );
    expect(result.modified).toBe(true);
  });

  it('depth-2 (parent → child → grandchild) → recursive injection on every level + grandchild upload + parent + child URL rewrites', async () => {
    // Verifies that the recursion goes more than one level deep — that is,
    // the child's own `injectRetainPoliciesRecursiveInternal` call walks
    // into ITS nested-stack rows the same way the root parent's call does.
    // Concretely: a depth-2 tree (P → Child → Grandchild) should produce
    // (a) two `GetTemplate` round-trips (child + grandchild), (b) two
    // PutObject uploads (modified child body + modified grandchild body),
    // (c) Retain injected on every non-nested-stack resource at every
    // level, (d) `TemplateURL` rewritten on the parent's Child row AND
    // on the child's Grandchild row.
    const childArn = 'arn:aws:cloudformation:...:stack/Child/uuid-c';
    const grandchildArn = 'arn:aws:cloudformation:...:stack/Grandchild/uuid-g';
    const parentBody = JSON.stringify({
      Resources: {
        ParentBucket: { Type: 'AWS::S3::Bucket' },
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'https://example.com/old-child.json' },
        },
      },
    });
    const childBody = JSON.stringify({
      Resources: {
        ChildBucket: { Type: 'AWS::S3::Bucket' },
        Grandchild: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'https://example.com/old-grandchild.json' },
        },
      },
    });
    const grandchildBody = JSON.stringify({
      Resources: { GrandchildBucket: { Type: 'AWS::S3::Bucket' } },
    });
    const tree: CfnStackResourceTree = {
      stackName: 'P',
      physicalId: 'P',
      resources: new Map([['ParentBucket', 'pb'], ['Child', childArn]]),
      nested: new Map([
        [
          'Child',
          {
            stackName: childArn,
            physicalId: childArn,
            resources: new Map([['ChildBucket', 'cb'], ['Grandchild', grandchildArn]]),
            nested: new Map([
              [
                'Grandchild',
                {
                  stackName: grandchildArn,
                  physicalId: grandchildArn,
                  resources: new Map([['GrandchildBucket', 'gb']]),
                  nested: new Map(),
                },
              ],
            ]),
          },
        ],
      ]),
    };

    const cfnCalls: { name: string; StackName: string }[] = [];
    const send = vi.fn(async (cmd: FakeCommand) => {
      cfnCalls.push({ name: cmd._name, StackName: cmd.input['StackName'] as string });
      if (cmd._name === 'GetTemplate') {
        const stackName = cmd.input['StackName'];
        if (stackName === childArn) return { TemplateBody: childBody };
        if (stackName === grandchildArn) return { TemplateBody: grandchildBody };
      }
      throw new Error(`Unexpected CFn command: ${cmd._name}(${JSON.stringify(cmd.input)})`);
    });

    const result = await injectRetainPoliciesRecursive(parentBody, 'P', tree, {
      cfnClient: { send } as never,
      stateBucket: 'state-bucket',
    });

    // CFn: one GetTemplate per nesting level (child + grandchild). Order
    // doesn't matter for correctness, but the existing depth-1 test
    // pins order so we do too — depth-first: child first, then
    // grandchild (which is awaited inside the child's recursion).
    expect(cfnCalls.map((c) => c.name)).toEqual(['GetTemplate', 'GetTemplate']);
    expect(cfnCalls.map((c) => c.StackName).sort()).toEqual([childArn, grandchildArn].sort());

    // S3: one PutObject per uploaded transient (modified child body +
    // modified grandchild body).
    const puts = s3SendCalls.filter((c) => c.name === 'PutObject');
    expect(puts).toHaveLength(2);
    const keys = puts.map((p) => String(p.input['Key']));
    expect(keys.some((k) => k.includes('__nested__Child'))).toBe(true);
    expect(keys.some((k) => k.includes('__nested__Grandchild'))).toBe(true);
    // Caller receives 2 cleanup callbacks to drain in `finally`.
    expect(result.cleanups).toHaveLength(2);

    // Parent body: Retain on ParentBucket, NOT on Child (skip rule),
    // TemplateURL on the Child row rewritten away from the original.
    const parsedParent = JSON.parse(result.body);
    expect(parsedParent.Resources.ParentBucket.DeletionPolicy).toBe('Retain');
    expect(parsedParent.Resources.ParentBucket.UpdateReplacePolicy).toBe('Retain');
    expect(parsedParent.Resources.Child.DeletionPolicy).toBeUndefined();
    expect(parsedParent.Resources.Child.UpdateReplacePolicy).toBeUndefined();
    expect(parsedParent.Resources.Child.Properties.TemplateURL).toMatch(/^https:\/\//);
    expect(parsedParent.Resources.Child.Properties.TemplateURL).not.toBe(
      'https://example.com/old-child.json'
    );

    // Child body inside the uploaded transient: Retain on ChildBucket,
    // NOT on Grandchild (skip rule), TemplateURL on the Grandchild row
    // rewritten away from the original.
    const childPut = puts.find((p) => String(p.input['Key']).includes('__nested__Child'))!;
    const parsedChild = JSON.parse(childPut.input['Body'] as string);
    expect(parsedChild.Resources.ChildBucket.DeletionPolicy).toBe('Retain');
    expect(parsedChild.Resources.ChildBucket.UpdateReplacePolicy).toBe('Retain');
    expect(parsedChild.Resources.Grandchild.DeletionPolicy).toBeUndefined();
    expect(parsedChild.Resources.Grandchild.UpdateReplacePolicy).toBeUndefined();
    expect(parsedChild.Resources.Grandchild.Properties.TemplateURL).toMatch(/^https:\/\//);
    expect(parsedChild.Resources.Grandchild.Properties.TemplateURL).not.toBe(
      'https://example.com/old-grandchild.json'
    );

    // Grandchild body inside the uploaded transient: Retain on
    // GrandchildBucket (leaf-level Retain injection at depth 2).
    const grandchildPut = puts.find((p) =>
      String(p.input['Key']).includes('__nested__Grandchild')
    )!;
    const parsedGrandchild = JSON.parse(grandchildPut.input['Body'] as string);
    expect(parsedGrandchild.Resources.GrandchildBucket.DeletionPolicy).toBe('Retain');
    expect(parsedGrandchild.Resources.GrandchildBucket.UpdateReplacePolicy).toBe('Retain');

    expect(result.modified).toBe(true);
  });

  it('rejects when modified nested-stack template exceeds the 1 MB CloudFormation TemplateURL limit', async () => {
    // Defensive guard against a 1 MB+ child template — the
    // CloudFormation `TemplateURL` ceiling is structurally non-negotiable,
    // so the recursive flow must reject up front before any S3 upload
    // happens (a transient over 1 MB would be a wasted round-trip we
    // couldn't submit anyway, AND the size check must precede the
    // upload so `cleanups` carries 0 entries on the rejection path).
    const childArn = 'arn:aws:cloudformation:...:stack/Child/uuid-big';
    const parentBody = JSON.stringify({
      Resources: {
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'x' },
        },
      },
    });
    // Pad the child template so the post-Retain-injection body crosses
    // 1 MB. The `Description` field is forwarded verbatim through the
    // CFn parse/stringify roundtrip, so stuffing 1.1 MB of `a`s in
    // Properties.Description guarantees overflow.
    const padding = 'a'.repeat(1_100_000);
    const childBody = JSON.stringify({
      Resources: {
        Bucket: { Type: 'AWS::S3::Bucket', Properties: { Description: padding } },
      },
    });
    const tree: CfnStackResourceTree = {
      stackName: 'P',
      physicalId: 'P',
      resources: new Map([['Child', childArn]]),
      nested: new Map([
        [
          'Child',
          {
            stackName: childArn,
            physicalId: childArn,
            resources: new Map([['Bucket', 'b']]),
            nested: new Map(),
          },
        ],
      ]),
    };
    const send = vi.fn(async (cmd: FakeCommand) => {
      if (cmd._name === 'GetTemplate') return { TemplateBody: childBody };
      throw new Error(`Unexpected CFn command: ${cmd._name}`);
    });

    let thrown: unknown;
    try {
      await injectRetainPoliciesRecursive(parentBody, 'P', tree, {
        cfnClient: { send } as never,
        stateBucket: 'state-bucket',
      });
    } catch (err) {
      thrown = err;
    }

    // Wrapped in RecursiveRetainInjectionError so caller's `finally` can
    // still drain whatever cleanups accumulated (zero in this case, since
    // the size check fires BEFORE the upload).
    expect(thrown).toBeInstanceOf(RecursiveRetainInjectionError);
    const err = thrown as RecursiveRetainInjectionError;
    expect(err.message).toMatch(/exceeds the CloudFormation TemplateURL limit/);
    expect(err.cleanups).toHaveLength(0);
    // No PutObject ever issued — the size guard runs before upload.
    expect(s3SendCalls.filter((c) => c.name === 'PutObject')).toHaveLength(0);
  });

  it('throws RecursiveRetainInjectionError carrying partial cleanups on mid-walk failure', async () => {
    // Two children at the parent level; we let the first child succeed
    // (1 transient upload accumulated), then fail GetTemplate on the
    // second. The thrown error must carry that one accumulated cleanup
    // so the caller's finally can reap it.
    const child1Arn = 'arn:aws:cloudformation:...:stack/C1/u1';
    const child2Arn = 'arn:aws:cloudformation:...:stack/C2/u2';
    const parentBody = JSON.stringify({
      Resources: {
        C1: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
        C2: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'y' } },
      },
    });
    const child1Body = JSON.stringify({ Resources: { B: { Type: 'AWS::S3::Bucket' } } });
    const tree: CfnStackResourceTree = {
      stackName: 'P',
      physicalId: 'P',
      resources: new Map([['C1', child1Arn], ['C2', child2Arn]]),
      nested: new Map([
        ['C1', { stackName: child1Arn, physicalId: child1Arn, resources: new Map(), nested: new Map() }],
        ['C2', { stackName: child2Arn, physicalId: child2Arn, resources: new Map(), nested: new Map() }],
      ]),
    };
    let callIdx = 0;
    const send = vi.fn(async (cmd: FakeCommand) => {
      callIdx++;
      if (cmd._name !== 'GetTemplate') throw new Error('unexpected');
      if (callIdx === 1) return { TemplateBody: child1Body };
      throw new Error('AWS: child2 disappeared');
    });

    let thrown: unknown;
    try {
      await injectRetainPoliciesRecursive(parentBody, 'P', tree, {
        cfnClient: { send } as never,
        stateBucket: 'state-bucket',
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(RecursiveRetainInjectionError);
    const err = thrown as RecursiveRetainInjectionError;
    // C1's transient upload accumulated before C2 failed.
    expect(err.cleanups.length).toBeGreaterThanOrEqual(1);
  });
});

describe('retireCloudFormationStack (nested-stack-aware path)', () => {
  beforeEach(() => {
    infoSpy.mockReset();
    warnSpy.mockReset();
    errorSpy.mockReset();
    waitUpdateMock.mockReset();
    waitUpdateMock.mockResolvedValue(undefined);
    waitDeleteMock.mockReset();
    waitDeleteMock.mockResolvedValue(undefined);
    readlineQuestion.mockReset();
    readlineClose.mockReset();
    s3SendCalls.length = 0;
    s3SendMock.mockClear();
    s3DestroyMock.mockClear();
    resolveBucketRegionMock.mockClear();
    resolveBucketRegionMock.mockResolvedValue('eu-west-1');
  });

  it('uses caller-supplied resourceTree for the recursive walk (no extra DescribeStackResources)', async () => {
    const childArn = 'arn:aws:cloudformation:...:stack/Child/uuid';
    const parentBody = JSON.stringify({
      Resources: {
        P: { Type: 'AWS::S3::Bucket' },
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'https://old/child.json' },
        },
      },
    });
    const childBody = JSON.stringify({
      Resources: { C: { Type: 'AWS::S3::Bucket' } },
    });
    const tree: CfnStackResourceTree = {
      stackName: 'Parent',
      physicalId: 'Parent',
      resources: new Map([['P', 'p'], ['Child', childArn]]),
      nested: new Map([
        [
          'Child',
          {
            stackName: childArn,
            physicalId: childArn,
            resources: new Map([['C', 'c']]),
            nested: new Map(),
          },
        ],
      ]),
    };

    // Track ALL CFn calls. We expect NO DescribeStackResources because
    // the caller pre-built the tree.
    const cfnCalls: { name: string }[] = [];
    const send = vi.fn(async (cmd: FakeCommand) => {
      cfnCalls.push({ name: cmd._name });
      if (cmd._name === 'DescribeStacks') {
        return { Stacks: [{ StackStatus: 'CREATE_COMPLETE', Capabilities: [] }] };
      }
      if (cmd._name === 'GetTemplate') {
        // First GetTemplate is for the parent; second is for the child.
        return { TemplateBody: cfnCalls.filter((c) => c.name === 'GetTemplate').length === 1 ? parentBody : childBody };
      }
      if (cmd._name === 'UpdateStack') return { StackId: 'arn' };
      if (cmd._name === 'DeleteStack') return {};
      throw new Error(`Unexpected: ${cmd._name}`);
    });

    const result = await retireCloudFormationStack({
      cfnStackName: 'Parent',
      cfnClient: { send } as never,
      yes: true,
      stateBucket: 'state-bucket',
      resourceTree: tree,
    });

    expect(result).toEqual(UPDATED);
    // Sequence: DescribeStacks → GetTemplate(parent) → GetTemplate(child)
    // → UpdateStack(parent) → DeleteStack(parent). No DescribeStackResources.
    expect(cfnCalls.map((c) => c.name)).toEqual([
      'DescribeStacks',
      'GetTemplate',
      'GetTemplate',
      'UpdateStack',
      'DeleteStack',
    ]);
    // Child template body was uploaded to S3 + deleted at end (cleanup
    // happens in `retireCloudFormationStack`'s finally).
    const puts = s3SendCalls.filter((c) => c.name === 'PutObject');
    const deletes = s3SendCalls.filter((c) => c.name === 'DeleteObject');
    expect(puts).toHaveLength(1);
    expect(deletes).toHaveLength(1);
  });

  // The TWIN of the test above, and the only thing fencing the lazy arm at
  // `retire-cfn-stack/prepare.ts`'s `resourceTree ?? (await
  // getCloudFormationResourceTree(...))`. Issue #2572 removed `cdkd migrate`,
  // which was the only caller that omitted `resourceTree` -- `cdkd import`'s
  // migration path always supplies it -- so the arm survives on its CONTRACT
  // (`resourceTree` is optional, and omitting it must stay correct) rather
  // than on a production caller. A contract with no test is a comment, so the
  // case is written here rather than the arm being deleted.
  //
  // The discriminator is the CFn call SEQUENCE, not the outcome: the
  // caller-supplied twin above asserts NO `DescribeStackResources`, and this
  // one asserts the two the lazy walk must issue, BY TARGET (the parent, then
  // the child's physical id). An outcome-only assertion would pass with the
  // recursion skipped entirely, which is precisely the failure that would let
  // a nested parent be retired without Retain reaching its children -- and
  // asserting only the COUNT left a wrong-target recursion green under probe,
  // which is why the targets are named.
  it('builds the tree lazily when the caller omits resourceTree, and still recurses into children', async () => {
    const childArn = 'arn:aws:cloudformation:...:stack/Child/uuid';
    const parentBody = JSON.stringify({
      Resources: {
        P: { Type: 'AWS::S3::Bucket' },
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'https://old/child.json' },
        },
      },
    });
    const childBody = JSON.stringify({
      Resources: { C: { Type: 'AWS::S3::Bucket' } },
    });

    const cfnCalls: { name: string; stackName: unknown }[] = [];
    const send = vi.fn(async (cmd: FakeCommand) => {
      cfnCalls.push({ name: cmd._name, stackName: cmd.input['StackName'] });
      if (cmd._name === 'DescribeStacks') {
        return { Stacks: [{ StackStatus: 'CREATE_COMPLETE', Capabilities: [] }] };
      }
      if (cmd._name === 'DescribeStackResources') {
        // Bodies are returned by call ORDINAL, but the TARGETS are asserted
        // below by `StackName`. Ordinal alone was NOT enough: a probe that
        // made the recursion descend into the wrong physical id left this
        // case GREEN, because an ordinal-keyed mock hands back the right body
        // whatever it was asked for.
        const n = cfnCalls.filter((c) => c.name === 'DescribeStackResources').length;
        return n === 1
          ? {
              StackResources: [
                { LogicalResourceId: 'P', PhysicalResourceId: 'p', ResourceType: 'AWS::S3::Bucket' },
                {
                  LogicalResourceId: 'Child',
                  PhysicalResourceId: childArn,
                  ResourceType: 'AWS::CloudFormation::Stack',
                },
              ],
            }
          : {
              StackResources: [
                { LogicalResourceId: 'C', PhysicalResourceId: 'c', ResourceType: 'AWS::S3::Bucket' },
              ],
            };
      }
      if (cmd._name === 'GetTemplate') {
        return {
          TemplateBody:
            cfnCalls.filter((c) => c.name === 'GetTemplate').length === 1 ? parentBody : childBody,
        };
      }
      if (cmd._name === 'UpdateStack') return { StackId: 'arn' };
      if (cmd._name === 'DeleteStack') return {};
      throw new Error(`Unexpected: ${cmd._name}`);
    });

    const result = await retireCloudFormationStack({
      cfnStackName: 'Parent',
      cfnClient: { send } as never,
      yes: true,
      stateBucket: 'state-bucket',
      // resourceTree deliberately OMITTED -- this is the case under test.
    });

    expect(result).toEqual(UPDATED);
    // TWO DescribeStackResources, AND against the right targets: the parent
    // first, then the child's physical id. The COUNT says the child was
    // visited; the NAMES say it was the right child. One call would mean the
    // child was never visited and its resources never got
    // `DeletionPolicy: Retain` before the parent-side DeleteStack cascade.
    expect(
      cfnCalls.filter((c) => c.name === 'DescribeStackResources').map((c) => c.stackName)
    ).toEqual(['Parent', childArn]);
    // Both templates were fetched and the child body was staged + cleaned up,
    // matching the caller-supplied twin's end state exactly.
    expect(cfnCalls.filter((c) => c.name === 'GetTemplate')).toHaveLength(2);
    expect(s3SendCalls.filter((c) => c.name === 'PutObject')).toHaveLength(1);
    expect(s3SendCalls.filter((c) => c.name === 'DeleteObject')).toHaveLength(1);
  });

  it('throws on resourceTree.stackName / cfnStackName mismatch up front', async () => {
    const tree: CfnStackResourceTree = {
      stackName: 'WrongName',
      physicalId: 'WrongName',
      resources: new Map(),
      nested: new Map(),
    };
    await expect(
      retireCloudFormationStack({
        cfnStackName: 'Right',
        cfnClient: { send: vi.fn() } as never,
        yes: true,
        stateBucket: 'state-bucket',
        resourceTree: tree,
      })
    ).rejects.toThrow(/resourceTree.stackName='WrongName' does not match cfnStackName='Right'/);
  });

  /**
   * A parent whose ONE nested child forces a transient child-template upload
   * before the confirmation prompt is reached.
   *
   * Shared by the two cases below because they differ ONLY in how the
   * confirmation gate is left — a declined `n` versus a non-interactive
   * REFUSAL — and that difference is the whole subject. Duplicating the
   * fixture would let one arm's tree drift from the other's and quietly stop
   * being a comparison.
   */
  function buildNestedUploadFixture(): ReturnType<typeof buildCfnClient> & {
    tree: CfnStackResourceTree;
  } {
    const childArn = 'arn:aws:cloudformation:...:stack/Child/uuid';
    const parentBody = JSON.stringify({
      Resources: {
        P: { Type: 'AWS::S3::Bucket', Properties: {} },
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'https://old/child.json' },
        },
      },
    });
    const childBody = JSON.stringify({
      Resources: { C: { Type: 'AWS::S3::Bucket', Properties: {} } },
    });
    const tree: CfnStackResourceTree = {
      stackName: 'Parent',
      physicalId: 'Parent',
      resources: new Map([
        ['P', 'p'],
        ['Child', childArn],
      ]),
      nested: new Map([
        [
          'Child',
          {
            stackName: childArn,
            physicalId: childArn,
            resources: new Map([['C', 'c']]),
            nested: new Map(),
          },
        ],
      ]),
    };
    const built = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'CREATE_COMPLETE', Capabilities: [] }] },
      // First GetTemplate = parent, second = child. The recursive walk
      // pre-fetches both BEFORE the prompt fires.
      GetTemplate: (() => {
        let n = 0;
        return () => ({ TemplateBody: ++n === 1 ? parentBody : childBody });
      })(),
    });
    return { ...built, tree };
  }

  /** Every transient upload was reaped: at least one PutObject, all deleted. */
  function expectUploadsDrained(): void {
    const puts = s3SendCalls.filter((c) => c.name === 'PutObject');
    const deletes = s3SendCalls.filter((c) => c.name === 'DeleteObject');
    expect(puts.length).toBeGreaterThanOrEqual(1);
    expect(deletes.length).toBe(puts.length);
  }

  it('drains nested-template uploads when the user cancels at the confirmation prompt', async () => {
    // Regression for the code-reviewer-flagged leak on PR #564:
    // when `injectRetainPoliciesRecursive` had already uploaded one or
    // more transient child-template bodies BEFORE the interactive
    // confirmation prompt fired, a user `n` answer would return
    // `outcome: 'cancelled'` without draining the cleanups — leaking
    // S3 objects under the `cdkd-migrate-tmp/` prefix.
    const { client, tree } = buildNestedUploadFixture();
    // User declines the prompt.
    readlineQuestion.mockResolvedValue('n');

    const result = await retireCloudFormationStack({
      cfnStackName: 'Parent',
      cfnClient: client as never,
      yes: false,
      stateBucket: 'state-bucket',
      resourceTree: tree,
    });

    expect(result).toEqual({ outcome: 'cancelled' });
    // Child template was uploaded (PutObject) AND deleted (DeleteObject)
    // — the cancel path must reap the leak before returning.
    expectUploadsDrained();
  });

  /**
   * The SAME leak, on the REFUSAL exit rather than the decline exit.
   *
   * The decline branch's own drain does not cover this one: issue #2275's
   * guard THROWS out of `confirmPrompt`, so the `if (!ok)` body never runs,
   * the recursive walk's `catch` has already been left, and the
   * post-`UpdateStack` `finally` is further down. Before the fix a non-TTY
   * `cdkd import --migrate-from-cloudformation` on a nested stack left the
   * child bodies under `cdkd-migrate-tmp/` in the state bucket forever, with
   * no command that ever reaps them.
   *
   * Deliberately asserts the DRAIN and not merely the refusal — the routing
   * case above already fences the refusal, and would stay green with the
   * leak.
   */
  it('drains nested-template uploads when the prompt REFUSES a non-interactive stdin', async () => {
    setStdinIsTty(undefined);
    const { client, tree } = buildNestedUploadFixture();

    const error = await retireCloudFormationStack({
      cfnStackName: 'Parent',
      cfnClient: client as never,
      yes: false,
      stateBucket: 'state-bucket',
      resourceTree: tree,
    }).catch((e: unknown) => e);

    // The refusal still propagates — the drain must not swallow it.
    expect((error as { code?: string }).code).toBe('NON_INTERACTIVE_CONFIRM');
    expect(readlineQuestion).not.toHaveBeenCalled();
    expectUploadsDrained();
  });

  it('sends no UpdateStack after an interrupt, and drains the uploads (#10004)', async () => {
    const { client, tree, calls } = buildNestedUploadFixture();
    const others = process.listeners('SIGINT');
    process.removeAllListeners('SIGINT');
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    lockInterruptGuardTestSeam.deliver = () => undefined;
    const hold = holdInterrupts();
    try {
      process.emit('SIGINT', 'SIGINT');
      await expect(
        retireCloudFormationStack({
          cfnStackName: 'Parent',
          cfnClient: client as never,
          yes: true,
          stateBucket: 'state-bucket',
          resourceTree: tree,
        })
      ).rejects.toThrow('The CloudFormation stack was not changed');
      expect(calls.map((c) => c.name)).toContain('GetTemplate');
      expect(calls.map((c) => c.name)).not.toContain('UpdateStack');
      expectUploadsDrained();
    } finally {
      hold.end();
      await new Promise((done) => setImmediate(done));
      delete lockInterruptGuardTestSeam.deliver;
      vi.mocked(process.stderr.write).mockRestore();
      for (const listener of others) process.on('SIGINT', listener);
    }
  });
});

describe('prepareCloudFormationStackRetirement / deleteRetiredCloudFormationStack (issue #4873)', () => {
  beforeEach(() => {
    clearReplicationProbeCache();
    waitUpdateMock.mockReset();
    waitUpdateMock.mockResolvedValue(undefined);
    waitDeleteMock.mockReset();
    waitDeleteMock.mockResolvedValue(undefined);
  });

  it('stops after the Retain update: no DeleteStack until the caller asks for it', async () => {
    // The caller writes cdkd state between the two halves, from ids it
    // re-reads after this update; a DeleteStack here would retire the stack
    // before that state exists.
    const { client, calls } = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'CREATE_COMPLETE' }] },
      GetTemplate: { TemplateBody: TEMPLATE_NO_RETAIN },
      UpdateStack: { StackId: 'arn' },
      DeleteStack: {},
    });
    const result = await prepareCloudFormationStackRetirement({
      cfnStackName: 'S',
      cfnClient: client as never,
      yes: true,
      stateBucket: 'b',
    });
    expect(result).toEqual(UPDATED);
    expect(calls.map((c) => c.name)).toEqual(['DescribeStacks', 'GetTemplate', 'UpdateStack']);
    expect(waitDeleteMock).not.toHaveBeenCalled();

    await deleteRetiredCloudFormationStack('S', client as never);
    expect(calls.map((c) => c.name).at(-1)).toBe('DeleteStack');
    expect(calls.at(-1)!.input).toEqual({ StackName: 'S' });
    expect(waitDeleteMock).toHaveBeenCalledTimes(1);
  });

  it('claims cdkd manages every resource only when the import left none unmanaged (#7402)', async () => {
    infoSpy.mockReset();
    warnSpy.mockReset();
    const { client } = buildCfnClient({ DeleteStack: {} });
    await deleteRetiredCloudFormationStack('S', client as never);
    expect(infoSpy.mock.calls.flat().join('\n')).toContain(
      'AWS resources are now solely managed by cdkd.'
    );
    expect(warnSpy).not.toHaveBeenCalled();

    infoSpy.mockReset();
    await deleteRetiredCloudFormationStack('S', client as never, 2);
    const warned = warnSpy.mock.calls.flat().join('\n');
    expect(warned).toContain(
      '2 resource(s) it held have no cdkd record (warned above) and are managed by neither CloudFormation nor cdkd'
    );
    expect(infoSpy.mock.calls.flat().join('\n')).not.toContain('solely managed by cdkd.');
  });

  it('reports templateUpdated=false only when no update completed', async () => {
    const { client } = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'CREATE_COMPLETE' }] },
      GetTemplate: { TemplateBody: TEMPLATE_ALL_RETAIN },
    });
    const result = await prepareCloudFormationStackRetirement({
      cfnStackName: 'S',
      cfnClient: client as never,
      yes: true,
      stateBucket: 'b',
    });
    expect(result).toEqual(NOT_UPDATED);
  });

  it('propagates a failed update wait instead of reporting ready', async () => {
    // An UPDATE_ROLLBACK must stop the caller BEFORE its state write.
    waitUpdateMock.mockRejectedValueOnce(new Error('UPDATE_ROLLBACK_COMPLETE'));
    const { client } = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'CREATE_COMPLETE' }] },
      GetTemplate: { TemplateBody: TEMPLATE_NO_RETAIN },
      UpdateStack: { StackId: 'arn' },
    });
    await expect(
      prepareCloudFormationStackRetirement({
        cfnStackName: 'S',
        cfnClient: client as never,
        yes: true,
        stateBucket: 'b',
      })
    ).rejects.toThrow(/UPDATE_ROLLBACK_COMPLETE/);
  });

  it('a failed wait names the retained-copy hint and the manual route', async () => {
    waitUpdateMock.mockRejectedValueOnce(new Error('Exceeded max wait time'));
    const { client } = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'CREATE_COMPLETE' }] },
      GetTemplate: { TemplateBody: TEMPLATE_NO_RETAIN },
      UpdateStack: { StackId: 'arn' },
    });
    const err = await prepareCloudFormationStackRetirement({
      cfnStackName: 'S',
      cfnClient: client as never,
      yes: true,
      stateBucket: 'b',
    }).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(err).toBeInstanceOf(RetainUpdateFailedError);
    expect(err!.message).toContain('Exceeded max wait time');
    expect(err!.message).toContain('cdkd state has not been written');
    expect(err!.message).toContain(SUPERSEDED_COPY_HINT);
    expect(err!.message).toContain('without --migrate-from-cloudformation');
  });

  it('a rejected UpdateStack (a deterministic failure) names the manual route, not the hint', async () => {
    // A custom-named resource CloudFormation must replace fails this way on
    // every re-run; the old flow had written state first, this one has not.
    const { client } = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'CREATE_COMPLETE' }] },
      GetTemplate: { TemplateBody: TEMPLATE_NO_RETAIN },
      UpdateStack: () => {
        throw new Error('custom-named resource requires replacing');
      },
    });
    const err = await prepareCloudFormationStackRetirement({
      cfnStackName: 'S',
      cfnClient: client as never,
      yes: true,
      stateBucket: 'b',
    }).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(err).toBeInstanceOf(RetainUpdateFailedError);
    expect(err!.message).toContain('custom-named resource requires replacing');
    expect(err!.message).toContain('`cdkd import` without --migrate-from-cloudformation');
    expect(err!.message).not.toContain(SUPERSEDED_COPY_HINT);
  });
});

describe('CloudFormation failure text never carries the waiter payload (issue #4873)', () => {
  const SECRET = 'NoEchoDerived-SECRET-4873';
  // What the SDK waiter throws: the whole last DescribeStacks result.
  const waiterError = (status: string): Error =>
    new Error(
      JSON.stringify({
        state: 'FAILURE',
        reason: {
          Stacks: [
            {
              StackName: 'S',
              StackStatus: status,
              StackStatusReason: 'The following resource(s) failed to update: [Doc].',
              Outputs: [{ OutputKey: 'Password', OutputValue: SECRET }],
              Parameters: [{ ParameterKey: 'P', ParameterValue: SECRET }],
            },
          ],
        },
        observedResponses: { [JSON.stringify({ Outputs: [SECRET] })]: 1 },
      })
    );

  beforeEach(() => {
    clearReplicationProbeCache();
    waitUpdateMock.mockReset();
    waitUpdateMock.mockResolvedValue(undefined);
    waitDeleteMock.mockReset();
    waitDeleteMock.mockResolvedValue(undefined);
  });

  it('reduces a stack waiter failure to its state, status and status reason', () => {
    const text = describeStackWaiterFailure(waiterError('UPDATE_ROLLBACK_COMPLETE'));
    expect(text).toBe(
      'waiter FAILURE, stack status UPDATE_ROLLBACK_COMPLETE ' +
        '(The following resource(s) failed to update: [Doc].)'
    );
    expect(describeStackWaiterFailure(new Error('not json'))).toBeUndefined();
  });

  it('a failed update wait keeps a secret Output out of the message AND the cause', async () => {
    const raw = waiterError('UPDATE_ROLLBACK_COMPLETE');
    waitUpdateMock.mockRejectedValueOnce(raw);
    const { client } = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'CREATE_COMPLETE' }] },
      GetTemplate: { TemplateBody: TEMPLATE_NO_RETAIN },
      UpdateStack: { StackId: 'arn' },
    });
    const err = await prepareCloudFormationStackRetirement({
      cfnStackName: 'S',
      cfnClient: client as never,
      yes: true,
      stateBucket: 'b',
    }).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(err).toBeInstanceOf(RetainUpdateFailedError);
    expect(err!.message).toContain('UPDATE_ROLLBACK_COMPLETE');
    expect(err!.message).not.toContain(SECRET);
    expect(String((err!.cause as Error).message)).not.toContain(SECRET);
    expect(String((err!.cause as Error).stack)).not.toContain(SECRET);
  });

  it('a failed delete wait keeps a secret Output out of the message', async () => {
    waitDeleteMock.mockRejectedValueOnce(waiterError('DELETE_FAILED'));
    const { client } = buildCfnClient({ DeleteStack: {} });
    const err = await deleteRetiredCloudFormationStack('S', client as never).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(err!.message).toContain('DELETE_FAILED');
    expect(err!.message).toContain('was NOT confirmed deleted');
    expect(err!.message).toContain('cdkd state is written and correct');
    // Claims less (issue #4873 review): no re-run advice a DELETE_FAILED stack
    // would refuse.
    expect(err!.message).not.toContain('--force');
    expect(err!.message).not.toContain(SECRET);
    expect(String((err!.cause as Error).message)).not.toContain(SECRET);
    expect(String((err!.cause as Error).stack)).not.toContain(SECRET);
  });

  it('an AWS-authored rejection names its code, not its message text', async () => {
    const awsErr = Object.assign(new Error(`Template error: ${SECRET}`), {
      name: 'ValidationError',
      $fault: 'client',
      $metadata: { httpStatusCode: 400 },
    });
    const { client } = buildCfnClient({
      DescribeStacks: { Stacks: [{ StackStatus: 'CREATE_COMPLETE' }] },
      GetTemplate: { TemplateBody: TEMPLATE_NO_RETAIN },
      UpdateStack: () => {
        throw awsErr;
      },
    });
    const err = await prepareCloudFormationStackRetirement({
      cfnStackName: 'S',
      cfnClient: client as never,
      yes: true,
      stateBucket: 'b',
    }).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(err!.message).toContain('ValidationError');
    expect(err!.message).not.toContain(SECRET);
  });

  it('names the manual route Retain-first, and says a replacement CloudFormation cannot perform fails by hand too', () => {
    const msg = new RetainUpdateFailedError('S', 'rejected', new Error('x')).message;
    const retain = msg.indexOf('(1) UpdateStack with DeletionPolicy=Retain');
    const adopt = msg.indexOf('(2) `cdkd import` without --migrate-from-cloudformation');
    const del = msg.indexOf('(3) DeleteStack');
    expect(retain).toBeGreaterThan(-1);
    expect(adopt).toBeGreaterThan(retain);
    expect(del).toBeGreaterThan(adopt);
    expect(msg).toContain('the same update by hand fails too');
    expect(msg).toContain(MANUAL_RETIREMENT_ROUTE);
    // A --resource import is selective and would leave the rest unmanaged
    // after DeleteStack (issue #4873 review), so the route names none.
    expect(MANUAL_RETIREMENT_ROUTE).not.toContain('--resource');
    expect(MANUAL_RETIREMENT_ROUTE).toContain('must adopt every resource');
  });
});

describe('findReplacedCfnResources (issue #4873)', () => {
  const node = (
    stackName: string,
    resources: [string, string][],
    nested: [string, CfnStackResourceTree][] = []
  ): CfnStackResourceTree => ({
    stackName,
    physicalId: stackName,
    resources: new Map(resources),
    nested: new Map(nested),
  });

  it('returns nothing when every physical id is unchanged', () => {
    const t = node('S', [['A', 'a-1']]);
    expect(findReplacedCfnResources(t, node('S', [['A', 'a-1']]))).toEqual([]);
  });

  it('names a replaced root resource with its old and new ids', () => {
    const before = node('S', [
      ['Doc', 'S-TestDocument-OLD'],
      ['Topic', 't'],
    ]);
    const after = node('S', [
      ['Doc', 'S-TestDocument-NEW'],
      ['Topic', 't'],
    ]);
    expect(findReplacedCfnResources(before, after)).toEqual([
      { nestedPath: [], logicalId: 'Doc', before: 'S-TestDocument-OLD', after: 'S-TestDocument-NEW' },
    ]);
  });

  it('descends into nested children by logical id, recording the path', () => {
    const before = node(
      'S',
      [['Child', 'arn:child']],
      [['Child', node('arn:child', [['Doc', 'old']], [['Grand', node('arn:g', [['X', 'x1']])]])]]
    );
    const after = node(
      'S',
      [['Child', 'arn:child']],
      [['Child', node('arn:child', [['Doc', 'new']], [['Grand', node('arn:g', [['X', 'x2']])]])]]
    );
    expect(findReplacedCfnResources(before, after)).toEqual([
      { nestedPath: ['Child'], logicalId: 'Doc', before: 'old', after: 'new' },
      { nestedPath: ['Child', 'Grand'], logicalId: 'X', before: 'x1', after: 'x2' },
    ]);
  });

  it('ignores a row present on one side only', () => {
    const before = node('S', [['Gone', 'g']]);
    const after = node('S', [['Added', 'a']]);
    expect(findReplacedCfnResources(before, after)).toEqual([]);
  });
});
