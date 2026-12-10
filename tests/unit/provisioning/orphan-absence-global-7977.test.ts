/**
 * go-to-k/cdkd#7977 (global slice): each provider's `readResourceAbsence`
 * through the REAL provider class, its SDK client mocked. `true` only on the
 * service's own not-found for exactly the recorded id; a found item is
 * `false`; every other error rejects; a regional type reads nothing when the
 * client is not in the stack's region; a malformed id and another type read
 * nothing.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend, clientState } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  clientState: { region: 'us-east-1' },
}));

function fakeClient(): unknown {
  return {
    config: { region: () => Promise.resolve(clientState.region) },
    send: (command: unknown) => mockSend(command),
  };
}

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudFront: fakeClient(), s3: fakeClient(), sts: fakeClient() }),
}));

vi.mock('@aws-sdk/client-route-53', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-route-53')>()),
  Route53Client: vi.fn(() => fakeClient()),
}));
vi.mock('@aws-sdk/client-s3tables', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3tables')>()),
  S3TablesClient: vi.fn(() => fakeClient()),
}));
vi.mock('@aws-sdk/client-s3vectors', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3vectors')>()),
  S3VectorsClient: vi.fn(() => fakeClient()),
}));
vi.mock('@aws-sdk/client-budgets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-budgets')>()),
  BudgetsClient: vi.fn(() => fakeClient()),
}));
vi.mock('@aws-sdk/client-wafv2', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-wafv2')>()),
  WAFV2Client: vi.fn(() => fakeClient()),
}));
vi.mock('@aws-sdk/client-kms', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-kms')>()),
  KMSClient: vi.fn(() => fakeClient()),
}));

import {
  GetCloudFrontOriginAccessIdentityCommand,
  GetDistributionCommand,
  GetOriginAccessControlCommand,
} from '@aws-sdk/client-cloudfront';
import { GetHostedZoneCommand, ListResourceRecordSetsCommand } from '@aws-sdk/client-route-53';
import { GetBucketPolicyCommand, HeadBucketCommand } from '@aws-sdk/client-s3';
import {
  GetNamespaceCommand,
  GetTableBucketCommand,
  GetTableCommand,
} from '@aws-sdk/client-s3tables';
import { GetVectorBucketCommand } from '@aws-sdk/client-s3vectors';
import { DescribeBudgetCommand } from '@aws-sdk/client-budgets';
import { GetWebACLCommand } from '@aws-sdk/client-wafv2';
import { DescribeKeyCommand } from '@aws-sdk/client-kms';
import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import type { ResourceProvider } from '../../../src/types/resource.js';
import { CloudFrontDistributionProvider } from '../../../src/provisioning/providers/cloudfront-distribution-provider.js';
import { CloudFrontOACProvider } from '../../../src/provisioning/providers/cloudfront-oac-provider.js';
import { CloudFrontOAIProvider } from '../../../src/provisioning/providers/cloudfront-oai-provider.js';
import { Route53Provider } from '../../../src/provisioning/providers/route53-provider.js';
import { S3BucketPolicyProvider } from '../../../src/provisioning/providers/s3-bucket-policy-provider.js';
import { S3DirectoryBucketProvider } from '../../../src/provisioning/providers/s3-directory-bucket-provider.js';
import { S3TablesProvider } from '../../../src/provisioning/providers/s3-tables-provider.js';
import { S3VectorsProvider } from '../../../src/provisioning/providers/s3-vectors-provider.js';
import { BudgetsBudgetProvider } from '../../../src/provisioning/providers/budgets-budget-provider.js';
import { WAFv2WebACLProvider } from '../../../src/provisioning/providers/wafv2-provider.js';
import { KMSProvider } from '../../../src/provisioning/providers/kms-provider.js';

const REGION = 'us-east-1';
const ACCOUNT = '123456789012';
const BUCKET_ARN = `arn:aws:s3tables:${REGION}:${ACCOUNT}:bucket/my-table-bucket`;
const WEB_ACL_ARN = `arn:aws:wafv2:${REGION}:${ACCOUNT}:regional/webacl/my-acl/abc-123`;

function awsError(name: string): Error {
  return Object.assign(new Error(`${name} raised`), { name });
}

/** Answer each command by its class name; a GetCallerIdentity always answers the account. */
function respond(answer: unknown): void {
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof GetCallerIdentityCommand) return Promise.resolve({ Account: ACCOUNT });
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  });
}

/** The one non-STS command sent. */
function sentCommand(): { input: unknown } {
  const calls = mockSend.mock.calls
    .map((call) => call[0] as { input: unknown })
    .filter((command) => !(command instanceof GetCallerIdentityCommand));
  expect(calls).toHaveLength(1);
  return calls[0]!;
}

