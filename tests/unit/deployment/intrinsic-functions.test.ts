import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
  cfnRefValueFromPhysicalId,
  refStateLookupFromResource,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { IntrinsicResolutionRefusalError } from '../../../src/utils/error-handler.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import {
  CLAUSE_BREAK_PAYLOAD,
  PASTE_PAYLOADS,
  spansThatRun,
  withPasteDir,
} from '../utils/paste-harness.js';

/** Every family, the opt-in clause break included (go-to-k/cdkd#3950). */
const PAYLOADS = [...PASTE_PAYLOADS, CLAUSE_BREAK_PAYLOAD];

// Mock logger. `debug` is ONE shared spy (issue #3096): the live-read refusal
// promises the AWS error text at `--verbose`, and a fresh `vi.fn()` per
// `child()` call is unreachable from a test, so that promise was unfenced.
const debugSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: debugSpy,
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({
      debug: debugSpy,
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  }),
}));

// Mock EC2 DescribeAvailabilityZones response (default for backward compat
// — tests that need a different response can call `mockEc2Send.mockImplementation(...)`
// in their own setup).
// Typed as a free-form `send` (what a bare `vi.fn()` was), so a test may prime
// any EC2 command's answer and read any call's input.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockEc2Send = vi.fn<(...args: any[]) => Promise<unknown>>(async () => ({
  AvailabilityZones: [
    { ZoneName: 'us-east-1a', State: 'available' },
    { ZoneName: 'us-east-1b', State: 'available' },
    { ZoneName: 'us-east-1c', State: 'available' },
  ],
}));

// Mock CloudFront client (for the issue #3096 `DomainName` live re-read;
// primed per test).
const mockCloudFrontSend = vi.fn();

// Mock CloudFormation client (for the issue #1697 cross-stack fallback).
// Default: no exports, and DescribeStacks reports the stack as missing —
// so pre-#1697 not-found tests keep their original outcome without any
// real AWS call when the fallback path fires.
const cfnMockSend = vi.hoisted(() =>
  vi.fn(async (cmd: { constructor: { name: string } }) => {
    if (cmd.constructor.name === 'ListExportsCommand') return { Exports: [] };
    if (cmd.constructor.name === 'DescribeStacksCommand') {
      // The typed does-not-exist miss (name + message are both required by
      // the resolver's classifier — issue #1697 review).
      throw Object.assign(new Error('Stack does not exist'), { name: 'ValidationError' });
    }
    throw new Error(`unexpected CloudFormation command: ${cmd.constructor.name}`);
  })
);
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({ send: cfnMockSend })),
  };
});

// Mock ServiceDiscovery client (for the namespace HostedZoneId live fetch,
// reached via dynamic import in constructAttribute — vitest intercepts
// dynamic imports through the same module mock).
const sdMockSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-servicediscovery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-servicediscovery')>();
  return {
    ...actual,
    ServiceDiscoveryClient: vi.fn(() => ({ send: sdMockSend })),
  };
});

// Mock AWS clients (for STS in pseudo parameter resolution and EC2 for GetAZs)
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: {
      send: vi.fn().mockResolvedValue({
        Account: '123456789012',
      }),
    },
    ec2: {
      send: mockEc2Send,
    },
    cloudFront: {
      send: mockCloudFrontSend,
    },
  }),
}));

describe('IntrinsicFunctionResolver - Fn::FindInMap', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
  });

  it('should resolve Fn::FindInMap with valid mapping', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Mappings: {
        RegionMap: {
          'us-east-1': {
            AMI: 'ami-12345678',
            InstanceType: 't2.micro',
          },
          'us-west-2': {
            AMI: 'ami-87654321',
            InstanceType: 't2.small',
          },
        },
      },
    };

    const context: ResolverContext = {
      template,
      resources: {},
    };

    const result = await resolver.resolve(
      { 'Fn::FindInMap': ['RegionMap', 'us-east-1', 'AMI'] },
      context
    );

    expect(result).toBe('ami-12345678');
  });

  it('should throw error when mapping name is not found', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Mappings: {
        RegionMap: {
          'us-east-1': { AMI: 'ami-12345678' },
        },
      },
    };

    const context: ResolverContext = {
      template,
      resources: {},
    };

    await expect(
      resolver.resolve({ 'Fn::FindInMap': ['NonExistentMap', 'us-east-1', 'AMI'] }, context)
    ).rejects.toThrow("Fn::FindInMap: mapping 'NonExistentMap' not found in Mappings section");
  });

  it('should throw error when top-level key is not found', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Mappings: {
        RegionMap: {
          'us-east-1': { AMI: 'ami-12345678' },
        },
      },
    };

    const context: ResolverContext = {
      template,
      resources: {},
    };

    await expect(
      resolver.resolve({ 'Fn::FindInMap': ['RegionMap', 'eu-west-1', 'AMI'] }, context)
    ).rejects.toThrow(
      "Fn::FindInMap: top-level key 'eu-west-1' not found in mapping 'RegionMap'"
    );
  });

  it('should throw error when second-level key is not found', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Mappings: {
        RegionMap: {
          'us-east-1': { AMI: 'ami-12345678' },
        },
      },
    };

    const context: ResolverContext = {
      template,
      resources: {},
    };

    await expect(
      resolver.resolve({ 'Fn::FindInMap': ['RegionMap', 'us-east-1', 'VPC'] }, context)
    ).rejects.toThrow(
      "Fn::FindInMap: second-level key 'VPC' not found in mapping 'RegionMap' under top-level key 'us-east-1'"
    );
  });

  it('should throw error when no Mappings section exists', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
    };

    const context: ResolverContext = {
      template,
      resources: {},
    };

    await expect(
      resolver.resolve({ 'Fn::FindInMap': ['RegionMap', 'us-east-1', 'AMI'] }, context)
    ).rejects.toThrow('Fn::FindInMap: no Mappings section found in template');
  });

  it('should resolve Fn::FindInMap with nested Ref in arguments', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Mappings: {
        RegionMap: {
          'us-east-1': {
            AMI: 'ami-12345678',
          },
        },
      },
    };

    const context: ResolverContext = {
      template,
      resources: {},
      parameters: {
        MyRegion: 'us-east-1',
        MyKey: 'AMI',
      },
    };

    const result = await resolver.resolve(
      {
        'Fn::FindInMap': [
          'RegionMap',
          { Ref: 'MyRegion' },
          { Ref: 'MyKey' },
        ],
      },
      context
    );

    expect(result).toBe('ami-12345678');
  });

  it('should resolve Fn::FindInMap returning non-string values', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Mappings: {
        Config: {
          prod: {
            InstanceCount: 3,
            EnableLogging: true,
          },
        },
      },
    };

    const context: ResolverContext = {
      template,
      resources: {},
    };

    const result = await resolver.resolve(
      { 'Fn::FindInMap': ['Config', 'prod', 'InstanceCount'] },
      context
    );

    expect(result).toBe(3);
  });

  it('should resolve the mapped value when the 4-arg form has a present key (DefaultValue ignored)', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Mappings: {
        RegionMap: {
          'us-east-1': { AMI: 'ami-12345678' },
        },
      },
    };

    const context: ResolverContext = {
      template,
      resources: {},
    };

    const result = await resolver.resolve(
      {
        'Fn::FindInMap': ['RegionMap', 'us-east-1', 'AMI', { DefaultValue: 'ami-default' }],
      },
      context
    );

    expect(result).toBe('ami-12345678');
  });

  it('should return DefaultValue when the top-level key is absent (4-arg form)', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Mappings: {
        RegionMap: {
          'us-east-1': { AMI: 'ami-12345678' },
        },
      },
    };

    const context: ResolverContext = {
      template,
      resources: {},
    };

    const result = await resolver.resolve(
      {
        'Fn::FindInMap': ['RegionMap', 'eu-west-1', 'AMI', { DefaultValue: 'ami-default' }],
      },
      context
    );

    expect(result).toBe('ami-default');
  });

  it('should return DefaultValue when the second-level key is absent (4-arg form)', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Mappings: {
        RegionMap: {
          'us-east-1': { AMI: 'ami-12345678' },
        },
      },
    };

    const context: ResolverContext = {
      template,
      resources: {},
    };

    const result = await resolver.resolve(
      {
        'Fn::FindInMap': ['RegionMap', 'us-east-1', 'VPC', { DefaultValue: 'vpc-default' }],
      },
      context
    );

    expect(result).toBe('vpc-default');
  });

  it('should resolve a DefaultValue that is itself an intrinsic', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Mappings: {
        RegionMap: {
          'us-east-1': { AMI: 'ami-12345678' },
        },
      },
    };

    const context: ResolverContext = {
      template,
      resources: {},
      parameters: {
        FallbackAmi: 'ami-from-param',
      },
    };

    // Top-level key absent -> the DefaultValue intrinsic ({Ref: FallbackAmi}) resolves.
    const refDefault = await resolver.resolve(
      {
        'Fn::FindInMap': [
          'RegionMap',
          'eu-west-1',
          'AMI',
          { DefaultValue: { Ref: 'FallbackAmi' } },
        ],
      },
      context
    );
    expect(refDefault).toBe('ami-from-param');

    // A nested Fn::Join DefaultValue also resolves.
    const joinDefault = await resolver.resolve(
      {
        'Fn::FindInMap': [
          'RegionMap',
          'eu-west-1',
          'AMI',
          { DefaultValue: { 'Fn::Join': ['-', ['ami', 'joined']] } },
        ],
      },
      context
    );
    expect(joinDefault).toBe('ami-joined');
  });

  it('should still throw when the key is absent and no DefaultValue is provided (3-arg form)', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Mappings: {
        RegionMap: {
          'us-east-1': { AMI: 'ami-12345678' },
        },
      },
    };

    const context: ResolverContext = {
      template,
      resources: {},
    };

    await expect(
      resolver.resolve({ 'Fn::FindInMap': ['RegionMap', 'eu-west-1', 'AMI'] }, context)
    ).rejects.toThrow(
      "Fn::FindInMap: top-level key 'eu-west-1' not found in mapping 'RegionMap'"
    );
  });
});

describe('IntrinsicFunctionResolver - Fn::Base64', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
  });

  it('should encode a simple string to Base64', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
    };

    const context: ResolverContext = {
      template,
      resources: {},
    };

    const result = await resolver.resolve({ 'Fn::Base64': 'Hello, World!' }, context);

    expect(result).toBe(Buffer.from('Hello, World!').toString('base64'));
  });

  it('should resolve Fn::Base64 with nested intrinsic function', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
    };

    const context: ResolverContext = {
      template,
      resources: {},
    };

    const result = await resolver.resolve(
      {
        'Fn::Base64': {
          'Fn::Join': ['-', ['hello', 'world']],
        },
      },
      context
    );

    expect(result).toBe(Buffer.from('hello-world').toString('base64'));
  });

  it('should resolve Fn::Base64 with Ref', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
    };

    const context: ResolverContext = {
      template,
      resources: {},
      parameters: {
        UserData: '#!/bin/bash\necho hello',
      },
    };

    const result = await resolver.resolve(
      { 'Fn::Base64': { Ref: 'UserData' } },
      context
    );

    expect(result).toBe(Buffer.from('#!/bin/bash\necho hello').toString('base64'));
  });

  it('should resolve Fn::Base64 with Fn::Sub', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
    };

    const context: ResolverContext = {
      template,
      resources: {},
      parameters: {
        AppName: 'myapp',
      },
    };

    const result = await resolver.resolve(
      {
        'Fn::Base64': {
          'Fn::Sub': '#!/bin/bash\necho ${AppName}',
        },
      },
      context
    );

    expect(result).toBe(Buffer.from('#!/bin/bash\necho myapp').toString('base64'));
  });

  it('should throw error when value does not resolve to a string', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
    };

    const context: ResolverContext = {
      template,
      resources: {},
    };

    await expect(
      resolver.resolve({ 'Fn::Base64': ['not', 'a', 'string'] }, context)
    ).rejects.toThrow('Fn::Base64: value must resolve to a string');
  });
});

describe('IntrinsicFunctionResolver - Fn::GetAZs', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
    mockEc2Send.mockClear();
    mockEc2Send.mockResolvedValue({
      AvailabilityZones: [
        { ZoneName: 'us-east-1a', State: 'available' },
        { ZoneName: 'us-east-1b', State: 'available' },
        { ZoneName: 'us-east-1c', State: 'available' },
      ],
    });
  });

  it('should resolve Fn::GetAZs with empty string (current region)', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
    };

    const context: ResolverContext = {
      template,
      resources: {},
    };

    const result = await resolver.resolve({ 'Fn::GetAZs': '' }, context);

    expect(result).toEqual(['us-east-1a', 'us-east-1b', 'us-east-1c']);
    expect(mockEc2Send).toHaveBeenCalledTimes(1);
  });

  it('asks EC2 for Availability Zones only via a zone-type filter (#9254)', async () => {
    const context: ResolverContext = { template: { Resources: {} }, resources: {} };
    await resolver.resolve({ 'Fn::GetAZs': '' }, context);

    const input = mockEc2Send.mock.calls[0]![0]!.input as {
      Filters: { Name: string; Values: string[] }[];
    };
    expect(input.Filters.find((f) => f.Name === 'zone-type')?.Values).toEqual([
      'availability-zone',
    ]);
  });

  it('drops Local and Wavelength Zones from the answer, keeping sorted order (#9254)', async () => {
    mockEc2Send.mockResolvedValue({
      AvailabilityZones: [
        { ZoneName: 'us-west-2b', State: 'available', ZoneType: 'availability-zone' },
        { ZoneName: 'us-west-2-lax-1a', State: 'available', ZoneType: 'local-zone' },
        { ZoneName: 'us-west-2-wl1-sea-wlz-1', State: 'available', ZoneType: 'wavelength-zone' },
        { ZoneName: 'us-west-2a', State: 'available', ZoneType: 'availability-zone' },
      ],
    });
    const context: ResolverContext = { template: { Resources: {} }, resources: {} };

    const result = await resolver.resolve({ 'Fn::GetAZs': '' }, context);

    expect(result).toEqual(['us-west-2a', 'us-west-2b']);
  });

  it('keeps an entry that carries no ZoneType (#9254)', async () => {
    mockEc2Send.mockResolvedValue({
      AvailabilityZones: [
        { ZoneName: 'us-east-1b', State: 'available' },
        { ZoneName: 'us-east-1a', State: 'available', ZoneType: 'availability-zone' },
      ],
    });
    const context: ResolverContext = { template: { Resources: {} }, resources: {} };

    const result = await resolver.resolve({ 'Fn::GetAZs': '' }, context);

    expect(result).toEqual(['us-east-1a', 'us-east-1b']);
  });

  it('should resolve Fn::GetAZs with explicit region', async () => {
    mockEc2Send.mockResolvedValue({
      AvailabilityZones: [
        { ZoneName: 'eu-west-1a', State: 'available' },
        { ZoneName: 'eu-west-1b', State: 'available' },
      ],
    });

    const template: CloudFormationTemplate = {
      Resources: {},
    };

    const context: ResolverContext = {
      template,
      resources: {},
    };

    const result = await resolver.resolve({ 'Fn::GetAZs': 'eu-west-1' }, context);

    expect(result).toEqual(['eu-west-1a', 'eu-west-1b']);
    expect(mockEc2Send).toHaveBeenCalledTimes(1);
  });

  it('should resolve Fn::GetAZs with Ref to AWS::Region', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
    };

    const context: ResolverContext = {
      template,
      resources: {},
    };

    const result = await resolver.resolve(
      { 'Fn::GetAZs': { Ref: 'AWS::Region' } },
      context
    );

    expect(result).toEqual(['us-east-1a', 'us-east-1b', 'us-east-1c']);
    expect(mockEc2Send).toHaveBeenCalledTimes(1);
  });

  it('should cache results per region and not make repeated API calls', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
    };

    const context: ResolverContext = {
      template,
      resources: {},
    };

    // First call
    await resolver.resolve({ 'Fn::GetAZs': '' }, context);
    // Second call (should use cache)
    await resolver.resolve({ 'Fn::GetAZs': '' }, context);

    expect(mockEc2Send).toHaveBeenCalledTimes(1);
  });

  /**
   * Issue [#1887](https://github.com/go-to-k/cdkd/issues/1887), closed by the
   * source-level fold in `effectiveAccountInfoRegion` (issue
   * [#1882](https://github.com/go-to-k/cdkd/issues/1882)).
   *
   * The empty-string branch takes its region from `accountInfo.region`, and
   * that region is used for TWO things whose case-sensitivity differs from an
   * ARN segment's: the EC2 `region-name` FILTER VALUE, and the module-level
   * `cachedAvailabilityZones` key.
   *
   * The filter is the dangerous one, because EC2 matches it LITERALLY and
   * answers a non-matching filter with SUCCESS and an EMPTY list rather than an
   * error. Measured against real AWS on 2026-08-25 with a canonical client:
   *
   * ```text
   * DescribeAvailabilityZones filter region-name=us-east-1 -> 6 AZs
   * DescribeAvailabilityZones filter region-name=US-EAST-1 -> 0 AZs
   * ```
   *
   * What the empty list does NEXT is worth stating precisely, because issue
   * go-to-k/cdkd#1887's own wording is now out of date and this lane repeated it
   * before checking: since issue go-to-k/cdkd#1957 the empty answer is REFUSED
   * with a throw rather than propagating into an out-of-range `Fn::Select` or a
   * silently empty subnet list. So the surviving defect is not silence -- it is
   * that a deploy which should have resolved the region's AZs instead fails,
   * and fails with a message blaming an unenabled region or a wrong endpoint,
   * neither of which is what happened.
   *
   * This still asserts the filter cdkd SENDS rather than the AZ names it gets
   * back: the names come from the mock and would look correct under either
   * spelling, which makes them a confluence point rather than a discriminator.
   *
   * The region must be handed to the CONSTRUCTOR, not written into
   * `process.env` after it: `resolverRegion` is captured once in the
   * constructor and then passed to `getAccountInfo` as an explicit override,
   * which short-circuits the env read entirely. A first cut of this case set
   * the env var around an already-constructed resolver and passed with the fold
   * DELETED -- the fixture, not the code, was deciding the outcome.
   */
  it('sends a CANONICAL region-name filter for a mis-cased resolver region (issue #1887)', async () => {
    resetAccountInfoCache();
    mockEc2Send.mockClear();

    const misCased = new IntrinsicFunctionResolver('US-EAST-1');
    const context: ResolverContext = { template: { Resources: {} }, resources: {} };
    await misCased.resolve({ 'Fn::GetAZs': '' }, context);

    expect(mockEc2Send).toHaveBeenCalledTimes(1);
    const input = mockEc2Send.mock.calls[0]![0]!.input as {
      Filters: { Name: string; Values: string[] }[];
    };
    expect(input.Filters.find((f) => f.Name === 'region-name')?.Values).toEqual(['us-east-1']);
  });

  /**
   * The cache-key half of issue #1887: two spellings of one region must not
   * become two entries, or a run mixing them pays two round trips and can hold
   * divergent answers. Asserted through the observable the cache controls --
   * the EC2 call count -- rather than by reaching into the module-global map.
   */
  it('keys the AZ cache canonically, so two spellings share one entry (issue #1887)', async () => {
    resetAccountInfoCache();
    mockEc2Send.mockClear();
    const context: ResolverContext = { template: { Resources: {} }, resources: {} };

    // Prime the FIRST call with a distinctive answer and let the suite's
    // constant `mockResolvedValue` answer any second one. With a constant mock
    // alone, a cache MISS returns the same array as a hit, so `second`
    // equalling `first` is true either way and the value assertion below cannot
    // fail -- it would read as covering "one entry" while covering nothing.
    //
    // Exactly ONE `*Once` primer, and the single EC2 call this case expects
    // consumes it. Priming the second call too would leave an unconsumed
    // primer in the queue precisely BECAUSE the cache hit means there is no
    // second call: a primer describing a call the path never makes (issue
    // #1618). Before `mockReset: true` that primer leaked into a later test;
    // measured then, a two-primer version reddened `should return sorted AZ
    // names`.
    mockEc2Send.mockResolvedValueOnce({
      AvailabilityZones: [{ ZoneName: 'zz-primed-1a', State: 'available' }],
    });

    const first = await new IntrinsicFunctionResolver('us-east-1').resolve(
      { 'Fn::GetAZs': '' },
      context
    );
    const second = await new IntrinsicFunctionResolver('US-EAST-1').resolve(
      { 'Fn::GetAZs': '' },
      context
    );

    expect(mockEc2Send).toHaveBeenCalledTimes(1);
    // The POSITIVE marker: both answers are the primed one, so the second
    // resolver read the first's cache entry rather than making its own call.
    expect(first).toEqual(['zz-primed-1a']);
    expect(second).toEqual(['zz-primed-1a']);
  });

  it('should return sorted AZ names', async () => {
    mockEc2Send.mockResolvedValue({
      AvailabilityZones: [
        { ZoneName: 'us-east-1c', State: 'available' },
        { ZoneName: 'us-east-1a', State: 'available' },
        { ZoneName: 'us-east-1b', State: 'available' },
      ],
    });

    const template: CloudFormationTemplate = {
      Resources: {},
    };

    const context: ResolverContext = {
      template,
      resources: {},
    };

    const result = await resolver.resolve({ 'Fn::GetAZs': '' }, context);

    expect(result).toEqual(['us-east-1a', 'us-east-1b', 'us-east-1c']);
  });

  it('should throw error when EC2 API call fails', async () => {
    mockEc2Send.mockRejectedValue(new Error('Access Denied'));

    const template: CloudFormationTemplate = {
      Resources: {},
    };

    const context: ResolverContext = {
      template,
      resources: {},
    };

    await expect(
      resolver.resolve({ 'Fn::GetAZs': 'ap-northeast-1' }, context)
    ).rejects.toThrow(
      "Fn::GetAZs: failed to describe availability zones for region 'ap-northeast-1': Access Denied"
    );
  });
});

