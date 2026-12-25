/**
 * Issue #1697 — CloudFormation fallback for cross-stack references.
 *
 * When an `Fn::ImportValue` / `Fn::GetStackOutput` reference is not found
 * in cdkd state, the resolver falls back to CloudFormation (`ListExports` /
 * `DescribeStacks` outputs) so a cdkd-deployed consumer can reference a
 * producer stack still managed by CloudFormation (`cdk deploy` / raw CFn).
 *
 * Covered here:
 * - cdkd-first precedence (fallback fires ONLY on a cdkd-state miss)
 * - ListExports pagination
 * - CFn-sourced resolutions are recorded into `recordedImports` /
 *   `recordedOutputReads` under the CloudFormation stack's name (#9138)
 * - `--no-cfn-fallback` opt-out (no CFn call, original error message)
 * - graceful degradation on lookup failure (warn + original not-found error)
 * - `Fn::GetStackOutput` region pinning + per-region client caching
 * - explicit `AwsClientConfig.credentials` reaching the fallback client (#1983)
 *
 * The RoleArn (cross-account) path never takes the CFn fallback — asserted
 * in intrinsic-getstackoutput-cross-account.test.ts alongside the rest of
 * the cross-account machinery mocks.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  AwsClients,
  resetAwsClients,
  runWithStackAwsClients,
  setAwsClients,
} from '../../../src/utils/aws-clients.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StateImportEntry, StateOutputReadEntry } from '../../../src/types/state.js';
import { NodeHttpHandler } from '@smithy/node-http-handler';

// awsClientDefaults()'s connect-bounded request handler (go-to-k/cdkd#8597).
const PLAIN_HANDLER = { requestHandler: expect.any(NodeHttpHandler), logger: expect.anything() };

const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

const cfnMockSend = vi.hoisted(() => vi.fn());
const cfnClientConfigs = vi.hoisted(() => [] as Array<{ region?: string }>);
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn((config: { region?: string }) => {
      cfnClientConfigs.push(config);
      return { send: cfnMockSend };
    }),
  };
});

/** Route the shared send mock by command class name. */
function primeCfn(handlers: {
  listExports?: (input: { NextToken?: string }) => Promise<unknown>;
  describeStacks?: (input: { StackName?: string }) => Promise<unknown>;
}): void {
  cfnMockSend.mockImplementation(async (cmd: { constructor: { name: string }; input: never }) => {
    if (cmd.constructor.name === 'ListExportsCommand') {
      if (!handlers.listExports) throw new Error('unexpected ListExports call');
      return handlers.listExports(cmd.input);
    }
    if (cmd.constructor.name === 'DescribeStacksCommand') {
      if (!handlers.describeStacks) throw new Error('unexpected DescribeStacks call');
      return handlers.describeStacks(cmd.input);
    }
    throw new Error(`unexpected CloudFormation command: ${cmd.constructor.name}`);
  });
}

/** cdkd state backend double for the ImportValue scan + GetStackOutput read. */
function makeBackend(
  stacks: Array<{ stackName: string; region: string; outputs: Record<string, unknown> }>
): S3StateBackend {
  return {
    listStacks: vi.fn(async () => stacks.map((s) => ({ stackName: s.stackName, region: s.region }))),
    getState: vi.fn(async (stackName: string, region: string) => {
      const found = stacks.find((s) => s.stackName === stackName && s.region === region);
      if (!found) return null;
      return {
        state: {
          version: 8,
          stackName: found.stackName,
          region: found.region,
          resources: {},
          outputs: found.outputs,
          lastModified: 1,
        },
        etag: 'e',
      };
    }),
  } as unknown as S3StateBackend;
}

function buildContext(overrides: Partial<ResolverContext>): ResolverContext {
  const template: CloudFormationTemplate = { Resources: {} };
  return {
    template,
    resources: {},
    stackName: 'Consumer',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  cfnMockSend.mockReset();
  cfnClientConfigs.length = 0;
});

