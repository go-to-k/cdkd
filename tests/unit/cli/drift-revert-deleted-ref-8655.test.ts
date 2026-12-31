import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource/read-state.js';
import { renderLikeLogger } from '../../render-like-logger.js';
import {
  deletedReferenceRefusals,
  deletedResourceIds,
  revertTemplatePaths,
  valuesAtPath,
} from '../../../src/cli/commands/drift/revert-deleted-refs.js';
import type { DriftedOutcome, StackDriftReport } from '../../../src/cli/commands/drift/outcome.js';

/**
 * go-to-k/cdkd#8655: `cdkd drift --revert` reported a response headers policy
 * DELETED outside cdkd, then still sent the distribution's revert naming that
 * policy's id; AWS refused it (`NoSuchResponseHeadersPolicy`) and the summary
 * advised a retry that can never succeed. The revert naming a deleted
 * resource is refused in the plan and before any update, and the other
 * drifted resources still revert.
 */
const errorSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: vi.fn(),
    info: infoSpy,
    warn: warnSpy,
    error: errorSpy,
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: vi.fn() };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({}),
}));

const mockGetState =
  vi.fn<(stackName: string, region: string) => Promise<{ state: StackState; etag: string } | null>>();
const mockListStacks = vi.fn<() => Promise<Array<{ stackName: string; region?: string }>>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: mockListStacks,
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: vi.fn(async () => '"etag-2"'),
  })),
}));

vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const mockRegistryGetProvider = vi.fn<(resourceType: string) => unknown>();
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: mockRegistryGetProvider,
    getProviderFor: (input: { resourceType: string; provisionedBy?: string }) => ({
      provider: mockRegistryGetProvider(input.resourceType),
      provisionedBy: input.provisionedBy ?? 'sdk',
    }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({
    readCurrentState: vi.fn(async () => undefined),
  })),
}));

// The Cloud Control route reads schema lookups; none goes to AWS here.
vi.mock('../../../src/provisioning/read-only-properties.js', () => ({
  getReadOnlyPropertyPaths: vi.fn(async () => []),
}));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  cachedCreateOnlyPropertyPaths: vi.fn(() => Promise.resolve([])),
  getCreateOnlyPropertyPaths: vi.fn(async () => []),
}));
// A Cloud Control routed type's write-only names, without DescribeType.
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    tryGetLiveTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      type === 'AWS::Test::Writer' ? new Set(['Target']) : new Set<string>()
    ),
    // A nested write-only member the Cloud Control update grafts from the template.
    getSettledWriteOnlyPropertyPaths: vi.fn((type: string) =>
      type === 'AWS::Test::Grafted'
        ? [['Config', 'Secret']]
        : (actual['getSettledWriteOnlyPropertyPaths'] as (t: string) => unknown)(type)
    ),
  };
});

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { blockedOutcomes } from '../../../src/cli/commands/drift/revert-unapplied-mark.js';

const POLICY_TYPE = 'AWS::CloudFront::ResponseHeadersPolicy';
const DIST_TYPE = 'AWS::CloudFront::Distribution';
const SUB_TYPE = 'AWS::SNS::Subscription';
const POLICY_ID = '1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d';
const MANAGED_ID = '67f7725c-6f97-4210-82d7-5512b31e9d03';

const distConfig = (policyId: string, fns: unknown[]) => ({
  Enabled: true,
  DefaultCacheBehavior: {
    TargetOriginId: 'o1',
    ViewerProtocolPolicy: 'allow-all',
    ResponseHeadersPolicyId: policyId,
    FunctionAssociations: fns,
  },
});
const FN = [{ EventType: 'viewer-request', FunctionARN: 'arn:aws:cloudfront::123456789012:function/f' }];
const SUB = { TopicArn: 'arn:aws:sns:us-east-1:123456789012:t', Protocol: 'sqs', RawMessageDelivery: 'false' };

function record(type: string, physicalId: string, props: Record<string, unknown>): ResourceState {
  return { physicalId, resourceType: type, properties: { ...props }, observedProperties: { ...props } };
}

