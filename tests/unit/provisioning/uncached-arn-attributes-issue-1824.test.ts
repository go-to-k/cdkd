import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// `mockStsSend` must be hoisted: the `getAwsClients` mock returns a fresh object on every call.
const { mockRdsSend, mockSsmSend, mockStsSend, ssmRegion } = vi.hoisted(() => ({
  mockRdsSend: vi.fn(),
  mockSsmSend: vi.fn(),
  mockStsSend: vi.fn(),
  // A mutable box so tests can swap the region after `vi.hoisted` is destructured.
  ssmRegion: { value: 'us-east-1' },
}));

vi.mock('@aws-sdk/client-rds', async () => {
  const actual = await vi.importActual('@aws-sdk/client-rds');
  return {
    ...actual,
    RDSClient: vi.fn(() => ({
      send: mockRdsSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ssm: { send: mockSsmSend, config: { region: () => Promise.resolve(ssmRegion.value) } },
    sts: { send: mockStsSend },
    ec2: { send: vi.fn() },
  }),
}));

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

import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import { SSMParameterProvider } from '../../../src/provisioning/providers/ssm-parameter-provider.js';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const mkContext = (
  logicalId: string,
  resourceType: string,
  physicalId: string,
  attributes: Record<string, unknown>
): ResolverContext => {
  const template: CloudFormationTemplate = {
    Resources: { [logicalId]: { Type: resourceType, Properties: {} } },
  };
  return {
    template,
    resources: {
      [logicalId]: { physicalId, resourceType, properties: {}, attributes, dependencies: [] },
    },
  };
};

describe('issue #1824 — uncached ARN attributes resolve through Fn::GetAtt', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    vi.clearAllMocks();
    mockRdsSend.mockReset();
    mockSsmSend.mockReset();
    mockStsSend.mockReset();
    mockStsSend.mockResolvedValue({
      Account: '111122223333',
      Arn: 'arn:aws:iam::111122223333:user/test',
    });
    resetAccountInfoCache();
    ssmRegion.value = 'us-east-1';
    resolver = new IntrinsicFunctionResolver();
  });

  describe('AWS::RDS::DBSubnetGroup.DBSubnetGroupArn', () => {
    const TYPE = 'AWS::RDS::DBSubnetGroup';
    const ARN = 'arn:aws:rds:us-east-1:111122223333:subgrp:my-subnet-group';

    it('create records the ARN read off the CreateDBSubnetGroup response', async () => {
      mockRdsSend.mockResolvedValueOnce({
        DBSubnetGroup: { DBSubnetGroupName: 'my-subnet-group', DBSubnetGroupArn: ARN },
      });

      const result = await new RDSProvider().create('SubnetGroup', TYPE, {
        DBSubnetGroupName: 'my-subnet-group',
        DBSubnetGroupDescription: 'test',
        SubnetIds: ['subnet-aaa', 'subnet-bbb'],
      });

      expect(result.attributes).toEqual({
        DBSubnetGroupName: 'my-subnet-group',
        DBSubnetGroupArn: ARN,
      });
      expect(mockRdsSend).toHaveBeenCalledTimes(1);
    });

    it('resolves Fn::GetAtt DBSubnetGroupArn after create, without reaching the shape guard', async () => {
      mockRdsSend.mockResolvedValueOnce({
        DBSubnetGroup: { DBSubnetGroupName: 'my-subnet-group', DBSubnetGroupArn: ARN },
      });
      const result = await new RDSProvider().create('SubnetGroup', TYPE, {
        DBSubnetGroupName: 'my-subnet-group',
        SubnetIds: ['subnet-aaa', 'subnet-bbb'],
      });

      const context = mkContext('SubnetGroup', TYPE, result.physicalId, result.attributes ?? {});
      await expect(
        resolver.resolve({ 'Fn::GetAtt': ['SubnetGroup', 'DBSubnetGroupArn'] }, context)
      ).resolves.toBe(ARN);
    });

    it('update re-reports the ARN, so its attributes do not WIPE the create-time value', async () => {
      mockRdsSend.mockResolvedValueOnce({});
      mockRdsSend.mockResolvedValueOnce({
        DBSubnetGroups: [{ DBSubnetGroupName: 'my-subnet-group', DBSubnetGroupArn: ARN }],
      });

      const result = await new RDSProvider().update(
        'SubnetGroup',
        'my-subnet-group',
        TYPE,
        { DBSubnetGroupDescription: 'updated', SubnetIds: ['subnet-aaa', 'subnet-bbb'] },
        { DBSubnetGroupDescription: 'test', SubnetIds: ['subnet-aaa', 'subnet-bbb'] }
      );

      expect(result.attributes).toEqual({
        DBSubnetGroupName: 'my-subnet-group',
        DBSubnetGroupArn: ARN,
      });

      const context = mkContext('SubnetGroup', TYPE, result.physicalId, result.attributes ?? {});
      await expect(
        resolver.resolve({ 'Fn::GetAtt': ['SubnetGroup', 'DBSubnetGroupArn'] }, context)
      ).resolves.toBe(ARN);
    });

    it('hard-fails when the ARN is NOT cached (the pre-fix behavior this closes)', async () => {
      const context = mkContext('SubnetGroup', TYPE, 'my-subnet-group', {
        DBSubnetGroupName: 'my-subnet-group',
      });
      await expect(
        resolver.resolve({ 'Fn::GetAtt': ['SubnetGroup', 'DBSubnetGroupArn'] }, context)
      ).rejects.toThrow(/is not an ARN \(arn:\.\.\.\)/);
    });

    it('omits the key rather than writing undefined when AWS reports no ARN', async () => {
      mockRdsSend.mockResolvedValueOnce({});
      const result = await new RDSProvider().create('SubnetGroup', TYPE, {
        DBSubnetGroupName: 'my-subnet-group',
        SubnetIds: ['subnet-aaa', 'subnet-bbb'],
      });
      expect(result.attributes).toEqual({ DBSubnetGroupName: 'my-subnet-group' });
      expect(Object.keys(result.attributes ?? {})).not.toContain('DBSubnetGroupArn');
    });

    it('update omits the key when DescribeDBSubnetGroups reports no ARN', async () => {
      mockRdsSend.mockResolvedValueOnce({});
      mockRdsSend.mockResolvedValueOnce({
        DBSubnetGroups: [{ DBSubnetGroupName: 'my-subnet-group' }],
      });

      const result = await new RDSProvider().update(
        'SubnetGroup',
        'my-subnet-group',
        TYPE,
        { DBSubnetGroupDescription: 'updated', SubnetIds: ['subnet-aaa', 'subnet-bbb'] },
        { DBSubnetGroupDescription: 'test', SubnetIds: ['subnet-aaa', 'subnet-bbb'] }
      );

      expect(result.attributes).toEqual({ DBSubnetGroupName: 'my-subnet-group' });
      expect(Object.keys(result.attributes ?? {})).not.toContain('DBSubnetGroupArn');
    });

    it('update omits the key when DescribeDBSubnetGroups returns an EMPTY group list', async () => {
      mockRdsSend.mockResolvedValueOnce({});
      mockRdsSend.mockResolvedValueOnce({ DBSubnetGroups: [] });

      const result = await new RDSProvider().update(
        'SubnetGroup',
        'my-subnet-group',
        TYPE,
        { DBSubnetGroupDescription: 'updated', SubnetIds: ['subnet-aaa', 'subnet-bbb'] },
        { DBSubnetGroupDescription: 'test', SubnetIds: ['subnet-aaa', 'subnet-bbb'] }
      );

      expect(result.attributes).toEqual({ DBSubnetGroupName: 'my-subnet-group' });
      expect(Object.keys(result.attributes ?? {})).not.toContain('DBSubnetGroupArn');
    });

    it('import omits the key when the verification Describe reports no ARN', async () => {
      mockRdsSend.mockResolvedValueOnce({
        DBSubnetGroups: [{ DBSubnetGroupName: 'adopted-group' }],
      });

      const result = await new RDSProvider().import({
        logicalId: 'SubnetGroup',
        resourceType: TYPE,
        stackName: 'MyStack',
        region: 'us-east-1',
        properties: { DBSubnetGroupName: 'adopted-group' },
      });

      expect(result).toEqual({ physicalId: 'adopted-group', attributes: {} });
      expect(Object.keys(result?.attributes ?? {})).not.toContain('DBSubnetGroupArn');
    });

    it('records the ARN on the import path, read off the verification Describe', async () => {
      mockRdsSend.mockResolvedValueOnce({
        DBSubnetGroups: [{ DBSubnetGroupName: 'adopted-group', DBSubnetGroupArn: ARN }],
      });

      const result = await new RDSProvider().import({
        logicalId: 'SubnetGroup',
        resourceType: TYPE,
        stackName: 'MyStack',
        region: 'us-east-1',
        properties: { DBSubnetGroupName: 'adopted-group' },
      });

      expect(result).toEqual({ physicalId: 'adopted-group', attributes: { DBSubnetGroupArn: ARN } });
      expect(mockRdsSend).toHaveBeenCalledTimes(1);
    });
  });

  describe('AWS::SSM::Parameter.Arn', () => {
    const TYPE = 'AWS::SSM::Parameter';
    const ARN = 'arn:aws:ssm:us-east-1:111122223333:parameter/foo/bar';

    it('create records a constructed ARN (PutParameter reports none)', async () => {
      mockSsmSend.mockResolvedValueOnce({ Version: 1, Tier: 'Standard' });

      const result = await new SSMParameterProvider().create('MyParam', TYPE, {
        Name: '/foo/bar',
        Type: 'String',
        Value: 'baz',
      });

      expect(result.attributes).toEqual({ Type: 'String', Value: 'baz', Arn: ARN });
      expect(mockSsmSend).toHaveBeenCalledTimes(1);
    });

    it('resolves Fn::GetAtt Arn after create, without reaching the shape guard', async () => {
      mockSsmSend.mockResolvedValueOnce({ Version: 1 });
      const result = await new SSMParameterProvider().create('MyParam', TYPE, {
        Name: '/foo/bar',
        Type: 'String',
        Value: 'baz',
      });

      const context = mkContext('MyParam', TYPE, result.physicalId, result.attributes ?? {});
      await expect(
        resolver.resolve({ 'Fn::GetAtt': ['MyParam', 'Arn'] }, context)
      ).resolves.toBe(ARN);
    });

    it('update re-reports the ARN, so its attributes do not WIPE the create-time value', async () => {
      mockSsmSend.mockResolvedValueOnce({ Version: 2 });

      const result = await new SSMParameterProvider().update(
        'MyParam',
        '/foo/bar',
        TYPE,
        { Name: '/foo/bar', Type: 'String', Value: 'new' },
        { Name: '/foo/bar', Type: 'String', Value: 'baz' }
      );

      expect(result.attributes).toEqual({ Type: 'String', Value: 'new', Arn: ARN });

      const context = mkContext('MyParam', TYPE, result.physicalId, result.attributes ?? {});
      await expect(
        resolver.resolve({ 'Fn::GetAtt': ['MyParam', 'Arn'] }, context)
      ).resolves.toBe(ARN);
    });

    it('hard-fails when the ARN is NOT cached (the pre-fix behavior this closes)', async () => {
      const context = mkContext('MyParam', TYPE, '/foo/bar', {
        Type: 'String',
        Value: 'baz',
      });
      await expect(
        resolver.resolve({ 'Fn::GetAtt': ['MyParam', 'Arn'] }, context)
      ).rejects.toThrow(/is not an ARN \(arn:\.\.\.\)/);
    });

    it('folds a hierarchical leading slash into the ARN separator', async () => {
      mockSsmSend.mockResolvedValueOnce({});
      const result = await new SSMParameterProvider().create('MyParam', TYPE, {
        Name: '/deep/nested/param',
        Type: 'String',
        Value: 'v',
      });
      expect(result.attributes?.['Arn']).toBe(
        'arn:aws:ssm:us-east-1:111122223333:parameter/deep/nested/param'
      );
    });

    it('appends a FLAT name (legal in SSM) with no leading slash to fold', async () => {
      mockSsmSend.mockResolvedValueOnce({});
      const result = await new SSMParameterProvider().create('MyParam', TYPE, {
        Name: 'flatname',
        Type: 'String',
        Value: 'v',
      });
      expect(result.attributes?.['Arn']).toBe(
        'arn:aws:ssm:us-east-1:111122223333:parameter/flatname'
      );
    });

    it('records the ARN on the import path, read off the verification GetParameter', async () => {
      const awsArn = 'arn:aws:ssm:us-east-1:111122223333:parameter/adopted';
      mockSsmSend.mockResolvedValueOnce({ Parameter: { Name: '/adopted', ARN: awsArn } });

      const result = await new SSMParameterProvider().import({
        logicalId: 'MyParam',
        resourceType: TYPE,
        stackName: 'MyStack',
        region: 'us-east-1',
        properties: { Name: '/adopted' },
      });

      expect(result).toEqual({ physicalId: '/adopted', attributes: { Arn: awsArn } });
      expect(mockSsmSend).toHaveBeenCalledTimes(1);
    });

    it('import omits the key when GetParameter reports no ARN', async () => {
      mockSsmSend.mockResolvedValueOnce({ Parameter: { Name: '/adopted' } });

      const result = await new SSMParameterProvider().import({
        logicalId: 'MyParam',
        resourceType: TYPE,
        stackName: 'MyStack',
        region: 'us-east-1',
        properties: { Name: '/adopted' },
      });

      expect(result).toEqual({ physicalId: '/adopted', attributes: {} });
      expect(Object.keys(result?.attributes ?? {})).not.toContain('Arn');
    });

    describe('import REFUSES a physical id SSM cannot write', () => {
      const ARN_ID = 'arn:aws:ssm:us-east-1:111122223333:parameter/adopted';

      const importWith = (override: string | undefined, templateName?: string) =>
        new SSMParameterProvider().import({
          logicalId: 'MyParam',
          resourceType: TYPE,
          stackName: 'MyStack',
          region: 'us-east-1',
          properties: templateName !== undefined ? { Name: templateName } : {},
          ...(override !== undefined && { knownPhysicalId: override }),
        });

      const refusalMessage = async (
        override: string | undefined,
        templateName?: string
      ): Promise<string> => {
        try {
          await importWith(override, templateName);
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
        throw new Error('import() did not refuse the unwritable physical id');
      };

      it('refuses an ARN from --resource, naming the remedy and the reason', async () => {
        const msg = await refusalMessage(ARN_ID);
        expect(msg).toContain('Cannot adopt SSM parameter MyParam from an ARN');
        expect(msg).toContain("--resource MyParam='<parameterName>'");
        expect(msg).toContain(
          `aws ssm get-parameter --name ${ARN_ID} --query Parameter.Name --output text`
        );
        expect(msg).toContain('hierarchical name "/foo"');
        expect(mockSsmSend).not.toHaveBeenCalled();
        expect(mockStsSend).not.toHaveBeenCalled();
      });

      it.each([
        ['a file:// prefix', 'file://x'],
        ['a leading dash', '-p:1'],
      ])('withholds the read command for an id with %s, naming the AWS CLI reason', async (_label, id) => {
        const msg = await refusalMessage(id);
        expect(msg).not.toContain('aws ssm get-parameter --name');
        expect(msg).toContain(
          'or it holds a character or prefix a pasted shell line, or the AWS CLI itself, would act on'
        );
        expect(mockSsmSend).not.toHaveBeenCalled();
      });

      it('refuses an ARN that arrived through the TEMPLATE Name, with the template-side remedy', async () => {
        const msg = await refusalMessage(undefined, ARN_ID);
        expect(msg).toContain('set Properties.Name to the parameter NAME rather than an ARN');
        expect(msg).not.toContain('--resource MyParam=');
        expect(mockSsmSend).not.toHaveBeenCalled();
      });

      it('refuses a version / label SELECTOR, the other shape GetParameter accepts and writes reject', async () => {
        const msg = await refusalMessage('/adopted:2');
        expect(msg).toContain('from a version / label selector (/adopted:2)');
        expect(msg).not.toContain('hierarchical name "/foo"');
        expect(mockSsmSend).not.toHaveBeenCalled();
      });

      it('lets an ordinary NAME through untouched — both a hierarchical and a flat one', async () => {
        const liveArn = 'arn:aws:ssm:us-east-1:111122223333:parameter/x';
        for (const name of ['/adopted/deep', 'flatname']) {
          mockSsmSend.mockReset();
          mockSsmSend.mockResolvedValueOnce({ Parameter: { Name: name, ARN: liveArn } });
          await expect(importWith(name)).resolves.toEqual({
            physicalId: name,
            attributes: { Arn: liveArn },
          });
        }
      });
    });
  });

  describe('the constructed ARN derives its partition and canonicalizes its region', () => {
    const TYPE = 'AWS::SSM::Parameter';

    const arnForRegion = async (region: string): Promise<unknown> => {
      ssmRegion.value = region;
      resetAccountInfoCache();
      mockSsmSend.mockResolvedValueOnce({});
      const result = await new SSMParameterProvider().create('MyParam', TYPE, {
        Name: '/foo/bar',
        Type: 'String',
        Value: 'baz',
      });
      return result.attributes?.['Arn'];
    };

    it('derives aws-cn for a cn- region, with the commercial counter-case', async () => {
      expect(await arnForRegion('cn-north-1')).toBe(
        'arn:aws-cn:ssm:cn-north-1:111122223333:parameter/foo/bar'
      );
      expect(await arnForRegion('us-east-1')).toBe(
        'arn:aws:ssm:us-east-1:111122223333:parameter/foo/bar'
      );
    });

    it('derives aws-us-gov for a us-gov- region, with the commercial counter-case', async () => {
      expect(await arnForRegion('us-gov-west-1')).toBe(
        'arn:aws-us-gov:ssm:us-gov-west-1:111122223333:parameter/foo/bar'
      );
      expect(await arnForRegion('us-east-1')).toBe(
        'arn:aws:ssm:us-east-1:111122223333:parameter/foo/bar'
      );
    });

    it('folds an upper-cased region to a BYTE-IDENTICAL ARN', async () => {
      const upper = await arnForRegion('US-EAST-1');
      const canonical = await arnForRegion('us-east-1');
      expect(canonical).toBe('arn:aws:ssm:us-east-1:111122223333:parameter/foo/bar');
      expect(upper).toBe(canonical);
      expect(upper).not.toBe('arn:aws:ssm:US-EAST-1:111122223333:parameter/foo/bar');
    });

    it('folds case AND derives the partition together for an upper-cased cn- region', async () => {
      expect(await arnForRegion('CN-NORTH-1')).toBe(
        'arn:aws-cn:ssm:cn-north-1:111122223333:parameter/foo/bar'
      );
    });
  });

  describe('the constructed ARN honors the guards the repo already has', () => {
    const TYPE = 'AWS::SSM::Parameter';

    it('records NO ARN when STS cannot name the account (issues #1730 / #1746)', async () => {
      mockStsSend.mockReset();
      mockStsSend.mockRejectedValue(new Error('STS unreachable'));

      mockSsmSend.mockResolvedValueOnce({});
      const result = await new SSMParameterProvider().create('MyParam', TYPE, {
        Name: '/foo/bar',
        Type: 'String',
        Value: 'baz',
      });

      expect(result.attributes).toEqual({ Type: 'String', Value: 'baz' });
      expect(Object.keys(result.attributes ?? {})).not.toContain('Arn');

      const context = mkContext('MyParam', TYPE, result.physicalId, result.attributes ?? {});
      await expect(
        resolver.resolve({ 'Fn::GetAtt': ['MyParam', 'Arn'] }, context)
      ).rejects.toThrow(/is not an ARN \(arn:\.\.\.\)/);
    });

    it('never lets an ARN-build failure fail the CREATE (the parameter is already committed)', async () => {
      const boom = vi.fn().mockRejectedValue(new Error('region resolver exploded'));

      mockSsmSend.mockResolvedValueOnce({});
      const provider = new SSMParameterProvider();
      // Re-point the provider's captured client: a new `getAwsClients()` call returns a throwaway
      // object.
      (provider as unknown as { ssmClient: { config: { region: unknown } } }).ssmClient.config.region =
        boom;

      const result = await provider.create('MyParam', TYPE, {
        Name: '/foo/bar',
        Type: 'String',
        Value: 'baz',
      });

      expect(result.physicalId).toBe('/foo/bar');
      expect(result.attributes).toEqual({ Type: 'String', Value: 'baz' });
      const commands = mockSsmSend.mock.calls.map((c) => c[0].constructor.name);
      expect(commands).toEqual(['PutParameterCommand']);
      expect(commands).not.toContain('DeleteParameterCommand');
    });

    it('DEGRADES an update by dropping Arn while KEEPING the freshly-sent Type / Value', async () => {
      mockStsSend.mockReset();
      mockStsSend.mockRejectedValue(new Error('STS unreachable'));

      mockSsmSend.mockResolvedValueOnce({ Version: 3 });
      const result = await new SSMParameterProvider().update(
        'MyParam',
        '/foo/bar',
        TYPE,
        { Name: '/foo/bar', Type: 'String', Value: 'new' },
        { Name: '/foo/bar', Type: 'String', Value: 'baz' }
      );

      expect(result.attributes).toBeDefined();
      expect(result.attributes).toEqual({ Type: 'String', Value: 'new' });
      expect(Object.keys(result.attributes ?? {})).not.toContain('Arn');
      expect(result.attributes?.['Value']).not.toBe('baz');

      const context = mkContext('MyParam', TYPE, result.physicalId, result.attributes ?? {});
      await expect(
        resolver.resolve({ 'Fn::GetAtt': ['MyParam', 'Arn'] }, context)
      ).rejects.toThrow(/is not an ARN \(arn:\.\.\.\)/);
    });
  });
});