describe('Fn::ImportValue - CloudFormation ListExports fallback (#1697)', () => {
  it('resolves from CloudFormation exports on a cdkd-state miss and records the exporting stack', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({
      listExports: async () => ({
        Exports: [
          { Name: 'Other', Value: 'other-value' },
          {
            Name: 'SharedBucketArn',
            Value: 'arn:aws:s3:::cfn-shared-bucket',
            ExportingStackId:
              'arn:aws:cloudformation:us-east-1:123456789012:stack/CfnProducer/abc',
          },
        ],
      }),
      // A top-level stack: no ParentId, so its own name is its migrated record name (#9170).
      describeStacks: async () => ({
        Stacks: [{ StackId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/CfnProducer/abc' }],
      }),
    });
    const recorded: StateImportEntry[] = [];

    const result = await resolver.resolve(
      { 'Fn::ImportValue': 'SharedBucketArn' },
      buildContext({ stateBackend: makeBackend([]), recordedImports: recorded })
    );

    expect(result).toBe('arn:aws:s3:::cfn-shared-bucket');
    // #9138: recorded under the CFn stack's name, so the producer is protected once migrated.
    expect(recorded).toEqual([
      { exportName: 'SharedBucketArn', sourceStack: 'CfnProducer', sourceRegion: 'us-east-1' },
    ]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('records nothing for a CloudFormation export with no parseable ExportingStackId', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({
      listExports: async () => ({
        Exports: [
          { Name: 'NoStack', Value: 'v1' },
          { Name: 'BadStack', Value: 'v2', ExportingStackId: 'not-an-arn' },
        ],
      }),
    });
    const recorded: StateImportEntry[] = [];
    const context = buildContext({ stateBackend: makeBackend([]), recordedImports: recorded });

    expect(await resolver.resolve({ 'Fn::ImportValue': 'NoStack' }, context)).toBe('v1');
    expect(await resolver.resolve({ 'Fn::ImportValue': 'BadStack' }, context)).toBe('v2');
    expect(recorded).toEqual([]);
  });

  it('paginates ListExports until the export is found', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({
      listExports: async (input) => {
        if (!input.NextToken) {
          return { Exports: [{ Name: 'A', Value: 'a' }], NextToken: 'page-2' };
        }
        expect(input.NextToken).toBe('page-2');
        return { Exports: [{ Name: 'OnPageTwo', Value: 'page-two-value' }] };
      },
    });

    const result = await resolver.resolve(
      { 'Fn::ImportValue': 'OnPageTwo' },
      buildContext({ stateBackend: makeBackend([]) })
    );

    expect(result).toBe('page-two-value');
    expect(cfnMockSend).toHaveBeenCalledTimes(2);
  });

  it('prefers a cdkd-state export over CloudFormation (cdkd-first precedence, no CFn call)', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const recorded: StateImportEntry[] = [];

    const result = await resolver.resolve(
      { 'Fn::ImportValue': 'SharedBucketArn' },
      buildContext({
        stateBackend: makeBackend([
          { stackName: 'CdkdProducer', region: 'us-east-1', outputs: { SharedBucketArn: 'arn:cdkd' } },
        ]),
        recordedImports: recorded,
      })
    );

    expect(result).toBe('arn:cdkd');
    expect(cfnMockSend).not.toHaveBeenCalled();
    // The cdkd-sourced resolution keeps its strong-reference recording.
    expect(recorded).toEqual([
      { exportName: 'SharedBucketArn', sourceStack: 'CdkdProducer', sourceRegion: 'us-east-1' },
    ]);
  });

  it('cfnFallback: false disables the fallback (no CFn call, cdkd-only error message)', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });

    await expect(
      resolver.resolve(
        { 'Fn::ImportValue': 'Missing' },
        buildContext({ stateBackend: makeBackend([]) })
      )
    ).rejects.toThrow(
      "Fn::ImportValue: export 'Missing' not found in any stack. Searched 0 cdkd state record(s). "
    );
    expect(cfnMockSend).not.toHaveBeenCalled();
  });

  it('mentions both searched sources when the export is nowhere', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({ listExports: async () => ({ Exports: [{ Name: 'Other', Value: 'x' }] }) });

    await expect(
      resolver.resolve(
        { 'Fn::ImportValue': 'Missing' },
        buildContext({ stateBackend: makeBackend([]) })
      )
    ).rejects.toThrow(
      "Fn::ImportValue: export 'Missing' not found in any stack. " +
        'Searched 0 cdkd state record(s) and CloudFormation exports.'
    );
  });

  it('memoizes the ListExports listing per resolver (one walk covers every import lookup)', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({
      listExports: async () => ({ Exports: [{ Name: 'Known', Value: 'known-value' }] }),
    });
    const context = buildContext({ stateBackend: makeBackend([]) });

    const first = await resolver.resolve({ 'Fn::ImportValue': 'Known' }, context);
    expect(first).toBe('known-value');
    // A SECOND lookup (a miss this time) must reuse the cached listing —
    // no re-pagination per import (issue #1697 review).
    await expect(resolver.resolve({ 'Fn::ImportValue': 'Missing' }, context)).rejects.toThrow(
      "export 'Missing' not found"
    );
    expect(cfnMockSend).toHaveBeenCalledTimes(1);
  });

  it('does not cache a FAILED ListExports walk (next lookup retries)', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    let calls = 0;
    primeCfn({
      listExports: async () => {
        calls += 1;
        if (calls === 1) throw new Error('Rate exceeded');
        return { Exports: [{ Name: 'Known', Value: 'known-value' }] };
      },
    });
    const context = buildContext({ stateBackend: makeBackend([]) });

    await expect(resolver.resolve({ 'Fn::ImportValue': 'Known' }, context)).rejects.toThrow(
      "export 'Known' not found"
    );
    const second = await resolver.resolve({ 'Fn::ImportValue': 'Known' }, context);
    expect(second).toBe('known-value');
    expect(cfnMockSend).toHaveBeenCalledTimes(2);
  });

  it('degrades gracefully when ListExports fails (warn + original not-found error)', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({
      listExports: async () => {
        throw new Error('User is not authorized to perform: cloudformation:ListExports');
      },
    });

    await expect(
      resolver.resolve(
        { 'Fn::ImportValue': 'Missing' },
        buildContext({ stateBackend: makeBackend([]) })
      )
    ).rejects.toThrow("Fn::ImportValue: export 'Missing' not found in any stack");
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('CloudFormation ListExports fallback failed')
    );
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('--no-cfn-fallback'));
  });
});

