import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { IntrinsicResolutionRefusalError } from '../../../src/utils/error-handler.js';

// go-to-k/cdkd#7822: deploy-time `Fn::GetAtt [Zone, HostedZoneFeatures.ChangeHistory]`
// served the hosted zone ID with an "Unknown attribute" warning (refused under
// --strict-getatt): the record holds only `Id` / `NameServers` and no
// `constructAttribute` arm answered it. It is now read live from GetHostedZone,
// even over a recorded value.

const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => {
  const log = { debug: vi.fn(), info: vi.fn(), warn: warnSpy, error: vi.fn() };
  return { getLogger: () => ({ ...log, child: () => log }) };
});

const mockRoute53Send = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    route53: { send: mockRoute53Send },
  }),
}));

const ZONE_ID = 'Z0123456789ABCDEFGHIJ';

function makeContext(attributes: Record<string, unknown> | undefined): ResolverContext {
  return {
    template: { Resources: { Zone: { Type: 'AWS::Route53::HostedZone', Properties: {} } } },
    resources: {
      Zone: {
        physicalId: ZONE_ID,
        resourceType: 'AWS::Route53::HostedZone',
        properties: {},
        attributes,
        dependencies: [],
      },
    },
  };
}

type Cmd = { constructor: { name: string }; input: Record<string, unknown> };

const GETATT = { 'Fn::GetAtt': ['Zone', 'HostedZoneFeatures.ChangeHistory'] };

describe('Fn::GetAtt HostedZoneFeatures.ChangeHistory on AWS::Route53::HostedZone (go-to-k/cdkd#7822)', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
    mockRoute53Send.mockReset();
    warnSpy.mockReset();
  });

  it('resolves the live struct from GetHostedZone, not the zone id', async () => {
    mockRoute53Send.mockResolvedValue({
      HostedZone: {
        Id: `/hostedzone/${ZONE_ID}`,
        Features: {
          ChangeHistory: {
            Status: 'ENABLED',
            RetentionStartsAt: new Date('2026-12-07T08:44:27.718Z'),
          },
        },
      },
    });
    const value = await resolver.resolve(
      GETATT,
      makeContext({ Id: ZONE_ID, NameServers: ['ns-1.awsdns-01.org'] })
    );
    expect(value).toStrictEqual({ Status: 'ENABLED', RetentionStartsAt: '2026-12-07T08:44:27.718Z' });
    const cmd = mockRoute53Send.mock.calls[0]![0] as Cmd;
    expect(cmd.constructor.name).toBe('GetHostedZoneCommand');
    expect(cmd.input).toEqual({ Id: ZONE_ID });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('reads live even when the record holds a stale copy (a tier change re-records nothing)', async () => {
    mockRoute53Send.mockResolvedValue({
      HostedZone: { Features: { ChangeHistory: { Status: 'DISABLED' } } },
    });
    const value = await resolver.resolve(
      GETATT,
      makeContext({
        Id: ZONE_ID,
        'HostedZoneFeatures.ChangeHistory': {
          Status: 'ENABLED',
          RetentionStartsAt: '2026-01-01T00:00:00Z',
        },
      })
    );
    expect(value).toStrictEqual({ Status: 'DISABLED' });
    expect(mockRoute53Send).toHaveBeenCalledTimes(1);
  });

  it('refuses (never the zone id) when GetHostedZone reports no ChangeHistory or the read fails', async () => {
    mockRoute53Send.mockResolvedValueOnce({ HostedZone: { Features: {} } });
    await expect(resolver.resolve(GETATT, makeContext({ Id: ZONE_ID }))).rejects.toBeInstanceOf(
      IntrinsicResolutionRefusalError
    );

    mockRoute53Send.mockRejectedValueOnce(
      Object.assign(new Error('denied'), { name: 'AccessDenied' })
    );
    await expect(resolver.resolve(GETATT, makeContext({ Id: ZONE_ID }))).rejects.toBeInstanceOf(
      IntrinsicResolutionRefusalError
    );
  });
});