function read(
  provider: ResourceProvider,
  physicalId: string,
  resourceType: string
): Promise<boolean | undefined> {
  return provider.readResourceAbsence!(physicalId, resourceType, { expectedRegion: REGION });
}

interface Case {
  type: string;
  make: () => ResourceProvider;
  id: string;
  command: new (...args: never[]) => unknown;
  input: unknown;
  notFound: string[];
  found: unknown;
  regional: boolean;
  malformed: string[];
  otherType: string;
}

const CASES: Case[] = [
  {
    type: 'AWS::CloudFront::Distribution',
    make: () => new CloudFrontDistributionProvider(),
    id: 'E2ABCDEF123456',
    command: GetDistributionCommand,
    input: { Id: 'E2ABCDEF123456' },
    notFound: ['NoSuchDistribution'],
    found: { Distribution: { Id: 'E2ABCDEF123456' } },
    regional: false,
    malformed: ['', '***', `arn:aws:cloudfront::${ACCOUNT}:distribution/E2ABCDEF123456`],
    otherType: 'AWS::CloudFront::OriginAccessControl',
  },
  {
    type: 'AWS::CloudFront::OriginAccessControl',
    make: () => new CloudFrontOACProvider(),
    id: 'E1OACID12345',
    command: GetOriginAccessControlCommand,
    input: { Id: 'E1OACID12345' },
    notFound: ['NoSuchOriginAccessControl'],
    found: { OriginAccessControl: { Id: 'E1OACID12345' } },
    regional: false,
    malformed: ['', '***', 'e1oac lower'],
    otherType: 'AWS::CloudFront::Distribution',
  },
  {
    type: 'AWS::CloudFront::CloudFrontOriginAccessIdentity',
    make: () => new CloudFrontOAIProvider(),
    id: 'E3OAIID12345',
    command: GetCloudFrontOriginAccessIdentityCommand,
    input: { Id: 'E3OAIID12345' },
    notFound: ['NoSuchCloudFrontOriginAccessIdentity'],
    found: { CloudFrontOriginAccessIdentity: { Id: 'E3OAIID12345' } },
    regional: false,
    malformed: ['', '***'],
    otherType: 'AWS::CloudFront::Distribution',
  },
  {
    type: 'AWS::Route53::RecordSet',
    make: () => new Route53Provider(),
    id: 'Z0123456789ABC|www.example.com|A',
    command: ListResourceRecordSetsCommand,
    input: {
      HostedZoneId: 'Z0123456789ABC',
      StartRecordName: 'www.example.com.',
      StartRecordType: 'A',
      MaxItems: 1,
    },
    notFound: ['NoSuchHostedZone'],
    found: { ResourceRecordSets: [{ Name: 'www.example.com.', Type: 'A' }] },
    regional: false,
    malformed: [
      '',
      'www.example.com',
      'Z0123456789ABC|www.example.com',
      '***|www.example.com|A',
      'Z0123456789ABC|a b.example.com|A',
      'Z0123456789ABC|www.example.com|***',
    ],
    otherType: 'AWS::Route53::HostedZone',
  },
  {
    type: 'AWS::Route53::RecordSetGroup',
    make: () => new Route53Provider(),
    id: 'Z0123456789ABC|MyStack-MyGroup-ABC123',
    command: GetHostedZoneCommand,
    input: { Id: 'Z0123456789ABC' },
    notFound: ['NoSuchHostedZone'],
    // A live zone does not show the group's records: never `false`, only unknown.
    found: { HostedZone: { Id: '/hostedzone/Z0123456789ABC' } },
    regional: false,
    malformed: ['', 'MyStack-MyGroup-ABC123', '***|MyStack-MyGroup-ABC123', 'Z0123|a|b'],
    otherType: 'AWS::Route53::HostedZone',
  },
  {
    type: 'AWS::S3::BucketPolicy',
    make: () => new S3BucketPolicyProvider(),
    id: 'my-bucket',
    command: GetBucketPolicyCommand,
    input: { Bucket: 'my-bucket' },
    notFound: ['NoSuchBucketPolicy', 'NoSuchBucket'],
    found: { Policy: '{"Statement":[]}' },
    regional: false,
    malformed: ['', '***', 'My_Bucket', `arn:aws:s3:::my-bucket`],
    otherType: 'AWS::S3::Bucket',
  },
  {
    type: 'AWS::S3Express::DirectoryBucket',
    make: () => new S3DirectoryBucketProvider(),
    id: 'my-dir--use1-az4--x-s3',
    command: HeadBucketCommand,
    input: { Bucket: 'my-dir--use1-az4--x-s3' },
    notFound: ['NotFound', 'NoSuchBucket'],
    found: {},
    regional: true,
    malformed: ['', '***', 'my-dir', 'my-dir--x-s3'],
    otherType: 'AWS::S3::Bucket',
  },
  {
    type: 'AWS::S3Tables::TableBucket',
    make: () => new S3TablesProvider(),
    id: BUCKET_ARN,
    command: GetTableBucketCommand,
    input: { tableBucketARN: BUCKET_ARN },
    notFound: ['NotFoundException'],
    found: { arn: BUCKET_ARN },
    regional: true,
    malformed: [
      '',
      'my-table-bucket',
      `${BUCKET_ARN}|ns`,
      `arn:aws:s3tables:eu-west-1:${ACCOUNT}:bucket/my-table-bucket`,
    ],
    otherType: 'AWS::S3Tables::Namespace',
  },
  {
    type: 'AWS::S3Tables::Namespace',
    make: () => new S3TablesProvider(),
    id: `${BUCKET_ARN}|my_ns`,
    command: GetNamespaceCommand,
    input: { tableBucketARN: BUCKET_ARN, namespace: 'my_ns' },
    notFound: ['NotFoundException'],
    found: { namespace: ['my_ns'] },
    regional: true,
    malformed: [BUCKET_ARN, `${BUCKET_ARN}|***`, `${BUCKET_ARN}|my_ns|t`, `x|my_ns`],
    otherType: 'AWS::S3Tables::Table',
  },
  {
    type: 'AWS::S3Tables::Table',
    make: () => new S3TablesProvider(),
    id: `${BUCKET_ARN}|my_ns|my_table`,
    command: GetTableCommand,
    input: { tableBucketARN: BUCKET_ARN, namespace: 'my_ns', name: 'my_table' },
    notFound: ['NotFoundException'],
    found: { name: 'my_table' },
    regional: true,
    malformed: [`${BUCKET_ARN}|my_ns`, `${BUCKET_ARN}|my_ns|***`, `${BUCKET_ARN}|my_ns|t|x`],
    otherType: 'AWS::S3Tables::TableBucket',
  },
  {
    type: 'AWS::S3Vectors::VectorBucket',
    make: () => new S3VectorsProvider(),
    id: 'my-vectors',
    command: GetVectorBucketCommand,
    input: { vectorBucketName: 'my-vectors' },
    notFound: ['NotFoundException'],
    found: { vectorBucket: { vectorBucketName: 'my-vectors' } },
    regional: true,
    malformed: ['', '***', `arn:aws:s3vectors:${REGION}:${ACCOUNT}:bucket/my-vectors`],
    otherType: 'AWS::S3Vectors::Index',
  },
  {
    type: 'AWS::Budgets::Budget',
    make: () => new BudgetsBudgetProvider(),
    id: 'my-budget',
    command: DescribeBudgetCommand,
    input: { AccountId: ACCOUNT, BudgetName: 'my-budget' },
    notFound: ['NotFoundException'],
    found: { Budget: { BudgetName: 'my-budget' } },
    regional: false,
    malformed: ['', '***', 'a:b'],
    otherType: 'AWS::Budgets::BudgetsAction',
  },
  {
    type: 'AWS::WAFv2::WebACL',
    make: () => new WAFv2WebACLProvider(),
    id: WEB_ACL_ARN,
    command: GetWebACLCommand,
    input: { Name: 'my-acl', Id: 'abc-123', Scope: 'REGIONAL' },
    notFound: ['WAFNonexistentItemException'],
    found: { WebACL: { ARN: WEB_ACL_ARN } },
    regional: true,
    malformed: [
      '',
      'my-acl|abc-123|REGIONAL',
      `arn:aws:wafv2:eu-west-1:${ACCOUNT}:regional/webacl/my-acl/abc-123`,
    ],
    otherType: 'AWS::WAFv2::IPSet',
  },
  {
    type: 'AWS::KMS::Alias',
    make: () => new KMSProvider(),
    id: 'alias/my-key',
    command: DescribeKeyCommand,
    input: { KeyId: 'alias/my-key' },
    notFound: ['NotFoundException'],
    found: { KeyMetadata: { KeyId: '1234abcd-12ab-34cd-56ef-1234567890ab' } },
    regional: true,
    malformed: ['', 'my-key', 'alias/***', 'alias/aws/s3'],
    otherType: 'AWS::KMS::Key',
  },
];