describe('IntrinsicFunctionResolver - Fn::GetStackOutput', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver('us-east-1');
    resetAccountInfoCache();
  });

  function makeStateBackend(
    states: Record<string, Record<string, { outputs: Record<string, unknown> }>>
  ) {
    return {
      getState: vi.fn(async (stackName: string, region: string) => {
        const byRegion = states[stackName];
        if (!byRegion) return null;
        const entry = byRegion[region];
        if (!entry) return null;
        return {
          state: {
            version: 2 as const,
            stackName,
            region,
            resources: {},
            outputs: entry.outputs,
            lastModified: 0,
          },
          etag: '"abc"',
        };
      }),
    } as unknown as ResolverContext['stateBackend'];
  }

  it('resolves a same-account same-region output', async () => {
    const stateBackend = makeStateBackend({
      Producer: {
        'us-east-1': { outputs: { ApiUrl: 'https://example.com' } },
      },
    });

    const context: ResolverContext = {
      template: { Resources: {} },
      resources: {},
      stateBackend,
      stackName: 'Consumer',
    };

    const result = await resolver.resolve(
      {
        'Fn::GetStackOutput': {
          StackName: 'Producer',
          OutputName: 'ApiUrl',
        },
      },
      context
    );

    expect(result).toBe('https://example.com');
  });

  it('resolves a same-account cross-region output', async () => {
    const stateBackend = makeStateBackend({
      Producer: {
        'us-west-2': { outputs: { Endpoint: 'arn:aws:foo' } },
      },
    });

    const context: ResolverContext = {
      template: { Resources: {} },
      resources: {},
      stateBackend,
      stackName: 'Consumer',
    };

    const result = await resolver.resolve(
      {
        'Fn::GetStackOutput': {
          StackName: 'Producer',
          Region: 'us-west-2',
          OutputName: 'Endpoint',
        },
      },
      context
    );

    expect(result).toBe('arn:aws:foo');
    expect(stateBackend!.getState).toHaveBeenCalledWith('Producer', 'us-west-2', { readOnly: true });
  });

  it('defaults Region to the consumer deploy region when omitted', async () => {
    const stateBackend = makeStateBackend({
      Producer: {
        'us-east-1': { outputs: { Value: 42 } },
      },
    });

    const context: ResolverContext = {
      template: { Resources: {} },
      resources: {},
      stateBackend,
      stackName: 'Consumer',
    };

    const result = await resolver.resolve(
      {
        'Fn::GetStackOutput': {
          StackName: 'Producer',
          OutputName: 'Value',
        },
      },
      context
    );

    expect(result).toBe(42);
    expect(stateBackend!.getState).toHaveBeenCalledWith('Producer', 'us-east-1', { readOnly: true });
  });

  it('resolves nested intrinsics in StackName / OutputName / Region', async () => {
    const stateBackend = makeStateBackend({
      Producer: {
        'us-west-2': { outputs: { Final: 'ok' } },
      },
    });

    const context: ResolverContext = {
      template: {
        Resources: {},
        Parameters: {},
      },
      resources: {},
      parameters: {
        ProducerStack: 'Producer',
        ProducerRegion: 'us-west-2',
        OutputKey: 'Final',
      },
      stateBackend,
      stackName: 'Consumer',
    };

    const result = await resolver.resolve(
      {
        'Fn::GetStackOutput': {
          StackName: { Ref: 'ProducerStack' },
          Region: { Ref: 'ProducerRegion' },
          OutputName: { Ref: 'OutputKey' },
        },
      },
      context
    );

    expect(result).toBe('ok');
  });

  it('throws when StackName is missing', async () => {
    const context: ResolverContext = {
      template: { Resources: {} },
      resources: {},
      stateBackend: makeStateBackend({}),
      stackName: 'Consumer',
    };

    await expect(
      resolver.resolve(
        { 'Fn::GetStackOutput': { OutputName: 'Foo' } },
        context
      )
    ).rejects.toThrow('Fn::GetStackOutput: StackName is required');
  });

  it('throws when OutputName is missing', async () => {
    const context: ResolverContext = {
      template: { Resources: {} },
      resources: {},
      stateBackend: makeStateBackend({}),
      stackName: 'Consumer',
    };

    await expect(
      resolver.resolve(
        { 'Fn::GetStackOutput': { StackName: 'Producer' } },
        context
      )
    ).rejects.toThrow('Fn::GetStackOutput: OutputName is required');
  });

  it('throws when state backend is not provided', async () => {
    const context: ResolverContext = {
      template: { Resources: {} },
      resources: {},
      stackName: 'Consumer',
    };

    await expect(
      resolver.resolve(
        {
          'Fn::GetStackOutput': {
            StackName: 'Producer',
            OutputName: 'Foo',
          },
        },
        context
      )
    ).rejects.toThrow(
      'Fn::GetStackOutput: state backend is required for cross-stack references'
    );
  });

  it('throws when producer stack is not in state', async () => {
    const stateBackend = makeStateBackend({});

    const context: ResolverContext = {
      template: { Resources: {} },
      resources: {},
      stateBackend,
      stackName: 'Consumer',
    };

    await expect(
      resolver.resolve(
        {
          'Fn::GetStackOutput': {
            StackName: 'Producer',
            Region: 'us-east-1',
            OutputName: 'Foo',
          },
        },
        context
      )
    ).rejects.toThrow(
      "Fn::GetStackOutput: stack Producer not found in region us-east-1"
    );
  });

  it('throws when output is missing from the producer stack', async () => {
    const stateBackend = makeStateBackend({
      Producer: {
        'us-east-1': { outputs: { Other: 'x' } },
      },
    });

    const context: ResolverContext = {
      template: { Resources: {} },
      resources: {},
      stateBackend,
      stackName: 'Consumer',
    };

    await expect(
      resolver.resolve(
        {
          'Fn::GetStackOutput': {
            StackName: 'Producer',
            OutputName: 'Missing',
          },
        },
        context
      )
    ).rejects.toThrow(
      "Fn::GetStackOutput: output Missing not found in stack Producer (us-east-1). Available outputs: Other"
    );
  });

  it('rejects RoleArn given as a Ref intrinsic (literal string required)', async () => {
    // Cross-account RoleArn must be a literal string in the template;
    // intrinsic chains (Ref / Fn::GetAtt / Fn::Sub) are intentionally
    // rejected at template-validation time because the resolver context
    // isn't guaranteed to have producer-account info available at
    // intrinsic-resolution time. Closes issue #449.
    // Full happy-path cross-account coverage lives in
    // tests/unit/deployment/intrinsic-getstackoutput-cross-account.test.ts.
    const context: ResolverContext = {
      template: { Resources: {} },
      resources: {},
      stateBackend: makeStateBackend({}),
      stackName: 'Consumer',
    };

    await expect(
      resolver.resolve(
        {
          'Fn::GetStackOutput': {
            StackName: 'Producer',
            Region: 'us-west-2',
            OutputName: 'Foo',
            RoleArn: { Ref: 'CrossAccountRoleArnParam' },
          },
        },
        context
      )
    ).rejects.toThrow(/RoleArn must be a literal string in the template/);
  });

  it('rejects self-reference (same stack name AND same region)', async () => {
    const stateBackend = makeStateBackend({
      Consumer: {
        'us-east-1': { outputs: { Foo: 'x' } },
      },
    });

    const context: ResolverContext = {
      template: { Resources: {} },
      resources: {},
      stateBackend,
      stackName: 'Consumer',
    };

    await expect(
      resolver.resolve(
        {
          'Fn::GetStackOutput': {
            StackName: 'Consumer',
            OutputName: 'Foo',
          },
        },
        context
      )
    ).rejects.toThrow(
      "Fn::GetStackOutput: cannot reference own stack Consumer in the same region us-east-1"
    );
  });

  /**
   * Issue [#1882](https://github.com/go-to-k/cdkd/issues/1882), found by review
   * of the fold rather than by a failure: folding `AWS::Region` made this guard
   * compare a FOLDED value against a RAW one and miss.
   *
   * `region` here is `canonicalizeRegion`d whenever the template names a
   * `Region`, and `{"Ref": "AWS::Region"}` is such a case; `resolverRegion`
   * keeps the caller's spelling because it keys `getState` / `saveState` and
   * must not move. So for a resolver whose region arrived mis-cased, the
   * self-reference test was `'us-east-1' === 'US-EAST-1'` -> false, the refusal
   * did not fire, and with `cfnFallback` on the read could land on a same-named
   * CloudFormation stack instead. The guard now folds both sides.
   *
   * The resolver is constructed with the mis-cased spelling on purpose: that is
   * the only way in, since `resolverRegion` is captured in the constructor.
   */
  it('refuses a self-reference when the resolver region is mis-cased (issue #1882)', async () => {
    const stateBackend = makeStateBackend({
      Consumer: {
        'us-east-1': { outputs: { Foo: 'x' } },
      },
    });
    const misCased = new IntrinsicFunctionResolver('US-EAST-1');
    const context: ResolverContext = {
      template: { Resources: {} },
      resources: {},
      stateBackend,
      stackName: 'Consumer',
    };

    await expect(
      misCased.resolve(
        {
          'Fn::GetStackOutput': {
            StackName: 'Consumer',
            Region: { Ref: 'AWS::Region' },
            OutputName: 'Foo',
          },
        },
        context
      )
    ).rejects.toThrow(/cannot reference own stack Consumer/);
  });

  /**
   * The MIRROR of the case above, and the one two independent round-2 reviewers
   * measured as broken by the first cut of that fix.
   *
   * `region` reaches the self-reference test by two paths: folded when the
   * template names a `Region`, and RAW when it does not, because it then
   * defaults to `this.resolverRegion`. Folding only the right-hand operand
   * repaired the first path and broke this one -- a mis-cased resolver region
   * with no `Region` argument compared `'US-EAST-1' === 'us-east-1'`, the
   * refusal did not fire, and the resolver read its OWN stack's output as
   * though it were a producer's. Both operands now fold at the comparison.
   *
   * This case is what stops the repair from oscillating between the two
   * branches. Measured, since the exclusivity is not symmetric: folding the
   * RIGHT operand alone reds only this case, folding NEITHER reds only the case
   * above, and folding the LEFT alone reds both. So only folding both passes
   * both, and neither case alone would have caught the one-sided repair.
   */
  it('refuses a self-reference with NO Region argument and a mis-cased resolver region (issue #1882)', async () => {
    const stateBackend = makeStateBackend({
      Consumer: {
        'US-EAST-1': { outputs: { Foo: 'x' } },
      },
    });
    const misCased = new IntrinsicFunctionResolver('US-EAST-1');
    const context: ResolverContext = {
      template: { Resources: {} },
      resources: {},
      stateBackend,
      stackName: 'Consumer',
    };

    await expect(
      misCased.resolve(
        { 'Fn::GetStackOutput': { StackName: 'Consumer', OutputName: 'Foo' } },
        context
      )
    ).rejects.toThrow(/cannot reference own stack Consumer/);
  });

  /**
   * Fences the DESIGN DECISION the both-operand fold rests on, which the two
   * self-reference cases above do not: `region` must reach the state lookup in
   * the caller's own spelling, so the fold may happen only AT the comparison.
   *
   * The plausible wrong fix is to fold at the initializer instead
   * (`let region = canonicalizeRegion(this.resolverRegion)`) and keep the
   * comparison one-sided. That satisfies both cases above -- measured: the full
   * suite stayed green at 777 files / 16009 tests -- while silently moving the
   * state key for a mis-cased resolver region from
   * `cdkd/<stack>/US-EAST-1/state.json` to `.../us-east-1/`, so cdkd would look
   * for a producer's outputs under a key its deploy never wrote.
   *
   * A NON-self-reference stack is required: a self-reference throws before the
   * lookup, so the very cases that fence the guard cannot observe which key it
   * would have used.
   */
  it('looks the producer up under the resolver region UNFOLDED (issue #1882)', async () => {
    const stateBackend = makeStateBackend({
      Producer: {
        'US-EAST-1': { outputs: { Foo: 'from-producer' } },
      },
    });
    const misCased = new IntrinsicFunctionResolver('US-EAST-1');
    const context: ResolverContext = {
      template: { Resources: {} },
      resources: {},
      stateBackend,
      stackName: 'Consumer',
    };

    const result = await misCased.resolve(
      { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'Foo' } },
      context
    );

    expect(result).toBe('from-producer');
    expect(stateBackend!.getState).toHaveBeenCalledWith('Producer', 'US-EAST-1', { readOnly: true });
  });

  it('allows same-stackName cross-region reference', async () => {
    // Two regions of the same stackName have independent state — referencing
    // the other region's record is legitimate, not a self-reference.
    const stateBackend = makeStateBackend({
      Shared: {
        'us-west-2': { outputs: { Foo: 'from-west' } },
      },
    });

    const context: ResolverContext = {
      template: { Resources: {} },
      resources: {},
      stateBackend,
      stackName: 'Shared',
    };

    const result = await resolver.resolve(
      {
        'Fn::GetStackOutput': {
          StackName: 'Shared',
          Region: 'us-west-2',
          OutputName: 'Foo',
        },
      },
      context
    );

    expect(result).toBe('from-west');
  });

  it('throws on non-object argument shape', async () => {
    const context: ResolverContext = {
      template: { Resources: {} },
      resources: {},
      stateBackend: makeStateBackend({}),
      stackName: 'Consumer',
    };

    await expect(
      resolver.resolve({ 'Fn::GetStackOutput': 'not-an-object' }, context)
    ).rejects.toThrow(
      'Fn::GetStackOutput: argument must be an object with StackName/OutputName/Region/RoleArn'
    );
  });
});

describe('IntrinsicFunctionResolver - Fn::GetAtt LaunchTemplate.LatestVersionNumber', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
    mockEc2Send.mockReset();
  });

  it('resolves to the actual version number from DescribeLaunchTemplates', async () => {
    // AWS::EC2::LaunchTemplate falls through to CC API in cdkd; the
    // intrinsic resolver must call DescribeLaunchTemplates to recover
    // LatestVersionNumber. Without this path, the resolver fell back
    // to the physicalId — `Create*AutoScalingGroup` then rejected
    // with "Invalid launch template version: either '$Default',
    // '$Latest', or a numeric version are allowed." (PR fix
    // discovered via the remove-protection integ).
    mockEc2Send.mockResolvedValue({
      LaunchTemplates: [
        {
          LaunchTemplateId: 'lt-0322d9ae11506ebfe',
          LatestVersionNumber: 1,
          DefaultVersionNumber: 1,
        },
      ],
    });

    const template: CloudFormationTemplate = {
      Resources: {
        MyLt: { Type: 'AWS::EC2::LaunchTemplate', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        MyLt: {
          physicalId: 'lt-0322d9ae11506ebfe',
          resourceType: 'AWS::EC2::LaunchTemplate',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve(
      { 'Fn::GetAtt': ['MyLt', 'LatestVersionNumber'] },
      context
    );
    expect(result).toBe('1');
  });

  it('falls back to "$Latest" when DescribeLaunchTemplates fails', async () => {
    // Defense-in-depth — `$Latest` is AWS-accepted as a special string
    // for "use the latest version at API call time", and is far
    // safer than the previous resource-id fallback which AWS rejects.
    mockEc2Send.mockRejectedValue(new Error('AccessDenied'));

    const template: CloudFormationTemplate = {
      Resources: {
        MyLt: { Type: 'AWS::EC2::LaunchTemplate', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        MyLt: {
          physicalId: 'lt-0322d9ae11506ebfe',
          resourceType: 'AWS::EC2::LaunchTemplate',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve(
      { 'Fn::GetAtt': ['MyLt', 'LatestVersionNumber'] },
      context
    );
    expect(result).toBe('$Latest');
  });

  it('resolves DefaultVersionNumber separately', async () => {
    mockEc2Send.mockResolvedValue({
      LaunchTemplates: [
        {
          LaunchTemplateId: 'lt-0322d9ae11506ebfe',
          LatestVersionNumber: 3,
          DefaultVersionNumber: 2,
        },
      ],
    });

    const template: CloudFormationTemplate = {
      Resources: {
        MyLt: { Type: 'AWS::EC2::LaunchTemplate', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        MyLt: {
          physicalId: 'lt-0322d9ae11506ebfe',
          resourceType: 'AWS::EC2::LaunchTemplate',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve(
      { 'Fn::GetAtt': ['MyLt', 'DefaultVersionNumber'] },
      context
    );
    expect(result).toBe('2');
  });
});

describe('IntrinsicFunctionResolver - AWS::ECR::Repository Fn::GetAtt', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
    mockEc2Send.mockReset();
  });

  it('resolves Arn to the correct ECR ARN', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        MyRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        MyRepo: {
          physicalId: 'my-repo',
          resourceType: 'AWS::ECR::Repository',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve(
      { 'Fn::GetAtt': ['MyRepo', 'Arn'] },
      context
    );
    expect(result).toBe('arn:aws:ecr:us-east-1:123456789012:repository/my-repo');
  });

  it('resolves RepositoryUri to the correct ECR URI', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        MyRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        MyRepo: {
          physicalId: 'my-repo',
          resourceType: 'AWS::ECR::Repository',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve(
      { 'Fn::GetAtt': ['MyRepo', 'RepositoryUri'] },
      context
    );
    expect(result).toBe('123456789012.dkr.ecr.us-east-1.amazonaws.com/my-repo');
  });

  it('refuses an ECR attribute the schema does not declare (#8706)', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        MyRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        MyRepo: {
          physicalId: 'my-repo',
          resourceType: 'AWS::ECR::Repository',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    // go-to-k/cdkd#8706: a name the type's schema does not declare is refused, never the physical id.
    await expect(
      resolver.resolve({ 'Fn::GetAtt': ['MyRepo', 'NotAField'] }, context)
    ).rejects.toThrow(/schema declares no property NotAField/);
  });
});

describe('IntrinsicFunctionResolver - AWS::DynamoDB::GlobalTable Fn::GetAtt', () => {
  // CDK's TableV2 construct synthesizes as AWS::DynamoDB::GlobalTable (not
  // AWS::DynamoDB::Table). Pre-fix, the resolver's per-type branch only
  // matched AWS::DynamoDB::Table, so { Fn::GetAtt: [<TableV2>, 'Arn'] }
  // fell through to the bare physicalId and any IAM policy Resource: that
  // ARN failed with "must be in ARN format".
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
  });

  it('resolves Arn to the correct DynamoDB table ARN', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        MyTable: { Type: 'AWS::DynamoDB::GlobalTable', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        MyTable: {
          physicalId: 'MyStack-HistoryTable12345',
          resourceType: 'AWS::DynamoDB::GlobalTable',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve(
      { 'Fn::GetAtt': ['MyTable', 'Arn'] },
      context
    );
    expect(result).toBe(
      'arn:aws:dynamodb:us-east-1:123456789012:table/MyStack-HistoryTable12345'
    );
  });

  it('refuses a GlobalTable attribute the schema does not declare (#8706)', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        MyTable: { Type: 'AWS::DynamoDB::GlobalTable', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        MyTable: {
          physicalId: 'MyStack-HistoryTable12345',
          resourceType: 'AWS::DynamoDB::GlobalTable',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    // go-to-k/cdkd#8706: a name the type's schema does not declare is refused, never the physical id.
    await expect(
      resolver.resolve({ 'Fn::GetAtt': ['MyTable', 'NotAField'] }, context)
    ).rejects.toThrow(/schema declares no property NotAField/);
  });
});

describe('IntrinsicFunctionResolver - per-type Arn handler sweep', () => {
  // Mechanical sweep covering CFn types where physicalId is a name/id
  // (not the full ARN) and downstream consumers (typically IAM Policy
  // Resource:) need a constructed ARN. Each row asserts the Arn shape
  // AWS uses. Same class of bug as #329 / #365 — when a row goes
  // missing, the resolver default-fallbacks to physicalId and the
  // consumer fails with "must be in ARN format".
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
  });

  const makeContext = (
    resourceType: string,
    physicalId: string,
    extraProps: Record<string, unknown> = {}
  ): ResolverContext => ({
    template: { Resources: { Target: { Type: resourceType, Properties: extraProps } } },
    resources: {
      Target: {
        physicalId,
        resourceType,
        properties: extraProps,
        attributes: {},
        dependencies: [],
      },
    },
  });

  const cases: Array<{
    type: string;
    physicalId: string;
    attribute: string;
    expected: string;
    extraProps?: Record<string, unknown>;
  }> = [
    {
      type: 'AWS::IAM::User',
      physicalId: 'my-user',
      attribute: 'Arn',
      expected: 'arn:aws:iam::123456789012:user/my-user',
    },
    {
      type: 'AWS::IAM::Group',
      physicalId: 'my-group',
      attribute: 'Arn',
      expected: 'arn:aws:iam::123456789012:group/my-group',
    },
    {
      type: 'AWS::IAM::InstanceProfile',
      physicalId: 'my-profile',
      attribute: 'Arn',
      expected: 'arn:aws:iam::123456789012:instance-profile/my-profile',
    },
    {
      type: 'AWS::KMS::Key',
      physicalId: '12345678-1234-1234-1234-123456789012',
      attribute: 'Arn',
      expected:
        'arn:aws:kms:us-east-1:123456789012:key/12345678-1234-1234-1234-123456789012',
    },
    {
      type: 'AWS::Cognito::UserPool',
      physicalId: 'us-east-1_abc123',
      attribute: 'Arn',
      expected: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_abc123',
    },
    {
      type: 'AWS::Kinesis::Stream',
      physicalId: 'my-stream',
      attribute: 'Arn',
      expected: 'arn:aws:kinesis:us-east-1:123456789012:stream/my-stream',
    },
    {
      type: 'AWS::Events::Rule',
      physicalId: 'my-rule',
      attribute: 'Arn',
      expected: 'arn:aws:events:us-east-1:123456789012:rule/my-rule',
    },
    {
      type: 'AWS::Events::Rule',
      physicalId: 'my-rule',
      attribute: 'Arn',
      expected: 'arn:aws:events:us-east-1:123456789012:rule/custom-bus/my-rule',
      extraProps: { EventBusName: 'custom-bus' },
    },
    {
      type: 'AWS::Events::EventBus',
      physicalId: 'my-bus',
      attribute: 'Arn',
      expected: 'arn:aws:events:us-east-1:123456789012:event-bus/my-bus',
    },
    {
      type: 'AWS::EFS::FileSystem',
      physicalId: 'fs-abc123',
      attribute: 'Arn',
      expected: 'arn:aws:elasticfilesystem:us-east-1:123456789012:file-system/fs-abc123',
    },
    {
      type: 'AWS::KinesisFirehose::DeliveryStream',
      physicalId: 'my-stream',
      attribute: 'Arn',
      expected: 'arn:aws:firehose:us-east-1:123456789012:deliverystream/my-stream',
    },
    {
      type: 'AWS::CodeBuild::Project',
      physicalId: 'my-project',
      attribute: 'Arn',
      expected: 'arn:aws:codebuild:us-east-1:123456789012:project/my-project',
    },
    {
      type: 'AWS::CloudTrail::Trail',
      physicalId: 'my-trail',
      attribute: 'Arn',
      expected: 'arn:aws:cloudtrail:us-east-1:123456789012:trail/my-trail',
    },
    {
      type: 'AWS::AppSync::GraphQLApi',
      physicalId: 'abcdefg12345',
      attribute: 'Arn',
      expected: 'arn:aws:appsync:us-east-1:123456789012:apis/abcdefg12345',
    },
    {
      // Issue #5540: the same value as the schema's `Ref`, `<apiId>GraphQLSchema`
      // (CloudFormation itself fails a stack reading `Id`).
      type: 'AWS::AppSync::GraphQLSchema',
      physicalId: 'abcdefg12345',
      attribute: 'Id',
      expected: 'abcdefg12345GraphQLSchema',
    },
    {
      // The record written by an EARLIER binary carries no `ExecuteApiArn`
      // (issue go-to-k/cdkd#2833 added it), and an API whose own properties are
      // unchanged diffs NO_CHANGE — so its provider never runs and the heal
      // never fires. Constructing it here is what makes the attribute readable
      // on those stacks instead of hard-failing in `guardedPhysicalIdFallback`.
      type: 'AWS::ApiGatewayV2::Api',
      physicalId: 'abc123xyz',
      attribute: 'ExecuteApiArn',
      expected: 'arn:aws:execute-api:us-east-1:123456789012:abc123xyz',
    },
    {
      type: 'AWS::ServiceDiscovery::PrivateDnsNamespace',
      physicalId: 'ns-abc123',
      attribute: 'Arn',
      expected: 'arn:aws:servicediscovery:us-east-1:123456789012:namespace/ns-abc123',
    },
    {
      type: 'AWS::ServiceDiscovery::HttpNamespace',
      physicalId: 'ns-http123',
      attribute: 'Arn',
      expected: 'arn:aws:servicediscovery:us-east-1:123456789012:namespace/ns-http123',
    },
    {
      type: 'AWS::ServiceDiscovery::PublicDnsNamespace',
      physicalId: 'ns-pub123',
      attribute: 'Arn',
      expected: 'arn:aws:servicediscovery:us-east-1:123456789012:namespace/ns-pub123',
    },
    {
      type: 'AWS::ServiceDiscovery::Service',
      physicalId: 'srv-abc123',
      attribute: 'Arn',
      expected: 'arn:aws:servicediscovery:us-east-1:123456789012:service/srv-abc123',
    },
    {
      type: 'AWS::CloudWatch::Alarm',
      physicalId: 'my-alarm',
      attribute: 'Arn',
      expected: 'arn:aws:cloudwatch:us-east-1:123456789012:alarm:my-alarm',
    },
    {
      type: 'AWS::RDS::DBInstance',
      physicalId: 'my-db',
      attribute: 'DBInstanceArn',
      expected: 'arn:aws:rds:us-east-1:123456789012:db:my-db',
    },
    {
      type: 'AWS::RDS::DBCluster',
      physicalId: 'my-cluster',
      attribute: 'DBClusterArn',
      expected: 'arn:aws:rds:us-east-1:123456789012:cluster:my-cluster',
    },
    {
      type: 'AWS::DocDB::DBInstance',
      physicalId: 'my-docdb-inst',
      attribute: 'Arn',
      expected: 'arn:aws:rds:us-east-1:123456789012:db:my-docdb-inst',
    },
    {
      type: 'AWS::DocDB::DBCluster',
      physicalId: 'my-docdb-cluster',
      attribute: 'Arn',
      expected: 'arn:aws:rds:us-east-1:123456789012:cluster:my-docdb-cluster',
    },
    {
      type: 'AWS::Neptune::DBInstance',
      physicalId: 'my-neptune-inst',
      attribute: 'Arn',
      expected: 'arn:aws:rds:us-east-1:123456789012:db:my-neptune-inst',
    },
    {
      type: 'AWS::Neptune::DBCluster',
      physicalId: 'my-neptune-cluster',
      attribute: 'Arn',
      expected: 'arn:aws:rds:us-east-1:123456789012:cluster:my-neptune-cluster',
    },
    {
      type: 'AWS::S3Express::DirectoryBucket',
      physicalId: 'my-bucket--use1-az5--x-s3',
      attribute: 'Arn',
      expected: 'arn:aws:s3express:us-east-1:123456789012:bucket/my-bucket--use1-az5--x-s3',
    },
  ];

  for (const c of cases) {
    const label = c.extraProps?.['EventBusName']
      ? `${c.type} ${c.attribute} (with EventBusName=${String(c.extraProps['EventBusName'])})`
      : `${c.type} ${c.attribute}`;
    it(`resolves ${label} to the correct ARN`, async () => {
      const ctx = makeContext(c.type, c.physicalId, c.extraProps);
      const result = await resolver.resolve(
        { 'Fn::GetAtt': ['Target', c.attribute] },
        ctx
      );
      expect(result).toBe(c.expected);
    });
  }

  it('resolves ApiGatewayV2 ApiId through the handler, not the physicalId fallback', async () => {
    // The arm returns the same STRING the fallback would, so a plain table row
    // passes with it DELETED (measured). What differs is the ROUTE:
    // `guardedPhysicalIdFallback` warns, counts into the deploy summary, and
    // HARD-THROWS under `--strict-getatt` — and its own doc says a
    // known-correct physicalId must not route through it. So the assertion is
    // on the counter, not on the value.
    resolver.resetPhysicalIdFallbackCount();
    const ctx = makeContext('AWS::ApiGatewayV2::Api', 'abc123xyz');
    expect(await resolver.resolve({ 'Fn::GetAtt': ['Target', 'ApiId'] }, ctx)).toBe('abc123xyz');
    expect(resolver.getPhysicalIdFallbackCount()).toBe(0);
    // Control: an attribute with no arm DOES reach the fallback (refused there
    // since go-to-k/cdkd#8706), so a zero above means the handler answered.
    await expect(resolver.resolve({ 'Fn::GetAtt': ['Target', 'NotAnAttribute'] }, ctx)).rejects.toThrow(
      /schema declares no property NotAnAttribute/
    );
  });

  it('refuses an attribute the schema does not declare on the new handlers (#8706)', async () => {
    const ctx = makeContext('AWS::KMS::Key', 'abc-123');
    await expect(resolver.resolve({ 'Fn::GetAtt': ['Target', 'NotAField'] }, ctx)).rejects.toThrow(
      /schema declares no property NotAField/
    );
  });

  it('Events::Rule with EventBusName as an ARN extracts the bus name segment', async () => {
    const ctx = makeContext('AWS::Events::Rule', 'my-rule', {
      EventBusName: 'arn:aws:events:us-east-1:123456789012:event-bus/custom-bus',
    });
    const result = await resolver.resolve(
      { 'Fn::GetAtt': ['Target', 'Arn'] },
      ctx
    );
    expect(result).toBe('arn:aws:events:us-east-1:123456789012:rule/custom-bus/my-rule');
  });

  it('Events::Rule with EventBusName="default" uses the default-bus ARN format', async () => {
    const ctx = makeContext('AWS::Events::Rule', 'my-rule', {
      EventBusName: 'default',
    });
    const result = await resolver.resolve(
      { 'Fn::GetAtt': ['Target', 'Arn'] },
      ctx
    );
    expect(result).toBe('arn:aws:events:us-east-1:123456789012:rule/my-rule');
  });

  // Namespace HostedZoneId is NOT constructible — the resolver must fetch it
  // live via GetNamespace and NEVER fall back to the namespace id (a wrong
  // value silently baked into dependent resources). Issue #1044 review.
  it('PublicDnsNamespace HostedZoneId is fetched live via GetNamespace', async () => {
    sdMockSend.mockResolvedValueOnce({
      Namespace: { Properties: { DnsProperties: { HostedZoneId: 'Z123LIVE' } } },
    });
    const ctx = makeContext('AWS::ServiceDiscovery::PublicDnsNamespace', 'ns-pub123');
    const result = await resolver.resolve({ 'Fn::GetAtt': ['Target', 'HostedZoneId'] }, ctx);
    expect(result).toBe('Z123LIVE');
  });

  // Issue #4077: no answer is never `undefined` (a `Fn::Join` rendered it as
  // the text "undefined") nor the namespace id — the reference is refused.
  it('Namespace HostedZoneId is REFUSED, retryably, when the fetch fails', async () => {
    sdMockSend.mockRejectedValueOnce(new Error('transient'));
    const ctx = makeContext('AWS::ServiceDiscovery::PrivateDnsNamespace', 'ns-abc123');
    const error = await resolver
      .resolve({ 'Fn::Join': ['', ['zone-', { 'Fn::GetAtt': ['Target', 'HostedZoneId'] }]] }, ctx)
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect((error as Error).message).toContain('GetNamespace failed (Error)');
    // A failed live read is time-dependent: a later attempt can succeed.
    expect(isMarkedNonRetryable(error)).toBe(false);
  });

  it('Namespace HostedZoneId is REFUSED when GetNamespace reports none', async () => {
    sdMockSend.mockResolvedValueOnce({ Namespace: { Properties: {} } });
    const ctx = makeContext('AWS::ServiceDiscovery::PublicDnsNamespace', 'ns-abc123');
    await expect(
      resolver.resolve({ 'Fn::GetAtt': ['Target', 'HostedZoneId'] }, ctx)
    ).rejects.toThrow(/GetNamespace reported no DnsProperties\.HostedZoneId/);
  });

  it('HttpNamespace HostedZoneId is refused with no AWS call: CloudFormation defines no such attribute', async () => {
    const ctx = makeContext('AWS::ServiceDiscovery::HttpNamespace', 'ns-abc123');
    const sendsBefore = sdMockSend.mock.calls.length;
    const error = await resolver.resolve({ 'Fn::GetAtt': ['Target', 'HostedZoneId'] }, ctx).then(
      () => undefined,
      (e: unknown) => e
    );
    expect((error as Error).message).toContain(
      'CloudFormation defines no such attribute for this type (its attributes: Arn, Id)'
    );
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(sdMockSend.mock.calls.length).toBe(sendsBefore);
  });

  it('IAM Policy PolicyId is refused: CloudFormation defines only Id for AWS::IAM::Policy', async () => {
    const ctx = makeContext('AWS::IAM::Policy', 'my-policy');
    const error = await resolver
      .resolve({ 'Fn::Sub': 'p-${Target.PolicyId}' }, ctx)
      .then(
        () => undefined,
        (e: unknown) => e
      );
    // Re-raised by `Fn::Sub`, never rendered as the text "undefined".
    expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect((error as Error).message).toContain('(its attributes: Id)');
    expect(isMarkedNonRetryable(error)).toBe(true);
  });
});

describe('IntrinsicFunctionResolver - Fn::Sub same-stack implicit Ref', () => {
  // Per the CloudFormation spec, when ${X} appears in a 1-arg Fn::Sub body
  // and X is not in the explicit variable map (the 2-arg form's second
  // element), then if X is a resource logical id in the same stack it
  // resolves as Ref X. See #275 — cdkd's resolver already routes through
  // resolveRef, so once the DAG fix makes the same-stack resource deploy
  // first, ${MyRepo} substitutes correctly.
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
  });

  const makeContext = (
    extra: Partial<ResolverContext> = {}
  ): ResolverContext => ({
    template: { Resources: {} },
    resources: {
      MyRepo: {
        physicalId: 'cdkmyrepo123-abcdef',
        resourceType: 'AWS::ECR::Repository',
        properties: {},
        attributes: { Arn: 'arn:aws:ecr:us-east-1:123456789012:repository/cdkmyrepo123-abcdef' },
        dependencies: [],
      },
    },
    ...extra,
  });

  it('resolves bare ${X} to the same-stack resource physical id', async () => {
    const result = await resolver.resolve({ 'Fn::Sub': '${MyRepo}' }, makeContext());
    expect(result).toBe('cdkmyrepo123-abcdef');
  });

  it('substitutes ${X} embedded in a surrounding template string', async () => {
    const result = await resolver.resolve(
      { 'Fn::Sub': 'prefix/${MyRepo}:tag' },
      makeContext()
    );
    expect(result).toBe('prefix/cdkmyrepo123-abcdef:tag');
  });

  it('resolves a real ECR image URI shape combining pseudo parameters + same-stack ref', async () => {
    // The exact body shape from #275's integ fixture.
    const result = await resolver.resolve(
      {
        'Fn::Sub':
          '${AWS::AccountId}.dkr.ecr.${AWS::Region}.amazonaws.com/${MyRepo}:latest',
      },
      makeContext()
    );
    expect(result).toBe(
      '123456789012.dkr.ecr.us-east-1.amazonaws.com/cdkmyrepo123-abcdef:latest'
    );
  });

  it('resolves ${X.Attr} dotted form as implicit Fn::GetAtt', async () => {
    const result = await resolver.resolve({ 'Fn::Sub': '${MyRepo.Arn}' }, makeContext());
    expect(result).toBe('arn:aws:ecr:us-east-1:123456789012:repository/cdkmyrepo123-abcdef');
  });

  it('two-arg form variable map takes precedence over same-stack lookup', async () => {
    // When X appears in the 2-arg variable map, that wins regardless of
    // whether a same-stack resource named X exists.
    const result = await resolver.resolve(
      { 'Fn::Sub': ['${MyRepo}', { MyRepo: 'literal-from-map' }] },
      makeContext()
    );
    expect(result).toBe('literal-from-map');
  });

  it('keeps the placeholder literal when ${X} is not a resource / parameter / pseudo', async () => {
    const result = await resolver.resolve(
      { 'Fn::Sub': 'value=${NotARealResource}' },
      makeContext()
    );
    // Existing behavior: warn + keep ${NotARealResource} as-is.
    expect(result).toBe('value=${NotARealResource}');
  });
});

describe('IntrinsicFunctionResolver - Fn::Sub ${!Literal} escape', () => {
  // Per the CloudFormation spec, a `${` immediately followed by `!` is an
  // escape: `${!X}` renders as the LITERAL text `${X}` with NO variable
  // substitution. cdkd must strip the `!` and emit `${X}` verbatim without
  // attempting to resolve X as a variable / Ref / GetAtt (which previously
  // left the `${!X}` placeholder + a spurious "variable !X not found" warn).
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
  });

  const makeContext = (): ResolverContext => ({
    template: { Resources: {} },
    resources: {
      MyRepo: {
        physicalId: 'cdkmyrepo123-abcdef',
        resourceType: 'AWS::ECR::Repository',
        properties: {},
        attributes: {},
        dependencies: [],
      },
    },
  });

  it('emits ${X} literally for a bare ${!X} escape (no substitution)', async () => {
    const result = await resolver.resolve({ 'Fn::Sub': '${!NotAVar}' }, makeContext());
    expect(result).toBe('${NotAVar}');
  });

  it('emits the literal inside a surrounding string (the integ-fixture shape)', async () => {
    const result = await resolver.resolve(
      { 'Fn::Sub': 'before-${!NotAVar}-after' },
      makeContext()
    );
    expect(result).toBe('before-${NotAVar}-after');
  });

  it('handles a mixed string: resolves ${Real} and escapes ${!Lit}', async () => {
    const result = await resolver.resolve(
      { 'Fn::Sub': 'pre-${MyRepo}-${!Lit}-post' },
      makeContext()
    );
    expect(result).toBe('pre-cdkmyrepo123-abcdef-${Lit}-post');
  });

  it('escapes a token even when a same-named variable exists in the 2-arg map', async () => {
    // ${!MyRepo} is a literal escape and must NOT pick up the variable map value.
    const result = await resolver.resolve(
      { 'Fn::Sub': ['${MyRepo}-${!MyRepo}', { MyRepo: 'from-map' }] },
      makeContext()
    );
    expect(result).toBe('from-map-${MyRepo}');
  });
});

describe('IntrinsicFunctionResolver - AWS::NotificationARNs pseudo parameter', () => {
  // cdkd has no stack-notification-ARN concept, so AWS::NotificationARNs is
  // always an empty list, which a bare Ref resolves to (`[]`, issue #3809;
  // it used to be ''). Inside Fn::Sub it is REFUSED: CloudFormation rejects the template with
  // "variable AWS::NotificationARNs in Fn::Sub expression does not resolve to
  // a string" (measured by a CreateStack A/B). Before #3809 cdkd rendered ''.
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
  });

  const context: ResolverContext = {
    template: { Resources: {} },
    resources: {},
  };

  it('refuses ${AWS::NotificationARNs} in Fn::Sub as a list, non-retryable', async () => {
    const error = await resolver
      .resolve({ 'Fn::Sub': 'notif=${AWS::NotificationARNs};done' }, context)
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect((error as Error).message).toContain(
      'Fn::Sub: the variable ${AWS::NotificationARNs} resolves to a list'
    );
  });

  it('resolves a bare Ref: AWS::NotificationARNs to an empty LIST', async () => {
    const result = await resolver.resolve({ Ref: 'AWS::NotificationARNs' }, context);
    expect(result).toEqual([]);
  });

  it('evaluates the Fn::Equals-over-Fn::Join "no notification ARNs" idiom to TRUE', async () => {
    // With the Ref a string, the inner Fn::Join threw and `evaluateConditions`
    // downgraded the condition to false; it now matches CloudFormation.
    const conditions = await resolver.evaluateConditions({
      ...context,
      template: {
        Resources: {},
        Conditions: {
          NoArns: {
            'Fn::Equals': [{ 'Fn::Join': ['', { Ref: 'AWS::NotificationARNs' }] }, ''],
          },
        },
      } as never,
    });
    expect(conditions['NoArns']).toBe(true);
  });

  it('renders Fn::Join over Ref AWS::NotificationARNs as an empty string, as CloudFormation does', async () => {
    // Measured: CloudFormation renders `n=` for this template. Before #3809
    // the Ref was '' and Fn::Join refused it as "resolved to string".
    const result = await resolver.resolve(
      { 'Fn::Join': ['', ['n=', { 'Fn::Join': [',', { Ref: 'AWS::NotificationARNs' }] }]] },
      context
    );
    expect(result).toBe('n=');
  });
});