describe('Fn::GetStackOutput - CloudFormation DescribeStacks fallback (#1697)', () => {
  it('resolves from CloudFormation stack outputs on a cdkd-state miss and records the read', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({
      describeStacks: async (input) => {
        expect(input.StackName).toBe('CfnProducer');
        return {
          Stacks: [
            {
              Outputs: [
                { OutputKey: 'ApiUrl', OutputValue: 'https://api.example.com' },
                { OutputKey: 'Other', OutputValue: 'x' },
              ],
            },
          ],
        };
      },
    });
    const outputReads: StateOutputReadEntry[] = [];

    const result = await resolver.resolve(
      { 'Fn::GetStackOutput': { StackName: 'CfnProducer', OutputName: 'ApiUrl' } },
      buildContext({ stateBackend: makeBackend([]), recordedOutputReads: outputReads })
    );

    expect(result).toBe('https://api.example.com');
    expect(outputReads).toEqual([
      { sourceStack: 'CfnProducer', sourceRegion: 'us-east-1', outputName: 'ApiUrl' },
    ]);
  });

  it('records a stack passed by ARN under its stack name (#9138)', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({
      describeStacks: async () => ({
        Stacks: [{ Outputs: [{ OutputKey: 'ApiUrl', OutputValue: 'https://api.example.com' }] }],
      }),
    });
    const outputReads: StateOutputReadEntry[] = [];
    await resolver.resolve(
      {
        'Fn::GetStackOutput': {
          StackName: 'arn:aws:cloudformation:us-east-1:123456789012:stack/CfnProducer/abc',
          OutputName: 'ApiUrl',
        },
      },
      buildContext({ stateBackend: makeBackend([]), recordedOutputReads: outputReads })
    );
    expect(outputReads).toEqual([
      { sourceStack: 'CfnProducer', sourceRegion: 'us-east-1', outputName: 'ApiUrl' },
    ]);
  });

  it('prefers cdkd state over CloudFormation (no CFn call on a state hit)', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const outputReads: StateOutputReadEntry[] = [];

    const result = await resolver.resolve(
      { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'ApiUrl' } },
      buildContext({
        stateBackend: makeBackend([
          { stackName: 'Producer', region: 'us-east-1', outputs: { ApiUrl: 'https://cdkd' } },
        ]),
        recordedOutputReads: outputReads,
      })
    );

    expect(result).toBe('https://cdkd');
    expect(cfnMockSend).not.toHaveBeenCalled();
    // The cdkd-sourced resolution keeps its outputReads recording.
    expect(outputReads).toEqual([
      { sourceStack: 'Producer', sourceRegion: 'us-east-1', outputName: 'ApiUrl' },
    ]);
  });

  it('names the available outputs when the CFn stack exists but lacks the output', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({
      describeStacks: async () => ({
        Stacks: [{ Outputs: [{ OutputKey: 'Other', OutputValue: 'x' }] }],
      }),
    });

    await expect(
      resolver.resolve(
        { 'Fn::GetStackOutput': { StackName: 'CfnProducer', OutputName: 'Missing' } },
        buildContext({ stateBackend: makeBackend([]) })
      )
    ).rejects.toThrow(
      "Fn::GetStackOutput: output Missing not found in CloudFormation stack " +
        "CfnProducer (us-east-1). Available outputs: Other"
    );
  });

  it('cfnFallback: false disables the fallback (no CFn call, cdkd-only error message)', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });

    await expect(
      resolver.resolve(
        { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'ApiUrl' } },
        buildContext({ stateBackend: makeBackend([]) })
      )
    ).rejects.toThrow(
      "Fn::GetStackOutput: stack Producer not found in region us-east-1. " +
        'Make sure the producer stack has been deployed via cdkd.'
    );
    expect(cfnMockSend).not.toHaveBeenCalled();
  });

  it('treats a does-not-exist ValidationError as a miss and names both searched sources', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({
      describeStacks: async () => {
        throw Object.assign(new Error('Stack with id Producer does not exist'), {
          name: 'ValidationError',
        });
      },
    });

    await expect(
      resolver.resolve(
        { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'ApiUrl' } },
        buildContext({ stateBackend: makeBackend([]) })
      )
    ).rejects.toThrow(
      "Fn::GetStackOutput: stack Producer not found in region us-east-1. " +
        'Searched cdkd state and CloudFormation stacks.'
    );
    // The expected miss is not a lookup failure — no warning.
    expect(warnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('DescribeStacks fallback failed')
    );
  });

  it('a non-ValidationError whose message merely CONTAINS "does not exist" is a lookup FAILURE, not a miss', async () => {
    // Issue #1697 review: the miss classifier requires the typed error name
    // ALONGSIDE the message heuristic — a credentials / assume-role error
    // that happens to contain the phrase must warn, never silently miss.
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({
      describeStacks: async () => {
        throw new Error('The security token included in the request does not exist');
      },
    });

    await expect(
      resolver.resolve(
        { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'ApiUrl' } },
        buildContext({ stateBackend: makeBackend([]) })
      )
    ).rejects.toThrow("stack Producer not found");
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('CloudFormation DescribeStacks fallback failed')
    );
  });

  it('memoizes DescribeStacks per (region, stack) — N references, one call', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({
      describeStacks: async () => ({
        Stacks: [
          {
            Outputs: [
              { OutputKey: 'A', OutputValue: 'a' },
              { OutputKey: 'B', OutputValue: 'b' },
            ],
          },
        ],
      }),
    });
    const context = buildContext({ stateBackend: makeBackend([]) });

    const a = await resolver.resolve(
      { 'Fn::GetStackOutput': { StackName: 'CfnProducer', OutputName: 'A' } },
      context
    );
    const b = await resolver.resolve(
      { 'Fn::GetStackOutput': { StackName: 'CfnProducer', OutputName: 'B' } },
      context
    );
    expect(a).toBe('a');
    expect(b).toBe('b');
    expect(cfnMockSend).toHaveBeenCalledTimes(1);
  });

  it('does not cache a FAILED DescribeStacks lookup (next reference retries)', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    let calls = 0;
    primeCfn({
      describeStacks: async () => {
        calls += 1;
        if (calls === 1) throw new Error('Rate exceeded');
        return { Stacks: [{ Outputs: [{ OutputKey: 'A', OutputValue: 'a' }] }] };
      },
    });
    const context = buildContext({ stateBackend: makeBackend([]) });

    await expect(
      resolver.resolve(
        { 'Fn::GetStackOutput': { StackName: 'CfnProducer', OutputName: 'A' } },
        context
      )
    ).rejects.toThrow("stack CfnProducer not found");
    const retried = await resolver.resolve(
      { 'Fn::GetStackOutput': { StackName: 'CfnProducer', OutputName: 'A' } },
      context
    );
    expect(retried).toBe('a');
    expect(cfnMockSend).toHaveBeenCalledTimes(2);
  });

  it('degrades gracefully when DescribeStacks fails (warn + not-found error)', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({
      describeStacks: async () => {
        throw new Error('User is not authorized to perform: cloudformation:DescribeStacks');
      },
    });

    await expect(
      resolver.resolve(
        { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'ApiUrl' } },
        buildContext({ stateBackend: makeBackend([]) })
      )
    ).rejects.toThrow("Fn::GetStackOutput: stack Producer not found in region us-east-1");
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('CloudFormation DescribeStacks fallback failed')
    );
  });

  it('pins the fallback client to the target Region (cross-region reference)', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({
      describeStacks: async () => ({
        Stacks: [{ Outputs: [{ OutputKey: 'ApiUrl', OutputValue: 'https://eu' }] }],
      }),
    });

    const result = await resolver.resolve(
      {
        'Fn::GetStackOutput': {
          StackName: 'CfnProducer',
          OutputName: 'ApiUrl',
          Region: 'eu-west-1',
        },
      },
      buildContext({ stateBackend: makeBackend([]) })
    );

    expect(result).toBe('https://eu');
    expect(cfnClientConfigs).toEqual([{ ...PLAIN_HANDLER, region: 'eu-west-1' }]);
  });

  it('caches the CloudFormation client per region within one resolver', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({
      describeStacks: async () => ({
        Stacks: [{ Outputs: [{ OutputKey: 'ApiUrl', OutputValue: 'v' }] }],
      }),
    });
    const context = buildContext({ stateBackend: makeBackend([]) });

    await resolver.resolve(
      { 'Fn::GetStackOutput': { StackName: 'CfnProducerA', OutputName: 'ApiUrl' } },
      context
    );
    await resolver.resolve(
      { 'Fn::GetStackOutput': { StackName: 'CfnProducerB', OutputName: 'ApiUrl' } },
      context
    );

    expect(cfnMockSend).toHaveBeenCalledTimes(2);
    expect(cfnClientConfigs).toEqual([{ ...PLAIN_HANDLER, region: 'us-east-1' }]);
  });

  // Issue #2209: a `Region`-less read passes the RAW resolver region, a named
  // `Region` the folded template value. One region, one client, built with the
  // canonical spelling the SDK's endpoint resolution needs.
  it('one region in two spellings shares one canonical client (#2209)', async () => {
    const resolver = new IntrinsicFunctionResolver('US-EAST-1');
    primeCfn({
      describeStacks: async () => ({
        Stacks: [{ Outputs: [{ OutputKey: 'ApiUrl', OutputValue: 'v' }] }],
      }),
    });
    const context = buildContext({ stateBackend: makeBackend([]) });

    await resolver.resolve(
      { 'Fn::GetStackOutput': { StackName: 'CfnProducerA', OutputName: 'ApiUrl' } },
      context
    );
    await resolver.resolve(
      {
        'Fn::GetStackOutput': {
          StackName: 'CfnProducerB',
          OutputName: 'ApiUrl',
          Region: 'us-east-1',
        },
      },
      context
    );

    expect(cfnMockSend).toHaveBeenCalledTimes(2);
    expect(cfnClientConfigs).toEqual([{ ...PLAIN_HANDLER, region: 'us-east-1' }]);
  });

  it('one stack read in two region spellings is asked once (#2209)', async () => {
    const resolver = new IntrinsicFunctionResolver('US-EAST-1');
    primeCfn({
      describeStacks: async () => ({
        Stacks: [{ Outputs: [{ OutputKey: 'ApiUrl', OutputValue: 'v' }] }],
      }),
    });
    const context = buildContext({ stateBackend: makeBackend([]) });

    await resolver.resolve(
      { 'Fn::GetStackOutput': { StackName: 'CfnProducer', OutputName: 'ApiUrl' } },
      context
    );
    await resolver.resolve(
      {
        'Fn::GetStackOutput': { StackName: 'CfnProducer', OutputName: 'ApiUrl', Region: 'us-east-1' },
      },
      context
    );

    expect(cfnMockSend).toHaveBeenCalledTimes(1);
  });

  it('Fn::ImportValue: the ListExports client takes the canonical resolver region (#2209)', async () => {
    const resolver = new IntrinsicFunctionResolver('US-EAST-1');
    primeCfn({ listExports: async () => ({ Exports: [{ Name: 'X', Value: 'v' }] }) });

    await resolver.resolve(
      { 'Fn::ImportValue': 'X' },
      buildContext({ stateBackend: makeBackend([]) })
    );

    expect(cfnClientConfigs).toEqual([{ ...PLAIN_HANDLER, region: 'us-east-1' }]);
  });
});