function state(
  distRecorded: Record<string, unknown>,
  extra: Record<string, ResourceState> = {}
): { state: StackState; etag: string } {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: {
        Policy: record(POLICY_TYPE, POLICY_ID, { ResponseHeadersPolicyConfig: { Name: 'p' } }),
        // `Fn::GetAtt Policy.Id` in the template records the edge.
        Dist: { ...record(DIST_TYPE, 'E123', distRecorded), dependencies: ['Policy'] },
        Sub: record(SUB_TYPE, 'sub-1', SUB),
        ...extra,
      },
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

const stdout: string[] = [];
async function runRevert(): Promise<void> {
  const original = process.stdout.write.bind(process.stdout);
  stdout.length = 0;
  process.stdout.write = ((chunk: unknown) => {
    stdout.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    const done = cmd.parseAsync(['TestStack', '--revert', '--yes'], { from: 'user' }).catch(() => undefined);
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(5_000);
    await done;
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    process.stdout.write = original;
  }
}

const text = (spy: ReturnType<typeof vi.fn>): string =>
  spy.mock.calls.map((c) => renderLikeLogger(c)).join('\n');

describe('cdkd drift --revert refuses a revert naming a resource deleted in the same run (go-to-k/cdkd#8655)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let distUpdate: ReturnType<typeof vi.fn>;
  let subUpdate: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockRegistryGetProvider.mockReset();
    errorSpy.mockReset();
    warnSpy.mockReset();
    infoSpy.mockReset();
    mockListStacks.mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
    distUpdate = vi.fn(async () => ({ physicalId: 'E123', wasReplaced: false }));
    subUpdate = vi.fn(async () => ({ physicalId: 'sub-1', wasReplaced: false }));
    let subReads = 0;
    mockRegistryGetProvider.mockImplementation((type: string) => {
      if (type === POLICY_TYPE) return { readCurrentState: vi.fn(async () => RESOURCE_NOT_FOUND) };
      if (type === DIST_TYPE) {
        return {
          readCurrentState: vi.fn(async () => ({ DistributionConfig: distConfig(MANAGED_ID, []) })),
          update: distUpdate,
        };
      }
      return {
        // Drifted at detection, reverted on the re-read.
        readCurrentState: vi.fn(async () =>
          subReads++ === 0 ? { ...SUB, RawMessageDelivery: 'true' } : { ...SUB }
        ),
        update: subUpdate,
      };
    });
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.useRealTimers();
  });

  it('refuses the distribution before any update, reverts the other resource, and offers no retry', async () => {
    mockGetState.mockImplementation(async () =>
      state({ DistributionConfig: distConfig(POLICY_ID, FN) })
    );

    await runRevert();

    expect(distUpdate).not.toHaveBeenCalled();
    expect(subUpdate).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(2);
    const errors = text(errorSpy);
    expect(errors).toContain(
      `✗ TestStack/Dist (${DIST_TYPE}): refused to revert — its revert would send the id of ` +
        `Policy (${POLICY_TYPE}) in TestStack (us-east-1), which this run found deleted outside cdkd`
    );
    expect(text(infoSpy)).toContain('Revert summary: 1 reverted, 1 naming a resource deleted outside cdkd.');
    expect(errors).toContain('re-running --revert refuses them again until that resource is recovered');
    expect(errors).not.toContain('to retry');
    expect(errors).not.toContain('secretsmanager:GetSecretValue');
    expect(errors).not.toContain('NoSuchResponseHeadersPolicy');
    // The plan, printed before the confirmation, says the same.
    expect(stdout.join('')).toContain(
      `⊘ Dist (${DIST_TYPE}): NOT reverted — its revert would send the id of Policy (${POLICY_TYPE})`
    );
  });

  it('a Cloud Control write-only key resent from the template counts: refused before any update', async () => {
    const writerUpdate = vi.fn(async () => ({ physicalId: 'w', wasReplaced: false }));
    const base = mockRegistryGetProvider.getMockImplementation()!;
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === 'AWS::Test::Writer'
        ? { readCurrentState: vi.fn(async () => ({ Description: 'live' })), update: writerUpdate }
        : base(type)
    );
    mockGetState.mockImplementation(async () =>
      state(
        { DistributionConfig: distConfig(MANAGED_ID, FN) },
        {
          Writer: {
            physicalId: 'w',
            resourceType: 'AWS::Test::Writer',
            provisionedBy: 'cc-api',
            dependencies: ['Policy'],
            properties: { Description: 'd', Target: POLICY_ID },
            observedProperties: { Description: 'd' },
          },
        }
      )
    );

    await runRevert();

    expect(writerUpdate).not.toHaveBeenCalled();
    expect(text(errorSpy)).toContain(
      '✗ TestStack/Writer (AWS::Test::Writer): refused to revert — its revert would send the id of ' +
        `Policy (${POLICY_TYPE})`
    );
  });

  it.each([
    ['cc-api', true],
    ['sdk', false],
  ] as const)(
    'a nested write-only path grafted from the template counts on the Cloud Control route only (%s)',
    async (route, refused) => {
      const graftedUpdate = vi.fn(async () => ({ physicalId: 'g', wasReplaced: false }));
      const base = mockRegistryGetProvider.getMockImplementation()!;
      mockRegistryGetProvider.mockImplementation((type: string) =>
        type === 'AWS::Test::Grafted'
          ? {
              readCurrentState: vi.fn(async () => ({ Description: 'live', Config: {} })),
              update: graftedUpdate,
            }
          : base(type)
      );
      mockGetState.mockImplementation(async () =>
        state(
          { DistributionConfig: distConfig(MANAGED_ID, FN) },
          {
            Grafted: {
              physicalId: 'g',
              resourceType: 'AWS::Test::Grafted',
              provisionedBy: route,
              dependencies: ['Policy'],
              properties: { Description: 'd', Config: { Secret: POLICY_ID } },
              observedProperties: { Description: 'd', Config: {} },
            },
          }
        )
      );

      await runRevert();

      const line =
        '✗ TestStack/Grafted (AWS::Test::Grafted): refused to revert — its revert would send the id of ' +
        `Policy (${POLICY_TYPE})`;
      if (refused) {
        expect(graftedUpdate).not.toHaveBeenCalled();
        expect(text(errorSpy)).toContain(line);
      } else {
        expect(graftedUpdate).toHaveBeenCalledTimes(1);
        expect(text(errorSpy)).not.toContain(line);
      }
    }
  );

  it('beside another error, the retry stays for that one and says the refused ones refuse again', async () => {
    subUpdate.mockRejectedValue(new Error('Throttled'));
    mockGetState.mockImplementation(async () =>
      state({ DistributionConfig: distConfig(POLICY_ID, FN) })
    );

    await runRevert();

    const errors = text(errorSpy);
    expect(errors).toContain('to retry');
    expect(errors).toContain('re-running --revert refuses them again until that resource is recovered');
  });

  it('a revert whose target does not name the deleted resource still goes through', async () => {
    // The recorded distribution already used the managed policy: only its
    // function association drifted, and nothing it sends names the policy.
    mockGetState.mockImplementation(async () =>
      state({ DistributionConfig: distConfig(MANAGED_ID, FN) })
    );

    await runRevert();

    expect(distUpdate).toHaveBeenCalledTimes(1);
    expect(text(errorSpy)).not.toContain('refused to revert');
  });
});

