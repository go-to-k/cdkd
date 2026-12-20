import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { IntrinsicResolutionRefusalError } from '../../../src/utils/error-handler.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: warnSpy, error: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) } }),
}));

/**
 * go-to-k/cdkd#6242: an attribute CloudFormation DEFINES (schema read-only)
 * that an SDK provider's record cannot answer is REFUSED, not served as the
 * physical id, which was the wrong value for every such attribute measured
 * except the `PHYSICAL_ID_ATTRIBUTES` allow-list.
 */
const resolve = (type: string, physicalId: string, attr: string, provisionedBy?: 'sdk' | 'cc-api') =>
  new IntrinsicFunctionResolver('us-east-1').resolve({ 'Fn::GetAtt': ['X', attr] }, {
    template: { Resources: { X: { Type: type, Properties: {} } } },
    resources: {
      X: {
        physicalId,
        resourceType: type,
        properties: {},
        attributes: {},
        dependencies: [],
        ...(provisionedBy && { provisionedBy }),
      },
    },
  } as ResolverContext);
const refusalOf = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => e
  );

describe('structural GetAtt refusal (#6242)', () => {
  beforeEach(() => {
    resetAccountInfoCache();
    warnSpy.mockReset();
  });

  it.each([
    ['AWS::WAFv2::WebACL', 'Capacity'],
    ['AWS::IAM::ManagedPolicy', 'AttachmentCount'],
    ['AWS::RDS::DBInstance', 'DBInstanceStatus'],
  ])('refuses %s %s on an SDK record instead of serving the physical id', async (type, attr) => {
    const error = await refusalOf(resolve(type, 'the-physical-id', attr, 'sdk'));
    expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect((error as Error).message).toContain('is not the value CloudFormation returns');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('refuses on a record that predates provisionedBy (absent counts as SDK)', async () => {
    expect(await refusalOf(resolve('AWS::WAFv2::WebACL', 'acl', 'Capacity'))).toBeInstanceOf(
      IntrinsicResolutionRefusalError
    );
  });

  it('keeps the warn + physical id for a Cloud Control record', async () => {
    await expect(resolve('AWS::WAFv2::WebACL', 'acl', 'Capacity', 'cc-api')).resolves.toBe('acl');
    expect(String(warnSpy.mock.calls[0]![0])).toContain('returning physical ID');
  });

  it.each([
    ['AWS::ApiGateway::Account', 'Id'],
    ['AWS::Budgets::Budget', 'Id'],
    ['AWS::EFS::MountTarget', 'Id'],
    ['AWS::SQS::QueuePolicy', 'Id'],
  ])('serves the physical id for the measured %s %s (it equals the Ref, as in CloudFormation)', async (type, attr) => {
    await expect(resolve(type, 'the-physical-id', attr, 'sdk')).resolves.toBe('the-physical-id');
  });

  it.each([
    ['AWS::CloudFormation::WaitConditionHandle', 'Id'],
    ['AWS::IAM::UserToGroupAddition', 'Id'],
    ['AWS::CloudFormation::Stack', 'StackId'],
    ['AWS::CloudFormation::Stack', 'StackStatus'],
    ['AWS::CloudFormation::Stack', 'Outputs'],
  ])('refuses %s %s, which CloudFormation rejects at template validation', async (type, attr) => {
    const error = await refusalOf(resolve(type, 'the-physical-id', attr, 'sdk'));
    expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect(String((error as Error).message)).toContain('CloudFormation does not support this attribute');
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it('gives the rejection, not the strict-getatt remedy, under --strict-getatt', async () => {
    // Dropping the flag would not help: the attribute is refused either way.
    const error = await refusalOf(
      new IntrinsicFunctionResolver('us-east-1', { strictGetAtt: true }).resolve(
        { 'Fn::GetAtt': ['X', 'StackStatus'] },
        {
          template: { Resources: { X: { Type: 'AWS::CloudFormation::Stack', Properties: {} } } },
          resources: {
            X: { physicalId: 'p', resourceType: 'AWS::CloudFormation::Stack', properties: {}, attributes: {}, dependencies: [] },
          },
        } as ResolverContext
      )
    );
    expect(String((error as Error).message)).toContain('CloudFormation does not support this attribute');
    expect(String((error as Error).message)).not.toContain('strict-getatt');
  });

  it('keeps serving a nested stack Outputs.<Key> the record holds', async () => {
    await expect(
      new IntrinsicFunctionResolver('us-east-1').resolve({ 'Fn::GetAtt': ['X', 'Outputs.Foo'] }, {
        template: { Resources: { X: { Type: 'AWS::CloudFormation::Stack', Properties: {} } } },
        resources: {
          X: {
            physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/X',
            resourceType: 'AWS::CloudFormation::Stack',
            properties: {},
            attributes: { 'Outputs.Foo': 'bar' },
            dependencies: [],
          },
        },
      } as ResolverContext)
    ).resolves.toBe('bar');
  });

  it('refuses a nested stack StackId on its synthetic ARN physical id, even on a Cloud Control record', async () => {
    // A nested stack's physical id starts with `arn:`, so no ARN-shape test
    // stops it; StackId would serve a `cdkd-local` ARN no AWS API knows.
    const synthetic = 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child';
    const error = await refusalOf(resolve('AWS::CloudFormation::Stack', synthetic, 'StackId', 'cc-api'));
    expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
  });

  it.each([
    ['AWS::SecretsManager::Secret', 'Id', 'arn:aws:secretsmanager:us-east-1:123456789012:secret:s-AbCdEf'],
    ['AWS::S3Tables::TableBucket', 'TableBucketARN', 'arn:aws:s3tables:us-east-1:123456789012:bucket/tb'],
  ])('keeps serving %s %s, the resource\'s own identifier the physical id holds', async (type, attr, id) => {
    // Code review, go-to-k/cdkd#6242: a record `import()` wrote holds no copy,
    // and the physical id IS the value (CloudFormation's Ref of the type).
    await expect(resolve(type, id, attr, 'sdk')).resolves.toBe(id);
  });

  it('refuses CodeCommit RepositoryId: its identifier, but cdkd\'s physical id is the repository NAME', async () => {
    expect(
      await refusalOf(resolve('AWS::CodeCommit::Repository', 'my-repo', 'RepositoryId', 'sdk'))
    ).toBeInstanceOf(IntrinsicResolutionRefusalError);
  });

  it('refuses EC2 Route CidrBlock: the physical id is `<routeTableId>|<destination>`, not the CIDR block (#8241)', async () => {
    const error = await refusalOf(
      resolve('AWS::EC2::Route', 'rtb-0abc|10.0.0.0/16', 'CidrBlock', 'sdk')
    );
    expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect(String((error as Error).message)).toContain('is not the value CloudFormation returns');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('refuses VPCGatewayAttachment AttachmentType on a record lacking it: the physical id is `<gatewayId>|<vpcId>`, not IGW / VGW (#7009)', async () => {
    expect(
      await refusalOf(
        resolve('AWS::EC2::VPCGatewayAttachment', 'igw-0abc|vpc-0abc', 'AttachmentType', 'sdk')
      )
    ).toBeInstanceOf(IntrinsicResolutionRefusalError);
  });

  it('serves a recorded VPCGatewayAttachment AttachmentType (#7009)', async () => {
    const type = 'AWS::EC2::VPCGatewayAttachment';
    await expect(
      new IntrinsicFunctionResolver('us-east-1').resolve({ 'Fn::GetAtt': ['X', 'AttachmentType'] }, {
        template: { Resources: { X: { Type: type, Properties: {} } } },
        resources: {
          X: {
            physicalId: 'igw-0abc|vpc-0abc',
            resourceType: type,
            properties: {},
            attributes: { AttachmentType: 'IGW' },
            dependencies: [],
            provisionedBy: 'sdk',
          },
        },
      } as ResolverContext)
    ).resolves.toBe('IGW');
  });

  it.each([
    ['AWS::ApiGatewayV2::Integration', 'IntegrationId', 'int1'],
    ['AWS::ApiGateway::Resource', 'ResourceId', 'res1'],
  ])('keeps serving %s %s, a member of its identifier the physical id holds', async (type, attr, id) => {
    // Code review round 3, go-to-k/cdkd#6242: an identifier member behaves
    // exactly as before the guard, so an imported record (no copy of it) is
    // never refused what main served correctly.
    await expect(resolve(type, id, attr, 'sdk')).resolves.toBe(id);
  });

  it('keeps serving a type\'s own ARN when the physical id is that ARN', async () => {
    const arn = 'arn:aws:sns:us-east-1:123456789012:my-topic';
    await expect(resolve('AWS::SNS::Topic', arn, 'TopicArn', 'sdk')).resolves.toBe(arn);
  });

  it('refuses another resource\'s ARN a type carries, even on an ARN physical id', async () => {
    const error = await refusalOf(
      resolve('AWS::CloudTrail::Trail', 'arn:aws:cloudtrail:us-east-1:123456789012:trail/t', 'SnsTopicArn', 'sdk')
    );
    expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
  });

  it('refuses a name outside the schema too (go-to-k/cdkd#8706), on either route', async () => {
    for (const route of ['sdk', 'cc-api'] as const) {
      const error = await refusalOf(resolve('AWS::WAFv2::WebACL', 'acl', 'NotAnAttribute', route));
      expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
      expect((error as Error).message).toContain('schema declares no property NotAnAttribute');
    }
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('keeps the warn arm for a schema property a Cloud Control record lacks', async () => {
    await expect(resolve('AWS::WAFv2::WebACL', 'acl', 'Description', 'cc-api')).resolves.toBe('acl');
    expect(String(warnSpy.mock.calls[0]![0])).toContain('returning physical ID');
  });
});
