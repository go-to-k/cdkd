import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { DBProxyEndpointNotFoundFault, DBProxyNotFoundFault } from '@aws-sdk/client-rds';

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));

vi.mock('@aws-sdk/client-rds', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-rds')>('@aws-sdk/client-rds');
  return {
    ...actual,
    RDSClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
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

import { RDSDBProxyEndpointProvider } from '../../../src/provisioning/providers/rds-dbproxy-endpoint-provider.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';

const RESOURCE_TYPE = 'AWS::RDS::DBProxyEndpoint';
const EP_NAME = 'MyEndpoint';
/** As AWS stores it, and so as the record holds it. */
const EP_ID = EP_NAME.toLowerCase();
const EP_ARN = 'arn:aws:rds:us-east-1:123456789012:db-proxy-endpoint:prx-EP-aaa';
const EP_HOST = 'myendpoint.endpoint.proxy-abc.us-east-1.rds.amazonaws.com';

describe('RDSDBProxyEndpointProvider', () => {
  let provider: RDSDBProxyEndpointProvider;

  beforeEach(() => {
    mockSend.mockReset();
    provider = new RDSDBProxyEndpointProvider();
  });

  describe('handledProperties', () => {
    it('declares the user-controllable property set', () => {
      const handled = provider.handledProperties.get(RESOURCE_TYPE);
      expect(Array.from(handled!).sort()).toEqual([
        'DBProxyEndpointName',
        'DBProxyName',
        'EndpointNetworkType',
        'Tags',
        'TargetRole',
        'VpcSecurityGroupIds',
        'VpcSubnetIds',
      ]);
    });
  });

  describe('create', () => {
    const validProps = {
      DBProxyEndpointName: EP_NAME,
      DBProxyName: 'MyProxy',
      VpcSubnetIds: ['subnet-aaa', 'subnet-bbb'],
    };

    it('creates and polls until available', async () => {
      mockSend
        .mockResolvedValueOnce({ DBProxyEndpoint: { DBProxyEndpointName: EP_ID } })
        .mockResolvedValueOnce({
          DBProxyEndpoints: [
            {
              DBProxyEndpointName: EP_ID,
              DBProxyEndpointArn: EP_ARN,
              Endpoint: EP_HOST,
              IsDefault: false,
              VpcId: 'vpc-xxx',
              Status: 'available',
            },
          ],
        });
      const result = await provider.create('EP', RESOURCE_TYPE, validProps);
      expect(result.physicalId).toBe(EP_ID);
      expect(result.attributes).toEqual({
        Endpoint: EP_HOST,
        DBProxyEndpointArn: EP_ARN,
        IsDefault: false,
        VpcId: 'vpc-xxx',
      });
      expect(mockSend.mock.calls[0]![0].constructor.name).toBe('CreateDBProxyEndpointCommand');
      expect(mockSend.mock.calls[1]![0].constructor.name).toBe('DescribeDBProxyEndpointsCommand');
      // Nothing declared, nothing sent: AWS picks its default network type.
      expect(mockSend.mock.calls[0]![0].input.EndpointNetworkType).toBeUndefined();
    });

    // go-to-k/cdkd#2762: a declared EndpointNetworkType reaches
    // CreateDBProxyEndpoint, so the type stays on the SDK route.
    it('sends a declared EndpointNetworkType on CreateDBProxyEndpoint', async () => {
      mockSend
        .mockResolvedValueOnce({ DBProxyEndpoint: { DBProxyEndpointName: EP_ID } })
        .mockResolvedValueOnce({
          DBProxyEndpoints: [
            {
              DBProxyEndpointName: EP_ID,
              DBProxyEndpointArn: EP_ARN,
              Endpoint: EP_HOST,
              Status: 'available',
            },
          ],
        });
      await provider.create('EP', RESOURCE_TYPE, { ...validProps, EndpointNetworkType: 'DUAL' });
      expect(mockSend.mock.calls[0]![0].constructor.name).toBe('CreateDBProxyEndpointCommand');
      expect(mockSend.mock.calls[0]![0].input.EndpointNetworkType).toBe('DUAL');
    });

    it('rejects when DBProxyName is missing', async () => {
      await expect(
        provider.create('EP', RESOURCE_TYPE, { ...validProps, DBProxyName: undefined })
      ).rejects.toThrow(/DBProxyName is required/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('rejects when VpcSubnetIds is empty', async () => {
      await expect(
        provider.create('EP', RESOURCE_TYPE, { ...validProps, VpcSubnetIds: [] })
      ).rejects.toThrow(/VpcSubnetIds/);
    });

    it('throws terminal failure on incompatible-network', async () => {
      mockSend
        .mockResolvedValueOnce({ DBProxyEndpoint: {} })
        .mockResolvedValueOnce({
          DBProxyEndpoints: [{ Status: 'incompatible-network' }],
        });
      await expect(provider.create('EP', RESOURCE_TYPE, validProps)).rejects.toThrow(
        /terminal failure state: incompatible-network/
      );
    });
  });

  describe('update', () => {
    it('is a no-op when nothing changed', async () => {
      const props = {
        VpcSecurityGroupIds: ['sg-aaa'],
        Tags: [{ Key: 'env', Value: 'dev' }],
      };
      const result = await provider.update('EP', EP_NAME, RESOURCE_TYPE, props, props);
      expect(result.wasReplaced).toBe(false);
      // No SDK calls — same tag set, same SG IDs, the tag-diff helper now
      // short-circuits on identical tag maps without calling Describe for
      // the ARN cache.
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('rejects when TargetRole differs (immutable)', async () => {
      await expect(
        provider.update(
          'EP',
          EP_NAME,
          RESOURCE_TYPE,
          { TargetRole: 'READ_ONLY' },
          { TargetRole: 'READ_WRITE' }
        )
      ).rejects.toThrow(/TargetRole is immutable/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it.each([
      [{ TargetRole: 'READ_WRITE' }, {}],
      [{}, { TargetRole: 'READ_WRITE' }],
    ])('accepts naming or dropping the default TargetRole: %j from %j', async (next, previous) => {
      const result = await provider.update('EP', EP_NAME, RESOURCE_TYPE, next, previous);
      expect(result.wasReplaced).toBe(false);
      expect(mockSend).not.toHaveBeenCalled();
    });

    // go-to-k/cdkd#2762: create-only in the CFn schema, and ModifyDBProxyEndpoint
    // takes no such member, so a change is refused before any call.
    it('rejects when EndpointNetworkType differs (immutable)', async () => {
      await expect(
        provider.update(
          'EP',
          EP_NAME,
          RESOURCE_TYPE,
          { EndpointNetworkType: 'DUAL' },
          { EndpointNetworkType: 'IPV4' }
        )
      ).rejects.toThrow(/EndpointNetworkType is immutable/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    // The engine replaces on the change before update() is reached; the rule
    // names the key, so no DescribeType answer is needed for that.
    it('classifies an EndpointNetworkType change as a replacement', () => {
      const registry = new ReplacementRulesRegistry();
      expect(registry.isClassified(RESOURCE_TYPE, 'EndpointNetworkType')).toBe(true);
      expect(registry.requiresReplacement(RESOURCE_TYPE, 'EndpointNetworkType', 'IPV4', 'DUAL')).toBe(
        true
      );
    });

    it('rejects when VpcSubnetIds differs (immutable)', async () => {
      await expect(
        provider.update(
          'EP',
          EP_NAME,
          RESOURCE_TYPE,
          { VpcSubnetIds: ['subnet-new'] },
          { VpcSubnetIds: ['subnet-old'] }
        )
      ).rejects.toThrow(/VpcSubnetIds is immutable/);
    });

    it('rejects when DBProxyName differs (immutable)', async () => {
      await expect(
        provider.update(
          'EP',
          EP_NAME,
          RESOURCE_TYPE,
          { DBProxyName: 'NewProxy' },
          { DBProxyName: 'OldProxy' }
        )
      ).rejects.toThrow(/DBProxyName is immutable/);
    });

    it('issues ModifyDBProxyEndpoint when VpcSecurityGroupIds change', async () => {
      mockSend
        .mockResolvedValueOnce({ DBProxyEndpoint: {} })
        .mockResolvedValueOnce({ DBProxyEndpoints: [{ Status: 'available' }] });
      await provider.update(
        'EP',
        EP_NAME,
        RESOURCE_TYPE,
        { VpcSecurityGroupIds: ['sg-new'] },
        { VpcSecurityGroupIds: ['sg-old'] }
      );
      expect(mockSend.mock.calls[0]![0].constructor.name).toBe('ModifyDBProxyEndpointCommand');
      expect(mockSend.mock.calls[0]![0].input.VpcSecurityGroupIds).toEqual(['sg-new']);
    });

    it('diffs Tags via Add/Remove', async () => {
      mockSend
        .mockResolvedValueOnce({
          DBProxyEndpoints: [{ DBProxyEndpointArn: EP_ARN }],
        })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
      await provider.update(
        'EP',
        EP_NAME,
        RESOURCE_TYPE,
        {
          Tags: [
            { Key: 'keep', Value: 'v' },
            { Key: 'new', Value: 'v' },
          ],
        },
        {
          Tags: [
            { Key: 'keep', Value: 'v' },
            { Key: 'removed', Value: 'v' },
          ],
        }
      );
      expect(mockSend.mock.calls[0]![0].constructor.name).toBe('DescribeDBProxyEndpointsCommand');
      expect(mockSend.mock.calls[1]![0].constructor.name).toBe('RemoveTagsFromResourceCommand');
      expect(mockSend.mock.calls[1]![0].input.TagKeys).toEqual(['removed']);
      expect(mockSend.mock.calls[2]![0].constructor.name).toBe('AddTagsToResourceCommand');
      expect(mockSend.mock.calls[2]![0].input.Tags).toEqual([{ Key: 'new', Value: 'v' }]);
    });

    // PR #400 review M2: tag-diff edge case tests.
    it('Tags diff: value change with same key issues Add (not Remove)', async () => {
      mockSend
        .mockResolvedValueOnce({ DBProxyEndpoints: [{ DBProxyEndpointArn: EP_ARN }] })
        .mockResolvedValueOnce({}); // AddTags only
      await provider.update(
        'EP',
        EP_NAME,
        RESOURCE_TYPE,
        { Tags: [{ Key: 'env', Value: 'prod' }] },
        { Tags: [{ Key: 'env', Value: 'dev' }] }
      );
      expect(mockSend.mock.calls[1]![0].constructor.name).toBe('AddTagsToResourceCommand');
      expect(mockSend.mock.calls[1]![0].input.Tags).toEqual([{ Key: 'env', Value: 'prod' }]);
    });

    it('Tags diff: asymmetric sizes (old=1, new=2) issues Add only', async () => {
      mockSend
        .mockResolvedValueOnce({ DBProxyEndpoints: [{ DBProxyEndpointArn: EP_ARN }] })
        .mockResolvedValueOnce({});
      await provider.update(
        'EP',
        EP_NAME,
        RESOURCE_TYPE,
        {
          Tags: [
            { Key: 'a', Value: '1' },
            { Key: 'b', Value: '2' },
          ],
        },
        { Tags: [{ Key: 'a', Value: '1' }] }
      );
      expect(mockSend.mock.calls[1]![0].constructor.name).toBe('AddTagsToResourceCommand');
      expect(mockSend.mock.calls[1]![0].input.Tags).toEqual([{ Key: 'b', Value: '2' }]);
    });

    it('Tags diff: undefined-to-[] is no-op (both treated as empty)', async () => {
      await provider.update(
        'EP',
        EP_NAME,
        RESOURCE_TYPE,
        { Tags: [] },
        { Tags: undefined }
      );
      // Tag diff short-circuit fires: no Describe, no Modify.
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  // ModifyDBProxyEndpoint returns while the endpoint is `modifying` (measured
  // us-east-1, 2026-11-18), and Cloud Control's update handler returns only
  // once it is `available` again, so update() waits as create() does: a record
  // moved from Cloud Control to this provider keeps the wait (go-to-k/cdkd#6490).
  describe('update waits for available after ModifyDBProxyEndpoint', () => {
    const statusDescribe = (Status: string) => ({
      DBProxyEndpoints: [{ DBProxyEndpointName: EP_NAME, DBProxyEndpointArn: EP_ARN, Status }],
    });
    const modifyGroups = () =>
      provider.update(
        'EP',
        EP_NAME,
        RESOURCE_TYPE,
        { VpcSecurityGroupIds: ['sg-new'] },
        { VpcSecurityGroupIds: ['sg-old'] }
      );

    afterEach(() => {
      vi.useRealTimers();
    });

    it('returns only once DescribeDBProxyEndpoints reports available', async () => {
      vi.useFakeTimers();
      mockSend
        .mockResolvedValueOnce({ DBProxyEndpoint: {} }) // ModifyDBProxyEndpoint
        .mockResolvedValueOnce(statusDescribe('modifying'))
        .mockResolvedValueOnce(statusDescribe('modifying'))
        .mockResolvedValueOnce(statusDescribe('available'));
      let settled = false;
      const done = modifyGroups().then(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(5000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(5000);
      await done;

      const names = mockSend.mock.calls.map((c) => c[0].constructor.name);
      expect(names).toEqual([
        'ModifyDBProxyEndpointCommand',
        'DescribeDBProxyEndpointsCommand',
        'DescribeDBProxyEndpointsCommand',
        'DescribeDBProxyEndpointsCommand',
      ]);
      expect(mockSend.mock.calls[1]![0].input).toEqual({ DBProxyEndpointName: EP_NAME });
    });

    it('fails on a terminal state instead of waiting it out', async () => {
      mockSend
        .mockResolvedValueOnce({ DBProxyEndpoint: {} })
        .mockResolvedValueOnce(statusDescribe('incompatible-network'));
      await expect(modifyGroups()).rejects.toThrow(
        /terminal failure state after modify: incompatible-network/
      );
    });

    it('fails once the deadline passes with the endpoint still modifying', async () => {
      vi.useFakeTimers();
      mockSend
        .mockResolvedValueOnce({ DBProxyEndpoint: {} })
        .mockResolvedValue(statusDescribe('modifying'));
      const result = modifyGroups().then(
        () => undefined,
        (error: unknown) => error
      );
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000 + 5000);
      const error = await result;
      expect(error).toBeInstanceOf(ProvisioningError);
      expect((error as Error).message).toContain(
        'to become available after modify (last status: modifying)'
      );
    });

    it('fails at once when the poll finds no endpoint, as DBProxyEndpointNotFoundFault does', async () => {
      mockSend
        .mockResolvedValueOnce({ DBProxyEndpoint: {} })
        .mockResolvedValueOnce({ DBProxyEndpoints: [] });
      await expect(modifyGroups()).rejects.toThrow(
        /was not found while waiting for it after modify/
      );
      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('wraps a failed poll call as an UPDATE (poll) failure', async () => {
      mockSend
        .mockResolvedValueOnce({ DBProxyEndpoint: {} })
        .mockRejectedValueOnce(new Error('throttled'));
      await expect(modifyGroups()).rejects.toThrow(/UPDATE \(poll\) failed for EP/);
    });

    it('does not poll when the security groups are unchanged', async () => {
      await provider.update(
        'EP',
        EP_NAME,
        RESOURCE_TYPE,
        { VpcSecurityGroupIds: ['sg-old'] },
        { VpcSecurityGroupIds: ['sg-old'] }
      );
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('drift --revert round-trip', () => {
    it('identical readCurrentState shape on both sides → no SDK call', async () => {
      const observed = {
        DBProxyEndpointName: EP_NAME,
        DBProxyName: 'MyProxy',
        VpcSubnetIds: ['subnet-aaa', 'subnet-bbb'],
        VpcSecurityGroupIds: ['sg-aaa'],
        TargetRole: 'READ_ONLY',
        Tags: [{ Key: 'env', Value: 'prod' }],
      };
      const result = await provider.update('EP', EP_NAME, RESOURCE_TYPE, observed, observed);
      expect(result.physicalId).toBe(EP_NAME);
      expect(result.wasReplaced).toBe(false);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('drift on VpcSecurityGroupIds round-trips: ModifyDBProxyEndpoint', async () => {
      const observed = {
        DBProxyName: 'MyProxy',
        VpcSubnetIds: ['subnet-aaa'],
        VpcSecurityGroupIds: ['sg-aaa'],
        TargetRole: 'READ_ONLY',
      };
      const awsCurrent = { ...observed, VpcSecurityGroupIds: ['sg-hijacked'] };
      mockSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ DBProxyEndpoints: [{ Status: 'available' }] });
      await provider.update('EP', EP_NAME, RESOURCE_TYPE, observed, awsCurrent);
      expect(mockSend.mock.calls[0]![0].constructor.name).toBe('ModifyDBProxyEndpointCommand');
      expect(mockSend.mock.calls[0]![0].input.VpcSecurityGroupIds).toEqual(['sg-aaa']);
    });

    it('drift on Tags round-trips: AddTags with desired tag', async () => {
      const observed = {
        DBProxyName: 'MyProxy',
        VpcSubnetIds: ['subnet-aaa'],
        VpcSecurityGroupIds: ['sg-aaa'],
        TargetRole: 'READ_ONLY',
        Tags: [{ Key: 'env', Value: 'prod' }],
      };
      const awsCurrent = { ...observed, Tags: [{ Key: 'env', Value: 'hijacked' }] };
      mockSend
        .mockResolvedValueOnce({ DBProxyEndpoints: [{ DBProxyEndpointArn: EP_ARN }] })
        .mockResolvedValueOnce({});
      await provider.update('EP', EP_NAME, RESOURCE_TYPE, observed, awsCurrent);
      expect(mockSend.mock.calls[1]![0].constructor.name).toBe('AddTagsToResourceCommand');
      expect(mockSend.mock.calls[1]![0].input.Tags).toEqual([{ Key: 'env', Value: 'prod' }]);
    });
  });

  describe('delete', () => {
    it('issues DeleteDBProxyEndpoint + polls until NotFound', async () => {
      mockSend
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(
          new DBProxyEndpointNotFoundFault({ message: 'gone', $metadata: {} })
        );
      await provider.delete('EP', EP_NAME, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      });
      expect(mockSend.mock.calls[0]![0].constructor.name).toBe('DeleteDBProxyEndpointCommand');
      expect(mockSend.mock.calls[1]![0].constructor.name).toBe('DescribeDBProxyEndpointsCommand');
    });

    it('treats DBProxyEndpointNotFoundFault on delete as idempotent', async () => {
      mockSend.mockRejectedValueOnce(
        new DBProxyEndpointNotFoundFault({ message: 'gone', $metadata: {} })
      );
      await expect(
        provider.delete('EP', EP_NAME, RESOURCE_TYPE, undefined, {
          expectedRegion: 'us-east-1',
        })
      ).resolves.not.toThrow();
    });

    it('treats DBProxyNotFoundFault (parent gone via CASCADE) as idempotent', async () => {
      mockSend.mockRejectedValueOnce(
        new DBProxyNotFoundFault({ message: 'parent gone', $metadata: {} })
      );
      await expect(
        provider.delete('EP', EP_NAME, RESOURCE_TYPE, undefined, {
          expectedRegion: 'us-east-1',
        })
      ).resolves.not.toThrow();
    });

    it('rejects DELETE on region mismatch', async () => {
      mockSend.mockRejectedValueOnce(
        new DBProxyEndpointNotFoundFault({ message: 'gone', $metadata: {} })
      );
      await expect(
        provider.delete('EP', EP_NAME, RESOURCE_TYPE, undefined, {
          expectedRegion: 'us-west-2',
        })
      ).rejects.toThrow(ProvisioningError);
    });
  });

  describe('getAttribute', () => {
    it('returns Endpoint from DescribeDBProxyEndpoints', async () => {
      mockSend.mockResolvedValueOnce({
        DBProxyEndpoints: [{ Endpoint: EP_HOST, DBProxyEndpointArn: EP_ARN, IsDefault: false }],
      });
      const result = await provider.getAttribute(EP_NAME, RESOURCE_TYPE, 'Endpoint');
      expect(result).toBe(EP_HOST);
    });

    it('caches per (physicalId, attribute)', async () => {
      mockSend.mockResolvedValueOnce({
        DBProxyEndpoints: [{ Endpoint: EP_HOST, DBProxyEndpointArn: EP_ARN }],
      });
      await provider.getAttribute(EP_NAME, RESOURCE_TYPE, 'Endpoint');
      const result = await provider.getAttribute(EP_NAME, RESOURCE_TYPE, 'Endpoint');
      expect(result).toBe(EP_HOST);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('returns IsDefault as false when missing', async () => {
      mockSend.mockResolvedValueOnce({
        DBProxyEndpoints: [{ Endpoint: EP_HOST, DBProxyEndpointArn: EP_ARN }],
      });
      const result = await provider.getAttribute(EP_NAME, RESOURCE_TYPE, 'IsDefault');
      expect(result).toBe(false);
    });

    it('returns undefined for unknown attribute', async () => {
      const result = await provider.getAttribute(EP_NAME, RESOURCE_TYPE, 'Unknown');
      expect(result).toBeUndefined();
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('returns undefined when endpoint is gone', async () => {
      mockSend.mockRejectedValueOnce(
        new DBProxyEndpointNotFoundFault({ message: 'gone', $metadata: {} })
      );
      const result = await provider.getAttribute(EP_NAME, RESOURCE_TYPE, 'Endpoint');
      expect(result).toBeUndefined();
    });
  });

  describe('readCurrentState', () => {
    it('reverse-maps DescribeDBProxyEndpoints + tags to CFn shape', async () => {
      mockSend
        .mockResolvedValueOnce({
          DBProxyEndpoints: [
            {
              DBProxyEndpointName: EP_NAME,
              DBProxyEndpointArn: EP_ARN,
              DBProxyName: 'MyProxy',
              VpcSubnetIds: ['subnet-aaa', 'subnet-bbb'],
              VpcSecurityGroupIds: ['sg-aaa'],
              TargetRole: 'READ_ONLY',
              EndpointNetworkType: 'DUAL',
            },
          ],
        })
        .mockResolvedValueOnce({ TagList: [{ Key: 'env', Value: 'prod' }] });
      const result = await provider.readCurrentState(EP_NAME);
      expect(result).toEqual({
        DBProxyEndpointName: EP_NAME,
        DBProxyName: 'MyProxy',
        VpcSubnetIds: ['subnet-aaa', 'subnet-bbb'],
        VpcSecurityGroupIds: ['sg-aaa'],
        TargetRole: 'READ_ONLY',
        EndpointNetworkType: 'DUAL',
        Tags: [{ Key: 'env', Value: 'prod' }],
      });
    });

    it('emits TargetRole=READ_WRITE default when AWS omits the field', async () => {
      mockSend
        .mockResolvedValueOnce({
          DBProxyEndpoints: [
            {
              DBProxyEndpointName: EP_NAME,
              DBProxyEndpointArn: EP_ARN,
              DBProxyName: 'MyProxy',
            },
          ],
        })
        .mockResolvedValueOnce({ TagList: [] });
      const result = await provider.readCurrentState(EP_NAME);
      expect((result as Record<string, unknown> | undefined)?.['TargetRole']).toBe('READ_WRITE');
      // No value AWS did not report is invented for EndpointNetworkType.
      expect(result).not.toHaveProperty('EndpointNetworkType');
    });

    it('returns RESOURCE_NOT_FOUND when the endpoint is gone', async () => {
      mockSend.mockRejectedValueOnce(
        new DBProxyEndpointNotFoundFault({ message: 'gone', $metadata: {} })
      );
      const result = await provider.readCurrentState(EP_NAME);
      expect(result).toBe(RESOURCE_NOT_FOUND);
    });

    it('returns RESOURCE_NOT_FOUND when the parent proxy is gone', async () => {
      mockSend.mockRejectedValueOnce(new DBProxyNotFoundFault({ message: 'gone', $metadata: {} }));
      const result = await provider.readCurrentState(EP_NAME);
      expect(result).toBe(RESOURCE_NOT_FOUND);
    });

    it('returns RESOURCE_NOT_FOUND when DescribeDBProxyEndpoints lists no endpoint', async () => {
      mockSend.mockResolvedValueOnce({ DBProxyEndpoints: [] });
      const result = await provider.readCurrentState(EP_NAME);
      expect(result).toBe(RESOURCE_NOT_FOUND);
    });
  });

  describe('import', () => {
    it('returns explicit override when DBProxyEndpointName supplied via knownPhysicalId', async () => {
      mockSend.mockResolvedValueOnce({
        DBProxyEndpoints: [{ Endpoint: EP_HOST, DBProxyEndpointArn: EP_ARN, IsDefault: false }],
      });
      const result = await provider.import({
        logicalId: 'EP',
        resourceType: RESOURCE_TYPE,
        stackName: 'MyStack',
        region: 'us-east-1',
        properties: {},
        knownPhysicalId: EP_NAME,
      });
      expect(result).toMatchObject({ physicalId: EP_NAME });
    });

    // Issue #1134: the `aws:cdk:path` tag walk was removed. AWS rejects
    // `aws:`-prefixed tag writes, so that tag never exists on a real
    // endpoint and the walk could never match. Without an explicit override
    // or a template `DBProxyEndpointName`, import returns null with no call.
    it('returns null without listing when no explicit id or name property is available', async () => {
      const result = await provider.import({
        logicalId: 'EP',
        resourceType: RESOURCE_TYPE,
        stackName: 'MyStack',
        region: 'us-east-1',
        properties: {},
      });
      expect(result).toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('resolves from the template DBProxyEndpointName property', async () => {
      mockSend.mockResolvedValueOnce({
        DBProxyEndpoints: [{ Endpoint: EP_HOST, DBProxyEndpointArn: EP_ARN, IsDefault: false }],
      });
      const result = await provider.import({
        logicalId: 'EP',
        resourceType: RESOURCE_TYPE,
        stackName: 'MyStack',
        region: 'us-east-1',
        properties: { DBProxyEndpointName: EP_NAME },
      });
      expect(result).toMatchObject({ physicalId: EP_ID });
    });
  });
});