// The same record, seen by the selection `runRevert` calls (route-agnostic).
const report = (
  stackName: string,
  resources: Record<string, ResourceState>,
  outcomes: unknown[],
  region = 'us-east-1'
): StackDriftReport =>
  ({
    stackName,
    region,
    state: { version: 3, stackName, region, resources, outputs: {}, lastModified: 0 },
    outcomes,
  }) as unknown as StackDriftReport;

const drifted = (logicalId: string, resourceType: string, paths: string[], aws: Record<string, unknown>) =>
  ({
    kind: 'drifted',
    logicalId,
    resourceType,
    changes: paths.map((path) => ({ path, stateValue: 'x', awsValue: 'y' })),
    awsProperties: aws,
  }) as unknown as DriftedOutcome;

describe('deletedReferenceRefusals (go-to-k/cdkd#8655)', () => {
  const queueArn = 'arn:aws:sqs:us-east-1:123456789012:q';
  const deletedQueue = { kind: 'deleted', logicalId: 'Queue', resourceType: 'AWS::SQS::Queue' };
  const queueRecord: ResourceState = {
    physicalId: 'https://sqs.us-east-1.amazonaws.com/123456789012/q',
    resourceType: 'AWS::SQS::Queue',
    properties: {},
    attributes: { Arn: queueArn, QueueName: 'q' },
  };

  it('refuses a parameter that copied a deleted log group ARN into its Value attribute', () => {
    const arn = 'arn:aws:logs:us-east-1:example:log-group:/apps/orders:*';
    const reader = drifted('Reader', 'AWS::SSM::Parameter', ['Value'], { Value: 'manual' });
    const stack = report('S', {
      Group: {
        resourceType: 'AWS::Logs::LogGroup',
        physicalId: '/apps/orders',
        properties: { LogGroupName: '/apps/orders' },
        attributes: { Arn: arn },
      },
      Reader: {
        physicalId: '/service/logs',
        resourceType: reader.resourceType,
        properties: { Value: arn },
        attributes: { Value: arn },
        dependencies: ['Group'],
      },
    }, [{ kind: 'deleted', logicalId: 'Group', resourceType: 'AWS::Logs::LogGroup' }, reader]);
    expect(deletedReferenceRefusals([stack], () => [], () => false).get(reader)).toContain('Group (AWS::Logs::LogGroup)');
  });

  it('a nested stack row deleted in the same run refuses the parent revert naming its ARN', () => {
    const child = report('Parent~Child', { Queue: queueRecord }, [deletedQueue]);
    const o = drifted('Fn', 'AWS::Lambda::Function', ['DeadLetterConfig.TargetArn'], {
      DeadLetterConfig: { TargetArn: 'arn:aws:sqs:us-east-1:123456789012:other' },
    });
    const parent = report(
      'Parent',
      {
        Fn: {
          physicalId: 'fn',
          resourceType: 'AWS::Lambda::Function',
          properties: { DeadLetterConfig: { TargetArn: queueArn } },
        },
      },
      [o]
    );
    const refusals = deletedReferenceRefusals([parent, child], () => [], () => false);
    expect(refusals.get(o)).toContain('Queue (AWS::SQS::Queue) in Parent~Child (us-east-1)');
  });

  it('an ARN embedded in a longer value counts; one followed by an identifier character does not', () => {
    const del = report('S', { Queue: queueRecord }, [deletedQueue]);
    const [d] = deletedResourceIds([del]);
    expect(d!.arns).toEqual([queueArn]);
    const sends = (value: unknown) => {
      const o = drifted('P', 'AWS::IAM::Policy', ['PolicyDocument'], { PolicyDocument: {} });
      const r = report('S2', { P: { physicalId: 'p', resourceType: 'AWS::IAM::Policy', properties: { PolicyDocument: value } } }, [o]);
      return deletedReferenceRefusals([del, r], () => [], () => false).has(o);
    };
    expect(sends({ Statement: [{ Resource: `${queueArn}/*` }] })).toBe(true);
    expect(sends(JSON.stringify({ Resource: queueArn }))).toBe(true);
    expect(sends({ Resource: `${queueArn}2` })).toBe(false);
    expect(sends({ Resource: `${queueArn}-dlq` })).toBe(false);
    // A `.` after the ARN continues the name: a FIFO queue `q.fifo` is not `q`.
    expect(sends({ Resource: `${queueArn}.fifo` })).toBe(false);
  });

  it('a recorded edge makes every identity value count (a bare word or number only whole); no edge, ARNs only', () => {
    const endpoint = 'db-1.abc123.us-east-1.rds.amazonaws.com';
    const gone = {
      physicalId: '42',
      resourceType: 'AWS::X::Y',
      properties: {},
      // A bare word or number (a state, a port, a plain name) counts only as a whole leaf.
      attributes: { Endpoint: endpoint, Port: '8080', State: 'Off', QueueName: 'myqueue' },
    };
    const row = { kind: 'deleted', logicalId: 'Rule', resourceType: 'AWS::X::Y' };
    const sends = (value: unknown, deps?: string[]) => {
      const o = drifted('R', 'AWS::X::Z', ['Ref'], { Ref: 'other' });
      const r = report(
        'S',
        { Rule: gone, R: { physicalId: 'r', resourceType: 'AWS::X::Z', properties: { Ref: value }, ...(deps ? { dependencies: deps } : {}) } },
        [row, o]
      );
      return deletedReferenceRefusals([r], () => [], () => false).has(o);
    };
    expect(sends('42', ['Rule'])).toBe(true);
    expect(sends(endpoint, ['Rule'])).toBe(true);
    expect(sends(`jdbc:mysql://${endpoint}:8080/app`, ['Rule'])).toBe(true);
    expect(sends('420', ['Rule'])).toBe(false);
    expect(sends('id-42', ['Rule'])).toBe(false);
    expect(sends('Turns Off nightly', ['Rule'])).toBe(false);
    expect(sends('db:8080', ['Rule'])).toBe(false);
    expect(sends('my myqueue', ['Rule'])).toBe(false);
    expect(sends('myqueue', ['Rule'])).toBe(true);
    expect(sends('8080', ['Rule'])).toBe(true);
    expect(sends({ Names: ['a', 'Off'] }, ['Rule'])).toBe(true);
    expect(sends('myqueue')).toBe(false);
    // AWS holding `Off` only inside prose does not hold the whole `Off` the revert sends.
    const held = drifted('R', 'AWS::X::Z', ['Ref'], { Ref: 'Turns Off nightly' });
    const heldReport = report('S', { Rule: gone, R: { physicalId: 'r', resourceType: 'AWS::X::Z', properties: { Ref: 'Off' }, dependencies: ['Rule'] } }, [row, held]);
    expect(deletedReferenceRefusals([heldReport], () => [], () => false).has(held)).toBe(true);
    // No edge: a non-ARN value never refuses, however it matches.
    expect(sends('42')).toBe(false);
    expect(sends(endpoint, ['Other'])).toBe(false);
    // The same stack name in another region is another record: its logical ids are no edge here.
    const o = drifted('R', 'AWS::X::Z', ['Ref'], { Ref: 'other' });
    const reader = report('S', { R: { physicalId: 'r', resourceType: 'AWS::X::Z', properties: { Ref: '42' }, dependencies: ['Rule'] } }, [o]);
    expect(deletedReferenceRefusals([reader, report('S', { Rule: gone }, [row], 'eu-west-1')], () => [], () => false).has(o)).toBe(false);
    // Another stack whose own record has the same logical id: its dependency is not on this one.
    const other = drifted('R', 'AWS::X::Z', ['Ref'], { Ref: 'other' });
    const t = report('T', { Rule: { physicalId: 'mine', resourceType: 'AWS::X::Y', properties: {} }, R: { physicalId: 'r', resourceType: 'AWS::X::Z', properties: { Ref: endpoint }, dependencies: ['Rule'] } }, [other]);
    expect(deletedReferenceRefusals([t, report('S', { Rule: gone }, [row])], () => [], () => false).has(other)).toBe(false);
  });

  it('a Route 53 alias to a deleted load balancer names it by DNSName over its recorded edge', () => {
    const dns = 'my-alb-1234567890.us-east-1.elb.amazonaws.com';
    const alb = {
      physicalId: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/my-alb/0123456789abcdef',
      resourceType: 'AWS::ElasticLoadBalancingV2::LoadBalancer',
      properties: { Type: 'application' },
      attributes: { DNSName: dns, CanonicalHostedZoneID: 'Z35SXDOTRQ7X7K' },
    };
    const o = drifted('Alias', 'AWS::Route53::RecordSet', ['AliasTarget'], {
      AliasTarget: { DNSName: 'other.example.com', HostedZoneId: 'Z2FDTNDATAQYW2' },
    });
    const alias = (deps?: string[]) => ({
      physicalId: 'app.example.com',
      resourceType: 'AWS::Route53::RecordSet',
      properties: { AliasTarget: { DNSName: `dualstack.${dns}`, HostedZoneId: 'Z35SXDOTRQ7X7K' } },
      ...(deps ? { dependencies: deps } : {}),
    });
    const run = (deps?: string[]) =>
      deletedReferenceRefusals(
        [report('S', { Alb: alb, Alias: alias(deps) }, [{ kind: 'deleted', logicalId: 'Alb', resourceType: alb.resourceType }, o])],
        () => [],
        () => false
      ).get(o);
    expect(run(['Alb'])).toContain('Alb (AWS::ElasticLoadBalancingV2::LoadBalancer)');
    expect(run()).toBeUndefined();
    // AWS holds the same zone: the `dualstack.` DNS name alone decides.
    o.awsProperties = { AliasTarget: { DNSName: 'x.example.com', HostedZoneId: 'Z35SXDOTRQ7X7K' } };
    expect(run(['Alb'])).toContain('Alb (AWS::ElasticLoadBalancingV2::LoadBalancer)');
    // Moved out of band to another load balancer of the region: AWS holds the
    // shared zone id, which excuses nothing about the deleted one's DNS name.
    o.awsProperties = { AliasTarget: { DNSName: 'other-alb.us-east-1.elb.amazonaws.com', HostedZoneId: 'Z35SXDOTRQ7X7K' } };
    expect(run(['Alb'])).toContain('Alb (AWS::ElasticLoadBalancingV2::LoadBalancer)');
  });

  it('nested and cross-stack edges carry only the values their outputs or parameters bring', () => {
    const url = 'https://sqs.us-east-1.amazonaws.com/123456789012/q';
    const queue = { physicalId: url, resourceType: 'AWS::SQS::Queue', properties: {}, attributes: { QueueName: 'q' } };
    const row = { kind: 'deleted', logicalId: 'Queue', resourceType: 'AWS::SQS::Queue' };
    const readerOutcome = () => drifted('Fn', 'AWS::Lambda::Function', ['Environment'], { Environment: {} });
    const fn = (deps: string[] = []) => ({
      physicalId: 'fn',
      resourceType: 'AWS::Lambda::Function',
      properties: { Environment: { Variables: { URL: url } } },
      dependencies: deps,
    });
    const refused = (reports: StackDriftReport[], o: DriftedOutcome) =>
      deletedReferenceRefusals(reports, () => [], () => false).has(o);
    const withState = (r: StackDriftReport, extra: Record<string, unknown>) =>
      ({ ...r, state: { ...r.state, ...extra } }) as unknown as StackDriftReport;

    // Down: the parent reader depends on the nested row whose child outputs the URL.
    let o = readerOutcome();
    const childOut = (outputs: Record<string, unknown>) =>
      withState(report('P~Child', { Queue: queue }, [row]), { outputs });
    expect(refused([report('P', { Fn: fn(['Child']) }, [o]), childOut({ QueueUrl: url })], o)).toBe(true);
    o = readerOutcome();
    expect(refused([report('P', { Fn: fn(['Child']) }, [o]), childOut({ Other: 'x' })], o)).toBe(false);
    o = readerOutcome();
    expect(refused([report('P', { Fn: fn([]) }, [o]), childOut({ QueueUrl: url })], o)).toBe(false);

    // Up: the child's row in the parent depends on the deleted resource (a parameter).
    const parent = (deps: string[]) =>
      report('P', { Queue: queue, Child: { physicalId: 'c', resourceType: 'AWS::CloudFormation::Stack', properties: {}, dependencies: deps } }, [row]);
    o = readerOutcome();
    expect(refused([parent(['Queue']), report('P~Child', { Fn: fn() }, [o])], o)).toBe(true);
    o = readerOutcome();
    expect(refused([parent([]), report('P~Child', { Fn: fn() }, [o])], o)).toBe(false);

    // Deeper: the parent depends on row A, whose child P~A re-exports P~A~B's URL.
    o = readerOutcome();
    expect(
      refused(
        [
          report('P', { Fn: fn(['A']) }, [o]),
          withState(report('P~A', {}, []), { outputs: { Url: url } }),
          withState(report('P~A~B', { Queue: queue }, [row]), { outputs: { Url: url } }),
        ],
        o
      )
    ).toBe(true);
    o = readerOutcome();
    expect(
      refused(
        [
          report('P', { Fn: fn(['A']) }, [o]),
          withState(report('P~A', {}, []), { outputs: { Other: 'x' } }),
          withState(report('P~A~B', { Queue: queue }, [row]), { outputs: { Url: url } }),
        ],
        o
      )
    ).toBe(false);
    // Sibling: the reader's row K in P depends on row L, whose child P~L outputs the URL.
    const siblings = (deps: string[], outputs: Record<string, unknown>) => {
      const reader = readerOutcome();
      return refused(
        [
          report('P', { K: { physicalId: 'k', resourceType: 'AWS::CloudFormation::Stack', properties: {}, dependencies: deps } }, []),
          report('P~K', { Fn: fn() }, [reader]),
          withState(report('P~L', { Queue: queue }, [row]), { outputs }),
        ],
        reader
      );
    };
    expect(siblings(['L'], { Url: url })).toBe(true);
    expect(siblings([], { Url: url })).toBe(false);
    expect(siblings(['L'], { Other: 'x' })).toBe(false);
    // Two levels below the row that carries the edge: P has row A depending on the queue.
    const deepReader = (deps: string[]) => {
      const reader = readerOutcome();
      return refused(
        [
          report('P', { Queue: queue, A: { physicalId: 'a', resourceType: 'AWS::CloudFormation::Stack', properties: {}, dependencies: deps } }, [row]),
          report('P~A', { B: { physicalId: 'b', resourceType: 'AWS::CloudFormation::Stack', properties: {} } }, []),
          report('P~A~B', { Fn: fn() }, [reader]),
        ],
        reader
      );
    };
    expect(deepReader(['Queue'])).toBe(true);
    expect(deepReader([])).toBe(false);

    // Cross-stack: an import or an output read of an output carrying the URL.
    const producer = (outputs: Record<string, unknown>) =>
      withState(report('Prod', { Queue: queue }, [row]), { outputs });
    for (const field of [
      { imports: [{ sourceStack: 'Prod', sourceRegion: 'us-east-1', exportName: 'Exp' }] },
      { outputReads: [{ sourceStack: 'Prod', sourceRegion: 'us-east-1', outputName: 'Exp' }] },
    ]) {
      o = readerOutcome();
      expect(refused([withState(report('Cons', { Fn: fn() }, [o]), field), producer({ Exp: url })], o)).toBe(true);
      o = readerOutcome();
      expect(refused([withState(report('Cons', { Fn: fn() }, [o]), field), producer({ Exp: 'q2' })], o)).toBe(false);
      // A same-named producer in another region is not the one imported.
      o = readerOutcome();
      const elsewhere = withState(report('Prod', { Queue: queue }, [row], 'eu-west-1'), { outputs: { Exp: url } });
      expect(refused([withState(report('Cons', { Fn: fn() }, [o]), field), elsewhere], o)).toBe(false);
    }
  });

  it('a key AWS already holds the reference under is no new reference', () => {
    const del = report('S', { Queue: queueRecord }, [deletedQueue]);
    const o = drifted('Fn', 'AWS::Lambda::Function', ['DeadLetterConfig'], {
      DeadLetterConfig: { TargetArn: queueArn, Extra: 1 },
    });
    const r = report('S2', { Fn: { physicalId: 'fn', resourceType: 'AWS::Lambda::Function', properties: { DeadLetterConfig: { TargetArn: queueArn } } } }, [o]);
    expect(deletedReferenceRefusals([del, r], () => [], () => false).has(o)).toBe(false);
  });

  it("a Cloud Control write-only resend key sends the template's value, which counts", () => {
    const del = report('S', { Queue: queueRecord }, [deletedQueue]);
    const o = drifted('C', 'AWS::Pipes::Pipe', ['Description'], { Description: 'live' });
    const r = report(
      'S2',
      { C: { physicalId: 'c', resourceType: 'AWS::Pipes::Pipe', properties: { Description: 'd', Target: queueArn }, observedProperties: { Description: 'd' } } },
      [o]
    );
    expect(deletedReferenceRefusals([del, r], () => [], () => false).has(o)).toBe(false);
    expect(deletedReferenceRefusals([del, r], () => [['Target']], () => false).has(o)).toBe(true);
  });

  it("an id a live record also holds is the parent's, not the deleted resource's (bucket policy, Lambda URL)", () => {
    const fnArn = 'arn:aws:lambda:us-east-1:123456789012:function:f';
    const stack = report(
      'S',
      {
        Bucket: { physicalId: 'my-bucket', resourceType: 'AWS::S3::Bucket', properties: {}, attributes: { Arn: 'arn:aws:s3:::my-bucket' } },
        BucketPolicy: { physicalId: 'my-bucket', resourceType: 'AWS::S3::BucketPolicy', properties: { Bucket: 'my-bucket' } },
        Fn: { physicalId: 'f', resourceType: 'AWS::Lambda::Function', properties: { Environment: { BUCKET: 'my-bucket' } }, attributes: { Arn: fnArn } },
        Url: { physicalId: fnArn, resourceType: 'AWS::Lambda::Url', properties: { TargetFunctionArn: fnArn }, attributes: { FunctionArn: fnArn } },
      },
      [
        { kind: 'deleted', logicalId: 'BucketPolicy', resourceType: 'AWS::S3::BucketPolicy' },
        { kind: 'deleted', logicalId: 'Url', resourceType: 'AWS::Lambda::Url' },
      ]
    );
    expect(deletedResourceIds([stack])).toEqual([]);
    // A parent outside cdkd state: the id the deleted record was given is not its own.
    const external = report(
      'S',
      { BucketPolicy: { physicalId: 'ext-bucket', resourceType: 'AWS::S3::BucketPolicy', properties: { Bucket: 'ext-bucket' } } },
      [{ kind: 'deleted', logicalId: 'BucketPolicy', resourceType: 'AWS::S3::BucketPolicy' }]
    );
    expect(deletedResourceIds([external])).toEqual([]);
  });

  it("an ARN another stack's loaded writer or a live record's attribute holds is not the deleted one's", () => {
    const fnArn = 'arn:aws:lambda:us-east-1:123456789012:function:f';
    const gone = { physicalId: 'u-1', resourceType: 'AWS::Lambda::Url', properties: {}, attributes: { FunctionArn: fnArn } };
    const row = [{ kind: 'deleted', logicalId: 'Url', resourceType: 'AWS::Lambda::Url' }];
    // Held by a live record's ARN attribute only, never its physical id or the deleted record's properties.
    const live = report('S', { Url: gone, Fn: { physicalId: 'f', resourceType: 'AWS::Lambda::Function', properties: {}, attributes: { Arn: fnArn } } }, row);
    expect(deletedResourceIds([live]).map((d) => [d.ids, d.arns])).toEqual([[['u-1'], []]]);
    // Held by another stack's writer that detection loaded.
    const cross = {
      ...report('S', { Url: gone }, row),
      crossStackWriters: { siblings: { 'T/Fn': { resourceType: 'AWS::Lambda::Function', physicalId: fnArn } } },
    } as unknown as StackDriftReport;
    expect(deletedResourceIds([cross]).map((d) => [d.ids, d.arns])).toEqual([[['u-1'], []]]);
    expect(deletedResourceIds([report('S', { Url: gone }, row)]).map((d) => d.arns)).toEqual([[fnArn]]);
  });

  it('valuesAtPath walks `*` into lists only', () => {
    expect(valuesAtPath({ A: [{ x: 1 }, { x: 2 }] }, ['A', '*', 'x'])).toEqual([1, 2]);
    expect(valuesAtPath({ A: { x: 1 } }, ['A', '*', 'x'])).toEqual([]);
    expect(valuesAtPath({ A: { x: 1 } }, ['A', 'x'])).toEqual([1]);
  });

  it('the baseline decides a drifted key: observedProperties over properties', () => {
    const del = report('S', { Queue: queueRecord }, [deletedQueue]);
    const sends = (observed: unknown, declared: unknown) => {
      const o = drifted('Fn', 'AWS::Lambda::Function', ['DeadLetterConfig'], { DeadLetterConfig: {} });
      const r = report('S2', { Fn: { physicalId: 'fn', resourceType: 'AWS::Lambda::Function', properties: { DeadLetterConfig: declared }, observedProperties: { DeadLetterConfig: observed } } }, [o]);
      return deletedReferenceRefusals([del, r], () => [], () => false).has(o);
    };
    expect(sends({ TargetArn: queueArn }, { TargetArn: 'x' })).toBe(true);
    expect(sends({ TargetArn: 'x' }, { TargetArn: queueArn })).toBe(false);
  });

  it('a grafted template path counts at its own position only, list items included', () => {
    const del = report('S', { Queue: queueRecord }, [deletedQueue]);
    const o = drifted('C', 'AWS::Pipes::Pipe', ['Description'], { Description: 'live', Targets: [{ Arn: 'other', Key: queueArn }] });
    const r = report(
      'S2',
      { C: { physicalId: 'c', resourceType: 'AWS::Pipes::Pipe', properties: { Description: 'd', Targets: [{ Arn: queueArn, Key: 'k' }] }, observedProperties: { Description: 'd' } } },
      [o]
    );
    const refuses = (paths: string[][]) => deletedReferenceRefusals([del, r], () => paths, () => false).has(o);
    expect(refuses([['Targets', '*', 'Arn']])).toBe(true);
    // AWS holds the reference at `Key`, not at `Arn`: only the same position exempts.
    expect(refuses([['Targets', '*', 'Key']])).toBe(false);
    expect(refuses([])).toBe(false);
    expect(revertTemplatePaths(['W'], false, [['X', 'Y']])).toEqual([['W']]);
    expect(revertTemplatePaths(['W'], true, [['X', 'Y']])).toEqual([['W'], ['X', 'Y']]);
  });

  it('blockedOutcomes counts a deleted-reference refusal as a whole-resource block', () => {
    const o = drifted('Fn', 'AWS::Lambda::Function', ['X'], {});
    const blocked = blockedOutcomes({
      masked: new Map(),
      deletedRef: new Map([[o, 'r']]),
      sibling: new Map(),
      writeOnlyUnknown: new Set(),
      createOnly: new Map(),
      unsetRefused: new Set(),
    });
    expect(blocked.has(o)).toBe(true);
  });

  it('an outcome another arm already refused is skipped', () => {
    const del = report('S', { Queue: queueRecord }, [deletedQueue]);
    const o = drifted('Fn', 'AWS::Lambda::Function', ['DeadLetterConfig'], { DeadLetterConfig: {} });
    const r = report('S2', { Fn: { physicalId: 'fn', resourceType: 'AWS::Lambda::Function', properties: { DeadLetterConfig: { TargetArn: queueArn } } } }, [o]);
    expect(deletedReferenceRefusals([del, r], () => [], () => true).size).toBe(0);
  });
});
