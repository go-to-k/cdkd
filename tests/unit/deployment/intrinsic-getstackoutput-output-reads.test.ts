import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

// A state miss falls back to DescribeStacks; unmocked, this builds a real client and calls AWS.
const cfnMockSend = vi.hoisted(() =>
  vi.fn(async () => {
    throw Object.assign(new Error('Stack does not exist'), { name: 'ValidationError' });
  })
);
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({ send: cfnMockSend })),
  };
});

// `assumeCrossAccountRole` builds its own STSClient, out of reach of the aws-clients mock;
// unmocked it calls AWS.
const stsMockSend = vi.hoisted(() =>
  vi.fn(async () => {
    throw Object.assign(
      new Error(
        'User: arn:aws:iam::999988887777:user/test is not authorized to perform: ' +
          'sts:AssumeRole on resource: arn:aws:iam::111122223333:role/cdkd-state-reader'
      ),
      { name: 'AccessDenied', $metadata: { httpStatusCode: 403, requestId: 'test-request-id' } }
    );
  })
);
vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-sts')>();
  return {
    ...actual,
    STSClient: vi.fn(() => ({ send: stsMockSend, destroy: vi.fn() })),
  };
});

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { recordOutputRead } from '../../../src/deployment/intrinsic-resolver/stack-output.js';
import type { ResolverContext } from '../../../src/deployment/intrinsic-function-resolver.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { StackState, StateOutputReadEntry } from '../../../src/types/state.js';

function mockBackend(states: Map<string, StackState>): S3StateBackend {
  return {
    getState: vi.fn(async (stackName: string, region: string) => {
      const key = `${stackName}|${region}`;
      const state = states.get(key);
      if (!state) return null;
      return { state, etag: 'e' };
    }),
  } as unknown as S3StateBackend;
}

function buildContext(overrides: Partial<ResolverContext> = {}): ResolverContext {
  const template: CloudFormationTemplate = { Resources: {} };
  return {
    template,
    resources: {},
    stackName: 'Consumer',
    ...overrides,
  };
}

function producerState(stackName: string, region: string, outputs: Record<string, unknown>): StackState {
  return {
    version: 8,
    stackName,
    region,
    resources: {},
    outputs,
    lastModified: 0,
  };
}

