import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  }),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: {
      send: vi.fn().mockResolvedValue({
        Account: '123456789012',
        Arn: 'arn:aws:iam::123456789012:user/test',
      }),
    },
    ec2: { send: vi.fn() },
  }),
}));

describe('IntrinsicFunctionResolver - constructed-attribute region fold (issue #1850)', () => {
  const savedAwsRegion = process.env['AWS_REGION'];

  beforeEach(() => {
    resetAccountInfoCache();
    delete process.env['AWS_REGION'];
  });

  afterEach(() => {
    if (savedAwsRegion === undefined) delete process.env['AWS_REGION'];
    else process.env['AWS_REGION'] = savedAwsRegion;
  });

  const mkContext = (resourceType: string, physicalId: string): ResolverContext => {
    const template: CloudFormationTemplate = {
      Resources: { Thing: { Type: resourceType, Properties: {} } },
    };
    return {
      template,
      resources: {
        Thing: {
          physicalId,
          resourceType,
          properties: {},
          // `attributes` must stay empty: `constructAttribute` is only reached when the attribute
          // is not cached.
          attributes: {},
          dependencies: [],
        },
      },
    };
  };

  const resolveAttr = async (
    region: string,
    resourceType: string,
    physicalId: string,
    attribute: string
  ): Promise<unknown> => {
    resetAccountInfoCache();
    const resolver = new IntrinsicFunctionResolver(region);
    return resolver.resolve(
      { 'Fn::GetAtt': ['Thing', attribute] },
      mkContext(resourceType, physicalId)
    );
  };

  const CASES: ReadonlyArray<{
    readonly name: string;
    readonly resourceType: string;
    readonly physicalId: string;
    readonly attribute: string;
    readonly expected: string;
  }> = [
    {
      name: 'AWS::SNS::Topic TopicArn',
      resourceType: 'AWS::SNS::Topic',
      physicalId: 'my-topic',
      attribute: 'TopicArn',
      expected: 'arn:aws:sns:us-east-1:123456789012:my-topic',
    },
    {
      name: 'AWS::Logs::LogGroup Arn (trailing :* segment)',
      resourceType: 'AWS::Logs::LogGroup',
      physicalId: '/aws/lambda/my-fn',
      attribute: 'Arn',
      expected: 'arn:aws:logs:us-east-1:123456789012:log-group:/aws/lambda/my-fn:*',
    },
    {
      name: 'AWS::Logs::LogGroup LogGroupArn (no trailing :* segment)',
      resourceType: 'AWS::Logs::LogGroup',
      physicalId: '/aws/lambda/my-fn',
      attribute: 'LogGroupArn',
      expected: 'arn:aws:logs:us-east-1:123456789012:log-group:/aws/lambda/my-fn',
    },
    {
      name: 'AWS::ECR::Repository Arn',
      resourceType: 'AWS::ECR::Repository',
      physicalId: 'my-repo',
      attribute: 'Arn',
      expected: 'arn:aws:ecr:us-east-1:123456789012:repository/my-repo',
    },
    {
      name: 'AWS::ECR::Repository RepositoryUri (a HOST, not an ARN)',
      resourceType: 'AWS::ECR::Repository',
      physicalId: 'my-repo',
      attribute: 'RepositoryUri',
      expected: '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-repo',
    },
    {
      name: 'AWS::DynamoDB::Table Arn',
      resourceType: 'AWS::DynamoDB::Table',
      physicalId: 'my-table',
      attribute: 'Arn',
      expected: 'arn:aws:dynamodb:us-east-1:123456789012:table/my-table',
    },
  ];

  for (const c of CASES) {
    it(`folds an upper-cased region in ${c.name}`, async () => {
      const result = await resolveAttr('US-EAST-1', c.resourceType, c.physicalId, c.attribute);
      expect(result).toBe(c.expected);
    });

    it(`leaves an already-canonical region byte-identical in ${c.name}`, async () => {
      const result = await resolveAttr('us-east-1', c.resourceType, c.physicalId, c.attribute);
      expect(result).toBe(c.expected);
    });
  }

  it('folds a MIXED-case region, not only a fully upper-cased one', async () => {
    const result = await resolveAttr('Us-East-1', 'AWS::SNS::Topic', 'my-topic', 'TopicArn');
    expect(result).toBe('arn:aws:sns:us-east-1:123456789012:my-topic');
  });

  it('keeps the partition correct while folding the region (aws-cn)', async () => {
    const result = await resolveAttr('CN-NORTH-1', 'AWS::SNS::Topic', 'my-topic', 'TopicArn');
    expect(result).toBe('arn:aws-cn:sns:cn-north-1:123456789012:my-topic');
  });

  it('keeps the URL suffix correct while folding the region (aws-cn ECR host)', async () => {
    const result = await resolveAttr(
      'CN-NORTH-1',
      'AWS::ECR::Repository',
      'my-repo',
      'RepositoryUri'
    );
    expect(result).toBe('123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn/my-repo');
  });
  it('resolves an S3 WebsiteURL through the legacy-dash branch for an upper-cased region', async () => {
    const result = await resolveAttr('US-EAST-1', 'AWS::S3::Bucket', 'my-bucket', 'WebsiteURL');
    expect(result).toBe('http://my-bucket.s3-website-us-east-1.amazonaws.com');
  });

  it('resolves an S3 RegionalDomainName with the canonical region for an upper-cased region', async () => {
    const result = await resolveAttr(
      'US-EAST-1',
      'AWS::S3::Bucket',
      'my-bucket',
      'RegionalDomainName'
    );
    expect(result).toBe('my-bucket.s3.us-east-1.amazonaws.com');
  });
  it('folds the region in the synthetic AWS::StackId', async () => {
    resetAccountInfoCache();
    const resolver = new IntrinsicFunctionResolver('US-EAST-1');
    const ctx = { ...mkContext('AWS::SNS::Topic', 'my-topic'), stackName: 'MyStack' };
    const result = await resolver.resolve({ Ref: 'AWS::StackId' }, ctx);
    expect(result).toBe(
      'arn:aws:cloudformation:us-east-1:123456789012:stack/MyStack/cdkd'
    );
  });

  it('folds AWS::Region at its source (issue #1882, settled by measurement)', async () => {
    resetAccountInfoCache();
    const resolver = new IntrinsicFunctionResolver('US-EAST-1');
    const ctx = mkContext('AWS::SNS::Topic', 'my-topic');
    expect(await resolver.resolve({ Ref: 'AWS::Region' }, ctx)).toBe('us-east-1');
  });

  it('leaves an already-canonical AWS::Region byte-identical', async () => {
    resetAccountInfoCache();
    const resolver = new IntrinsicFunctionResolver('ap-northeast-1');
    const ctx = mkContext('AWS::SNS::Topic', 'my-topic');
    expect(await resolver.resolve({ Ref: 'AWS::Region' }, ctx)).toBe('ap-northeast-1');
  });

  it('folds AWS::Region substituted into a user Fn::Sub ARN', async () => {
    resetAccountInfoCache();
    const resolver = new IntrinsicFunctionResolver('US-EAST-1');
    const ctx = mkContext('AWS::SNS::Topic', 'my-topic');
    const result = await resolver.resolve(
      {
        'Fn::Sub':
          'arn:${AWS::Partition}:s3:${AWS::Region}:${AWS::AccountId}:accesspoint/my-ap',
      },
      ctx
    );
    expect(result).toBe('arn:aws:s3:us-east-1:123456789012:accesspoint/my-ap');
  });
});