describe('IntrinsicFunctionResolver - nested attribute path fallback (Issue #381)', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
  });

  it('flat dot-key wins over nested-path walk (SDK provider shape)', async () => {
    const template: CloudFormationTemplate = {
      Resources: { Cluster: { Type: 'AWS::RDS::DBCluster', Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        Cluster: {
          physicalId: 'my-cluster',
          resourceType: 'AWS::RDS::DBCluster',
          properties: {},
          // SDK-provider shape: flat dot-key.
          attributes: { 'Endpoint.Port': '3306' },
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve(
      { 'Fn::GetAtt': ['Cluster', 'Endpoint.Port'] },
      context
    );
    expect(result).toBe('3306');
  });

  it('falls back to nested-path walk when flat dot-key is missing (CC API shape)', async () => {
    const template: CloudFormationTemplate = {
      Resources: { Cluster: { Type: 'AWS::RDS::DBCluster', Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        Cluster: {
          physicalId: 'my-cluster',
          resourceType: 'AWS::RDS::DBCluster',
          properties: {},
          // CC API shape: nested object.
          attributes: { Endpoint: { Port: 3306, Address: 'my-cluster.cluster-abc.us-east-1.rds.amazonaws.com' } },
          dependencies: [],
        },
      },
    };

    const port = await resolver.resolve({ 'Fn::GetAtt': ['Cluster', 'Endpoint.Port'] }, context);
    expect(port).toBe(3306);

    const addr = await resolver.resolve({ 'Fn::GetAtt': ['Cluster', 'Endpoint.Address'] }, context);
    expect(addr).toBe('my-cluster.cluster-abc.us-east-1.rds.amazonaws.com');
  });

  it('falls through to the physical-id fallback, which refuses a read-only attribute, when neither flat nor nested matches', async () => {
    const template: CloudFormationTemplate = {
      Resources: { Cluster: { Type: 'AWS::RDS::DBCluster', Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        Cluster: {
          physicalId: 'my-cluster',
          resourceType: 'AWS::RDS::DBCluster',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    // Endpoint not in attributes, RDS DBCluster constructAttribute falls
    // through to the physical-id fallback — which, go-to-k/cdkd#6242, now
    // refuses a CFn read-only attribute (Endpoint) instead of serving the id.
    const error = await resolver
      .resolve({ 'Fn::GetAtt': ['Cluster', 'Endpoint.Port'] }, context)
      .then(
        (value: unknown) => ({ served: value }),
        (e: unknown) => e
      );
    expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect((error as Error).message).toContain('Cannot resolve Fn::GetAtt [Cluster, Endpoint.Port]');
    expect((error as Error).message).toContain('is not the value CloudFormation returns');
    expect(resolver.getPhysicalIdFallbackCount()).toBe(0);
  });

  it('walks 3+ nested levels (defense-in-depth for deeper CFn shapes)', async () => {
    const template: CloudFormationTemplate = {
      Resources: { R: { Type: 'AWS::Custom::Foo', Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        R: {
          physicalId: 'r',
          resourceType: 'AWS::Custom::Foo',
          properties: {},
          attributes: { A: { B: { C: 'deep-value' } } },
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ 'Fn::GetAtt': ['R', 'A.B.C'] }, context);
    expect(result).toBe('deep-value');
  });

  it('handles intermediate non-object cleanly (no TypeError on string-traversal)', async () => {
    const template: CloudFormationTemplate = {
      Resources: { R: { Type: 'AWS::Custom::Foo', Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        R: {
          physicalId: 'r',
          resourceType: 'AWS::Custom::Foo',
          properties: {},
          attributes: { Endpoint: 'flat-string-not-object' },
          dependencies: [],
        },
      },
    };

    // 'Endpoint' is a flat string, can't walk into '.Port' — fall through.
    const result = await resolver.resolve({ 'Fn::GetAtt': ['R', 'Endpoint.Port'] }, context);
    // Custom resource type → constructAttribute falls through to physicalId.
    expect(result).toBe('r');
  });

  describe('AWS::ECS::Service Name attribute (constructAttribute fallback)', () => {
    const mkContext = (physicalId: string, attributes: Record<string, unknown> = {}): ResolverContext => {
      const template: CloudFormationTemplate = {
        Resources: { Svc: { Type: 'AWS::ECS::Service', Properties: {} } },
      };
      return {
        template,
        resources: {
          Svc: {
            physicalId,
            resourceType: 'AWS::ECS::Service',
            properties: {},
            attributes,
            dependencies: [],
          },
        },
      };
    };

    it('returns the last `/` segment of a plain service ARN as Name', async () => {
      const arn = 'arn:aws:ecs:us-east-1:111111111111:service/my-cluster/MyStack-MyService';
      const result = await resolver.resolve({ 'Fn::GetAtt': ['Svc', 'Name'] }, mkContext(arn));
      expect(result).toBe('MyStack-MyService');
    });

    it('handles the <serviceArn>|<clusterName> composite shape — strips suffix, returns last ARN segment', async () => {
      const composite =
        'arn:aws:ecs:us-east-1:111111111111:service/my-cluster/MyStack-MyService|my-cluster';
      const result = await resolver.resolve({ 'Fn::GetAtt': ['Svc', 'Name'] }, mkContext(composite));
      expect(result).toBe('MyStack-MyService');
    });

    it('handles the import-format <clusterArn>|<serviceName> composite shape — returns RHS', async () => {
      const composite =
        'arn:aws:ecs:us-east-1:111111111111:cluster/my-cluster|MyStack-MyService';
      const result = await resolver.resolve({ 'Fn::GetAtt': ['Svc', 'Name'] }, mkContext(composite));
      expect(result).toBe('MyStack-MyService');
    });

    it('prefers the flat-key attributes.Name when set (does not fall through to constructAttribute)', async () => {
      // The provider stores `attributes.Name` at create time; the flat-key
      // lookup hits before constructAttribute, so this is the happy path.
      const arn = 'arn:aws:ecs:us-east-1:111111111111:service/my-cluster/MyStack-MyService';
      const result = await resolver.resolve(
        { 'Fn::GetAtt': ['Svc', 'Name'] },
        mkContext(arn, { Name: 'cached-from-create' })
      );
      expect(result).toBe('cached-from-create');
    });

    it('refuses an attribute the schema does not declare on AWS::ECS::Service (#8706)', async () => {
      const arn = 'arn:aws:ecs:us-east-1:111111111111:service/my-cluster/MyStack-MyService';
      await expect(
        resolver.resolve({ 'Fn::GetAtt': ['Svc', 'NotAnAttribute'] }, mkContext(arn))
      ).rejects.toThrow(/schema declares no property NotAnAttribute/);
    });
  });
});

describe('IntrinsicFunctionResolver - unknown intrinsic detection', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
  });

  const context = (): ResolverContext => ({
    template: { Resources: {} },
    resources: {},
  });

  // (a) an unknown Fn:: throws with the issue link
  it('throws on an unknown Fn:: intrinsic with a pre-filled GitHub issue link', async () => {
    await expect(
      resolver.resolve({ 'Fn::ToJsonString': { foo: 'bar' } }, context())
    ).rejects.toThrow(
      'Unsupported CloudFormation intrinsic function "Fn::ToJsonString": cdkd does not support resolving it yet.'
    );

    await expect(
      resolver.resolve({ 'Fn::ToJsonString': { foo: 'bar' } }, context())
    ).rejects.toThrow(
      'https://github.com/go-to-k/cdkd/issues/new?title=Support%20intrinsic%20Fn%3A%3AToJsonString&labels=intrinsic-support'
    );
  });

  it.each([['Fn::Length'], ['Fn::ForEach'], ['Fn::Contains']])(
    'throws on CFn language-extension intrinsic %s',
    async (key) => {
      await expect(resolver.resolve({ [key]: [] }, context())).rejects.toThrow(
        `Unsupported CloudFormation intrinsic function "${key}"`
      );
    }
  );

  /**
   * go-to-k/cdkd#3950: the key used to print as `"${displayIdent(key)}"`, so
   * a `"` in it closed the hand-written quote. A plain key keeps the quotes
   * (the cases above); any other is described, since a JSON-quoted `$( )`
   * would still run in the sentence naming `cdkd`. The whole message is
   * pasted.
   */
  it('describes a non-plain key rather than quoting it, and no pasted span runs', async () => {
    const messages: Array<{ value: string; message: string }> = [];
    for (const { value } of PAYLOADS) {
      const key = `Fn::${value}`;
      let message = '';
      try {
        await resolver.resolve({ [key]: 1 }, context());
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, value).toContain(
        'Unsupported CloudFormation intrinsic function whose name is not a plain identifier: '
      );
      expect(message, value).not.toContain(key);
      expect(message, value).toContain(encodeURIComponent(`Support intrinsic ${key}`));
      messages.push({ value, message });
    }
    withPasteDir((dir) => {
      for (const { value, message } of messages) {
        expect(spansThatRun(message, dir), value).toEqual([]);
      }
    });
  }, 60_000);

  it('embeds the url-encoded intrinsic key in the issue title for an arbitrary unknown key', async () => {
    await expect(
      resolver.resolve({ 'Fn::SomethingNew': 1 }, context())
    ).rejects.toThrow(
      'title=Support%20intrinsic%20Fn%3A%3ASomethingNew&labels=intrinsic-support'
    );
  });

  // (b) a lone unknown single-key intrinsic throws (Ref-prefixed safety net is
  // covered by the false-positive guard below; here we cover a bare Fn:: key
  // that sits alone as the only key on the node).
  it('throws on a lone unknown single-key Fn:: intrinsic node', async () => {
    await expect(resolver.resolve({ 'Fn::Mystery': 'x' }, context())).rejects.toThrow(
      'Unsupported CloudFormation intrinsic function "Fn::Mystery"'
    );
  });

  it('throws when an unknown intrinsic is nested deep inside an object', async () => {
    await expect(
      resolver.resolve(
        { Properties: { Config: { Value: { 'Fn::Length': ['a', 'b'] } } } },
        context()
      )
    ).rejects.toThrow('Unsupported CloudFormation intrinsic function "Fn::Length"');
  });

  it('throws when an unknown intrinsic is nested inside an array', async () => {
    await expect(
      resolver.resolve([{ 'Fn::ToJsonString': {} }], context())
    ).rejects.toThrow('Unsupported CloudFormation intrinsic function "Fn::ToJsonString"');
  });

  // (c) false-positive guard: a multi-key object carrying an UNKNOWN
  // "Fn::Something" property alongside siblings must NOT trip the new
  // unknown-intrinsic detection — only a lone single-key node is flagged.
  // (A multi-key object whose key is `Ref` or a HANDLED `Fn::X` is governed by
  // the pre-existing `'X' in obj` branches at the top of resolveValue, which
  // intentionally match regardless of sibling keys — that path is unchanged.)
  it('does NOT throw on a multi-key object with an unknown "Fn::X" property alongside siblings', async () => {
    const input = { 'Fn::ToJsonString': 'data', Sibling: 'kept' };
    const result = await resolver.resolve(input, context());
    expect(result).toEqual({ 'Fn::ToJsonString': 'data', Sibling: 'kept' });
  });

  it('does NOT throw on a single-key object whose key is neither Ref nor Fn:: prefixed', async () => {
    const input = { Reference: 'not-an-intrinsic' };
    const result = await resolver.resolve(input, context());
    expect(result).toEqual({ Reference: 'not-an-intrinsic' });
  });

  it('does NOT throw on a single-key object whose key contains but does not start with "Fn::"', async () => {
    const input = { 'My::Fn::Thing': 'value' };
    const result = await resolver.resolve(input, context());
    expect(result).toEqual({ 'My::Fn::Thing': 'value' });
  });

  // (d) all existing handled intrinsics still resolve (smoke test that the
  // new detection did not break the recognized set).
  it('still resolves every handled intrinsic without throwing', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Mappings: { M: { K: { V: 'mapped' } } },
      Conditions: {},
      Parameters: {},
    };
    const ctx: ResolverContext = {
      template,
      resources: {
        Res: {
          physicalId: 'phys-id',
          resourceType: 'AWS::Custom::Foo',
          properties: {},
          attributes: { Attr: 'attr-val' },
          dependencies: [],
        },
      },
      parameters: { P: 'pval' },
      conditions: { C: true },
    };

    expect(await resolver.resolve({ Ref: 'Res' }, ctx)).toBe('phys-id');
    expect(await resolver.resolve({ Ref: 'P' }, ctx)).toBe('pval');
    expect(await resolver.resolve({ 'Fn::GetAtt': ['Res', 'Attr'] }, ctx)).toBe('attr-val');
    expect(await resolver.resolve({ 'Fn::Join': ['-', ['a', 'b']] }, ctx)).toBe('a-b');
    expect(await resolver.resolve({ 'Fn::Sub': 'static-text' }, ctx)).toBe('static-text');
    expect(await resolver.resolve({ 'Fn::Select': [1, ['a', 'b', 'c']] }, ctx)).toBe('b');
    expect(await resolver.resolve({ 'Fn::Split': [',', 'a,b'] }, ctx)).toEqual(['a', 'b']);
    expect(await resolver.resolve({ 'Fn::If': ['C', 'yes', 'no'] }, ctx)).toBe('yes');
    expect(await resolver.resolve({ 'Fn::Equals': ['x', 'x'] }, ctx)).toBe(true);
    expect(await resolver.resolve({ 'Fn::And': [true, true] }, ctx)).toBe(true);
    expect(await resolver.resolve({ 'Fn::Or': [false, true] }, ctx)).toBe(true);
    expect(await resolver.resolve({ 'Fn::Not': [false] }, ctx)).toBe(true);
    expect(await resolver.resolve({ 'Fn::FindInMap': ['M', 'K', 'V'] }, ctx)).toBe('mapped');
    expect(await resolver.resolve({ 'Fn::Base64': 'hi' }, ctx)).toBe(
      Buffer.from('hi').toString('base64')
    );
  });
});

describe('IntrinsicFunctionResolver - Fn::GetAtt with a dynamic (intrinsic) attribute name', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
  });

  const mkContext = (attrNameValue: unknown): ResolverContext => {
    const template: CloudFormationTemplate = {
      Resources: {
        Res: { Type: 'AWS::Custom::Foo', Properties: {} },
      },
      Parameters: {},
    };
    return {
      template,
      resources: {
        Res: {
          physicalId: 'phys-id',
          resourceType: 'AWS::Custom::Foo',
          properties: {},
          attributes: { Arn: 'the-arn-value' },
          dependencies: [],
        },
      },
      parameters: { AttrNameParam: attrNameValue as string },
    };
  };

  it('resolves a {Ref: AttrNameParam} attribute name the same as a literal attribute name', async () => {
    const context = mkContext('Arn');

    const dynamic = await resolver.resolve(
      { 'Fn::GetAtt': ['Res', { Ref: 'AttrNameParam' }] },
      context
    );
    const literal = await resolver.resolve({ 'Fn::GetAtt': ['Res', 'Arn'] }, context);

    expect(dynamic).toBe('the-arn-value');
    expect(dynamic).toBe(literal);
  });

  it('resolves an Fn::Sub attribute name the same as a literal attribute name', async () => {
    const context = mkContext('ignored');

    const dynamic = await resolver.resolve(
      { 'Fn::GetAtt': ['Res', { 'Fn::Sub': 'Arn' }] },
      context
    );

    expect(dynamic).toBe('the-arn-value');
  });

  it('reads a Number parameter as its text (go-to-k/cdkd#8950)', async () => {
    const context = mkContext(1);
    context.resources['Res']!.attributes = { '1': 'one' };
    await expect(
      resolver.resolve({ 'Fn::GetAtt': ['Res', { Ref: 'AttrNameParam' }] }, context)
    ).resolves.toBe('one');
  });

  it('throws a clear error when the resolved attribute name is not a string', async () => {
    // Parameter resolves to a non-string (e.g. a numeric CommaDelimitedList
    // entry coerced upstream); the GetAtt attribute name must be a string.
    const context = mkContext(['not', 'a', 'string']);

    await expect(
      resolver.resolve({ 'Fn::GetAtt': ['Res', { Ref: 'AttrNameParam' }] }, context)
    ).rejects.toThrow(/attribute name for Res must resolve to a string/);
  });
});

describe('IntrinsicFunctionResolver - Fn::Join over a list-returning intrinsic', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
  });

  it('should resolve Fn::Join whose second arg is Fn::Cidr (single list-returning intrinsic)', async () => {
    const context: ResolverContext = {
      resources: {},
      template: {} as CloudFormationTemplate,
    };

    // Fn::Cidr('10.0.0.0/16', 4, 8) -> 4 /24 blocks, joined by ','.
    const result = await resolver.resolve(
      { 'Fn::Join': [',', { 'Fn::Cidr': ['10.0.0.0/16', 4, 8] }] },
      context
    );

    expect(result).toBe('10.0.0.0/24,10.0.1.0/24,10.0.2.0/24,10.0.3.0/24');
  });

  it('should resolve Fn::Join whose second arg is Fn::Split', async () => {
    const context: ResolverContext = {
      resources: {},
      template: {} as CloudFormationTemplate,
    };

    // Fn::Split(',', 'a,b,c') -> ['a','b','c'], re-joined with '|'.
    const result = await resolver.resolve(
      { 'Fn::Join': ['|', { 'Fn::Split': [',', 'a,b,c'] }] },
      context
    );

    expect(result).toBe('a|b|c');
  });

  it('should resolve Fn::Join whose second arg is Fn::GetAZs', async () => {
    mockEc2Send.mockResolvedValueOnce({
      AvailabilityZones: [
        { ZoneName: 'us-east-1a', State: 'available' },
        { ZoneName: 'us-east-1b', State: 'available' },
        { ZoneName: 'us-east-1c', State: 'available' },
      ],
    });

    const context: ResolverContext = {
      resources: {},
      template: { Resources: {} },
    };

    const result = await resolver.resolve(
      { 'Fn::Join': [',', { 'Fn::GetAZs': '' }] },
      context
    );

    expect(result).toBe('us-east-1a,us-east-1b,us-east-1c');
  });

  it('should resolve Fn::Join whose second arg is a Ref to a CommaDelimitedList parameter', async () => {
    const context: ResolverContext = {
      resources: {},
      template: {} as CloudFormationTemplate,
      // A CommaDelimitedList parameter resolves to a real array value.
      parameters: { SubnetIds: ['subnet-aaa', 'subnet-bbb', 'subnet-ccc'] },
    };

    const result = await resolver.resolve(
      { 'Fn::Join': [',', { Ref: 'SubnetIds' }] },
      context
    );

    expect(result).toBe('subnet-aaa,subnet-bbb,subnet-ccc');
  });

  it('joins a Route 53 HostedZone NameServers attribute stored as a list', async () => {
    const context: ResolverContext = {
      template: {} as CloudFormationTemplate,
      resources: {
        HostedZone: {
          physicalId: 'Z1234567890',
          resourceType: 'AWS::Route53::HostedZone',
          properties: { Name: 'example.com' },
          attributes: {
            NameServers: ['ns-1.example.com', 'ns-2.example.com'],
          },
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve(
      { 'Fn::Join': [',', { 'Fn::GetAtt': ['HostedZone', 'NameServers'] }] },
      context
    );

    expect(result).toBe('ns-1.example.com,ns-2.example.com');
  });

  // --- Route 53 HostedZone.NameServers list-shape fences (issue #1873) ------
  // The normalization block in `resolveGetAtt` is guarded THREE ways
  // (resourceType === HostedZone, attributeName === NameServers, value is a
  // string) and produces `[]` for the empty string. Each of the tests below
  // is written so that removing exactly one of those pieces turns it RED —
  // joining the result with the SAME `,` the block splits on cannot do that,
  // because `['a,b'].join(',')` and `['a','b'].join(',')` are the same string.
  const legacyHostedZoneContext = (nameServers: unknown): ResolverContext => ({
    template: {} as CloudFormationTemplate,
    resources: {
      HostedZone: {
        physicalId: 'Z1234567890',
        resourceType: 'AWS::Route53::HostedZone',
        properties: { Name: 'example.com' },
        attributes: {
          Id: 'Z1234567890',
          NameServers: nameServers,
        },
        dependencies: [],
      },
    },
  });

  it('normalizes the legacy comma-delimited HostedZone NameServers state into a real list', async () => {
    const context = legacyHostedZoneContext('ns-1.example.com,ns-2.example.com');

    // Assert the BARE Fn::GetAtt result: this pins the element COUNT and the
    // per-element values, so replacing `flatValue.split(',')` with
    // `[flatValue]` fails here (a single element still "is not a string").
    const bare = await resolver.resolve({ 'Fn::GetAtt': ['HostedZone', 'NameServers'] }, context);
    expect(bare).toEqual(['ns-1.example.com', 'ns-2.example.com']);

    // And the Fn::Join over it, joined with a delimiter that DIFFERS from the
    // split delimiter so the join cannot reconstruct the un-split string.
    const joined = await resolver.resolve(
      { 'Fn::Join': [' | ', { 'Fn::GetAtt': ['HostedZone', 'NameServers'] }] },
      context
    );
    expect(joined).toBe('ns-1.example.com | ns-2.example.com');
  });

  it('normalizes an EMPTY legacy NameServers string to an empty list, not a one-element list', async () => {
    // The `flatValue === '' ? [] : flatValue.split(',')` ternary: an
    // unconditional `''.split(',')` yields `['']`, i.e. one bogus empty name
    // server that Fn::Join would render as an empty string.
    const context = legacyHostedZoneContext('');

    const bare = await resolver.resolve({ 'Fn::GetAtt': ['HostedZone', 'NameServers'] }, context);
    expect(bare).toEqual([]);
    expect(bare).toHaveLength(0);
  });

  it('leaves a HostedZone attribute OTHER than NameServers a string (attributeName guard)', async () => {
    // Negative control for `attributeName === 'NameServers'`. Without that
    // guard `.Id` would resolve to `['Z1234567890']` and every consumer that
    // interpolates the zone id would silently receive an array.
    const context = legacyHostedZoneContext('ns-1.example.com,ns-2.example.com');

    const result = await resolver.resolve({ 'Fn::GetAtt': ['HostedZone', 'Id'] }, context);

    expect(Array.isArray(result)).toBe(false);
    expect(result).toBe('Z1234567890');
  });

  it('leaves a NON-Route 53 resource NameServers attribute a string (resourceType guard)', async () => {
    // Negative control for `resource.resourceType === 'AWS::Route53::HostedZone'`.
    // The attribute name matches, and the value happens to contain a comma —
    // only the resource-type guard keeps it a string. A custom resource is the
    // realistic carrier: its outputs are opaque strings cdkd must not reshape.
    const context: ResolverContext = {
      template: {} as CloudFormationTemplate,
      resources: {
        Lookup: {
          physicalId: 'lookup-1',
          resourceType: 'Custom::DnsLookup',
          properties: {},
          attributes: {
            NameServers: 'ns-1.example.com,ns-2.example.com',
          },
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ 'Fn::GetAtt': ['Lookup', 'NameServers'] }, context);

    expect(Array.isArray(result)).toBe(false);
    expect(result).toBe('ns-1.example.com,ns-2.example.com');
  });

  it('resolves Fn::Select over the HostedZone NameServers list (both state shapes)', async () => {
    // Fn::Select is the other common read shape over the list. On the legacy
    // string state it is ONLY correct once the normalization has produced N
    // elements — `[flatValue]` makes index 1 out of bounds.
    const listState = legacyHostedZoneContext(['ns-1.example.com', 'ns-2.example.com']);
    const stringState = legacyHostedZoneContext('ns-1.example.com,ns-2.example.com');

    for (const context of [listState, stringState]) {
      const first = await resolver.resolve(
        { 'Fn::Select': [0, { 'Fn::GetAtt': ['HostedZone', 'NameServers'] }] },
        context
      );
      const second = await resolver.resolve(
        { 'Fn::Select': [1, { 'Fn::GetAtt': ['HostedZone', 'NameServers'] }] },
        context
      );

      expect(first).toBe('ns-1.example.com');
      expect(second).toBe('ns-2.example.com');
    }
  });

  it('should still resolve Fn::Join whose second arg is a literal array (regression)', async () => {
    const context: ResolverContext = {
      resources: {},
      template: {} as CloudFormationTemplate,
    };

    const result = await resolver.resolve(
      { 'Fn::Join': ['-', ['a', 'b', 'c']] },
      context
    );

    expect(result).toBe('a-b-c');
  });

  it('should throw a clear error when the second arg resolves to a non-list', async () => {
    const context: ResolverContext = {
      resources: {},
      template: {} as CloudFormationTemplate,
      parameters: { NotAList: 'just-a-string' },
    };

    await expect(
      resolver.resolve({ 'Fn::Join': [',', { Ref: 'NotAList' }] }, context)
    ).rejects.toThrow(/Fn::Join's second argument must be a list/);
  });
});

describe('IntrinsicFunctionResolver - evaluateConditions composite refs (#840)', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
  });

  // Build a template whose conditions key off two parameters so we can drive
  // every truth combination through real `Fn::Equals` / `{Condition: X}` refs.
  const buildTemplate = (
    conditions: Record<string, unknown>
  ): CloudFormationTemplate => ({
    Resources: {},
    Parameters: {
      Tier: { Type: 'String' },
      Region: { Type: 'String' },
    },
    Conditions: conditions,
  });

  const truthCombos: Array<{ tier: string; region: string; premium: boolean; primary: boolean }> = [
    { tier: 'premium', region: 'primary', premium: true, primary: true },
    { tier: 'premium', region: 'secondary', premium: true, primary: false },
    { tier: 'basic', region: 'primary', premium: false, primary: true },
    { tier: 'basic', region: 'secondary', premium: false, primary: false },
  ];

  it('resolves Fn::And of two {Condition: X} refs for every truth combination', async () => {
    const template = buildTemplate({
      IsPremium: { 'Fn::Equals': [{ Ref: 'Tier' }, 'premium'] },
      IsPrimaryRegion: { 'Fn::Equals': [{ Ref: 'Region' }, 'primary'] },
      IsPremiumPrimary: {
        'Fn::And': [{ Condition: 'IsPremium' }, { Condition: 'IsPrimaryRegion' }],
      },
    });

    for (const c of truthCombos) {
      const conditions = await resolver.evaluateConditions({
        template,
        resources: {},
        parameters: { Tier: c.tier, Region: c.region },
      });
      expect(conditions['IsPremium']).toBe(c.premium);
      expect(conditions['IsPrimaryRegion']).toBe(c.primary);
      // And(premium, primary)
      expect(conditions['IsPremiumPrimary']).toBe(c.premium && c.primary);
    }
  });

  it('is declaration-order independent (composite declared BEFORE its referenced conditions)', async () => {
    // IsPremiumPrimary references IsPremium / IsPrimaryRegion but is declared
    // first. Object insertion order would have evaluated it before its deps
    // under the old code, mis-evaluating to And(false, false) = false.
    const template = buildTemplate({
      IsPremiumPrimary: {
        'Fn::And': [{ Condition: 'IsPremium' }, { Condition: 'IsPrimaryRegion' }],
      },
      IsPremium: { 'Fn::Equals': [{ Ref: 'Tier' }, 'premium'] },
      IsPrimaryRegion: { 'Fn::Equals': [{ Ref: 'Region' }, 'primary'] },
    });

    // basic + primary -> And(false, true) = false (the integ-failing case)
    const basic = await resolver.evaluateConditions({
      template,
      resources: {},
      parameters: { Tier: 'basic', Region: 'primary' },
    });
    expect(basic['IsPremium']).toBe(false);
    expect(basic['IsPrimaryRegion']).toBe(true);
    expect(basic['IsPremiumPrimary']).toBe(false);

    // premium + primary -> And(true, true) = true
    const premium = await resolver.evaluateConditions({
      template,
      resources: {},
      parameters: { Tier: 'premium', Region: 'primary' },
    });
    expect(premium['IsPremiumPrimary']).toBe(true);
  });

  it('resolves Fn::Or of {Condition: X} refs', async () => {
    const template = buildTemplate({
      IsPremium: { 'Fn::Equals': [{ Ref: 'Tier' }, 'premium'] },
      IsPrimaryRegion: { 'Fn::Equals': [{ Ref: 'Region' }, 'primary'] },
      IsPremiumOrPrimary: {
        'Fn::Or': [{ Condition: 'IsPremium' }, { Condition: 'IsPrimaryRegion' }],
      },
    });

    for (const c of truthCombos) {
      const conditions = await resolver.evaluateConditions({
        template,
        resources: {},
        parameters: { Tier: c.tier, Region: c.region },
      });
      expect(conditions['IsPremiumOrPrimary']).toBe(c.premium || c.primary);
    }
  });

  it('resolves Fn::Not of a {Condition: X} ref', async () => {
    const template = buildTemplate({
      IsPremium: { 'Fn::Equals': [{ Ref: 'Tier' }, 'premium'] },
      IsNotPremium: { 'Fn::Not': [{ Condition: 'IsPremium' }] },
    });

    const premium = await resolver.evaluateConditions({
      template,
      resources: {},
      parameters: { Tier: 'premium', Region: 'x' },
    });
    expect(premium['IsNotPremium']).toBe(false);

    const basic = await resolver.evaluateConditions({
      template,
      resources: {},
      parameters: { Tier: 'basic', Region: 'x' },
    });
    expect(basic['IsNotPremium']).toBe(true);
  });

  it('resolves nested composite refs (composite referencing another composite)', async () => {
    const template = buildTemplate({
      IsPremium: { 'Fn::Equals': [{ Ref: 'Tier' }, 'premium'] },
      IsPrimaryRegion: { 'Fn::Equals': [{ Ref: 'Region' }, 'primary'] },
      IsPremiumPrimary: {
        'Fn::And': [{ Condition: 'IsPremium' }, { Condition: 'IsPrimaryRegion' }],
      },
      // References the composite IsPremiumPrimary plus a leaf condition.
      IsDeployable: {
        'Fn::Or': [{ Condition: 'IsPremiumPrimary' }, { Condition: 'IsPrimaryRegion' }],
      },
    });

    const basicPrimary = await resolver.evaluateConditions({
      template,
      resources: {},
      parameters: { Tier: 'basic', Region: 'primary' },
    });
    // IsPremiumPrimary = And(false,true) = false; IsDeployable = Or(false,true) = true
    expect(basicPrimary['IsPremiumPrimary']).toBe(false);
    expect(basicPrimary['IsDeployable']).toBe(true);
  });

  it('downgrades a circular {Condition: X} reference to false instead of looping', async () => {
    const warnSpy = vi.spyOn(
      (resolver as unknown as { logger: { warn: (m: string) => void } }).logger,
      'warn'
    );
    const template = buildTemplate({
      CondA: { 'Fn::And': [{ Condition: 'CondB' }, { 'Fn::Equals': ['x', 'x'] }] },
      CondB: { 'Fn::And': [{ Condition: 'CondA' }, { 'Fn::Equals': ['x', 'x'] }] },
    });

    const conditions = await resolver.evaluateConditions({
      template,
      resources: {},
      parameters: {},
    });

    // Both collapse to false; no infinite recursion / stack overflow.
    expect(conditions['CondA']).toBe(false);
    expect(conditions['CondB']).toBe(false);
    expect(
      warnSpy.mock.calls.some(([m]) => String(m).includes('Circular condition reference'))
    ).toBe(true);
  });

  it('warns and assumes false for a {Condition: X} ref to an undeclared condition', async () => {
    const template = buildTemplate({
      IsBoth: { 'Fn::And': [{ Condition: 'Missing' }, { 'Fn::Equals': ['x', 'x'] }] },
    });

    const conditions = await resolver.evaluateConditions({
      template,
      resources: {},
      parameters: {},
    });
    // And(false, true) = false because Missing is undeclared.
    expect(conditions['IsBoth']).toBe(false);
  });

  it('does not misdetect a resource property literally named "Condition"', async () => {
    // A `{ Condition: 'X', Other: 'Y' }` object (>1 key) is a normal object,
    // not a condition reference — it must be resolved recursively, not routed
    // through resolveConditionReference.
    const result = await resolver.resolve(
      { Condition: 'SomeString', Other: { Ref: 'P' } },
      {
        template: { Resources: {} },
        resources: {},
        parameters: { P: 'pval' },
      }
    );
    expect(result).toEqual({ Condition: 'SomeString', Other: 'pval' });
  });

  it('does not coerce a single-key { Condition: "X" } resource property to a boolean in normal context', async () => {
    // A single-key `{ Condition: '<string>' }` object IS the named-condition
    // reference form — but only inside `evaluateConditions`, which threads a
    // `conditionResolver` hook onto the context. In a normal resource / output
    // property context (the public `resolve` entry, no conditionResolver) the
    // same shape is just a plain property literally named `Condition` and MUST
    // resolve as an ordinary object — never get coerced to `false` by
    // resolveConditionReference (which, lacking a resolver hook AND a
    // `conditions` map, would otherwise return false and corrupt the property).
    const result = await resolver.resolve(
      { Condition: 'Foo' },
      {
        template: { Resources: {} },
        resources: {},
        parameters: {},
      }
    );
    expect(result).toEqual({ Condition: 'Foo' });
    expect(result).not.toBe(false);
  });
});

describe('IntrinsicFunctionResolver - AWS::CloudWatch::CompositeAlarm Fn::GetAtt', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
    mockEc2Send.mockReset();
  });

  it('resolves Arn to the :alarm: ARN built from the physical id (not the alarm name)', async () => {
    // AWS::CloudWatch::CompositeAlarm has no SDK provider, so it is routed via
    // Cloud Control and its Arn may not be captured in attributes. Without the
    // constructAttribute case, Fn::GetAtt(<CompositeAlarm>, 'Arn') fell through
    // to the physicalId default and returned the alarm NAME instead of its ARN.
    const template: CloudFormationTemplate = {
      Resources: {
        MyComposite: { Type: 'AWS::CloudWatch::CompositeAlarm', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        MyComposite: {
          physicalId: 'my-composite-alarm',
          resourceType: 'AWS::CloudWatch::CompositeAlarm',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve(
      { 'Fn::GetAtt': ['MyComposite', 'Arn'] },
      context
    );
    expect(result).toBe('arn:aws:cloudwatch:us-east-1:123456789012:alarm:my-composite-alarm');
    // No live lookup is needed for a CompositeAlarm ARN.
    expect(mockEc2Send).not.toHaveBeenCalled();
  });

  it('refuses a non-Arn attribute the schema does not declare (#8706)', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        MyComposite: { Type: 'AWS::CloudWatch::CompositeAlarm', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        MyComposite: {
          physicalId: 'my-composite-alarm',
          resourceType: 'AWS::CloudWatch::CompositeAlarm',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    // go-to-k/cdkd#8706: a name the type's schema does not declare is refused, never the physical id.
    await expect(
      resolver.resolve({ 'Fn::GetAtt': ['MyComposite', 'SomethingElse'] }, context)
    ).rejects.toThrow(/schema declares no property SomethingElse/);
  });
});

describe('IntrinsicFunctionResolver - AWS::EC2::Instance Fn::GetAtt (live DescribeInstances)', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
    mockEc2Send.mockReset();
  });

  it('resolves PrivateIp to the live IP from DescribeInstances (not the instance id)', async () => {
    // Without the live-lookup case, Fn::GetAtt(<Instance>, 'PrivateIp') fell
    // through to the physicalId default and handed the instance id to a
    // downstream consumer expecting an IP (e.g. an ELBv2 IP-target group
    // registration rejects `i-...` with `not a valid IPv4 address`).
    mockEc2Send.mockResolvedValue({
      Reservations: [
        {
          Instances: [
            {
              InstanceId: 'i-0123456789abcdef0',
              PrivateIpAddress: '10.0.3.42',
              PublicIpAddress: '54.1.2.3',
              PrivateDnsName: 'ip-10-0-3-42.ec2.internal',
              PublicDnsName: 'ec2-54-1-2-3.compute-1.amazonaws.com',
              Placement: { AvailabilityZone: 'us-east-1a' },
            },
          ],
        },
      ],
    });

    const template: CloudFormationTemplate = {
      Resources: {
        MyInstance: { Type: 'AWS::EC2::Instance', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        MyInstance: {
          physicalId: 'i-0123456789abcdef0',
          resourceType: 'AWS::EC2::Instance',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve(
      { 'Fn::GetAtt': ['MyInstance', 'PrivateIp'] },
      context
    );
    expect(result).toBe('10.0.3.42');
    expect(mockEc2Send).toHaveBeenCalledTimes(1);
  });

  it('resolves the other live attributes (PublicIp / DnsName / AvailabilityZone)', async () => {
    mockEc2Send.mockResolvedValue({
      Reservations: [
        {
          Instances: [
            {
              InstanceId: 'i-0123456789abcdef0',
              PrivateIpAddress: '10.0.3.42',
              PublicIpAddress: '54.1.2.3',
              PrivateDnsName: 'ip-10-0-3-42.ec2.internal',
              PublicDnsName: 'ec2-54-1-2-3.compute-1.amazonaws.com',
              Placement: { AvailabilityZone: 'us-east-1a' },
            },
          ],
        },
      ],
    });

    const template: CloudFormationTemplate = {
      Resources: {
        MyInstance: { Type: 'AWS::EC2::Instance', Properties: {} },
      },
    };
    const makeContext = (): ResolverContext => ({
      template,
      resources: {
        MyInstance: {
          physicalId: 'i-0123456789abcdef0',
          resourceType: 'AWS::EC2::Instance',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    });

    expect(await resolver.resolve({ 'Fn::GetAtt': ['MyInstance', 'PublicIp'] }, makeContext())).toBe(
      '54.1.2.3'
    );
    expect(
      await resolver.resolve({ 'Fn::GetAtt': ['MyInstance', 'PublicDnsName'] }, makeContext())
    ).toBe('ec2-54-1-2-3.compute-1.amazonaws.com');
    expect(
      await resolver.resolve({ 'Fn::GetAtt': ['MyInstance', 'AvailabilityZone'] }, makeContext())
    ).toBe('us-east-1a');
  });

  it('caches per (physicalId, attribute) so a repeated reference makes one DescribeInstances call', async () => {
    mockEc2Send.mockResolvedValue({
      Reservations: [{ Instances: [{ PrivateIpAddress: '10.0.3.42' }] }],
    });

    const template: CloudFormationTemplate = {
      Resources: {
        MyInstance: { Type: 'AWS::EC2::Instance', Properties: {} },
      },
    };
    const makeContext = (): ResolverContext => ({
      template,
      resources: {
        MyInstance: {
          physicalId: 'i-0123456789abcdef0',
          resourceType: 'AWS::EC2::Instance',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    });

    expect(await resolver.resolve({ 'Fn::GetAtt': ['MyInstance', 'PrivateIp'] }, makeContext())).toBe(
      '10.0.3.42'
    );
    expect(await resolver.resolve({ 'Fn::GetAtt': ['MyInstance', 'PrivateIp'] }, makeContext())).toBe(
      '10.0.3.42'
    );
    expect(mockEc2Send).toHaveBeenCalledTimes(1);
  });

  // Issue #3077, the consumer half of the provider fix. A stored `''` is a HIT
  // for the flat lookup (`flatValue !== undefined`), so it shadows this live
  // arm for the life of the record -- which is why a provider must OMIT an
  // attribute it could not read back rather than record `''`. The record
  // shape below (`InstanceId` only) is exactly what `EC2Provider` writes for
  // a `--no-wait` instance that was still `pending` at create time.
  it('serves a stored empty string WITHOUT re-describing the instance (the shadowing the providers must not manufacture)', async () => {
    mockEc2Send.mockResolvedValue({
      Reservations: [{ Instances: [{ PrivateIpAddress: '10.0.3.42' }] }],
    });
    const context: ResolverContext = {
      template: { Resources: { MyInstance: { Type: 'AWS::EC2::Instance', Properties: {} } } },
      resources: {
        MyInstance: {
          physicalId: 'i-0123456789abcdef0',
          resourceType: 'AWS::EC2::Instance',
          properties: {},
          attributes: { InstanceId: 'i-0123456789abcdef0', PrivateIp: '' },
          dependencies: [],
        },
      },
    };

    expect(await resolver.resolve({ 'Fn::GetAtt': ['MyInstance', 'PrivateIp'] }, context)).toBe('');
    expect(mockEc2Send).not.toHaveBeenCalled();
  });

  it('re-reads AWS for an attribute the record OMITS, even when the record holds other attributes', async () => {
    mockEc2Send.mockResolvedValue({
      Reservations: [{ Instances: [{ PrivateIpAddress: '10.0.3.42' }] }],
    });
    const context: ResolverContext = {
      template: { Resources: { MyInstance: { Type: 'AWS::EC2::Instance', Properties: {} } } },
      resources: {
        MyInstance: {
          physicalId: 'i-0123456789abcdef0',
          resourceType: 'AWS::EC2::Instance',
          properties: {},
          attributes: { InstanceId: 'i-0123456789abcdef0' },
          dependencies: [],
        },
      },
    };

    expect(await resolver.resolve({ 'Fn::GetAtt': ['MyInstance', 'PrivateIp'] }, context)).toBe(
      '10.0.3.42'
    );
    expect(mockEc2Send).toHaveBeenCalledTimes(1);
  });

  // Issue #3096: a still-`pending` instance answers with no address. The arm
  // used to warn `returning physical ID` and hand the instance id to the
  // consumer -- an `i-...` where an IP belongs, silent in an Output or an
  // export. It now REFUSES, caches nothing (the next resolution re-describes,
  // when the instance may have settled), and stays UNMARKED for the retry
  // classifiers: unlike the record-decided refusals in this file, this one
  // can succeed on a retry.
  it('refuses, caches NOTHING, and stays retryable while the live read still finds the attribute unassigned', async () => {
    mockEc2Send.mockResolvedValue({
      Reservations: [
        { Instances: [{ InstanceId: 'i-0123456789abcdef0', State: { Name: 'pending' } }] },
      ],
    });
    const makeContext = (): ResolverContext => ({
      template: { Resources: { MyInstance: { Type: 'AWS::EC2::Instance', Properties: {} } } },
      resources: {
        MyInstance: {
          physicalId: 'i-0123456789abcdef0',
          resourceType: 'AWS::EC2::Instance',
          properties: {},
          attributes: { InstanceId: 'i-0123456789abcdef0' },
          dependencies: [],
        },
      },
    });

    const refusal = await resolver
      .resolve({ 'Fn::GetAtt': ['MyInstance', 'PublicIp'] }, makeContext())
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(refusal).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect((refusal as Error).message).toContain('Cannot resolve Fn::GetAtt [MyInstance, PublicIp]');
    expect((refusal as Error).message).toContain('i-0123456789abcdef0');
    expect((refusal as Error).message).toContain('state pending');
    expect((refusal as Error).message).toContain('--no-wait');
    expect(isMarkedNonRetryable(refusal as Error)).toBe(false);

    // Nothing cached: the second resolution describes again.
    await expect(
      resolver.resolve({ 'Fn::GetAtt': ['MyInstance', 'PublicIp'] }, makeContext())
    ).rejects.toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect(mockEc2Send).toHaveBeenCalledTimes(2);
  });

  it('refuses (retryable, nothing cached) when DescribeInstances fails, naming the error CLASS and not its text', async () => {
    const denied = Object.assign(
      new Error(
        'User: arn:aws:sts::123456789012:assumed-role/DeployRole/session is not authorized to perform: ec2:DescribeInstances'
      ),
      { name: 'UnauthorizedOperation', $metadata: { httpStatusCode: 403 } }
    );
    mockEc2Send.mockRejectedValue(denied);
    debugSpy.mockClear();
    const makeContext = (): ResolverContext => ({
      template: { Resources: { MyInstance: { Type: 'AWS::EC2::Instance', Properties: {} } } },
      resources: {
        MyInstance: {
          physicalId: 'i-0123456789abcdef0',
          resourceType: 'AWS::EC2::Instance',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    });

    const refusal = await resolver
      .resolve({ 'Fn::GetAtt': ['MyInstance', 'PrivateIp'] }, makeContext())
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(refusal).toBeInstanceOf(IntrinsicResolutionRefusalError);
    // The CLASS and, when the SDK attached one, the HTTP status -- a 403
    // reads as a denial and a 429 / 503 as a throttle without --verbose.
    expect((refusal as Error).message).toContain(
      'DescribeInstances failed (UnauthorizedOperation, HTTP 403)'
    );
    expect((refusal as Error).message).toContain('--verbose');
    // ...and the promise that --verbose holds the AWS text: the debug line
    // carries it (masked; nothing to mask here), and only the debug line.
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringMatching(/DescribeInstances failed \(UnauthorizedOperation, HTTP 403\): .*is not authorized to perform: ec2:DescribeInstances/)
    );
    // The per-reader rule: AWS's raw text names the account, role and session
    // and stays behind --verbose (debug), never in the default-verbosity throw.
    expect((refusal as Error).message).not.toContain('assumed-role');
    expect((refusal as Error).message).not.toContain('is not authorized');
    expect((refusal as Error).cause).toBeUndefined();
    expect(isMarkedNonRetryable(refusal as Error)).toBe(false);

    await expect(
      resolver.resolve({ 'Fn::GetAtt': ['MyInstance', 'PrivateIp'] }, makeContext())
    ).rejects.toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect(mockEc2Send).toHaveBeenCalledTimes(2);
  });

  it('keeps a physical id carrying U+2028 out of the refusal (the message stays one log line)', async () => {
    mockEc2Send.mockResolvedValue({
      Reservations: [{ Instances: [{ InstanceId: 'i-0123', State: { Name: 'pending' } }] }],
    });
    const physicalId = 'i-0123\u2028forged line';
    const context: ResolverContext = {
      template: { Resources: { MyInstance: { Type: 'AWS::EC2::Instance', Properties: {} } } },
      resources: {
        MyInstance: {
          physicalId,
          resourceType: 'AWS::EC2::Instance',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };
    const refusal = await resolver
      .resolve({ 'Fn::GetAtt': ['MyInstance', 'PublicIp'] }, context)
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(refusal).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect((refusal as Error).message).not.toContain('\u2028');
    // Described rather than quoted by hand since go-to-k/cdkd#3950: the
    // display builder altered it, so the id is not shown.
    expect((refusal as Error).message).toContain(
      'The physical id (not shown: it is not a plain identifier) is not a usable PublicIp'
    );
  });

  it('names the class `Error` when the live read throws an error whose name has no ASCII in it', async () => {
    // A name with no ASCII code unit at all (Greek letters, spelled as
    // escapes so the repository stays ASCII-clean): `asciiOnly` blanks every
    // character and the fallback is the only thing left to print.
    mockEc2Send.mockRejectedValue(
      Object.assign(new Error('boom'), { name: '\u03b1\u03b2\u03b3' })
    );
    const context: ResolverContext = {
      template: { Resources: { MyInstance: { Type: 'AWS::EC2::Instance', Properties: {} } } },
      resources: {
        MyInstance: {
          physicalId: 'i-0123456789abcdef0',
          resourceType: 'AWS::EC2::Instance',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };
    const refusal = await resolver
      .resolve({ 'Fn::GetAtt': ['MyInstance', 'PrivateIp'] }, context)
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(refusal).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect((refusal as Error).message).toContain('DescribeInstances failed (Error)');
  });

  it('names the class `Error` when the live read throws a non-Error value', async () => {
    mockEc2Send.mockRejectedValue('socket hang up');
    const context: ResolverContext = {
      template: { Resources: { MyInstance: { Type: 'AWS::EC2::Instance', Properties: {} } } },
      resources: {
        MyInstance: {
          physicalId: 'i-0123456789abcdef0',
          resourceType: 'AWS::EC2::Instance',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };
    const refusal = await resolver
      .resolve({ 'Fn::GetAtt': ['MyInstance', 'PrivateIp'] }, context)
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(refusal).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect((refusal as Error).message).toContain('DescribeInstances failed (Error)');
    expect((refusal as Error).message).not.toContain('(string)');
  });

  it('still returns the physical id for InstanceId with no describe at all (the one attribute the id IS)', async () => {
    mockEc2Send.mockRejectedValue(new Error('must not be called'));
    const context: ResolverContext = {
      template: { Resources: { MyInstance: { Type: 'AWS::EC2::Instance', Properties: {} } } },
      resources: {
        MyInstance: {
          physicalId: 'i-0123456789abcdef0',
          resourceType: 'AWS::EC2::Instance',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };
    expect(await resolver.resolve({ 'Fn::GetAtt': ['MyInstance', 'InstanceId'] }, context)).toBe(
      'i-0123456789abcdef0'
    );
    expect(mockEc2Send).not.toHaveBeenCalled();
  });

  it('negative control: a running instance still resolves and caches after the refusal landed', async () => {
    mockEc2Send.mockResolvedValue({
      Reservations: [
        {
          Instances: [
            {
              InstanceId: 'i-0123456789abcdef0',
              State: { Name: 'running' },
              PrivateIpAddress: '10.0.3.42',
            },
          ],
        },
      ],
    });
    const makeContext = (): ResolverContext => ({
      template: { Resources: { MyInstance: { Type: 'AWS::EC2::Instance', Properties: {} } } },
      resources: {
        MyInstance: {
          physicalId: 'i-0123456789abcdef0',
          resourceType: 'AWS::EC2::Instance',
          properties: {},
          attributes: { InstanceId: 'i-0123456789abcdef0' },
          dependencies: [],
        },
      },
    });
    // `PrivateIp` (not the public pair, which is never cached: go-to-k/cdkd#8028).
    expect(await resolver.resolve({ 'Fn::GetAtt': ['MyInstance', 'PrivateIp'] }, makeContext())).toBe(
      '10.0.3.42'
    );
    expect(await resolver.resolve({ 'Fn::GetAtt': ['MyInstance', 'PrivateIp'] }, makeContext())).toBe(
      '10.0.3.42'
    );
    expect(mockEc2Send).toHaveBeenCalledTimes(1);
  });

  // The three-state rule `EC2Provider.describedInstanceAttributes` records by,
  // applied at resolution time: a SETTLED instance with no public address is a
  // private-subnet instance, and CloudFormation answers '' for its public pair.
  // A `--no-wait` create in a private subnet omits the pair while pending and
  // nothing later rewrites the record, so without this arm every later
  // resolution would refuse.
  it('resolves a settled instance with no public address to the known empty string (CloudFormation parity), never cached (go-to-k/cdkd#8028)', async () => {
    mockEc2Send.mockResolvedValue({
      Reservations: [
        {
          Instances: [
            {
              InstanceId: 'i-0123456789abcdef0',
              State: { Name: 'running' },
              PrivateIpAddress: '10.0.3.42',
              PublicDnsName: '',
            },
          ],
        },
      ],
    });
    const makeContext = (): ResolverContext => ({
      template: { Resources: { MyInstance: { Type: 'AWS::EC2::Instance', Properties: {} } } },
      resources: {
        MyInstance: {
          physicalId: 'i-0123456789abcdef0',
          resourceType: 'AWS::EC2::Instance',
          properties: {},
          attributes: { InstanceId: 'i-0123456789abcdef0', PrivateIp: '10.0.3.42' },
          dependencies: [],
        },
      },
    });
    expect(await resolver.resolve({ 'Fn::GetAtt': ['MyInstance', 'PublicIp'] }, makeContext())).toBe(
      ''
    );
    expect(
      await resolver.resolve({ 'Fn::GetAtt': ['MyInstance', 'PublicDnsName'] }, makeContext())
    ).toBe('');
    // go-to-k/cdkd#8028: an Elastic IP can still attach, so a third read of
    // either describes again rather than serving a memoized ''.
    expect(await resolver.resolve({ 'Fn::GetAtt': ['MyInstance', 'PublicIp'] }, makeContext())).toBe(
      ''
    );
    expect(mockEc2Send).toHaveBeenCalledTimes(3);
  });

  it('refuses a public member a PENDING instance reports as the empty string (what EC2 really returns while pending)', async () => {
    // Real AWS describes a pending instance with `PublicDnsName: ''` (and no
    // `PublicIpAddress`); the provider omits that `''` (issue #3077) and the
    // resolver must read it the same way. Without the `value !== ''` test
    // the arm would cache and serve '' for an address that is still coming.
    mockEc2Send.mockResolvedValue({
      Reservations: [
        {
          Instances: [
            { InstanceId: 'i-0123456789abcdef0', State: { Name: 'pending' }, PublicDnsName: '' },
          ],
        },
      ],
    });
    const makeContext = (): ResolverContext => ({
      template: { Resources: { MyInstance: { Type: 'AWS::EC2::Instance', Properties: {} } } },
      resources: {
        MyInstance: {
          physicalId: 'i-0123456789abcdef0',
          resourceType: 'AWS::EC2::Instance',
          properties: {},
          attributes: { InstanceId: 'i-0123456789abcdef0' },
          dependencies: [],
        },
      },
    });
    const refusal = await resolver
      .resolve({ 'Fn::GetAtt': ['MyInstance', 'PublicDnsName'] }, makeContext())
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(refusal).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect((refusal as Error).message).toContain('reports no PublicDnsName yet (state pending)');
    // Nothing cached: the second resolution describes again.
    await expect(
      resolver.resolve({ 'Fn::GetAtt': ['MyInstance', 'PublicDnsName'] }, makeContext())
    ).rejects.toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect(mockEc2Send).toHaveBeenCalledTimes(2);
  });

  it('refuses a PRIVATE member a settled instance does not report (a terminated one), naming the state', async () => {
    mockEc2Send.mockResolvedValue({
      Reservations: [
        { Instances: [{ InstanceId: 'i-0123456789abcdef0', State: { Name: 'terminated' } }] },
      ],
    });
    const context: ResolverContext = {
      template: { Resources: { MyInstance: { Type: 'AWS::EC2::Instance', Properties: {} } } },
      resources: {
        MyInstance: {
          physicalId: 'i-0123456789abcdef0',
          resourceType: 'AWS::EC2::Instance',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };
    const refusal = await resolver
      .resolve({ 'Fn::GetAtt': ['MyInstance', 'PrivateIp'] }, context)
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(refusal).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect((refusal as Error).message).toContain('state terminated');
    expect((refusal as Error).message).not.toContain('--no-wait');
  });

  it('refuses AvailabilityZone / PrivateDnsName on a SETTLED instance that reports neither (the known-empty arm is PUBLIC members only)', async () => {
    // The settled-`''` arm mirrors `describedInstanceAttributes`, which
    // wraps only the public pair; a settled instance with no zone or no
    // private DNS name is not a private-subnet instance, it is a record AWS
    // no longer describes, so it refuses rather than answering ''.
    mockEc2Send.mockResolvedValue({
      Reservations: [
        {
          Instances: [
            { InstanceId: 'i-0123456789abcdef0', State: { Name: 'stopped' }, PublicDnsName: '' },
          ],
        },
      ],
    });
    const makeContext = (): ResolverContext => ({
      template: { Resources: { MyInstance: { Type: 'AWS::EC2::Instance', Properties: {} } } },
      resources: {
        MyInstance: {
          physicalId: 'i-0123456789abcdef0',
          resourceType: 'AWS::EC2::Instance',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    });
    for (const attr of ['AvailabilityZone', 'PrivateDnsName'] as const) {
      const refusal = await resolver
        .resolve({ 'Fn::GetAtt': ['MyInstance', attr] }, makeContext())
        .then(
          () => undefined,
          (e: unknown) => e
        );
      expect(refusal).toBeInstanceOf(IntrinsicResolutionRefusalError);
      expect((refusal as Error).message).toContain(`reports no ${attr} yet (state stopped)`);
    }
    // ...while the public member of the same settled instance IS the known ''.
    expect(
      await resolver.resolve({ 'Fn::GetAtt': ['MyInstance', 'PublicDnsName'] }, makeContext())
    ).toBe('');
  });

  it('refuses with "no instance state" and the --no-wait remedy when the describe returns no instance at all', async () => {
    mockEc2Send.mockResolvedValue({ Reservations: [] });
    const context: ResolverContext = {
      template: { Resources: { MyInstance: { Type: 'AWS::EC2::Instance', Properties: {} } } },
      resources: {
        MyInstance: {
          physicalId: 'i-0123456789abcdef0',
          resourceType: 'AWS::EC2::Instance',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };
    const refusal = await resolver
      .resolve({ 'Fn::GetAtt': ['MyInstance', 'PublicIp'] }, context)
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(refusal).toBeInstanceOf(IntrinsicResolutionRefusalError);
    // No state means nothing says the instance settled: treated like
    // `pending`, the same rule the provider applies to a stateless read-back.
    expect((refusal as Error).message).toContain('reports no PublicIp yet (no instance state)');
    expect((refusal as Error).message).toContain('Deploy without --no-wait');
    expect(isMarkedNonRetryable(refusal as Error)).toBe(false);
  });

  it('refuses an Fn::Sub ${Instance.PublicIp} the same way instead of keeping the placeholder (#1740 class)', async () => {
    mockEc2Send.mockResolvedValue({
      Reservations: [
        { Instances: [{ InstanceId: 'i-0123456789abcdef0', State: { Name: 'pending' } }] },
      ],
    });
    const context: ResolverContext = {
      template: { Resources: { MyInstance: { Type: 'AWS::EC2::Instance', Properties: {} } } },
      resources: {
        MyInstance: {
          physicalId: 'i-0123456789abcdef0',
          resourceType: 'AWS::EC2::Instance',
          properties: {},
          attributes: { InstanceId: 'i-0123456789abcdef0' },
          dependencies: [],
        },
      },
    };
    await expect(
      resolver.resolve({ 'Fn::Sub': 'http://${MyInstance.PublicIp}:8080' }, context)
    ).rejects.toBeInstanceOf(IntrinsicResolutionRefusalError);
  });
});

describe('IntrinsicFunctionResolver - AWS::EC2::VPC DefaultSecurityGroup (live DescribeSecurityGroups, #3096)', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
    mockEc2Send.mockReset();
  });

  const makeContext = (attributes: Record<string, unknown>): ResolverContext => ({
    template: { Resources: { MyVpc: { Type: 'AWS::EC2::VPC', Properties: {} } } },
    resources: {
      MyVpc: {
        physicalId: 'vpc-0123456789abcdef0',
        resourceType: 'AWS::EC2::VPC',
        properties: {},
        attributes,
        dependencies: [],
      },
    },
  });

  it('refuses (marked, no read) a physical id that is not a vpc-<hex>, since EC2 filters read * / ? as wildcards', async () => {
    mockEc2Send.mockRejectedValue(new Error('must not be called'));
    const context: ResolverContext = {
      template: { Resources: { MyVpc: { Type: 'AWS::EC2::VPC', Properties: {} } } },
      resources: {
        MyVpc: {
          physicalId: 'vpc-*',
          resourceType: 'AWS::EC2::VPC',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };
    const refusal = await resolver
      .resolve({ 'Fn::GetAtt': ['MyVpc', 'DefaultSecurityGroup'] }, context)
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(refusal).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect((refusal as Error).message).toContain('is not a VPC id (vpc-<hex>)');
    expect((refusal as Error).message).toContain('vpc-*');
    // Record-decided: no retry rewrites the state record.
    expect(isMarkedNonRetryable(refusal as Error)).toBe(true);
    expect(mockEc2Send).not.toHaveBeenCalled();
  });

  it('refuses a prototype-keyed physical id (constructor / __proto__) before the cache read, with no AWS call', async () => {
    // The cache is keyed by the physical id; on a plain `{}` a record holding
    // `constructor` read `Object` out of the prototype as the "cached" group
    // and served a FUNCTION with zero EC2 calls (#3096 delta review, measured).
    mockEc2Send.mockRejectedValue(new Error('must not be called'));
    for (const physicalId of ['constructor', '__proto__', 'hasOwnProperty']) {
      const context: ResolverContext = {
        template: { Resources: { MyVpc: { Type: 'AWS::EC2::VPC', Properties: {} } } },
        resources: {
          MyVpc: { physicalId, resourceType: 'AWS::EC2::VPC', properties: {}, attributes: {}, dependencies: [] },
        },
      };
      const refusal = await resolver
        .resolve({ 'Fn::GetAtt': ['MyVpc', 'DefaultSecurityGroup'] }, context)
        .then(
          () => undefined,
          (e: unknown) => e
        );
      expect(refusal, physicalId).toBeInstanceOf(IntrinsicResolutionRefusalError);
      expect((refusal as Error).message).toContain('is not a VPC id (vpc-<hex>)');
      expect(isMarkedNonRetryable(refusal as Error)).toBe(true);
    }
    expect(mockEc2Send).not.toHaveBeenCalled();
  });

  it('serves a recorded DefaultSecurityGroup from state without any describe', async () => {
    mockEc2Send.mockRejectedValue(new Error('must not be called'));
    expect(
      await resolver.resolve(
        { 'Fn::GetAtt': ['MyVpc', 'DefaultSecurityGroup'] },
        makeContext({ VpcId: 'vpc-0123456789abcdef0', DefaultSecurityGroup: 'sg-0aaa' })
      )
    ).toBe('sg-0aaa');
    expect(mockEc2Send).not.toHaveBeenCalled();
  });

  it('re-reads the default group live when the record OMITS the key, filtered by vpc-id + group-name, and caches it', async () => {
    mockEc2Send.mockResolvedValue({ SecurityGroups: [{ GroupId: 'sg-0default' }] });
    const context = () => makeContext({ VpcId: 'vpc-0123456789abcdef0' });
    expect(
      await resolver.resolve({ 'Fn::GetAtt': ['MyVpc', 'DefaultSecurityGroup'] }, context())
    ).toBe('sg-0default');
    expect(
      await resolver.resolve({ 'Fn::GetAtt': ['MyVpc', 'DefaultSecurityGroup'] }, context())
    ).toBe('sg-0default');
    expect(mockEc2Send).toHaveBeenCalledTimes(1);
    const cmd = mockEc2Send.mock.calls[0]![0] as {
      constructor: { name: string };
      input: { Filters: Array<{ Name: string; Values: string[] }> };
    };
    expect(cmd.constructor.name).toBe('DescribeSecurityGroupsCommand');
    expect(cmd.input.Filters).toEqual([
      { Name: 'vpc-id', Values: ['vpc-0123456789abcdef0'] },
      { Name: 'group-name', Values: ['default'] },
    ]);
  });

  it('resetAccountInfoCache clears the cached default group, so the next resolution re-reads', async () => {
    mockEc2Send.mockResolvedValue({ SecurityGroups: [{ GroupId: 'sg-0default' }] });
    const context = () => makeContext({ VpcId: 'vpc-0123456789abcdef0' });
    await resolver.resolve({ 'Fn::GetAtt': ['MyVpc', 'DefaultSecurityGroup'] }, context());
    expect(mockEc2Send).toHaveBeenCalledTimes(1);
    resetAccountInfoCache();
    await resolver.resolve({ 'Fn::GetAtt': ['MyVpc', 'DefaultSecurityGroup'] }, context());
    expect(mockEc2Send).toHaveBeenCalledTimes(2);
  });

  it('refuses (never the VPC id, nothing cached, retryable) when the live read finds no default group', async () => {
    mockEc2Send.mockResolvedValue({ SecurityGroups: [] });
    const context = () => makeContext({ VpcId: 'vpc-0123456789abcdef0' });
    const refusal = await resolver
      .resolve({ 'Fn::GetAtt': ['MyVpc', 'DefaultSecurityGroup'] }, context())
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(refusal).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect((refusal as Error).message).toContain(
      'Cannot resolve Fn::GetAtt [MyVpc, DefaultSecurityGroup]'
    );
    expect((refusal as Error).message).toContain('no group named "default"');
    expect(isMarkedNonRetryable(refusal as Error)).toBe(false);
    await expect(
      resolver.resolve({ 'Fn::GetAtt': ['MyVpc', 'DefaultSecurityGroup'] }, context())
    ).rejects.toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect(mockEc2Send).toHaveBeenCalledTimes(2);
  });

  it('refuses when the live read fails, naming the error class only', async () => {
    mockEc2Send.mockRejectedValue(
      Object.assign(new Error('arn:aws:sts::123456789012:assumed-role/x/y is not authorized'), {
        name: 'UnauthorizedOperation',
        // A non-integer status is not rendered: only what the SDK attaches
        // as a NUMBER earns the `, HTTP <n>` suffix.
        $metadata: { httpStatusCode: '403' },
      })
    );
    const refusal = await resolver
      .resolve(
        { 'Fn::GetAtt': ['MyVpc', 'DefaultSecurityGroup'] },
        makeContext({ VpcId: 'vpc-0123456789abcdef0' })
      )
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(refusal).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect((refusal as Error).message).toContain(
      'DescribeSecurityGroups failed (UnauthorizedOperation)'
    );
    expect((refusal as Error).message).not.toContain('HTTP');
    expect((refusal as Error).message).not.toContain('assumed-role');
    expect(isMarkedNonRetryable(refusal as Error)).toBe(false);
  });
});

describe('IntrinsicFunctionResolver - AWS::EC2::SecurityGroup VpcId (live DescribeSecurityGroups, #3097)', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
    mockEc2Send.mockReset();
    debugSpy.mockReset();
  });

  const SG_ID = 'sg-0123456789abcdef0';
  const makeContext = (
    attributes: Record<string, unknown>,
    physicalId: string = SG_ID
  ): ResolverContext => ({
    template: { Resources: { Sg: { Type: 'AWS::EC2::SecurityGroup', Properties: {} } } },
    resources: {
      Sg: {
        physicalId,
        resourceType: 'AWS::EC2::SecurityGroup',
        properties: {},
        attributes,
        dependencies: [],
      },
    },
  });
  const getAtt = { 'Fn::GetAtt': ['Sg', 'VpcId'] };

  it('serves a recorded VpcId from state without any describe', async () => {
    mockEc2Send.mockRejectedValue(new Error('must not be called'));
    expect(
      await resolver.resolve(getAtt, makeContext({ GroupId: SG_ID, VpcId: 'vpc-0recorded' }))
    ).toBe('vpc-0recorded');
    expect(mockEc2Send).not.toHaveBeenCalled();
  });

  it('re-reads the VPC live when the record OMITS the key -- by GroupIds, never a filter -- and caches it per deploy', async () => {
    mockEc2Send.mockResolvedValue({ SecurityGroups: [{ GroupId: SG_ID, VpcId: 'vpc-0live' }] });
    const context = () => makeContext({ GroupId: SG_ID });
    // Pre-#3097 this arm answered `undefined` (`// Would need API call`).
    expect(await resolver.resolve(getAtt, context())).toBe('vpc-0live');
    expect(await resolver.resolve(getAtt, context())).toBe('vpc-0live');
    expect(mockEc2Send).toHaveBeenCalledTimes(1);
    const cmd = mockEc2Send.mock.calls[0]![0] as {
      constructor: { name: string };
      input: Record<string, unknown>;
    };
    expect(cmd.constructor.name).toBe('DescribeSecurityGroupsCommand');
    expect(cmd.input).toEqual({ GroupIds: [SG_ID] });
  });

  it('keys the cache by the PHYSICAL id, not the logical id: same logical id in two stacks describes twice, two logical ids over one group describe once', async () => {
    // The cache is process-wide (nothing in `src/` calls `resetAccountInfoCache`),
    // so `deploy --all` / a nested stack can put two records named `Sg` in one
    // process. A cache keyed by logical id would hand the second stack the
    // first stack's VPC with no describe (review of PR go-to-k/cdkd#3139;
    // measured: a logical-id-keyed mutant passed every other case here).
    const OTHER_SG_ID = 'sg-0fedcba9876543210';
    mockEc2Send.mockImplementation(async (cmd: { input: { GroupIds: string[] } }) => ({
      SecurityGroups: [{ GroupId: cmd.input.GroupIds[0], VpcId: `vpc-for-${cmd.input.GroupIds[0]}` }],
    }));
    // Same logical id `Sg`, different groups: two describes, two answers.
    expect(await resolver.resolve(getAtt, makeContext({ GroupId: SG_ID }, SG_ID))).toBe(
      `vpc-for-${SG_ID}`
    );
    expect(await resolver.resolve(getAtt, makeContext({ GroupId: OTHER_SG_ID }, OTHER_SG_ID))).toBe(
      `vpc-for-${OTHER_SG_ID}`
    );
    expect(mockEc2Send).toHaveBeenCalledTimes(2);
    // A different logical id over the FIRST group: served from the cache.
    const otherLogical: ResolverContext = {
      template: { Resources: { OtherSg: { Type: 'AWS::EC2::SecurityGroup', Properties: {} } } },
      resources: {
        OtherSg: {
          physicalId: SG_ID,
          resourceType: 'AWS::EC2::SecurityGroup',
          properties: {},
          attributes: { GroupId: SG_ID },
          dependencies: [],
        },
      },
    };
    expect(await resolver.resolve({ 'Fn::GetAtt': ['OtherSg', 'VpcId'] }, otherLogical)).toBe(
      `vpc-for-${SG_ID}`
    );
    expect(mockEc2Send).toHaveBeenCalledTimes(2);
  });

  it("reads a LEGACY stored '' as absent -- the pre-#3097 record of a group declared without VpcId -- and serves the live id, cached", async () => {
    // A record written by a pre-#3097 binary copied the template's absent
    // `VpcId` as `''`, and a no-change deploy never rewrites it (the provider
    // records only on update). Served from state that `''` would shadow the
    // live arm forever -- the population the issue was filed for.
    mockEc2Send.mockResolvedValue({ SecurityGroups: [{ GroupId: SG_ID, VpcId: 'vpc-0live' }] });
    // ONE context instance for both resolutions AND the assertion: a factory
    // would hand the assertion a fresh literal and a mutant that WRITES the
    // live id back into the record would stay green (delta review of PR
    // go-to-k/cdkd#3139).
    const ctx = makeContext({ GroupId: SG_ID, VpcId: '' });
    expect(await resolver.resolve(getAtt, ctx)).toBe('vpc-0live');
    expect(await resolver.resolve(getAtt, ctx)).toBe('vpc-0live');
    expect(mockEc2Send).toHaveBeenCalledTimes(1);
    // The carve-out reads the value as absent; it does not rewrite the record.
    expect(ctx.resources['Sg']!.attributes!['VpcId']).toBe('');
  });

  it("does NOT widen the '' carve-out: an EC2 Instance's recorded '' member is still served from state (the #3077 control)", async () => {
    // A general "'' means absent" rule would send a recorded `''` back to
    // DescribeInstances on every resolution. (The public pair itself is
    // always live since go-to-k/cdkd#8028, so the control uses a member that
    // is served from the record.)
    mockEc2Send.mockRejectedValue(new Error('must not be called'));
    const context: ResolverContext = {
      template: { Resources: { Box: { Type: 'AWS::EC2::Instance', Properties: {} } } },
      resources: {
        Box: {
          physicalId: 'i-0123456789abcdef0',
          resourceType: 'AWS::EC2::Instance',
          properties: {},
          attributes: { PrivateDnsName: '', PrivateIp: '10.0.0.5' },
          dependencies: [],
        },
      },
    };
    expect(await resolver.resolve({ 'Fn::GetAtt': ['Box', 'PrivateDnsName'] }, context)).toBe('');
    expect(mockEc2Send).not.toHaveBeenCalled();
  });

  it('renders the live id inside Fn::Join -- never the literal "undefined" the old arm produced', async () => {
    // `resolveJoin` runs `String(part)` over every part, so the pre-#3097
    // `return undefined` landed as `'undefined'` in the joined string: the
    // reason #3077 left the provider's `?? ''` in place.
    mockEc2Send.mockResolvedValue({ SecurityGroups: [{ GroupId: SG_ID, VpcId: 'vpc-0live' }] });
    const joined = await resolver.resolve(
      { 'Fn::Join': ['/', ['vpc', getAtt]] },
      makeContext({ GroupId: SG_ID })
    );
    expect(joined).toBe('vpc/vpc-0live');
    expect(joined).not.toContain('undefined');
  });

  it('GroupId is unchanged: the physical id, with no describe', async () => {
    mockEc2Send.mockRejectedValue(new Error('must not be called'));
    expect(
      await resolver.resolve({ 'Fn::GetAtt': ['Sg', 'GroupId'] }, makeContext({}))
    ).toBe(SG_ID);
    expect(mockEc2Send).not.toHaveBeenCalled();
  });

  it('resetAccountInfoCache clears the cached VpcId, so the next resolution re-reads', async () => {
    mockEc2Send.mockResolvedValue({ SecurityGroups: [{ GroupId: SG_ID, VpcId: 'vpc-0live' }] });
    const context = () => makeContext({ GroupId: SG_ID });
    await resolver.resolve(getAtt, context());
    expect(mockEc2Send).toHaveBeenCalledTimes(1);
    resetAccountInfoCache();
    await resolver.resolve(getAtt, context());
    expect(mockEc2Send).toHaveBeenCalledTimes(2);
  });

  it('refuses (never the group id, nothing cached, retryable) when the live read reports no VpcId', async () => {
    mockEc2Send.mockResolvedValue({ SecurityGroups: [] });
    const context = () => makeContext({ GroupId: SG_ID });
    const refusal = await resolver.resolve(getAtt, context()).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(refusal).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect((refusal as Error).message).toContain('Cannot resolve Fn::GetAtt [Sg, VpcId]');
    expect((refusal as Error).message).toContain('reports no VpcId for the group');
    expect((refusal as Error).message).toContain(SG_ID);
    expect(isMarkedNonRetryable(refusal as Error)).toBe(false);
    // Nothing cached: the second resolution describes again.
    await expect(resolver.resolve(getAtt, context())).rejects.toBeInstanceOf(
      IntrinsicResolutionRefusalError
    );
    expect(mockEc2Send).toHaveBeenCalledTimes(2);
  });

  it('refuses when the live read fails, naming the error class and status only, with the AWS text at debug', async () => {
    mockEc2Send.mockRejectedValue(
      Object.assign(new Error('arn:aws:sts::123456789012:assumed-role/x/y is not authorized'), {
        name: 'UnauthorizedOperation',
        $metadata: { httpStatusCode: 403 },
      })
    );
    const context = () => makeContext({ GroupId: SG_ID });
    const refusal = await resolver.resolve(getAtt, context()).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(refusal).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect((refusal as Error).message).toContain(
      'DescribeSecurityGroups failed (UnauthorizedOperation, HTTP 403)'
    );
    expect((refusal as Error).message).toContain('ec2:DescribeSecurityGroups permission');
    expect((refusal as Error).message).not.toContain('assumed-role');
    expect(isMarkedNonRetryable(refusal as Error)).toBe(false);
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('assumed-role/x/y'));
    // Nothing cached after a failure either.
    await expect(resolver.resolve(getAtt, context())).rejects.toBeInstanceOf(
      IntrinsicResolutionRefusalError
    );
    expect(mockEc2Send).toHaveBeenCalledTimes(2);
  });

  it.each(['sg-*', 'sg-', 'my-group', 'constructor', '__proto__', 'hasOwnProperty'])(
    'refuses (marked, no read) a physical id that is not an sg-<hex>: %s',
    async (physicalId) => {
      mockEc2Send.mockRejectedValue(new Error('must not be called'));
      const refusal = await resolver.resolve(getAtt, makeContext({}, physicalId)).then(
        () => undefined,
        (e: unknown) => e
      );
      expect(refusal).toBeInstanceOf(IntrinsicResolutionRefusalError);
      expect((refusal as Error).message).toContain('is not a security group id (sg-<hex>)');
      expect((refusal as Error).message).toContain('Cannot resolve Fn::GetAtt [Sg, VpcId]');
      // Record-decided: no retry rewrites the state record.
      expect(isMarkedNonRetryable(refusal as Error)).toBe(true);
      expect(mockEc2Send).not.toHaveBeenCalled();
    }
  );
});

describe('IntrinsicFunctionResolver - AWS::CloudFront::Distribution DomainName (live GetDistribution, #3096)', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
    mockCloudFrontSend.mockReset();
  });

  const makeContext = (attributes: Record<string, unknown>): ResolverContext => ({
    template: { Resources: { Dist: { Type: 'AWS::CloudFront::Distribution', Properties: {} } } },
    resources: {
      Dist: {
        physicalId: 'E1ABCDEF2GHIJK',
        resourceType: 'AWS::CloudFront::Distribution',
        properties: {},
        attributes,
        dependencies: [],
      },
    },
  });

  it('refuses a physical id that is not a distribution id (upper-case alphanumerics) before the cache read, with no AWS call', async () => {
    mockCloudFrontSend.mockRejectedValue(new Error('must not be called'));
    for (const physicalId of ['constructor', '__proto__', 'e1abcdef2ghijk', 'E1ABC*']) {
      const refusal = await resolver
        .resolve({ 'Fn::GetAtt': ['Dist', 'DomainName'] }, {
          template: { Resources: { Dist: { Type: 'AWS::CloudFront::Distribution', Properties: {} } } },
          resources: {
            Dist: {
              physicalId,
              resourceType: 'AWS::CloudFront::Distribution',
              properties: {},
              attributes: {},
              dependencies: [],
            },
          },
        })
        .then(
          () => undefined,
          (e: unknown) => e
        );
      expect(refusal, physicalId).toBeInstanceOf(IntrinsicResolutionRefusalError);
      expect((refusal as Error).message).toContain('is not a distribution id');
      expect(isMarkedNonRetryable(refusal as Error)).toBe(true);
    }
    expect(mockCloudFrontSend).not.toHaveBeenCalled();
  });

  it('re-reads DomainName live when the record omits it, caches it, and answers Id from the physical id', async () => {
    mockCloudFrontSend.mockResolvedValue({
      Distribution: { Id: 'E1ABCDEF2GHIJK', DomainName: 'd111111abcdef8.cloudfront.net' },
    });
    const context = () => makeContext({ Id: 'E1ABCDEF2GHIJK' });
    expect(await resolver.resolve({ 'Fn::GetAtt': ['Dist', 'DomainName'] }, context())).toBe(
      'd111111abcdef8.cloudfront.net'
    );
    expect(await resolver.resolve({ 'Fn::GetAtt': ['Dist', 'DomainName'] }, context())).toBe(
      'd111111abcdef8.cloudfront.net'
    );
    expect(mockCloudFrontSend).toHaveBeenCalledTimes(1);
    const cmd = mockCloudFrontSend.mock.calls[0]![0] as {
      constructor: { name: string };
      input: { Id: string };
    };
    expect(cmd.constructor.name).toBe('GetDistributionCommand');
    expect(cmd.input.Id).toBe('E1ABCDEF2GHIJK');
    // `Id` needs no read: the physical id IS the distribution id.
    expect(await resolver.resolve({ 'Fn::GetAtt': ['Dist', 'Id'] }, makeContext({}))).toBe(
      'E1ABCDEF2GHIJK'
    );
    expect(mockCloudFrontSend).toHaveBeenCalledTimes(1);
  });

  it('resetAccountInfoCache clears the cached DomainName, so the next resolution re-reads', async () => {
    mockCloudFrontSend.mockResolvedValue({
      Distribution: { Id: 'E1ABCDEF2GHIJK', DomainName: 'd111111abcdef8.cloudfront.net' },
    });
    const context = () => makeContext({ Id: 'E1ABCDEF2GHIJK' });
    await resolver.resolve({ 'Fn::GetAtt': ['Dist', 'DomainName'] }, context());
    expect(mockCloudFrontSend).toHaveBeenCalledTimes(1);
    resetAccountInfoCache();
    await resolver.resolve({ 'Fn::GetAtt': ['Dist', 'DomainName'] }, context());
    expect(mockCloudFrontSend).toHaveBeenCalledTimes(2);
  });

  it('refuses (never the distribution id, nothing cached, retryable) when GetDistribution reports no DomainName or fails', async () => {
    mockCloudFrontSend.mockResolvedValue({ Distribution: { Id: 'E1ABCDEF2GHIJK' } });
    const context = () => makeContext({ Id: 'E1ABCDEF2GHIJK' });
    const empty = await resolver
      .resolve({ 'Fn::GetAtt': ['Dist', 'DomainName'] }, context())
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(empty).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect((empty as Error).message).toContain('GetDistribution reports no DomainName');
    expect(isMarkedNonRetryable(empty as Error)).toBe(false);

    mockCloudFrontSend.mockRejectedValue(
      Object.assign(new Error('arn:aws:sts::123456789012:assumed-role/x/y is not authorized'), {
        name: 'AccessDenied',
      })
    );
    const failed = await resolver
      .resolve({ 'Fn::GetAtt': ['Dist', 'DomainName'] }, context())
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(failed).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect((failed as Error).message).toContain('GetDistribution failed (AccessDenied)');
    expect((failed as Error).message).not.toContain('assumed-role');
    expect(isMarkedNonRetryable(failed as Error)).toBe(false);
    // Neither outcome was cached: two resolutions, two reads.
    expect(mockCloudFrontSend).toHaveBeenCalledTimes(2);
  });
});

describe('IntrinsicFunctionResolver - AWS::RDS::DBProxy / DBProxyEndpoint VpcId (refusal only, #3096)', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
  });

  // go-to-k/cdkd#6242: a recordless Endpoint is refused by the read-only guard, not served as the name.
  it('leaves every other DBProxy attribute to the generic fallback (Endpoint is refused there, not answered with the name)', async () => {
    const context: ResolverContext = {
      template: { Resources: { Proxy: { Type: 'AWS::RDS::DBProxy', Properties: {} } } },
      resources: {
        Proxy: {
          physicalId: 'my-proxy',
          resourceType: 'AWS::RDS::DBProxy',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };
    // `Endpoint` reaches the generic fallback (the VpcId refusal must not
    // widen to it), whose read-only-attribute guard refuses it.
    const refusal = await resolver.resolve({ 'Fn::GetAtt': ['Proxy', 'Endpoint'] }, context).then(
      (value: unknown) => ({ served: value }),
      (e: unknown) => e
    );
    expect(refusal).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect(isMarkedNonRetryable(refusal)).toBe(true);
    const message = (refusal as Error).message;
    expect(message).toContain('Cannot resolve Fn::GetAtt [Proxy, Endpoint] for AWS::RDS::DBProxy');
    expect(message).toContain('cdkd does not record it for this resource type');
    expect(message).not.toContain('VpcId');
    expect(resolver.getPhysicalIdFallbackCount()).toBe(0);
  });

  for (const [resourceType, physicalId] of [
    ['AWS::RDS::DBProxy', 'my-proxy'],
    ['AWS::RDS::DBProxyEndpoint', 'my-proxy-endpoint'],
  ] as const) {
    it(`${resourceType}: serves a recorded VpcId, and refuses (marked non-retryable) an omitted one instead of the name`, async () => {
      const makeContext = (attributes: Record<string, unknown>): ResolverContext => ({
        template: { Resources: { Proxy: { Type: resourceType, Properties: {} } } },
        resources: {
          Proxy: { physicalId, resourceType, properties: {}, attributes, dependencies: [] },
        },
      });
      expect(
        await resolver.resolve({ 'Fn::GetAtt': ['Proxy', 'VpcId'] }, makeContext({ VpcId: 'vpc-0abc' }))
      ).toBe('vpc-0abc');

      const refusal = await resolver
        .resolve({ 'Fn::GetAtt': ['Proxy', 'VpcId'] }, makeContext({ Endpoint: 'x.rds.amazonaws.com' }))
        .then(
          () => undefined,
          (e: unknown) => e
        );
      expect(refusal).toBeInstanceOf(IntrinsicResolutionRefusalError);
      expect((refusal as Error).message).toContain(`Cannot resolve Fn::GetAtt [Proxy, VpcId] for ${resourceType}`);
      expect((refusal as Error).message).toContain(physicalId);
      // No live read exists for this arm, so the verdict is read off the
      // persisted record alone -- marked, per the #1838 rule.
      expect(isMarkedNonRetryable(refusal as Error)).toBe(true);
    });
  }
});

describe('IntrinsicFunctionResolver - Ref to AWS::ApiGateway::Model', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
  });

  // CFn `Ref` of an AWS::ApiGateway::Model returns the model NAME, but the model
  // is provisioned via Cloud Control whose primary identifier (cdkd's physical
  // id) is the compound `<restApiId>|<modelName>`. A method's RequestModels
  // wiring `{ "application/json": { "Ref": <Model> } }` would otherwise receive
  // `<restApiId>|<modelName>` and API Gateway rejects it with "Invalid model
  // identifier specified". The resolver must return just the model name.
  it('Ref returns the model name, not the compound <restApiId>|<modelName> physical id', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        PetModel: { Type: 'AWS::ApiGateway::Model', Properties: { Name: 'Pet' } },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        PetModel: {
          physicalId: 'tdo7p9w58k|Pet',
          resourceType: 'AWS::ApiGateway::Model',
          properties: { Name: 'Pet' },
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'PetModel' }, context);
    expect(result).toBe('Pet');
  });

  // Same bug class for AWS::ApiGateway::RequestValidator: CFn `Ref` returns the
  // RequestValidatorId, but the Cloud Control physical id is the compound
  // `<restApiId>|<requestValidatorId>`. A method wiring
  // `RequestValidatorId: { "Ref": <Validator> }` would otherwise get the
  // compound id and API Gateway rejects it with "Invalid Request Validator
  // identifier specified".
  it('Ref to AWS::ApiGateway::RequestValidator returns the validator id, not the compound physical id', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        BodyValidator: { Type: 'AWS::ApiGateway::RequestValidator', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        BodyValidator: {
          physicalId: 'tdo7p9w58k|abc123',
          resourceType: 'AWS::ApiGateway::RequestValidator',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'BodyValidator' }, context);
    expect(result).toBe('abc123');
  });

  // Same bug class for AWS::Cognito::UserPoolClient: CFn `Ref` returns the
  // client id, but the Cloud Control physical id is the compound
  // `<userPoolId>|<clientId>`. A consumer of the client id (CfnOutput, Lambda
  // env var, cognito-idp API) would otherwise get the compound id, which fails
  // Cognito's `[\w+]+` client-id validation.
  it('Ref to AWS::Cognito::UserPoolClient returns the client id, not the compound physical id', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        Client: { Type: 'AWS::Cognito::UserPoolClient', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        Client: {
          physicalId: 'us-east-1_t1TBpabHO|9fut2hkhdues45051mvms2os5',
          resourceType: 'AWS::Cognito::UserPoolClient',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'Client' }, context);
    expect(result).toBe('9fut2hkhdues45051mvms2os5');
  });

  // Same bug class for the rest of the Cognito CC-API family whose CC
  // primaryIdentifier is `<userPoolId>|<child>` while CFn `Ref` returns only the
  // trailing `<child>` segment. Each of these was missing from the after-pipe
  // set, so cdkd handed the compound id back to AWS and the deploy failed.
  it.each([
    [
      // The exact bug found by bug-hunt: a UserPoolClient AllowedOAuthScopes
      // `{Fn::Join: ["", [{Ref: ResourceServer}, "/read"]]}` produced
      // `us-east-1_xxx|api/read` instead of `api/read` -> "Invalid scope requested".
      'AWS::Cognito::UserPoolResourceServer',
      'us-east-1_341UroHjp|api',
      'api',
    ],
    ['AWS::Cognito::UserPoolGroup', 'us-east-1_341UroHjp|Admins', 'Admins'],
    [
      'AWS::Cognito::UserPoolIdentityProvider',
      'us-east-1_341UroHjp|Google',
      'Google',
    ],
    [
      'AWS::Cognito::UserPoolDomain',
      'us-east-1_341UroHjp|my-app-domain',
      'my-app-domain',
    ],
    [
      // Found by the compound-id-Ref family audit (the missed Cognito sibling):
      // CfnUserPoolUserToGroupAttachment.Username = user.ref would otherwise get
      // `us-east-1_xxx|admin` instead of `admin` -> AWS rejects the username.
      'AWS::Cognito::UserPoolUser',
      'us-east-1_341UroHjp|admin',
      'admin',
    ],
  ])(
    'Ref to %s returns the trailing segment, not the compound <userPoolId>|<child> physical id',
    async (resourceType, physicalId, expected) => {
      const template: CloudFormationTemplate = {
        Resources: {
          R: { Type: resourceType, Properties: {} },
        },
      };
      const context: ResolverContext = {
        template,
        resources: {
          R: {
            physicalId,
            resourceType,
            properties: {},
            attributes: {},
            dependencies: [],
          },
        },
      };

      const result = await resolver.resolve({ Ref: 'R' }, context);
      expect(result).toBe(expected);
    }
  );

  // Issue #6293: compound Cloud Control ids whose CFn `Ref` is one segment.
  it.each([
    ['AWS::Logs::LogStream', '/aws/lg/app|stream-1', 'stream-1'],
    ['AWS::SSM::MaintenanceWindowTarget', 'mw-0123456789abcdef0|11111111-2222-3333-4444-555555555555', '11111111-2222-3333-4444-555555555555'],
    ['AWS::SSM::MaintenanceWindowTask', 'mw-0123456789abcdef0|66666666-7777-8888-9999-000000000000', '66666666-7777-8888-9999-000000000000'],
    ['AWS::CodeDeploy::DeploymentGroup', 'my-app|my-group', 'my-group'],
    ['AWS::Logs::SubscriptionFilter', 'my-filter|/aws/lg/app', 'my-filter'],
    // Names may contain `|`; the log group name may not.
    ['AWS::Logs::LogStream', '/aws/lg/app|a|b', 'a|b'],
    ['AWS::Logs::SubscriptionFilter', 'a|b|/aws/lg/app', 'a|b'],
  ])('Ref to %s returns the CFn Ref segment, not the compound physical id (#6293)', async (resourceType, physicalId, expected) => {
    const template: CloudFormationTemplate = {
      Resources: { R: { Type: resourceType, Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        R: { physicalId, resourceType, properties: {}, attributes: {}, dependencies: [] },
      },
    };
    expect(await resolver.resolve({ Ref: 'R' }, context)).toBe(expected);
  });

  it('Ref to a UserPoolResourceServer inside an Fn::Join scope yields a bare <identifier>/<scope>', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        Rs: { Type: 'AWS::Cognito::UserPoolResourceServer', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        Rs: {
          physicalId: 'us-east-1_341UroHjp|api',
          resourceType: 'AWS::Cognito::UserPoolResourceServer',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve(
      { 'Fn::Join': ['', [{ Ref: 'Rs' }, '/read']] },
      context
    );
    expect(result).toBe('api/read');
  });

  // Issue #963 (hunt-bugs sweep 11): the rest of the ApiGateway compound-id
  // family. These types HAVE an SDK provider (which stores a simple, pipe-free
  // physical id), but the #614 SDK-unwired routing sends them through Cloud
  // Control whenever the template carries a property the SDK provider does not
  // wire — e.g. a Stage with `MethodSettings` (CDK `deployOptions.throttling*`
  // / `metricsEnabled` / `loggingLevel`). The CC path stores the compound
  // `<restApiId>|<ref>` primaryIdentifier, and without the after-pipe entry the
  // CDK-generated Lambda Permission SourceArn resolved to
  // `.../<restApiId>|<stage>/GET/hello`, so API Gateway could not invoke the
  // Lambda and the deployed API returned 500 on every request.
  it.each([
    ['AWS::ApiGateway::Stage', 'jkmnpf9ay0|test', 'test'],
    ['AWS::ApiGateway::Resource', 'jkmnpf9ay0|92jxxi', '92jxxi'],
    ['AWS::ApiGateway::Authorizer', 'jkmnpf9ay0|abcde1', 'abcde1'],
  ])(
    'Ref to %s returns the trailing segment of a CC-routed compound physical id',
    async (resourceType, physicalId, expected) => {
      const template: CloudFormationTemplate = {
        Resources: { R: { Type: resourceType, Properties: {} } },
      };
      const context: ResolverContext = {
        template,
        resources: {
          R: { physicalId, resourceType, properties: {}, attributes: {}, dependencies: [] },
        },
      };

      const result = await resolver.resolve({ Ref: 'R' }, context);
      expect(result).toBe(expected);
    }
  );

  // The SDK-provisioned instances of the same types store a pipe-free physical
  // id — the extraction must be a no-op for them.
  it('Ref to an SDK-provisioned AWS::ApiGateway::Stage (pipe-free physical id) passes through unchanged', async () => {
    const template: CloudFormationTemplate = {
      Resources: { Stage: { Type: 'AWS::ApiGateway::Stage', Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        Stage: {
          physicalId: 'prod',
          resourceType: 'AWS::ApiGateway::Stage',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'Stage' }, context);
    expect(result).toBe('prod');
  });

  // The exact #963 consumer shape: CDK's LambdaIntegration permission builds
  // SourceArn via Fn::Join over `{Ref: <Stage>}` — the resolved ARN must carry
  // the bare stage name, never the compound id.
  it('Ref to a CC-routed Stage inside the Lambda Permission SourceArn Fn::Join yields the bare stage segment', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        Api: { Type: 'AWS::ApiGateway::RestApi', Properties: {} },
        Stage: { Type: 'AWS::ApiGateway::Stage', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        Api: {
          physicalId: 'jkmnpf9ay0',
          resourceType: 'AWS::ApiGateway::RestApi',
          properties: {},
          attributes: {},
          dependencies: [],
        },
        Stage: {
          physicalId: 'jkmnpf9ay0|test',
          resourceType: 'AWS::ApiGateway::Stage',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve(
      {
        'Fn::Join': [
          '',
          [
            'arn:aws:execute-api:us-east-1:123456789012:',
            { Ref: 'Api' },
            '/',
            { Ref: 'Stage' },
            '/GET/hello',
          ],
        ],
      },
      context
    );
    expect(result).toBe('arn:aws:execute-api:us-east-1:123456789012:jkmnpf9ay0/test/GET/hello');
  });

  // AWS::ApiGateway::Method is deliberately in NEITHER compound-id set: its
  // documented CFn `Ref` is a synthetic CFn-generated id (e.g.
  // `mysta-metho-01234b567890example`) that cannot be reconstructed from the
  // `<apiId>|<resourceId>|<verb>` physical id — so the raw physical id must
  // pass through unchanged.
  it('Ref to AWS::ApiGateway::Method passes the compound physical id through unchanged', async () => {
    const template: CloudFormationTemplate = {
      Resources: { M: { Type: 'AWS::ApiGateway::Method', Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        M: {
          physicalId: 'jkmnpf9ay0|92jxxi|GET',
          resourceType: 'AWS::ApiGateway::Method',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'M' }, context);
    expect(result).toBe('jkmnpf9ay0|92jxxi|GET');
  });

  // Issue #1667: AWS::Glue::Table. Unlike the ApiGateway / Cognito entries this
  // compound is built by cdkd's OWN SDK provider (`GlueProvider.createTable` /
  // `importTable` store `<databaseName>|<tableName>`, because GetTable /
  // UpdateTable / DeleteTable all need both segments), so the extraction is
  // load-bearing on the ordinary deploy path — there is no pipe-free variant.
  // CloudFormation's `Ref` for the type returns the TABLE NAME, so a consumer
  // (a crawler's `Targets.CatalogTargets[].Tables`, a CfnOutput, a Lake
  // Formation permission) was being handed `mydb|my_table` and pushing it to
  // AWS. The assertion is on the RESOLVED VALUE, not on Set membership: a
  // membership check passes even if the extraction picks the wrong segment.
  it('Ref to AWS::Glue::Table returns the table name, not the compound <db>|<table> physical id', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        MyTable: {
          Type: 'AWS::Glue::Table',
          Properties: { DatabaseName: 'mydb', TableInput: { Name: 'my_table' } },
        },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        MyTable: {
          physicalId: 'mydb|my_table',
          resourceType: 'AWS::Glue::Table',
          properties: { DatabaseName: 'mydb', TableInput: { Name: 'my_table' } },
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'MyTable' }, context);
    expect(result).toBe('my_table');
  });

  // The value a real consumer receives, composed the way CDK synthesizes it —
  // pre-fix this produced `glue://mydb|my_table`, which AWS rejects.
  it('Fn::Join over a Glue Table Ref composes the table name, not the compound id', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        MyTable: { Type: 'AWS::Glue::Table', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        MyTable: {
          physicalId: 'mydb|my_table',
          resourceType: 'AWS::Glue::Table',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve(
      { 'Fn::Join': ['', ['glue://', { Ref: 'MyTable' }]] },
      context
    );
    expect(result).toBe('glue://my_table');
  });

  // Negative polarity for the entry above: the helper must NO-OP on a pipe-free
  // id. `cfnRefValueFromPhysicalId` is exercised directly because that is the
  // pure function `cdkd orphan`'s rewriter shares with the resolver, so a
  // regression that starts mangling a bare id would hit both.
  it('cfnRefValueFromPhysicalId leaves a pipe-free AWS::Glue::Table id untouched', () => {
    expect(cfnRefValueFromPhysicalId('AWS::Glue::Table', 'my_table')).toBe('my_table');
    expect(cfnRefValueFromPhysicalId('AWS::Glue::Table', 'mydb|my_table')).toBe('my_table');
  });

  // Issue #1672: a Glue table name may itself contain `|` (AWS accepts `a|b`;
  // CloudFormation manages it and its `Ref` is `a|b`). cdkd records
  // `mydb|a|b`, so after-LAST-pipe would hand consumers `b`. The table name is
  // everything after the recorded DatabaseName — the same anchor the provider's
  // decode sites use — falling back to after-the-FIRST-pipe, which is exact for
  // a two-segment id and a guess for a longer id no current writer produces
  // without an anchor (a database name may carry `|` since #3892).
  describe('AWS::Glue::Table Ref with a `|` in the table name (issue #1672)', () => {
    function glueContext(
      physicalId: string,
      properties: Record<string, unknown>
    ): ResolverContext {
      return {
        template: { Resources: { MyTable: { Type: 'AWS::Glue::Table', Properties: {} } } },
        resources: {
          MyTable: {
            physicalId,
            resourceType: 'AWS::Glue::Table',
            properties,
            attributes: {},
            dependencies: [],
          },
        },
      };
    }

    it('resolves the whole table name, not the segment after the last pipe', async () => {
      const result = await resolver.resolve(
        { Ref: 'MyTable' },
        glueContext('mydb|a|b', { DatabaseName: 'mydb', TableInput: { Name: 'a|b' } })
      );
      expect(result).toBe('a|b');
    });

    // The case where the anchor and the first-pipe fallback DISAGREE: a record
    // whose database name carries the separator, which a create writes since
    // #3892. Without the anchor this reads `db|orders`.
    it('anchors on the recorded DatabaseName when the database name carries the separator', async () => {
      const result = await resolver.resolve(
        { Ref: 'MyTable' },
        glueContext('my|db|orders', { DatabaseName: 'my|db', TableInput: { Name: 'orders' } })
      );
      expect(result).toBe('orders');
    });

    // Without a usable anchor the first `|` is the boundary. Each of these
    // returned `b` before the fix.
    it.each([
      ['no DatabaseName', {}],
      ['an unresolved DatabaseName', { DatabaseName: { Ref: 'Db' } }],
      ['a DatabaseName that does not prefix the id', { DatabaseName: 'elsewhere' }],
    ])('falls back to everything after the first pipe with %s', async (_n, properties) => {
      const result = await resolver.resolve(
        { Ref: 'MyTable' },
        glueContext('mydb|a|b', properties)
      );
      expect(result).toBe('a|b');
    });

    // An ordinary table's `Ref` must read nothing but its id: a two-segment id
    // has one reading, so consulting state could only add a way to fail.
    it('never consults state for a two-segment id', () => {
      const lookup = vi.fn(() => 'mydb');
      expect(cfnRefValueFromPhysicalId('AWS::Glue::Table', 'mydb|my_table', lookup)).toBe(
        'my_table'
      );
      expect(lookup).not.toHaveBeenCalled();
    });

    // Issue #3892: `importTable` records the probed database as an attribute,
    // for a record whose `DatabaseName` property stays an unresolved intrinsic.
    it('anchors on the DatabaseName attribute when the property is unresolved', async () => {
      const context = glueContext('x|y|t', { DatabaseName: { Ref: 'Db' } });
      context.resources['MyTable']!.attributes = { DatabaseName: 'x|y' };
      const result = await resolver.resolve({ Ref: 'MyTable' }, context);
      expect(result).toBe('t');
    });

    it('takes everything after the first pipe when no state lookup is supplied', () => {
      expect(cfnRefValueFromPhysicalId('AWS::Glue::Table', 'mydb|a|b')).toBe('a|b');
    });

    it('consults only the DatabaseName key for a longer id', () => {
      const lookup = vi.fn((_keys: readonly string[], _options?: unknown) => 'mydb');
      expect(cfnRefValueFromPhysicalId('AWS::Glue::Table', 'mydb|a|b', lookup)).toBe('a|b');
      expect(lookup.mock.calls).toEqual([[['DatabaseName'], { preferCleanValue: true }]]);
    });
  });

  // Issue #1681, INTERIOR-segment mechanism. `Route53Provider` stores
  // `<hostedZoneId>|<name>|<type>` while CFn's `Ref` returns "the name of the
  // record" (docs-verified 2026-08-12) — the MIDDLE segment, which is why this
  // type could not join either existing Set. The assertion is on the RESOLVED
  // VALUE: the two pre-existing extractions BOTH return something plausible
  // here (`A` after-last-pipe, the zone id before-first-pipe), so a membership
  // check would not distinguish a correct entry from either wrong one.
  it('Ref to AWS::Route53::RecordSet returns the record name, not the compound physical id', async () => {
    const template: CloudFormationTemplate = {
      Resources: { MyRecord: { Type: 'AWS::Route53::RecordSet', Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        MyRecord: {
          physicalId: 'Z1D633PJN98FT9|www.example.com.|A',
          resourceType: 'AWS::Route53::RecordSet',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'MyRecord' }, context);
    // CloudFormation's value carries the trailing dot form.
    expect(result).toBe('www.example.com.');
  });

  // The shape a real consumer takes — `CfnOutput(value: record.ref)` or an
  // alias target composed with Fn::Join. Pre-fix this emitted
  // `https://Z1D633PJN98FT9|www.example.com.|A`, which is unusable.
  it('Fn::Join over a Route53 RecordSet Ref composes the record name', async () => {
    const template: CloudFormationTemplate = {
      Resources: { MyRecord: { Type: 'AWS::Route53::RecordSet', Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        MyRecord: {
          physicalId: 'Z1D633PJN98FT9|www.example.com.|A',
          resourceType: 'AWS::Route53::RecordSet',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve(
      { 'Fn::Join': ['', ['https://', { Ref: 'MyRecord' }]] },
      context
    );
    expect(result).toBe('https://www.example.com.');
  });

  // go-to-k/cdkd#6530: a RecordSetGroup's id is `<hostedZoneId>|<logicalId>`;
  // `Ref` returns the group-name segment, never the zone id.
  it('Ref to AWS::Route53::RecordSetGroup returns the group segment, not the zone id', async () => {
    const template: CloudFormationTemplate = {
      Resources: { MyGroup: { Type: 'AWS::Route53::RecordSetGroup', Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        MyGroup: {
          physicalId: 'Z1D633PJN98FT9|MyGroup',
          resourceType: 'AWS::Route53::RecordSetGroup',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'MyGroup' }, context);
    expect(result).toBe('MyGroup');
  });

  // go-to-k/cdkd#6540: the group name is a generated `<Stack>-<LogicalId>-<suffix>`.
  it('Ref to AWS::Route53::RecordSetGroup returns the generated name segment', async () => {
    const template: CloudFormationTemplate = {
      Resources: { RecordGroup: { Type: 'AWS::Route53::RecordSetGroup', Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        RecordGroup: {
          physicalId: 'Z1|Route53Stack-RecordGroup-abcdef012345',
          resourceType: 'AWS::Route53::RecordSetGroup',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'RecordGroup' }, context);
    expect(result).toBe('Route53Stack-RecordGroup-abcdef012345');
  });

  it('Ref to AWS::Route53::RecordSetGroup with a non-composite id resolves it raw', async () => {
    const template: CloudFormationTemplate = {
      Resources: { MyGroup: { Type: 'AWS::Route53::RecordSetGroup', Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        MyGroup: {
          physicalId: 'MyStack-MyGroup-ABC123',
          resourceType: 'AWS::Route53::RecordSetGroup',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'MyGroup' }, context);
    expect(result).toBe('MyStack-MyGroup-ABC123');
  });

  // Negative polarity for the interior-segment entry: the extraction is
  // EXACT-arity, so anything that is not a 3-part id passes through raw rather
  // than confidently returning a wrong middle segment. Exercised through the
  // pure function because `cdkd orphan`'s rewriter shares it with the resolver.
  it.each([
    // A longer id with NO state to anchor it on: it may be CloudFormation's
    // scalar (the record name itself), so `parts[1]` would be a confident
    // wrong answer. With state it is placed instead (issue #3890, below).
    ['Z1D633PJN98FT9|a|b|A'],
    // A pipe-free id: no compound to extract from.
    ['www.example.com.'],
    // Two segments: not the shape the provider writes.
    ['Z1D633PJN98FT9|www.example.com.'],
  ])('cfnRefValueFromPhysicalId passes a non-3-part RecordSet id (%s) through raw', (id) => {
    expect(cfnRefValueFromPhysicalId('AWS::Route53::RecordSet', id)).toBe(id);
  });

  // PR-review finding: right ARITY, EMPTY middle segment. Returning `''` would
  // hand a consumer a value cdkd itself refuses to decode —
  // `parseRecordSetCompositeId` rejects an empty segment and treats such an id
  // as the legacy scalar shape.
  it('cfnRefValueFromPhysicalId passes a 3-part RecordSet id with an empty name through raw', () => {
    expect(cfnRefValueFromPhysicalId('AWS::Route53::RecordSet', 'Z1D633PJN98FT9||A')).toBe(
      'Z1D633PJN98FT9||A'
    );
  });

  // Issue #3890: Route 53 accepts `|` in a record name, so the id is longer
  // than three segments. The name is everything between the first and the
  // last `|`, anchored the way `Route53Provider`'s decode sites anchor it: the
  // last segment equals the recorded `Type` and the middle the recorded `Name`.
  describe('AWS::Route53::RecordSet Ref with a `|` in the record name (issue #3890)', () => {
    function recordContext(
      physicalId: string,
      properties: Record<string, unknown>,
      attributes: Record<string, unknown> = {}
    ): ResolverContext {
      return {
        template: { Resources: { MyRecord: { Type: 'AWS::Route53::RecordSet', Properties: {} } } },
        resources: {
          MyRecord: {
            physicalId,
            resourceType: 'AWS::Route53::RecordSet',
            properties,
            attributes,
            dependencies: [],
          },
        },
      };
    }

    it('resolves the whole record name, not a segment of it', async () => {
      const result = await resolver.resolve(
        { Ref: 'MyRecord' },
        recordContext('Z1D633PJN98FT9|sep|www.example.com.|A', {
          HostedZoneId: 'Z1D633PJN98FT9',
          Name: 'sep|www.example.com.',
          Type: 'A',
        })
      );
      expect(result).toBe('sep|www.example.com.');
    });

    it('matches the recorded Name case- and trailing-dot-insensitively, returning the id spelling', async () => {
      const result = await resolver.resolve(
        { Ref: 'MyRecord' },
        recordContext('Z1|a|b.example.com.|A', { Name: 'A|B.example.com', Type: 'A' })
      );
      expect(result).toBe('a|b.example.com.');
    });

    // CloudFormation's own physical id IS the record name; `cdkd import` can
    // keep it verbatim. Recorded beside the same `Name`, it never anchors —
    // the middle of a longer id is strictly shorter than the id — so it passes
    // through raw, which is its `Ref`.
    it.each([
      ['the scalar record name', 'a|b|c|A', { Name: 'a|b|c|A', Type: 'A' }],
      ['a Type that disagrees', 'Z1|a|b.example.com.|A', { Name: 'a|b.example.com.', Type: 'CNAME' }],
      ['a Name that disagrees', 'Z1|a|b.example.com.|A', { Name: 'c.example.com.', Type: 'A' }],
      ['no recorded Type', 'Z1|a|b.example.com.|A', { Name: 'a|b.example.com.' }],
      ['an unresolved Name', 'Z1|a|b.example.com.|A', { Name: { Ref: 'N' }, Type: 'A' }],
      ['an empty zone segment', '|a|b.example.com.|A', { Name: 'a|b.example.com.', Type: 'A' }],
    ])('passes the id through raw with %s', async (_label, physicalId, properties) => {
      const result = await resolver.resolve(
        { Ref: 'MyRecord' },
        recordContext(physicalId, properties)
      );
      expect(result).toBe(physicalId);
    });

    it('anchors on attributes when the properties do not carry the anchors', async () => {
      const result = await resolver.resolve(
        { Ref: 'MyRecord' },
        recordContext('Z1|a|b.example.com.|A', {}, { Name: 'a|b.example.com.', Type: 'A' })
      );
      expect(result).toBe('a|b.example.com.');
    });

    // An ordinary record's `Ref` reads nothing but its id.
    it('never consults state for a three-part id', () => {
      const lookup = vi.fn(() => 'A');
      expect(
        cfnRefValueFromPhysicalId('AWS::Route53::RecordSet', 'Z1|www.example.com.|A', lookup)
      ).toBe('www.example.com.');
      expect(lookup).not.toHaveBeenCalled();
    });

    it('reads Name only once the Type agrees', () => {
      const lookup = vi.fn((keys: readonly string[]) => (keys[0] === 'Type' ? 'CNAME' : 'x'));
      expect(
        cfnRefValueFromPhysicalId('AWS::Route53::RecordSet', 'Z1|a|b.example.com.|A', lookup)
      ).toBe('Z1|a|b.example.com.|A');
      expect(lookup.mock.calls.map((call) => call[0])).toEqual([['Type']]);
    });

    // A masked anchor follows the Glue rule: a caller with no redaction bag
    // gets the mask, which its readers recognise — never a guess or the raw id.
    it.each([
      ['Type', { Name: 'a|b.example.com.', Type: SECRET_MASK }],
      ['Name', { Name: SECRET_MASK, Type: 'A' }],
    ])('serves the mask when the %s anchor is masked and no bag is declared', (_key, properties) => {
      expect(
        cfnRefValueFromPhysicalId(
          'AWS::Route53::RecordSet',
          'Z1|a|b.example.com.|A',
          refStateLookupFromResource({ properties })
        )
      ).toBe(SECRET_MASK);
    });

    it('reports a masked Type anchor to a caller with a redaction bag, never reading Name', () => {
      const reported: string[] = [];
      const read: string[] = [];
      const inner = refStateLookupFromResource(
        { properties: { Name: 'a|b.example.com.', Type: SECRET_MASK } },
        (key) => reported.push(key)
      );
      const lookup = (keys: readonly string[]) => {
        read.push(...keys);
        return inner(keys);
      };
      expect(
        cfnRefValueFromPhysicalId('AWS::Route53::RecordSet', 'Z1|a|b.example.com.|A', lookup)
      ).toBe('Z1|a|b.example.com.|A');
      expect(reported).toEqual(['Type']);
      expect(read).toEqual(['Type']);
    });

    // `redactSecretsForState` records a `{{resolve:...}}` template value as
    // its EXPRESSION: neither the mask nor a value the id can match. Passing
    // the raw composite through would hand a consumer the wrong value, so it
    // is redacted like a mask.
    it.each([
      ['Name', { Name: '{{resolve:ssm:x}}', Type: 'A' }],
      ['Type', { Name: 'a|b.example.com.', Type: '{{resolve:ssm:t}}' }],
    ])('serves the mask for a dynamic-reference %s anchor when no bag is declared', (_key, properties) => {
      expect(
        cfnRefValueFromPhysicalId(
          'AWS::Route53::RecordSet',
          'Z1|a|b.example.com.|A',
          refStateLookupFromResource({ properties })
        )
      ).toBe(SECRET_MASK);
    });

    it('reports a dynamic-reference Name anchor to a caller with a redaction bag', () => {
      const reported: string[] = [];
      const lookup = refStateLookupFromResource(
        { properties: { Name: '{{resolve:ssm:x}}', Type: 'A' } },
        (key) => reported.push(key)
      );
      expect(
        cfnRefValueFromPhysicalId('AWS::Route53::RecordSet', 'Z1|a|b.example.com.|A', lookup)
      ).toBe('Z1|a|b.example.com.|A');
      expect(reported).toEqual(['Name']);
    });

    // Every other type keeps reading a dynamic-reference value as a value.
    it('leaves the lookup serving a dynamic reference verbatim without the option', () => {
      const lookup = refStateLookupFromResource({ properties: { TableName: '{{resolve:ssm:x}}' } });
      expect(lookup(['TableName'])).toBe('{{resolve:ssm:x}}');
    });

    it('reports a masked Name anchor to a caller with a redaction bag', () => {
      const reported: string[] = [];
      const lookup = refStateLookupFromResource(
        { properties: { Name: SECRET_MASK, Type: 'A' } },
        (key) => reported.push(key)
      );
      expect(cfnRefValueFromPhysicalId('AWS::Route53::RecordSet', 'Z1|a|b.example.com.|A', lookup)).toBe(
        'Z1|a|b.example.com.|A'
      );
      expect(reported).toEqual(['Name']);
    });
  });

  // Issue #1681, ARN-FROM-STATE mechanism. All three AppSync children pack a
  // compound id while CFn's `Ref` returns the resource ARN (docs-verified
  // 2026-08-12) — no segment of the id reconstructs it, so the value is
  // recovered from the ARN attribute `AppSyncProvider` records at create time.
  it.each([
    [
      'AWS::AppSync::DataSource',
      'abcd1234|myDataSource',
      { DataSourceArn: 'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/datasources/myDataSource' },
      'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/datasources/myDataSource',
    ],
    [
      'AWS::AppSync::Resolver',
      'abcd1234|Query|getItem',
      {
        ResolverArn:
          'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/types/Query/resolvers/getItem',
      },
      'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/types/Query/resolvers/getItem',
    ],
    [
      // Note the SINGULAR `apikey` segment — the documented form.
      'AWS::AppSync::ApiKey',
      'abcd1234|da2-abcdefghij',
      { Arn: 'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/apikey/da2-abcdefghij' },
      'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/apikey/da2-abcdefghij',
    ],
  ])(
    'Ref to %s returns the recorded ARN, not the compound physical id',
    async (resourceType, physicalId, attributes, expected) => {
      const template: CloudFormationTemplate = {
        Resources: { R: { Type: resourceType, Properties: {} } },
      };
      const context: ResolverContext = {
        template,
        resources: {
          R: {
            physicalId,
            resourceType,
            properties: {},
            attributes,
            dependencies: [],
          },
        },
      };

      const result = await resolver.resolve({ Ref: 'R' }, context);
      expect(result).toBe(expected);
    }
  );

  // A record written before issue #1681 holds the placeholder
  // `arn:aws:appsync:*:*:...`. The recovery must NOT hand that out: it is no
  // more usable than the compound id it replaces and it LOOKS valid, so it
  // fails further from the cause. Pre-#1681 behavior stands until the
  // resource's next update heals the record.
  it.each([
    [
      'AWS::AppSync::DataSource',
      'abcd1234|myDataSource',
      { DataSourceArn: 'arn:aws:appsync:*:*:apis/abcd1234/datasources/myDataSource' },
    ],
    [
      'AWS::AppSync::Resolver',
      'abcd1234|Query|getItem',
      { ResolverArn: 'arn:aws:appsync:*:*:apis/abcd1234/types/Query/resolvers/getItem' },
    ],
    [
      'AWS::AppSync::ApiKey',
      'abcd1234|da2-abcdefghij',
      // Note the plural `apikeys` the pre-fix provider wrote, alongside `*:*`.
      { Arn: 'arn:aws:appsync:*:*:apis/abcd1234/apikeys/da2-abcdefghij' },
    ],
  ])(
    'Ref to %s ignores a pre-#1681 placeholder ARN and returns the raw id',
    async (resourceType, physicalId, attributes) => {
      const template: CloudFormationTemplate = {
        Resources: { R: { Type: resourceType, Properties: {} } },
      };
      const context: ResolverContext = {
        template,
        resources: {
          R: { physicalId, resourceType, properties: {}, attributes, dependencies: [] },
        },
      };

      const result = await resolver.resolve({ Ref: 'R' }, context);
      expect(result).toBe(physicalId);
    }
  );

  // The placeholder guard is POSITIONAL (region / account fields), not a
  // substring match — an ARN whose RESOURCE segment legitimately contains `*`
  // must still be accepted, or the guard would silently break real ARNs.
  it('the placeholder guard accepts an ARN whose resource segment contains a wildcard', () => {
    const arn = 'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/datasources/name*';
    expect(
      cfnRefValueFromPhysicalId('AWS::AppSync::DataSource', 'abcd1234|name*', (keys) =>
        keys.includes('DataSourceArn') ? arn : undefined
      )
    ).toBe(arn);
  });

  // A TRUNCATED value has no region / account field to inspect, so the guard's
  // `fields.length >= 5` arm declines to classify it as a placeholder and it is
  // returned as-is. Pinned because the alternative reading — "anything short is
  // suspect, fall back to the raw id" — is equally defensible, and silently
  // flipping between them would change what a consumer receives.
  it.each([
    ['arn:aws:appsync', 'a truncated ARN with no region/account fields'],
    ['not-an-arn-at-all', 'a non-ARN string'],
  ])('the placeholder guard passes %s through (%s)', (recorded) => {
    expect(
      cfnRefValueFromPhysicalId('AWS::AppSync::DataSource', 'abcd1234|ds', (keys) =>
        keys.includes('DataSourceArn') ? recorded : undefined
      )
    ).toBe(recorded);
  });

  // Deliberate degradation, matching the S3Tables / Backup / CodeCommit
  // recoveries: a record carrying NO ARN attribute resolves to the raw compound
  // id rather than a fabricated ARN. Issue #1728 made `AppSyncProvider.import`
  // record the attribute, so this is no longer the normal shape for an adopted
  // child — it is now reached by a record written before #1681 / #1728, or by an
  // import whose ARN build failed and warned. The degradation itself is
  // unchanged and still worth pinning.
  it.each([
    ['AWS::AppSync::DataSource', 'abcd1234|myDataSource'],
    ['AWS::AppSync::Resolver', 'abcd1234|Query|getItem'],
    ['AWS::AppSync::ApiKey', 'abcd1234|da2-abcdefghij'],
  ])(
    'Ref to an %s with no recorded ARN falls through to the raw id',
    async (resourceType, physicalId) => {
      const template: CloudFormationTemplate = {
        Resources: { R: { Type: resourceType, Properties: {} } },
      };
      const context: ResolverContext = {
        template,
        resources: {
          R: { physicalId, resourceType, properties: {}, attributes: {}, dependencies: [] },
        },
      };

      const result = await resolver.resolve({ Ref: 'R' }, context);
      expect(result).toBe(physicalId);
    }
  );

  // Issue #1729 — `Ref` and `Fn::GetAtt` read the SAME recorded attribute, and
  // #1681 guarded only the `Ref` half, so a pre-#1681 record still served the
  // placeholder through GetAtt. It THROWS rather than degrading like `Ref`: the
  // value is requested under an ARN-suffixed name, so the raw compound id would
  // be exactly the shape mismatch `guardedPhysicalIdFallback` already rejects
  // (the #1103 class — a green deploy shipping a wrong value into an Output).
  it.each([
    [
      'AWS::AppSync::DataSource',
      'abcd1234|myDataSource',
      'DataSourceArn',
      'arn:aws:appsync:*:*:apis/abcd1234/datasources/myDataSource',
    ],
    [
      'AWS::AppSync::Resolver',
      'abcd1234|Query|getItem',
      'ResolverArn',
      'arn:aws:appsync:*:*:apis/abcd1234/types/Query/resolvers/getItem',
    ],
    [
      'AWS::AppSync::ApiKey',
      'abcd1234|da2-abcdefghij',
      'Arn',
      'arn:aws:appsync:*:*:apis/abcd1234/apikeys/da2-abcdefghij',
    ],
  ])(
    'Fn::GetAtt %s.%s refuses a pre-#1681 placeholder ARN',
    async (resourceType, physicalId, attributeName, recorded) => {
      const template: CloudFormationTemplate = {
        Resources: { R: { Type: resourceType, Properties: {} } },
      };
      const context: ResolverContext = {
        template,
        resources: {
          R: {
            physicalId,
            resourceType,
            properties: {},
            attributes: { [attributeName]: recorded },
            dependencies: [],
          },
        },
      };

      await expect(
        resolver.resolve({ 'Fn::GetAtt': ['R', attributeName] }, context)
      ).rejects.toThrow(/placeholder written by an older cdkd version/);
    }
  );

  // A REAL ARN must still resolve — otherwise the guard would break every
  // post-#1681 resource, which is the population it exists to serve.
  it('Fn::GetAtt returns a real recorded ARN unchanged', async () => {
    const arn = 'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/datasources/myDataSource';
    const template: CloudFormationTemplate = {
      Resources: { R: { Type: 'AWS::AppSync::DataSource', Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        R: {
          physicalId: 'abcd1234|myDataSource',
          resourceType: 'AWS::AppSync::DataSource',
          properties: {},
          attributes: { DataSourceArn: arn },
          dependencies: [],
        },
      },
    };

    expect(await resolver.resolve({ 'Fn::GetAtt': ['R', 'DataSourceArn'] }, context)).toBe(arn);
  });

  // The guard is scoped to the type's DECLARED ARN attribute names, not to the
  // type. A sibling attribute of the SAME resource whose value happens to carry
  // wildcards in the inspected positions must pass through untouched — without
  // this the guard would be "any attribute of an AppSync child", which is a
  // different and wider rule than the one #1729 asks for.
  it.each([
    ['AWS::AppSync::DataSource', 'abcd1234|myDataSource', 'Name', 'arn:aws:x:*:*:y'],
    ['AWS::AppSync::ApiKey', 'abcd1234|da2-abcdefghij', 'ApiKey', 'arn:aws:x:*:*:y'],
  ])(
    'Fn::GetAtt %s.%s (not an ARN-Ref attribute) is not guarded',
    async (resourceType, physicalId, attributeName, recorded) => {
      const template: CloudFormationTemplate = {
        Resources: { R: { Type: resourceType, Properties: {} } },
      };
      const context: ResolverContext = {
        template,
        resources: {
          R: {
            physicalId,
            resourceType,
            properties: {},
            attributes: { [attributeName]: recorded },
            dependencies: [],
          },
        },
      };

      expect(await resolver.resolve({ 'Fn::GetAtt': ['R', attributeName] }, context)).toBe(
        recorded
      );
    }
  );

  // ...and scoped to the TYPE as well: an unrelated type may legitimately cache
  // an ARN-shaped string with a `*` in a position `isPlaceholderArn` inspects,
  // which is why #1729 chose the narrow direction over a generic `*Arn` guard.
  it('Fn::GetAtt on a non-AppSync type is not guarded', async () => {
    const recorded = 'arn:aws:iam::*:role/*';
    const template: CloudFormationTemplate = {
      Resources: { R: { Type: 'AWS::IAM::Role', Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        R: {
          physicalId: 'MyRole',
          resourceType: 'AWS::IAM::Role',
          properties: {},
          attributes: { Arn: recorded },
          dependencies: [],
        },
      },
    };

    expect(await resolver.resolve({ 'Fn::GetAtt': ['R', 'Arn'] }, context)).toBe(recorded);
  });

  // Reversed-order compounds (issue #963 family audit): Deployment and
  // DocumentationPart have primaryIdentifier `[<refId>, <restApiId>]` — the
  // `Ref` component comes FIRST, so the after-last-pipe extraction would
  // return the PARENT RestApi id for them. They live in the
  // BEFORE_FIRST_PIPE set instead. Deployment matters in every CDK template:
  // the Stage's `DeploymentId` is `{ Ref: <Deployment> }`.
  it.each([
    ['AWS::ApiGateway::Deployment', 'd5b52m|jkmnpf9ay0', 'd5b52m'],
    ['AWS::ApiGateway::DocumentationPart', 'abc123|jkmnpf9ay0', 'abc123'],
    // SDK-provisioned instances store a bare id — pass through unchanged.
    ['AWS::ApiGateway::Deployment', 'd5b52m', 'd5b52m'],
    // EIP physicalId is `PublicIp|AllocationId`; Ref returns the public IP.
    ['AWS::EC2::EIP', '107.21.112.12|eipalloc-0a47ec3f', '107.21.112.12'],
  ])(
    'Ref to %s returns the FIRST segment of the reversed compound physical id',
    async (resourceType, physicalId, expected) => {
      const template: CloudFormationTemplate = {
        Resources: { R: { Type: resourceType, Properties: {} } },
      };
      const context: ResolverContext = {
        template,
        resources: {
          R: { physicalId, resourceType, properties: {}, attributes: {}, dependencies: [] },
        },
      };

      const result = await resolver.resolve({ Ref: 'R' }, context);
      expect(result).toBe(expected);
    }
  );

  // ApiGatewayV2 family (issue #963 follow-up audit): same routing-triggered
  // compound-Ref exposure as the V1 family — the V2 SDK provider stores
  // pipe-free ids, but a #614-routed instance stores the CC compound. All Ref
  // semantics verified against the AWS-docs "Return values / Ref" section.
  // NOTE the V1/V2 CROSS-WIRING: V2 Deployment is `[ApiId, DeploymentId]`
  // (after-pipe) while V1 Deployment is `[DeploymentId, RestApiId]`
  // (before-first-pipe) — and vice versa for Authorizer.
  it.each([
    ['AWS::ApiGatewayV2::Stage', 'a1b2c3|prod', 'prod'],
    ['AWS::ApiGatewayV2::Route', 'a1b2c3|abcd123', 'abcd123'],
    ['AWS::ApiGatewayV2::Integration', 'a1b2c3|xyz789', 'xyz789'],
    ['AWS::ApiGatewayV2::Model', 'a1b2c3|model1', 'model1'],
    ['AWS::ApiGatewayV2::Deployment', 'a1b2c3|dep123', 'dep123'],
    // 3-segment children: Ref is still the TRAILING segment.
    ['AWS::ApiGatewayV2::RouteResponse', 'a1b2c3|abcd123|rr1', 'rr1'],
    ['AWS::ApiGatewayV2::IntegrationResponse', 'a1b2c3|xyz789|ir1', 'ir1'],
    // SDK-provisioned instances store pipe-free ids — pass through unchanged.
    ['AWS::ApiGatewayV2::Stage', 'prod', 'prod'],
  ])(
    'Ref to %s returns the trailing segment of a CC-routed compound physical id',
    async (resourceType, physicalId, expected) => {
      const template: CloudFormationTemplate = {
        Resources: { R: { Type: resourceType, Properties: {} } },
      };
      const context: ResolverContext = {
        template,
        resources: {
          R: { physicalId, resourceType, properties: {}, attributes: {}, dependencies: [] },
        },
      };

      const result = await resolver.resolve({ Ref: 'R' }, context);
      expect(result).toBe(expected);
    }
  );

  // V2 reversed-order compounds: Authorizer `[AuthorizerId, ApiId]` and
  // ApiMapping `[ApiMappingId, DomainName]` put the Ref component FIRST. The
  // Authorizer is the daily consumer: a Route's `AuthorizerId` is
  // `{Ref: <Authorizer>}` in every CDK HTTP-API-with-authorizer template.
  it.each([
    ['AWS::ApiGatewayV2::Authorizer', 'auth99|a1b2c3', 'auth99'],
    ['AWS::ApiGatewayV2::ApiMapping', 'map42|api.example.com', 'map42'],
    // SDK-provisioned instances store pipe-free ids — pass through unchanged.
    ['AWS::ApiGatewayV2::Authorizer', 'auth99', 'auth99'],
    // issue #3700: CC `[Id, VpcId]`; `Ref` is the association id.
    ['AWS::EC2::VPCCidrBlock', 'vpc-cidr-assoc-0abc|vpc-0def', 'vpc-cidr-assoc-0abc'],
    // A bare association id (only a hand-edited record carries one) passes through.
    ['AWS::EC2::VPCCidrBlock', 'vpc-cidr-assoc-0abc', 'vpc-cidr-assoc-0abc'],
  ])(
    'Ref to %s returns the FIRST segment of the reversed compound physical id',
    async (resourceType, physicalId, expected) => {
      const template: CloudFormationTemplate = {
        Resources: { R: { Type: resourceType, Properties: {} } },
      };
      const context: ResolverContext = {
        template,
        resources: {
          R: { physicalId, resourceType, properties: {}, attributes: {}, dependencies: [] },
        },
      };

      const result = await resolver.resolve({ Ref: 'R' }, context);
      expect(result).toBe(expected);
    }
  );

  // The daily V2 consumer shape: a Route wiring `Target:
  // integrations/{Ref <Integration>}` (the canonical CDK/docs Fn::Join) and
  // `AuthorizerId: {Ref: <Authorizer>}` must receive bare ids.
  it('Ref to CC-routed V2 Integration/Authorizer inside the Route wiring yields bare ids', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        Integ: { Type: 'AWS::ApiGatewayV2::Integration', Properties: {} },
        Auth: { Type: 'AWS::ApiGatewayV2::Authorizer', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        Integ: {
          physicalId: 'a1b2c3|xyz789',
          resourceType: 'AWS::ApiGatewayV2::Integration',
          properties: {},
          attributes: {},
          dependencies: [],
        },
        Auth: {
          physicalId: 'auth99|a1b2c3',
          resourceType: 'AWS::ApiGatewayV2::Authorizer',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const target = await resolver.resolve(
      { 'Fn::Join': ['/', ['integrations', { Ref: 'Integ' }]] },
      context
    );
    expect(target).toBe('integrations/xyz789');

    const authorizerId = await resolver.resolve({ Ref: 'Auth' }, context);
    expect(authorizerId).toBe('auth99');
  });

  // Cross-family close-out audit (2026-07-03) — the remaining SDK-registered
  // compound-primaryIdentifier types:
  //  - ECS::Service `[ServiceArn, Cluster]`: Ref is the service ARN (FIRST
  //    segment). The SDK provider stores the bare ARN (pass-through); only a
  //    #614-routed instance stores the compound.
  //  - S3Tables Namespace: its SDK provider ITSELF stores the compound, and
  //    CFn's Ref is that whole compound (measured, issue #6243 — not the
  //    namespace name the docs state). Its sibling Table's Ref is the TableARN
  //    (issue #5316), pinned below.
  it.each([
    [
      'AWS::ECS::Service',
      'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/web|my-cluster',
      'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/web',
    ],
    // SDK-provisioned ECS service: bare ARN passes through unchanged.
    [
      'AWS::ECS::Service',
      'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/web',
      'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/web',
    ],
    [
      'AWS::S3Tables::Namespace',
      'arn:aws:s3tables:us-east-1:123456789012:bucket/my-tb|analytics',
      'arn:aws:s3tables:us-east-1:123456789012:bucket/my-tb|analytics',
    ],
  ])(
    'Ref to %s returns the CFn Ref component of the compound physical id',
    async (resourceType, physicalId, expected) => {
      const template: CloudFormationTemplate = {
        Resources: { R: { Type: resourceType, Properties: {} } },
      };
      const context: ResolverContext = {
        template,
        resources: {
          R: { physicalId, resourceType, properties: {}, attributes: {}, dependencies: [] },
        },
      };

      const result = await resolver.resolve({ Ref: 'R' }, context);
      expect(result).toBe(expected);
    }
  );

  // AWS::S3Tables::Table: CloudFormation's `Ref` is the TableARN (measured
  // with a CloudFormation stack, issue #5316), never the table name. The SDK
  // route's composite holds no segment of it, so it comes from the recorded
  // `TableARN` attribute; the Cloud Control route's physical id IS the ARN.
  describe('Ref to an AWS::S3Tables::Table resolves to the TableARN (issue #5316)', () => {
    const bucketArn = 'arn:aws:s3tables:us-east-1:123456789012:bucket/my-tb';
    const tableArn = `${bucketArn}/table/1234abcd-56ef-example`;
    const composite = `${bucketArn}|analytics|events`;
    const resolveTableRef = (
      physicalId: string,
      properties: Record<string, unknown>,
      attributes: Record<string, unknown>,
      extra: Partial<ResolverContext> = {}
    ): Promise<unknown> =>
      resolver.resolve(
        { Ref: 'R' },
        {
          template: { Resources: { R: { Type: 'AWS::S3Tables::Table', Properties: {} } } },
          resources: {
            R: {
              physicalId,
              resourceType: 'AWS::S3Tables::Table',
              properties,
              attributes,
              dependencies: [],
            },
          },
          ...extra,
        }
      );

    it('serves the recorded TableARN for the SDK composite, not its trailing table name', async () => {
      await expect(
        resolveTableRef(composite, { TableName: 'events' }, { TableARN: tableArn })
      ).resolves.toBe(tableArn);
    });

    it('serves the Cloud Control physical id (the bare TableARN), not the recorded TableName', async () => {
      await expect(
        resolveTableRef(tableArn, { TableName: 'events', Name: 'orders' }, {})
      ).resolves.toBe(tableArn);
    });

    // A table created before cdkd recorded `TableARN` (go-to-k/cdkd#739): the
    // `Ref` is read as `Fn::GetAtt TableARN` is, so the deploy's healer
    // re-reads the record and serves the ARN.
    it('re-reads a record with no TableARN through the healer, as Fn::GetAtt TableARN does', async () => {
      const attributeHealer = vi.fn().mockResolvedValue({
        kind: 'read',
        attributes: { TableARN: tableArn },
      } as const);
      await expect(
        resolveTableRef(composite, { TableName: 'events' }, {}, { attributeHealer })
      ).resolves.toBe(tableArn);
      expect(attributeHealer).toHaveBeenCalledTimes(1);
    });

    // The pipe-free (Cloud Control) id IS the ARN and never reads state, so a
    // masked recorded `TableARN` beside it is neither served nor refused.
    it('serves the Cloud Control physical id over a masked recorded TableARN, recording no read', async () => {
      const redactedAttributeReads: NonNullable<ResolverContext['redactedAttributeReads']> = [];
      await expect(
        resolveTableRef(tableArn, {}, { TableARN: SECRET_MASK }, { redactedAttributeReads })
      ).resolves.toBe(tableArn);
      expect(redactedAttributeReads).toEqual([]);
    });

    it('returns the composite when the caller passes no state lookup', () => {
      expect(cfnRefValueFromPhysicalId('AWS::S3Tables::Table', composite)).toBe(composite);
    });

    // With no TableARN recorded and none re-read (no healer, or a failed
    // read), `Fn::GetAtt`'s fallback would serve the composite, which starts
    // with `arn:` and passes its ARN-shape guard: refused instead.
    it.each([
      ['no TableARN and no healer', {}, {}],
      [
        'no TableARN and a heal that finds nothing',
        {},
        { attributeHealer: vi.fn(async () => ({ kind: 'not-found' } as const)) },
      ],
      [
        'no TableARN and a heal reading a non-ARN',
        {},
        {
          attributeHealer: vi.fn(
            async () => ({ kind: 'read', attributes: { TableARN: 'events' } }) as const
          ),
        },
      ],
      ['an empty recorded TableARN', { TableARN: '' }, {}],
      ['a null recorded TableARN', { TableARN: null }, {}],
      ['a recorded TableARN that is a composite', { TableARN: composite }, {}],
      ['a recorded TableARN that is a bare name', { TableARN: 'events' }, {}],
      ['a recorded TableARN carrying a pipe', { TableARN: `${tableArn}|x` }, {}],
    ])('refuses a record with %s, never serving the composite or the name', async (_label, attributes, extra) => {
      const error = await resolveTableRef(
        composite,
        { TableName: 'events' },
        attributes,
        extra as Partial<ResolverContext>
      ).then(
        () => undefined,
        (e: unknown) => e
      );
      expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
      expect((error as Error).message).toMatch(/records no usable TableARN for this S3 Tables table/);
      expect(isMarkedNonRetryable(error)).toBe(true);
    });

    it('serves a Cloud Control table with no recorded TableARN its physical id, without a heal', async () => {
      const attributeHealer = vi.fn();
      await expect(resolveTableRef(tableArn, {}, {}, { attributeHealer })).resolves.toBe(tableArn);
      expect(attributeHealer).not.toHaveBeenCalled();
    });

    it('serves a TableARN recorded in properties without a heal', async () => {
      const attributeHealer = vi.fn();
      await expect(
        resolveTableRef(composite, { TableARN: tableArn }, {}, { attributeHealer })
      ).resolves.toBe(tableArn);
      expect(attributeHealer).not.toHaveBeenCalled();
    });

    // The helper itself, reached with no TableARN: the raw composite (never the
    // name), as the AppSync children fall back. `resolveRef` never hands it
    // such a record (it refuses above), but the helper's contract stands.
    it('the helper falls back to the raw composite, never the table name, with no TableARN', () => {
      expect(
        cfnRefValueFromPhysicalId(
          'AWS::S3Tables::Table',
          composite,
          refStateLookupFromResource({ properties: { TableName: 'events' }, attributes: {} })
        )
      ).toBe(composite);
    });

    // The helper itself, handed an unusable recorded value: the raw composite.
    it.each([
      ['a composite', composite],
      ['a bare name', 'events'],
      ['an ARN carrying a pipe', `${tableArn}|x`],
    ])('the helper falls back to the raw composite when the recorded TableARN is %s', (_label, value) => {
      expect(
        cfnRefValueFromPhysicalId(
          'AWS::S3Tables::Table',
          composite,
          refStateLookupFromResource({ properties: {}, attributes: { TableARN: value } })
        )
      ).toBe(composite);
    });
  });

  // AWS::Backup::BackupSelection (issue #995): CFn `Ref` returns the bare
  // BackupSelectionId, but the CC primaryIdentifier cdkd stores is the compound
  // `Id` = `<SelectionId>_<BackupPlanId>` (UNDERSCORE-joined, so the pipe
  // extractions never apply). The bare SelectionId is recovered from the
  // enriched `SelectionId` attribute (PR #992), not by splitting the compound.
  it('Ref to a BackupSelection resolves to the bare SelectionId attribute, not the compound Id', async () => {
    const template: CloudFormationTemplate = {
      Resources: { R: { Type: 'AWS::Backup::BackupSelection', Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        R: {
          physicalId:
            'b2e56751-988c-4a67-8d1a-dfb727929059_025bd996-eb8b-4979-8831-d8e96bded9c5',
          resourceType: 'AWS::Backup::BackupSelection',
          properties: {},
          attributes: {
            SelectionId: 'b2e56751-988c-4a67-8d1a-dfb727929059',
            BackupPlanId: '025bd996-eb8b-4979-8831-d8e96bded9c5',
          },
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'R' }, context);
    expect(result).toBe('b2e56751-988c-4a67-8d1a-dfb727929059');
  });

  // Defensive: a BackupSelection whose state carries no enriched SelectionId
  // (torn / pre-#992 state) falls back to the raw compound physical id rather
  // than emitting a broken value — least-surprising, same as the S3Tables case.
  it('Ref to a BackupSelection with no SelectionId attribute falls back to the compound physical id', async () => {
    const compound =
      'b2e56751-988c-4a67-8d1a-dfb727929059_025bd996-eb8b-4979-8831-d8e96bded9c5';
    const template: CloudFormationTemplate = {
      Resources: { R: { Type: 'AWS::Backup::BackupSelection', Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        R: {
          physicalId: compound,
          resourceType: 'AWS::Backup::BackupSelection',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'R' }, context);
    expect(result).toBe(compound);
  });

  // AWS::CodeCommit::Repository (issue #1045): CFn `Ref` returns the
  // repository ID (a GUID), but every CodeCommit API is name-based so the SDK
  // provider stores the repository NAME as the physical id. The ID is
  // recovered from the `RepositoryId` attribute the provider stores at
  // create/import time.
  it('Ref to a CodeCommit Repository resolves to the RepositoryId attribute, not the name', async () => {
    const template: CloudFormationTemplate = {
      Resources: { R: { Type: 'AWS::CodeCommit::Repository', Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        R: {
          physicalId: 'my-repo',
          resourceType: 'AWS::CodeCommit::Repository',
          properties: { RepositoryName: 'my-repo' },
          attributes: {
            Arn: 'arn:aws:codecommit:us-east-1:123456789012:my-repo',
            RepositoryId: '12a345b6-bbb7-4bb6-90b0-8c9577a2d2b9',
          },
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'R' }, context);
    expect(result).toBe('12a345b6-bbb7-4bb6-90b0-8c9577a2d2b9');
  });

  // Defensive: a CodeCommit Repository whose state carries no RepositoryId
  // attribute (torn / imported-by-hand state) falls back to the repository
  // name rather than emitting a broken value.
  it('Ref to a CodeCommit Repository with no RepositoryId attribute falls back to the name', async () => {
    const template: CloudFormationTemplate = {
      Resources: { R: { Type: 'AWS::CodeCommit::Repository', Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        R: {
          physicalId: 'my-repo',
          resourceType: 'AWS::CodeCommit::Repository',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'R' }, context);
    expect(result).toBe('my-repo');
  });

  // AWS::WAFv2::WebACL is the INVERSE divergence: CFn's `Ref` IS the
  // pipe-joined `name|id|scope` compound (docs-explicit), matching the CC
  // identifier — but the SDK provider stores the ARN, so the SDK path must
  // reconstruct the compound from the ARN.
  it.each([
    [
      // SDK path: ARN -> reconstructed compound.
      'arn:aws:wafv2:us-east-1:123456789012:regional/webacl/my-acl/1234a1a-a1b1',
      'my-acl|1234a1a-a1b1|REGIONAL',
    ],
    [
      // Global (CloudFront) scope marker in the ARN maps to the CLOUDFRONT
      // scope word CFn uses in the Ref value.
      'arn:aws:wafv2:us-east-1:123456789012:global/webacl/edge-acl/9zz9',
      'edge-acl|9zz9|CLOUDFRONT',
    ],
    [
      // CC path: the stored compound IS the CFn Ref value — pass through.
      'my-acl|1234a1a-a1b1|REGIONAL',
      'my-acl|1234a1a-a1b1|REGIONAL',
    ],
    [
      // Malformed / foreign arn:-prefixed id: pass through raw rather than
      // emitting a literal "undefined" segment.
      'arn:aws:wafv2:us-east-1:123456789012:regional/webacl',
      'arn:aws:wafv2:us-east-1:123456789012:regional/webacl',
    ],
  ])(
    'Ref to AWS::WAFv2::WebACL returns the CFn name|id|scope compound (%s)',
    async (physicalId, expected) => {
      const template: CloudFormationTemplate = {
        Resources: { Acl: { Type: 'AWS::WAFv2::WebACL', Properties: {} } },
      };
      const context: ResolverContext = {
        template,
        resources: {
          Acl: {
            physicalId,
            resourceType: 'AWS::WAFv2::WebACL',
            properties: {},
            attributes: {},
            dependencies: [],
          },
        },
      };

      const result = await resolver.resolve({ Ref: 'Acl' }, context);
      expect(result).toBe(expected);
    }
  );

  // Same divergence class, different id shape: the SDK providers for these
  // types store the resource ARN as the physical id, but CFn's `Ref` returns
  // the resource NAME. Found by /hunt-bugs (2026-07-02): a CfnOutput
  // `{Ref: <Rule>}` printed the full rule ARN instead of the rule name.
  it.each([
    [
      'AWS::Events::Rule',
      'arn:aws:events:us-east-1:123456789012:rule/CdkdBughunt2EvbChurn-rule',
      'CdkdBughunt2EvbChurn-rule',
    ],
    [
      // Custom-bus rule: CFn's physical id (and thus Ref) is `<bus>|<name>`.
      'AWS::Events::Rule',
      'arn:aws:events:us-east-1:123456789012:rule/my-bus/my-rule',
      'my-bus|my-rule',
    ],
    [
      // Partner-bus rule: the bus NAME itself contains slashes, so the split
      // must be on the LAST slash (rule names cannot contain `/`).
      'AWS::Events::Rule',
      'arn:aws:events:us-east-1:123456789012:rule/aws.partner/foo.com/123/my-rule',
      'aws.partner/foo.com/123|my-rule',
    ],
    [
      'AWS::CloudTrail::Trail',
      'arn:aws:cloudtrail:us-east-1:123456789012:trail/my-trail',
      'my-trail',
    ],
    [
      // Legacy / CC-provisioned state may store a bare name — must pass
      // through unchanged (the ARN-extraction branch is gated on `arn:`).
      'AWS::Events::Rule',
      'my-rule',
      'my-rule',
    ],
  ])(
    'Ref to %s returns the resource name extracted from the ARN physical id',
    async (resourceType, physicalId, expected) => {
      const template: CloudFormationTemplate = {
        Resources: {
          R: { Type: resourceType, Properties: {} },
        },
      };
      const context: ResolverContext = {
        template,
        resources: {
          R: {
            physicalId,
            resourceType,
            properties: {},
            attributes: {},
            dependencies: [],
          },
        },
      };

      const result = await resolver.resolve({ Ref: 'R' }, context);
      expect(result).toBe(expected);
    }
  );

  // The constructed-attribute fallback for these types assumed the physical id
  // is a bare name and prefixed it into an ARN — with the ARN stored as the
  // physical id that produced a corrupted double ARN. GetAtt Arn must return
  // the stored ARN verbatim (attributes map left empty to force the fallback).
  it.each([
    [
      'AWS::Events::Rule',
      'arn:aws:events:us-east-1:123456789012:rule/my-rule',
    ],
    [
      'AWS::CloudTrail::Trail',
      'arn:aws:cloudtrail:us-east-1:123456789012:trail/my-trail',
    ],
  ])(
    'Fn::GetAtt Arn on %s returns the ARN physical id verbatim (no double-ARN)',
    async (resourceType, physicalId) => {
      const template: CloudFormationTemplate = {
        Resources: {
          R: { Type: resourceType, Properties: {} },
        },
      };
      const context: ResolverContext = {
        template,
        resources: {
          R: {
            physicalId,
            resourceType,
            properties: {},
            attributes: {},
            dependencies: [],
          },
        },
      };

      const result = await resolver.resolve({ 'Fn::GetAtt': [ 'R', 'Arn' ] }, context);
      expect(result).toBe(physicalId);
    }
  );

  it('Ref falls back to the raw physical id when there is no pipe separator', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        PetModel: { Type: 'AWS::ApiGateway::Model', Properties: { Name: 'Pet' } },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        PetModel: {
          physicalId: 'Pet',
          resourceType: 'AWS::ApiGateway::Model',
          properties: { Name: 'Pet' },
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'PetModel' }, context);
    expect(result).toBe('Pet');
  });

  it('Ref to a non-Model resource still returns the full physical id', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        Q: { Type: 'AWS::SQS::Queue', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        Q: {
          physicalId: 'https://sqs.us-east-1.amazonaws.com/123456789012/my-queue',
          resourceType: 'AWS::SQS::Queue',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'Q' }, context);
    expect(result).toBe('https://sqs.us-east-1.amazonaws.com/123456789012/my-queue');
  });

  // Same bug class for AppConfig compound-id children. CFn `Ref` returns the
  // child's own id, but the Cloud Control physical id is the compound
  // `<appId>|<...>`. A HostedConfigurationVersion wiring
  // `ConfigurationProfileId: { Ref: <Profile> }` would otherwise receive the
  // compound and AppConfig rejects it ("Configuration Profile ... could not be
  // found").
  it('Ref to AWS::AppConfig::ConfigurationProfile returns the profile id (2-segment compound)', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        Profile: { Type: 'AWS::AppConfig::ConfigurationProfile', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        Profile: {
          physicalId: 'p15d7pf|93dtcij',
          resourceType: 'AWS::AppConfig::ConfigurationProfile',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'Profile' }, context);
    expect(result).toBe('93dtcij');
  });

  it('Ref to AWS::AppConfig::Environment returns the environment id (2-segment compound)', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        Env: { Type: 'AWS::AppConfig::Environment', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        Env: {
          physicalId: 'p15d7pf|envabc',
          resourceType: 'AWS::AppConfig::Environment',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'Env' }, context);
    expect(result).toBe('envabc');
  });

  // 3-segment compound: the extraction MUST take the segment after the LAST
  // pipe (`indexOf` would wrongly return `93dtcij|1`).
  it('Ref to AWS::AppConfig::HostedConfigurationVersion returns the version number (3-segment compound, last-pipe)', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        Version: { Type: 'AWS::AppConfig::HostedConfigurationVersion', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        Version: {
          physicalId: 'p15d7pf|93dtcij|1',
          resourceType: 'AWS::AppConfig::HostedConfigurationVersion',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'Version' }, context);
    expect(result).toBe('1');
  });

  it('Ref to AWS::AppConfig::Deployment returns the deployment number (3-segment compound, last-pipe)', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        Deployment: { Type: 'AWS::AppConfig::Deployment', Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        Deployment: {
          physicalId: 'p15d7pf|envabc|3',
          resourceType: 'AWS::AppConfig::Deployment',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    };

    const result = await resolver.resolve({ Ref: 'Deployment' }, context);
    expect(result).toBe('3');
  });
});
