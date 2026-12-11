import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { isAlwaysLiveAttribute } from '../../../src/deployment/intrinsic-resolver/getatt.js';
import { IntrinsicResolutionRefusalError } from '../../../src/utils/error-handler.js';

// go-to-k/cdkd#8021: `Fn::GetAtt [TG, LoadBalancerArns]` was refused (no path
// recorded it, no arm built it). A Listener / ListenerRule attaches the load
// balancer AFTER the target group's create, so a recorded copy would be the
// create-time empty list. Measured on CloudFormation: a single reader created
// after the listener, a reader after a target-group update, and an Output all
// see the attached ALB. The attribute is now read live on every resolution.

const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => {
  const log = { debug: vi.fn(), info: vi.fn(), warn: warnSpy, error: vi.fn() };
  return { getLogger: () => ({ ...log, child: () => log }) };
});

const mockElbv2Send = vi.hoisted(() => vi.fn());
// The region each ELBv2 client was BUILT for, to pin the region decision.
const builtRegions = vi.hoisted(() => [] as Array<string | undefined>);
vi.mock('../../../src/utils/aws-clients.js', () => {
  // A CONFIGURED ambient in us-east-1 that can scope itself to another region,
  // so `clientsForRegion` takes its real region-scoped arm.
  const ambient = {
    // An implementation, not a setter: `mockReset` would wipe a module-scope default.
    sts: { send: vi.fn(() => Promise.resolve({ Account: '123456789012' })) },
    configuredRegion: 'us-east-1',
    credentialConfig: {},
    withRegion: (region: string) => ({ ...ambient, configuredRegion: region }),
  };
  return { getAwsClients: () => ambient };
});
vi.mock('@aws-sdk/client-elastic-load-balancing-v2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-elastic-load-balancing-v2')>();
  return {
    ...actual,
    ElasticLoadBalancingV2Client: class {
      send = mockElbv2Send;
      constructor(config: { region?: string }) {
        builtRegions.push(config.region);
      }
    },
  };
});

const TG_ARN = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/my-tg/0123456789abcdef';
const TG_ARN_EU =
  'arn:aws:elasticloadbalancing:eu-west-1:123456789012:targetgroup/my-tg/0123456789abcdef';
const ALB_ARN =
  'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/my-alb/fedcba9876543210';

function makeContext(
  attributes: Record<string, unknown> | undefined,
  physicalId: string = TG_ARN
): ResolverContext {
  return {
    template: {
      Resources: { TG: { Type: 'AWS::ElasticLoadBalancingV2::TargetGroup', Properties: {} } },
    },
    resources: {
      TG: {
        physicalId,
        resourceType: 'AWS::ElasticLoadBalancingV2::TargetGroup',
        properties: {},
        attributes,
        dependencies: [],
      },
    },
  };
}

type Cmd = { constructor: { name: string }; input: Record<string, unknown> };
const GETATT = { 'Fn::GetAtt': ['TG', 'LoadBalancerArns'] };

describe('Fn::GetAtt LoadBalancerArns on AWS::ElasticLoadBalancingV2::TargetGroup (go-to-k/cdkd#8021)', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
    mockElbv2Send.mockReset();
    warnSpy.mockReset();
    builtRegions.length = 0;
  });

  it("reads in the resolver's region, not the ambient one", async () => {
    mockElbv2Send.mockResolvedValue({
      TargetGroups: [{ TargetGroupArn: TG_ARN_EU, LoadBalancerArns: [] }],
    });
    const euResolver = new IntrinsicFunctionResolver('eu-west-1');
    expect(await euResolver.resolve(GETATT, makeContext({}, TG_ARN_EU))).toStrictEqual([]);
    expect(builtRegions).toEqual(['eu-west-1']);
  });

  it('is always live, and only for this one attribute', () => {
    expect(isAlwaysLiveAttribute('AWS::ElasticLoadBalancingV2::TargetGroup', 'LoadBalancerArns')).toBe(true);
    expect(isAlwaysLiveAttribute('AWS::ElasticLoadBalancingV2::TargetGroup', 'TargetGroupName')).toBe(false);
  });

  it('resolves the attached load balancers from DescribeTargetGroups', async () => {
    mockElbv2Send.mockResolvedValue({
      TargetGroups: [{ TargetGroupArn: TG_ARN, LoadBalancerArns: [ALB_ARN] }],
    });
    const value = await resolver.resolve(GETATT, makeContext({ TargetGroupArn: TG_ARN }));
    expect(value).toStrictEqual([ALB_ARN]);
    const cmd = mockElbv2Send.mock.calls[0]![0] as Cmd;
    expect(cmd.constructor.name).toBe('DescribeTargetGroupsCommand');
    expect(cmd.input).toEqual({ TargetGroupArns: [TG_ARN] });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('reads live over a recorded (create-time) copy, and answers [] when nothing is attached', async () => {
    mockElbv2Send.mockResolvedValueOnce({
      TargetGroups: [{ TargetGroupArn: TG_ARN, LoadBalancerArns: [ALB_ARN] }],
    });
    expect(await resolver.resolve(GETATT, makeContext({ LoadBalancerArns: [] }))).toStrictEqual([
      ALB_ARN,
    ]);
    mockElbv2Send.mockResolvedValueOnce({
      TargetGroups: [{ TargetGroupArn: TG_ARN, LoadBalancerArns: [] }],
    });
    expect(await resolver.resolve(GETATT, makeContext({}))).toStrictEqual([]);
    expect(mockElbv2Send).toHaveBeenCalledTimes(2);
  });

  it('refuses (never a stale or empty value) when the read fails or reports no member', async () => {
    mockElbv2Send.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
    await expect(resolver.resolve(GETATT, makeContext({}))).rejects.toBeInstanceOf(
      IntrinsicResolutionRefusalError
    );
    mockElbv2Send.mockResolvedValueOnce({ TargetGroups: [] });
    await expect(resolver.resolve(GETATT, makeContext({}))).rejects.toBeInstanceOf(
      IntrinsicResolutionRefusalError
    );
    mockElbv2Send.mockResolvedValueOnce({ TargetGroups: [{ TargetGroupArn: TG_ARN }] });
    await expect(resolver.resolve(GETATT, makeContext({}))).rejects.toBeInstanceOf(
      IntrinsicResolutionRefusalError
    );
  });

  it('refuses a record whose physical id is not a target group ARN, without a read', async () => {
    await expect(
      resolver.resolve(GETATT, makeContext({}, 'not-an-arn'))
    ).rejects.toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect(mockElbv2Send).not.toHaveBeenCalled();
  });
});
