/**
 * #9170: a CloudFormation-fallback read of a NESTED child's export or outputs is recorded under
 * the `<root>~<logicalId>` name the migrated child's cdkd record takes, so the destroy guard's
 * name match finds it.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { StateImportEntry, StateOutputReadEntry } from '../../../src/types/state.js';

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
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return { ...actual, CloudFormationClient: vi.fn(() => ({ send: cfnMockSend })) };
});

const ROOT = 'arn:aws:cloudformation:us-east-1:123456789012:stack/Parent/r1';
const MID = 'arn:aws:cloudformation:us-east-1:123456789012:stack/Parent-MidNested-AAA/m1';
const LEAF =
  'arn:aws:cloudformation:us-east-1:123456789012:stack/Parent-MidNested-AAA-LeafNested-BBB/l1';
const TOP = 'arn:aws:cloudformation:us-east-1:123456789012:stack/Standalone-Stack/t1';

const PARENT_OF: Record<string, string | undefined> = { [MID]: ROOT, [LEAF]: MID };
const RESOURCES_OF: Record<string, Array<Record<string, string>>> = {
  [ROOT]: [
    { LogicalResourceId: 'Queue', PhysicalResourceId: MID, ResourceType: 'AWS::SQS::Queue' },
    {
      LogicalResourceId: 'MidNested',
      PhysicalResourceId: MID,
      ResourceType: 'AWS::CloudFormation::Stack',
    },
  ],
  [MID]: [
    {
      LogicalResourceId: 'LeafNested',
      PhysicalResourceId: LEAF,
      ResourceType: 'AWS::CloudFormation::Stack',
    },
  ],
};

interface Calls {
  describeStacks: string[];
  describeStackResources: string[];
}

function primeCfn(opts: {
  exports?: Array<{ Name: string; Value: string; ExportingStackId: string }>;
  outputs?: Record<string, string>;
  describeStacksFails?: boolean;
}): Calls {
  const calls: Calls = { describeStacks: [], describeStackResources: [] };
  cfnMockSend.mockImplementation(
    async (cmd: { constructor: { name: string }; input: { StackName?: string } }) => {
      const name = cmd.constructor.name;
      const target = cmd.input.StackName ?? '';
      if (name === 'ListExportsCommand') return { Exports: opts.exports ?? [] };
      if (name === 'DescribeStacksCommand') {
        calls.describeStacks.push(target);
        if (opts.describeStacksFails) {
          throw Object.assign(new Error('User is not authorized to perform DescribeStacks'), {
            name: 'AccessDenied',
            $metadata: { httpStatusCode: 403 },
          });
        }
        const stackId = [ROOT, MID, LEAF, TOP].find((a) => a === target || a.includes(`/${target}/`));
        if (stackId === undefined) throw new Error(`no stack ${target}`);
        return {
          Stacks: [
            {
              StackId: stackId,
              ParentId: PARENT_OF[stackId],
              Outputs: Object.entries(opts.outputs ?? {}).map(([OutputKey, OutputValue]) => ({
                OutputKey,
                OutputValue,
              })),
            },
          ],
        };
      }
      if (name === 'DescribeStackResourcesCommand') {
        calls.describeStackResources.push(target);
        return { StackResources: RESOURCES_OF[target] ?? [] };
      }
      throw new Error(`unexpected CloudFormation command: ${name}`);
    }
  );
  return calls;
}

function emptyBackend(): S3StateBackend {
  return {
    listStacks: vi.fn(async () => []),
    getState: vi.fn(async () => null),
  } as unknown as S3StateBackend;
}

function ctx(overrides: Partial<ResolverContext>): ResolverContext {
  return {
    template: { Resources: {} },
    resources: {},
    stackName: 'Consumer',
    stateBackend: emptyBackend(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  cfnMockSend.mockReset();
});

describe('Fn::ImportValue fallback: a nested child export records the migrated record name', () => {
  it('records <root>~<logicalId>~<logicalId> for a two-level nested child', async () => {
    const calls = primeCfn({ exports: [{ Name: 'LeafExport', Value: 'v', ExportingStackId: LEAF }] });
    const recorded: StateImportEntry[] = [];
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    expect(
      await resolver.resolve({ 'Fn::ImportValue': 'LeafExport' }, ctx({ recordedImports: recorded }))
    ).toBe('v');
    expect(recorded).toEqual([
      {
        exportName: 'LeafExport',
        sourceStack: 'Parent~MidNested~LeafNested',
        sourceRegion: 'us-east-1',
      },
    ]);
    expect(calls.describeStackResources).toEqual([MID, ROOT]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('records a top-level exporting stack under its own name, reading no resources', async () => {
    const calls = primeCfn({ exports: [{ Name: 'TopExport', Value: 'v', ExportingStackId: TOP }] });
    const recorded: StateImportEntry[] = [];
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    await resolver.resolve({ 'Fn::ImportValue': 'TopExport' }, ctx({ recordedImports: recorded }));
    expect(recorded.map((e) => e.sourceStack)).toEqual(['Standalone-Stack']);
    expect(calls.describeStacks).toEqual([TOP]);
    expect(calls.describeStackResources).toEqual([]);
  });

  it('walks one exporting stack once for every export it serves', async () => {
    const calls = primeCfn({
      exports: [
        { Name: 'A', Value: 'a', ExportingStackId: MID },
        { Name: 'B', Value: 'b', ExportingStackId: MID },
      ],
    });
    const recorded: StateImportEntry[] = [];
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const context = ctx({ recordedImports: recorded });

    await resolver.resolve({ 'Fn::ImportValue': 'A' }, context);
    await resolver.resolve({ 'Fn::ImportValue': 'B' }, context);
    expect(recorded.map((e) => e.sourceStack)).toEqual(['Parent~MidNested', 'Parent~MidNested']);
    expect(calls.describeStacks).toEqual([MID, ROOT]);
    expect(calls.describeStackResources).toEqual([ROOT]);
  });

  it('makes no walk when the caller records nothing', async () => {
    const calls = primeCfn({ exports: [{ Name: 'LeafExport', Value: 'v', ExportingStackId: LEAF }] });
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    expect(await resolver.resolve({ 'Fn::ImportValue': 'LeafExport' }, ctx({}))).toBe('v');
    expect(calls.describeStacks).toEqual([]);
  });

  it('records the stack own name and warns with the next step when the walk is refused', async () => {
    primeCfn({
      exports: [{ Name: 'LeafExport', Value: 'v', ExportingStackId: LEAF }],
      describeStacksFails: true,
    });
    const recorded: StateImportEntry[] = [];
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    expect(
      await resolver.resolve({ 'Fn::ImportValue': 'LeafExport' }, ctx({ recordedImports: recorded }))
    ).toBe('v');
    expect(recorded.map((e) => e.sourceStack)).toEqual(['Parent-MidNested-AAA-LeafNested-BBB']);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const warned = String(warnSpy.mock.calls[0]?.[0]);
    expect(warned).toContain("Fn::ImportValue 'LeafExport'");
    expect(warned).toContain('cloudformation:DescribeStackResources');
    expect(warned).not.toContain('not authorized');
  });

  it('retries a refused walk on the next read but warns once per stack', async () => {
    const calls = primeCfn({
      exports: [
        { Name: 'A', Value: 'a', ExportingStackId: LEAF },
        { Name: 'B', Value: 'b', ExportingStackId: LEAF },
      ],
      describeStacksFails: true,
    });
    const recorded: StateImportEntry[] = [];
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const context = ctx({ recordedImports: recorded });

    await resolver.resolve({ 'Fn::ImportValue': 'A' }, context);
    await resolver.resolve({ 'Fn::ImportValue': 'B' }, context);
    expect(calls.describeStacks).toEqual([LEAF, LEAF]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('warns when the parent stack does not list the nested child', async () => {
    const orphan =
      'arn:aws:cloudformation:us-east-1:123456789012:stack/Parent-GoneNested-CCC/g1';
    PARENT_OF[orphan] = ROOT;
    try {
      cfnMockSend.mockImplementation(async (cmd: { constructor: { name: string }; input: { StackName?: string } }) => {
        if (cmd.constructor.name === 'ListExportsCommand') {
          return { Exports: [{ Name: 'G', Value: 'g', ExportingStackId: orphan }] };
        }
        if (cmd.constructor.name === 'DescribeStacksCommand') {
          return { Stacks: [{ StackId: orphan, ParentId: ROOT }] };
        }
        return { StackResources: RESOURCES_OF[ROOT] };
      });
      const recorded: StateImportEntry[] = [];
      const resolver = new IntrinsicFunctionResolver('us-east-1');
      await resolver.resolve({ 'Fn::ImportValue': 'G' }, ctx({ recordedImports: recorded }));
      expect(recorded.map((e) => e.sourceStack)).toEqual(['Parent-GoneNested-CCC']);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const warned = String(warnSpy.mock.calls[0]?.[0]);
      expect(warned).toContain('its parent does not list');
      expect(warned).not.toContain('Grant');
    } finally {
      delete PARENT_OF[orphan];
    }
  });
});

describe('Fn::GetStackOutput fallback: a nested child read records the migrated record name', () => {
  it('records <root>~<logicalId> from the outputs read, describing the child once', async () => {
    const calls = primeCfn({ outputs: { Url: 'https://x' } });
    const reads: StateOutputReadEntry[] = [];
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    expect(
      await resolver.resolve(
        { 'Fn::GetStackOutput': { StackName: 'Parent-MidNested-AAA', OutputName: 'Url' } },
        ctx({ recordedOutputReads: reads })
      )
    ).toBe('https://x');
    expect(reads).toEqual([
      { sourceStack: 'Parent~MidNested', sourceRegion: 'us-east-1', outputName: 'Url' },
    ]);
    expect(calls.describeStacks).toEqual(['Parent-MidNested-AAA', ROOT]);
    expect(calls.describeStackResources).toEqual([ROOT]);
  });

  it('records a top-level stack under its own name with no call beyond the outputs read', async () => {
    const calls = primeCfn({ outputs: { Url: 'https://x' } });
    const reads: StateOutputReadEntry[] = [];
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    await resolver.resolve(
      { 'Fn::GetStackOutput': { StackName: 'Standalone-Stack', OutputName: 'Url' } },
      ctx({ recordedOutputReads: reads })
    );
    expect(reads.map((e) => e.sourceStack)).toEqual(['Standalone-Stack']);
    expect(calls.describeStacks).toEqual(['Standalone-Stack']);
    expect(calls.describeStackResources).toEqual([]);
  });
});