describe('CloudFormation fallback client - explicit credentials (#1983)', () => {
  const EXPLICIT = {
    accessKeyId: 'AKIDEXPLICIT1983',
    secretAccessKey: 'explicit-secret-1983',
    sessionToken: 'explicit-token-1983',
  };

  afterEach(() => {
    resetAwsClients();
  });

  it('Fn::ImportValue: the ListExports client carries the ambient AwsClients explicit credentials', async () => {
    setAwsClients(new AwsClients({ region: 'us-east-1', credentials: EXPLICIT }));
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({
      listExports: async () => ({ Exports: [{ Name: 'SharedArn', Value: 'arn:x' }] }),
    });

    const result = await resolver.resolve(
      { 'Fn::ImportValue': 'SharedArn' },
      buildContext({ stateBackend: makeBackend([]) })
    );

    expect(result).toBe('arn:x');
    expect(cfnClientConfigs).toHaveLength(1);
    expect(cfnClientConfigs[0]).toMatchObject({ region: 'us-east-1', credentials: EXPLICIT });
  });

  it('Fn::GetStackOutput: a cross-region DescribeStacks client carries the explicit credentials and profile', async () => {
    setAwsClients(
      new AwsClients({ region: 'us-east-1', profile: 'lib-profile', credentials: EXPLICIT })
    );
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({
      describeStacks: async () => ({
        Stacks: [{ Outputs: [{ OutputKey: 'ApiUrl', OutputValue: 'https://eu' }] }],
      }),
    });

    const result = await resolver.resolve(
      {
        'Fn::GetStackOutput': { StackName: 'CfnProducer', OutputName: 'ApiUrl', Region: 'eu-west-1' },
      },
      buildContext({ stateBackend: makeBackend([]) })
    );

    expect(result).toBe('https://eu');
    expect(cfnClientConfigs).toHaveLength(1);
    expect(cfnClientConfigs[0]).toMatchObject({
      region: 'eu-west-1',
      profile: 'lib-profile',
      credentials: EXPLICIT,
    });
  });

  it('reads the credentials of the stack-scoped clients, not the process-global ones', async () => {
    setAwsClients(new AwsClients({ region: 'us-east-1' }));
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({
      listExports: async () => ({ Exports: [{ Name: 'SharedArn', Value: 'arn:scoped' }] }),
    });

    const result = await runWithStackAwsClients(
      new AwsClients({ region: 'us-east-1', credentials: EXPLICIT }),
      () =>
        resolver.resolve(
          { 'Fn::ImportValue': 'SharedArn' },
          buildContext({ stateBackend: makeBackend([]) })
        )
    );

    expect(result).toBe('arn:scoped');
    expect(cfnClientConfigs[0]).toMatchObject({ credentials: EXPLICIT });
  });
});