beforeEach(() => {
  clientState.region = REGION;
});

describe.each(CASES)('readResourceAbsence: $type', (c) => {
  it.each(c.notFound)('reads %s on the exact id as gone', async (name) => {
    respond(awsError(name));
    await expect(read(c.make(), c.id, c.type)).resolves.toBe(true);
    const command = sentCommand();
    expect(command).toBeInstanceOf(c.command);
    expect(command.input).toEqual(c.input);
  });

  it('a found item is not gone', async () => {
    respond(c.found);
    const expected = c.type === 'AWS::Route53::RecordSetGroup' ? undefined : false;
    await expect(read(c.make(), c.id, c.type)).resolves.toBe(expected);
  });

  it.each(['InternalFailure', 'ValidationException', 'AccessDenied', 'ThrottlingException'])(
    '%s is never gone',
    async (name) => {
      respond(awsError(name));
      await expect(read(c.make(), c.id, c.type)).rejects.toThrow(`${name} raised`);
    }
  );

  it.each(c.malformed)('reads nothing for the id %j', async (id) => {
    respond(awsError(c.notFound[0]!));
    await expect(read(c.make(), id, c.type)).resolves.toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('reads nothing for another type', async () => {
    respond(awsError(c.notFound[0]!));
    await expect(read(c.make(), c.id, c.otherType)).resolves.toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });

  if (c.regional) {
    it('reads nothing when the client is in another region', async () => {
      clientState.region = 'eu-west-1';
      respond(awsError(c.notFound[0]!));
      await expect(read(c.make(), c.id, c.type)).resolves.toBeUndefined();
      expect(mockSend).not.toHaveBeenCalled();
    });
  } else {
    it('a global namespace answers the same from any client region', async () => {
      clientState.region = 'eu-west-1';
      respond(awsError(c.notFound[0]!));
      await expect(read(c.make(), c.id, c.type)).resolves.toBe(true);
    });
  }
});

describe('Route 53 record set listing', () => {
  const ZONE = 'Z0123456789ABC';
  const list = (records: unknown[], truncated = false): void =>
    respond({ ResourceRecordSets: records, IsTruncated: truncated });

  it('an empty listing from the record on is gone', async () => {
    list([]);
    await expect(
      read(new Route53Provider(), `${ZONE}|www.example.com|A`, 'AWS::Route53::RecordSet')
    ).resolves.toBe(true);
  });

  it('a listing starting at another name or type is gone', async () => {
    list([{ Name: 'xyz.example.com.', Type: 'A' }], true);
    await expect(
      read(new Route53Provider(), `${ZONE}|www.example.com|A`, 'AWS::Route53::RecordSet')
    ).resolves.toBe(true);
    mockSend.mockReset();
    list([{ Name: 'www.example.com.', Type: 'AAAA' }], true);
    await expect(
      read(new Route53Provider(), `${ZONE}|www.example.com|A`, 'AWS::Route53::RecordSet')
    ).resolves.toBe(true);
  });

  it('a record of the name + type under any SetIdentifier is not gone', async () => {
    list([{ Name: 'www.example.com.', Type: 'A', SetIdentifier: 'blue' }], true);
    await expect(
      read(new Route53Provider(), `${ZONE}|WWW.Example.com|A`, 'AWS::Route53::RecordSet')
    ).resolves.toBe(false);
  });

  it('a wildcard record is asked at its stored spelling and found under it', async () => {
    list([{ Name: '\\052.example.com.', Type: 'CNAME' }]);
    await expect(
      read(new Route53Provider(), `${ZONE}|*.example.com|CNAME`, 'AWS::Route53::RecordSet')
    ).resolves.toBe(false);
    expect(sentCommand().input).toMatchObject({ StartRecordName: '\\052.example.com.' });
  });

  it('an empty but truncated page is unknown', async () => {
    list([], true);
    await expect(
      read(new Route53Provider(), `${ZONE}|www.example.com|A`, 'AWS::Route53::RecordSet')
    ).resolves.toBeUndefined();
  });
});

describe('WAFv2 CLOUDFRONT scope', () => {
  it('asks the CLOUDFRONT scope for a global ARN', async () => {
    const arn = `arn:aws:wafv2:${REGION}:${ACCOUNT}:global/webacl/cf-acl/def-456`;
    respond(awsError('WAFNonexistentItemException'));
    await expect(read(new WAFv2WebACLProvider(), arn, 'AWS::WAFv2::WebACL')).resolves.toBe(true);
    expect(sentCommand().input).toEqual({ Name: 'cf-acl', Id: 'def-456', Scope: 'CLOUDFRONT' });
  });
});

describe('a found item under another id is unknown', () => {
  it('CloudFront Distribution answering another Id', async () => {
    respond({ Distribution: { Id: 'EOTHER' } });
    await expect(
      read(new CloudFrontDistributionProvider(), 'E2ABCDEF123456', 'AWS::CloudFront::Distribution')
    ).resolves.toBeUndefined();
  });

  it('a bucket policy read that succeeds with no Policy string is unknown', async () => {
    respond({});
    await expect(
      read(new S3BucketPolicyProvider(), 'my-bucket', 'AWS::S3::BucketPolicy')
    ).resolves.toBeUndefined();
  });

  it('a bucket in another region answers a redirect, never gone', async () => {
    respond(awsError('PermanentRedirect'));
    await expect(
      read(new S3BucketPolicyProvider(), 'my-bucket', 'AWS::S3::BucketPolicy')
    ).rejects.toThrow('PermanentRedirect raised');
  });
});