describe('Fn::GetStackOutput records into context.recordedOutputReads (#668)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('a successful same-account resolution pushes one StateOutputReadEntry', async () => {
    const backend = mockBackend(
      new Map([
        ['Producer|us-east-1', producerState('Producer', 'us-east-1', { BucketArn: 'arn:aws:s3:::p-bucket' })],
      ])
    );
    const recorded: StateOutputReadEntry[] = [];
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const value = await resolver.resolve(
      {
        'Fn::GetStackOutput': {
          StackName: 'Producer',
          OutputName: 'BucketArn',
        },
      },
      buildContext({ stateBackend: backend, recordedOutputReads: recorded })
    );
    expect(value).toBe('arn:aws:s3:::p-bucket');
    expect(recorded).toEqual([
      { sourceStack: 'Producer', sourceRegion: 'us-east-1', outputName: 'BucketArn' },
    ]);
  });

  it('multiple references to the same (stack, region, output) dedup to a single entry', async () => {
    const backend = mockBackend(
      new Map([
        ['Producer|us-east-1', producerState('Producer', 'us-east-1', { BucketArn: 'arn' })],
      ])
    );
    const recorded: StateOutputReadEntry[] = [];
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const ctx = buildContext({ stateBackend: backend, recordedOutputReads: recorded });
    for (let i = 0; i < 3; i++) {
      await resolver.resolve(
        { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'BucketArn' } },
        ctx
      );
    }
    expect(recorded).toHaveLength(1);
  });

  it.each([
    ['Region-less first', [undefined, 'us-east-1'], 'US-EAST-1'],
    ['named Region first', ['us-east-1', undefined], 'us-east-1'],
  ] as const)(
    'one producer read with and without a Region dedups across spellings (%s, #2209)',
    async (_label, regions, keptSpelling) => {
      // Seed both spellings: they are two S3 keys, and a missing one throws before the dedup is
      // reached.
      const state = producerState('Producer', 'us-east-1', { BucketArn: 'arn' });
      const backend = mockBackend(
        new Map([
          ['Producer|us-east-1', state],
          ['Producer|US-EAST-1', state],
        ])
      );
      const recorded: StateOutputReadEntry[] = [];
      const resolver = new IntrinsicFunctionResolver('US-EAST-1');
      const ctx = buildContext({ stateBackend: backend, recordedOutputReads: recorded });
      for (const region of regions) {
        await resolver.resolve(
          {
            'Fn::GetStackOutput': {
              StackName: 'Producer',
              OutputName: 'BucketArn',
              ...(region ? { Region: region } : {}),
            },
          },
          ctx
        );
      }
      expect(recorded).toEqual([
        { sourceStack: 'Producer', sourceRegion: keptSpelling, outputName: 'BucketArn' },
      ]);
    }
  );

  it('the dedup still separates two different regions (#2209)', () => {
    const recorded: StateOutputReadEntry[] = [];
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const ctx = buildContext({ recordedOutputReads: recorded });
    recordOutputRead(resolver, ctx, 'Producer', 'us-east-1', 'Out');
    recordOutputRead(resolver, ctx, 'Producer', 'US-WEST-2', 'Out');
    expect(recorded.map((e) => e.sourceRegion)).toEqual(['us-east-1', 'US-WEST-2']);
  });

  it('different output names on the same producer emit distinct entries', async () => {
    const backend = mockBackend(
      new Map([
        ['Producer|us-east-1', producerState('Producer', 'us-east-1', { OutA: 'a', OutB: 'b' })],
      ])
    );
    const recorded: StateOutputReadEntry[] = [];
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const ctx = buildContext({ stateBackend: backend, recordedOutputReads: recorded });
    await resolver.resolve(
      { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'OutA' } },
      ctx
    );
    await resolver.resolve(
      { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'OutB' } },
      ctx
    );
    expect(recorded).toEqual([
      { sourceStack: 'Producer', sourceRegion: 'us-east-1', outputName: 'OutA' },
      { sourceStack: 'Producer', sourceRegion: 'us-east-1', outputName: 'OutB' },
    ]);
  });

  it('cross-region references record the producer region (not the consumer region)', async () => {
    const backend = mockBackend(
      new Map([
        ['Producer|us-west-2', producerState('Producer', 'us-west-2', { Arn: 'a' })],
      ])
    );
    const recorded: StateOutputReadEntry[] = [];
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await resolver.resolve(
      { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'Arn', Region: 'us-west-2' } },
      buildContext({ stateBackend: backend, recordedOutputReads: recorded })
    );
    expect(recorded[0]?.sourceRegion).toBe('us-west-2');
  });

  it('no bag supplied → recording is a no-op (back-compat with callers that do not opt in)', async () => {
    const backend = mockBackend(
      new Map([
        ['Producer|us-east-1', producerState('Producer', 'us-east-1', { Arn: 'a' })],
      ])
    );
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const value = await resolver.resolve(
      { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'Arn' } },
      buildContext({ stateBackend: backend })
    );
    expect(value).toBe('a');
  });

  it('a failed resolution does NOT push an entry (no entry on missing stack)', async () => {
    const backend = mockBackend(new Map());
    const recorded: StateOutputReadEntry[] = [];
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolve(
        { 'Fn::GetStackOutput': { StackName: 'Missing', OutputName: 'X' } },
        buildContext({ stateBackend: backend, recordedOutputReads: recorded })
      )
    ).rejects.toThrow(/stack Missing not found/);
    expect(recorded).toEqual([]);
  });

  it('a cross-account (RoleArn) resolution does NOT push an entry — v8 scope-out for cross-account', async () => {
    const recorded: StateOutputReadEntry[] = [];
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolve(
        {
          'Fn::GetStackOutput': {
            StackName: 'Producer',
            OutputName: 'Arn',
            RoleArn: 'arn:aws:iam::111122223333:role/cdkd-state-reader',
          },
        },
        buildContext({ recordedOutputReads: recorded })
      )
    ).rejects.toThrow(/AssumeRole into arn:aws:iam::111122223333:role\/cdkd-state-reader failed/);
    expect(recorded).toEqual([]);
  });

  it('a failed output lookup (stack exists, output missing) does NOT push an entry', async () => {
    const backend = mockBackend(
      new Map([
        ['Producer|us-east-1', producerState('Producer', 'us-east-1', { Other: 'x' })],
      ])
    );
    const recorded: StateOutputReadEntry[] = [];
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolve(
        { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'BucketArn' } },
        buildContext({ stateBackend: backend, recordedOutputReads: recorded })
      )
    ).rejects.toThrow(/output BucketArn not found/);
    expect(recorded).toEqual([]);
  });
});