describe('per-resolver client and lookup caches are keyed by identity too (#3588)', () => {
  const A = { accessKeyId: 'AKIDSCOPEA3588', secretAccessKey: 'secret-a' };
  const B = { accessKeyId: 'AKIDSCOPEB3588', secretAccessKey: 'secret-b' };
  const clientsFor = (credentials: typeof A): AwsClients =>
    new AwsClients({ region: 'us-east-1', credentials });

  afterEach(() => {
    resetAwsClients();
  });

  function getStackOutput(resolver: IntrinsicFunctionResolver): Promise<unknown> {
    return resolver.resolve(
      {
        'Fn::GetStackOutput': { StackName: 'CfnProducer', OutputName: 'ApiUrl', Region: 'eu-west-1' },
      },
      buildContext({ stateBackend: makeBackend([]) })
    );
  }

  it('Fn::GetStackOutput under two identities builds two clients and asks twice', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({
      describeStacks: async () => ({
        Stacks: [{ Outputs: [{ OutputKey: 'ApiUrl', OutputValue: 'https://eu' }] }],
      }),
    });

    await runWithStackAwsClients(clientsFor(A), () => getStackOutput(resolver));
    await runWithStackAwsClients(clientsFor(B), () => getStackOutput(resolver));
    await runWithStackAwsClients(clientsFor(A), () => getStackOutput(resolver));

    expect(cfnClientConfigs.map((c) => (c as { credentials?: unknown }).credentials)).toEqual([
      A,
      B,
    ]);
    expect(cfnMockSend).toHaveBeenCalledTimes(2);
  });

  it('Fn::ImportValue never serves one identity the listing another read', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    primeCfn({
      listExports: async () => ({ Exports: [{ Name: 'SharedArn', Value: 'arn:x' }] }),
    });
    const importValue = () =>
      resolver.resolve(
        { 'Fn::ImportValue': 'SharedArn' },
        buildContext({ stateBackend: makeBackend([]) })
      );

    setAwsClients(clientsFor(A));
    await importValue();
    setAwsClients(clientsFor(B));
    await importValue();
    // Back to A: its listing is still memoized, so no third walk.
    setAwsClients(clientsFor(A));
    await importValue();

    expect(cfnMockSend).toHaveBeenCalledTimes(2);
    expect(cfnClientConfigs.map((c) => (c as { credentials?: unknown }).credentials)).toEqual([
      A,
      B,
    ]);
  });

  it('region-scoped client bags are derived per identity', () => {
    const resolver = new IntrinsicFunctionResolver('eu-west-1');
    const scoped = (): AwsClients => resolver.clients.clientsForRegion('eu-west-1');

    const underA = runWithStackAwsClients(clientsFor(A), scoped);
    const underB = runWithStackAwsClients(clientsFor(B), scoped);
    const underAAgain = runWithStackAwsClients(clientsFor(A), scoped);

    expect(underA.credentialConfig).toEqual({ credentials: A });
    expect(underB.credentialConfig).toEqual({ credentials: B });
    expect(underAAgain).toBe(underA);
  });
});
