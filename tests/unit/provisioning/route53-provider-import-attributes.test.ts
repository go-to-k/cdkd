/**
 * Only the unit toEquals pin the list shape: the resolver turns comma strings into lists, hiding
 * it in e2e.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-route-53', async () => {
  const actual = await vi.importActual('@aws-sdk/client-route-53');
  return {
    ...actual,
    Route53Client: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

// Without this mock the physical-id fallback calls real sts:GetCallerIdentity.
const stsMockSend = vi.fn(async () => ({
  Account: '123456789012',
  Arn: 'arn:aws:iam::123456789012:user/test',
  UserId: 'AIDATESTUSERID',
}));

vi.mock('@aws-sdk/client-sts', async () => {
  const actual = await vi.importActual('@aws-sdk/client-sts');
  return {
    ...actual,
    STSClient: vi.fn(() => ({ send: stsMockSend, destroy: vi.fn() })),
  };
});

const childLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(function (this: unknown) { return this; }),
};

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    child: () => childLogger,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import { Route53Provider } from '../../../src/provisioning/providers/route53-provider.js';
import {
  PASTE_PAYLOADS,
  expectNoCommandBesideDisplay,
  spansThatRun,
  withPasteDir,
} from '../utils/paste-harness.js';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const NS = ['ns-1.awsdns-01.com', 'ns-2.awsdns-02.net'];

function makeInput(overrides: Record<string, unknown> = {}) {
  return {
    logicalId: 'Zone',
    resourceType: 'AWS::Route53::HostedZone',
    stackName: 'MyStack',
    region: 'us-east-1',
    properties: {},
    ...overrides,
  };
}

function listPage(id: string, name = 'example.com.') {
  return {
    HostedZones: [{ Id: `/hostedzone/${id}`, Name: name, Config: { PrivateZone: false } }],
    IsTruncated: false,
  };
}

describe('Route53Provider hosted-zone import attributes (issue #1875)', () => {
  let provider: Route53Provider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new Route53Provider();
  });

  describe('--resource override branch', () => {
    it('records NameServers off the verification response, adding no AWS call', async () => {
      mockSend.mockResolvedValueOnce({
        HostedZone: { Id: '/hostedzone/ZKNOWN' },
        DelegationSet: { NameServers: NS },
      });

      const result = await provider.import(makeInput({ knownPhysicalId: 'ZKNOWN' }));

      expect(result).toEqual({
        physicalId: 'ZKNOWN',
        attributes: { Id: 'ZKNOWN', NameServers: NS },
      });
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(mockSend.mock.calls[0][0].constructor.name).toBe('GetHostedZoneCommand');
    });

    it('records an EMPTY delegation set as a LIST, never as a comma string', async () => {
      mockSend.mockResolvedValueOnce({ HostedZone: { Id: '/hostedzone/ZPRIVATE' } });

      const result = await provider.import(makeInput({ knownPhysicalId: 'ZPRIVATE' }));

      expect(result?.attributes?.['NameServers']).toEqual([]);
      expect(Array.isArray(result?.attributes?.['NameServers'])).toBe(true);
      expect(typeof result?.attributes?.['NameServers']).not.toBe('string');
    });

    it('reports an EMPTY delegation-set array as the same empty LIST', async () => {
      mockSend.mockResolvedValueOnce({
        HostedZone: { Id: '/hostedzone/ZEMPTY' },
        DelegationSet: { NameServers: [] },
      });

      const result = await provider.import(makeInput({ knownPhysicalId: 'ZEMPTY' }));

      expect(result?.attributes).toEqual({ Id: 'ZEMPTY', NameServers: [] });
    });

    it('still returns null for a NoSuchHostedZone override (attribute read did not change it)', async () => {
      const err = new Error('no such zone');
      err.name = 'NoSuchHostedZone';
      mockSend.mockRejectedValueOnce(err);

      await expect(provider.import(makeInput({ knownPhysicalId: 'ZGONE' }))).resolves.toBeNull();
    });

    it('STRIPS the /hostedzone/ prefix from a prefixed override before recording Id', async () => {
      mockSend.mockResolvedValueOnce({
        HostedZone: { Id: '/hostedzone/ZPREFIXED' },
        DelegationSet: { NameServers: NS },
      });

      const result = await provider.import(
        makeInput({ knownPhysicalId: '/hostedzone/ZPREFIXED' })
      );

      expect(result?.attributes?.['Id']).toBe('ZPREFIXED');
      expect(result?.physicalId).toBe('/hostedzone/ZPREFIXED');
    });
  });

  describe('template-Name lookup branch', () => {
    it('reads the delegation set with a follow-up GetHostedZone on the resolved id', async () => {
      mockSend.mockResolvedValueOnce(listPage('ZAUTO'));
      mockSend.mockResolvedValueOnce({ DelegationSet: { NameServers: NS } });

      const result = await provider.import(makeInput({ properties: { Name: 'example.com' } }));

      expect(result).toEqual({
        physicalId: 'ZAUTO',
        attributes: { Id: 'ZAUTO', NameServers: NS },
      });
      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(mockSend.mock.calls[0][0].constructor.name).toBe('ListHostedZonesByNameCommand');
      expect(mockSend.mock.calls[1][0].constructor.name).toBe('GetHostedZoneCommand');
      expect(mockSend.mock.calls[1][0].input).toEqual({ Id: 'ZAUTO' });
    });

    it('records an EMPTY delegation set as a LIST on this branch too', async () => {
      mockSend.mockResolvedValueOnce(listPage('ZAUTOPRIV'));
      mockSend.mockResolvedValueOnce({});

      const result = await provider.import(makeInput({ properties: { Name: 'example.com' } }));

      expect(result?.attributes).toEqual({ Id: 'ZAUTOPRIV', NameServers: [] });
    });

    it('ADOPTS the zone anyway when the extra GetHostedZone fails, reporting an EMPTY map', async () => {
      mockSend.mockResolvedValueOnce(listPage('ZDEGRADED'));
      mockSend.mockRejectedValueOnce(new Error('AccessDenied: route53:GetHostedZone'));

      const result = await provider.import(makeInput({ properties: { Name: 'example.com' } }));

      expect(result?.physicalId).toBe('ZDEGRADED');
      expect(result?.attributes).toEqual({});
      expect(Object.keys(result?.attributes ?? {})).toHaveLength(0);
      expect(childLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('could not read its NameServers')
      );
    });

    it('names a remedy that WORKS — re-import, not a plain deploy', async () => {
      mockSend.mockResolvedValueOnce(listPage('ZREMEDY'));
      mockSend.mockRejectedValueOnce(new Error('AccessDenied: route53:GetHostedZone'));

      await provider.import(makeInput({ properties: { Name: 'example.com' } }));

      const warning = childLogger.warn.mock.calls.at(-1)?.[0] as string;
      expect(warning).toContain('cdkd import --resource Zone=ZREMEDY --force');
      expect(warning).toContain('does NOT heal the record');
    });

    it('names no payload logical id or zone id in the re-import command (go-to-k/cdkd#4226)', async () => {
      for (const { value } of PASTE_PAYLOADS) {
        childLogger.warn.mockClear();
        mockSend.mockResolvedValueOnce(listPage('ZREMEDY'));
        mockSend.mockRejectedValueOnce(new Error('AccessDenied: route53:GetHostedZone'));

        await provider.import(makeInput({ logicalId: value, properties: { Name: 'example.com' } }));

        const warning = childLogger.warn.mock.calls.at(-1)?.[0] as string;
        expect(warning, value).toContain("cdkd import --resource '<logicalId>'=ZREMEDY --force");
        withPasteDir((dir) => {
          expectNoCommandBesideDisplay(warning, value);
          expect(spansThatRun(warning, dir), `${value}: ${warning}`).toEqual([]);
        });

        childLogger.warn.mockClear();
        mockSend.mockResolvedValueOnce(listPage(value));
        mockSend.mockRejectedValueOnce(new Error(`AccessDenied on hostedzone/${value}`));
        await provider.import(makeInput({ properties: { Name: 'example.com' } }));
        const byZone = childLogger.warn.mock.calls.at(-1)?.[0] as string;
        const [first, rest] = byZone.split('\n');
        expect(first, value).toMatch(
          /^Imported hosted zone \(not shown: it is not a plain identifier\) but could not read/
        );
        expect(rest, value).toContain("cdkd import --resource Zone='<hostedZoneId>' --force");
        expectNoCommandBesideDisplay(byZone, value);
        withPasteDir((dir) => {
          expect(spansThatRun(rest!, dir), `${value}: ${rest}`).toEqual([]);
        });
      }
    }, 120_000);

    it('shows a zone id that is plain but not pasteable, and holes it in the command (go-to-k/cdkd#4226)', async () => {
      mockSend.mockResolvedValueOnce(listPage('Z1:odd'));
      mockSend.mockRejectedValueOnce(new Error('AccessDenied: route53:GetHostedZone'));
      await provider.import(makeInput({ properties: { Name: 'example.com' } }));
      const [first, rest] = (childLogger.warn.mock.calls.at(-1)?.[0] as string).split('\n');
      expect(first).toMatch(/^Imported hosted zone Z1:odd but could not read its NameServers/);
      expect(rest).toContain("cdkd import --resource Zone='<hostedZoneId>' --force");
    });

    it('DECLINES the row when the zone vanished between the lookup and the read', async () => {
      const gone = new Error('no such hosted zone');
      gone.name = 'NoSuchHostedZone';
      mockSend.mockResolvedValueOnce(listPage('ZRACED'));
      mockSend.mockRejectedValueOnce(gone);

      const result = await provider.import(makeInput({ properties: { Name: 'example.com' } }));

      expect(result).toBeNull();
      expect(childLogger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('could not read its NameServers')
      );
    });

    it('does NOT swallow the resolution failure itself', async () => {
      mockSend.mockResolvedValueOnce({
        HostedZones: [
          { Id: '/hostedzone/ZA', Name: 'example.com.', Config: { PrivateZone: false } },
          { Id: '/hostedzone/ZB', Name: 'example.com.', Config: { PrivateZone: false } },
        ],
        IsTruncated: false,
      });

      await expect(
        provider.import(makeInput({ properties: { Name: 'example.com' } }))
      ).rejects.toThrow(/matches 2 hosted zones/);
    });
  });

  describe('parity with the deploy-created zone', () => {
    async function createdAttributes() {
      mockSend.mockResolvedValueOnce({
        HostedZone: { Id: '/hostedzone/ZPARITY' },
        DelegationSet: { NameServers: NS },
      });
      const created = await provider.create('Zone', 'AWS::Route53::HostedZone', {
        Name: 'example.com',
      });
      return created.attributes;
    }

    // Keep the prefixed override: only it can diverge from the deploy-created Id.
    it.each([
      ['a BARE override', 'ZPARITY'],
      ['a /hostedzone/-PREFIXED override', '/hostedzone/ZPARITY'],
    ])('an IMPORTED zone via %s records the identical attribute set', async (_label, known) => {
      mockSend.mockResolvedValueOnce({
        HostedZone: { Id: '/hostedzone/ZPARITY' },
        DelegationSet: { NameServers: NS },
      });
      const imported = await provider.import(makeInput({ knownPhysicalId: known }));

      vi.clearAllMocks();
      expect(imported?.attributes).toEqual(await createdAttributes());
    });

    it('an AUTO-RESOLVED zone records the identical attribute set too', async () => {
      mockSend.mockResolvedValueOnce(listPage('ZPARITY'));
      mockSend.mockResolvedValueOnce({ DelegationSet: { NameServers: NS } });
      const imported = await provider.import(makeInput({ properties: { Name: 'example.com' } }));

      vi.clearAllMocks();
      expect(imported?.attributes).toEqual(await createdAttributes());
    });
  });

  describe('end-to-end: Fn::Join over the imported record', () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    function contextFor(attributes: Record<string, unknown>): ResolverContext {
      return {
        template: {} as CloudFormationTemplate,
        resources: {
          Zone: {
            physicalId: 'ZE2E',
            resourceType: 'AWS::Route53::HostedZone',
            properties: { Name: 'example.com' },
            attributes,
            dependencies: [],
          },
        },
      };
    }

    const OUTPUT = { 'Fn::Join': [',', { 'Fn::GetAtt': ['Zone', 'NameServers'] }] };

    it('resolves the Output that used to be silently dropped', async () => {
      mockSend.mockResolvedValueOnce({
        HostedZone: { Id: '/hostedzone/ZE2E' },
        DelegationSet: { NameServers: NS },
      });
      const imported = await provider.import(makeInput({ knownPhysicalId: 'ZE2E' }));

      const resolved = await resolver.resolve(OUTPUT, contextFor(imported!.attributes!));

      expect(resolved).toBe(NS.join(','));
    });

    it('resolves to the empty string for a zone with no delegation set', async () => {
      mockSend.mockResolvedValueOnce({ HostedZone: { Id: '/hostedzone/ZE2E' } });
      const imported = await provider.import(makeInput({ knownPhysicalId: 'ZE2E' }));

      await expect(resolver.resolve(OUTPUT, contextFor(imported!.attributes!))).resolves.toBe('');
    });

    it('NEGATIVE CONTROL: the pre-fix empty attribute set still throws', async () => {
      const outcome = await resolver.resolve(OUTPUT, contextFor({})).then(
        (value: unknown) => ({ served: value }),
        (e: unknown) => e
      );
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toMatch(
        /Cannot resolve Fn::GetAtt \[Zone, NameServers\]/
      );
    });
  });
});
