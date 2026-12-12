/**
 * go-to-k/cdkd#8092: every SDK provider guard built on
 * `immutable-property-guard.ts`, driven through the provider's REAL
 * `update()` over the guard's whole input space: change × removal × addition,
 * each at a value apart from the AWS default and (where the guard names one)
 * AT it, on the template path and on a state-borne bag.
 *
 * The defect: a guard comparing only when BOTH sides declared the key let a
 * template REMOVAL through, so `update()` exited 0 while AWS kept the value
 * it was created with and the state recorded the key as gone. The diff plans
 * most of these removals as replacements, so the guard is the backstop for
 * whatever reaches `update()` in place anyway (a rollback revert, `cdkd drift
 * --revert`, a replacement rule that keeps a removal in place).
 *
 * The population is the guard tables the providers export, and the last
 * block asserts every provider source importing the helper has a row here.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));

/** Every `*Client` export of an SDK module answers `send` with `mockSend`. */
function sdkClientsMock() {
  return async (importOriginal: () => Promise<unknown>) => {
    const orig = (await importOriginal()) as Record<string, unknown>;
    const out: Record<string, unknown> = { ...orig };
    for (const [name, value] of Object.entries(orig)) {
      if (name.endsWith('Client') && typeof value === 'function') {
        out[name] = vi.fn(function () {
          return {
            send: mockSend,
            config: { region: () => Promise.resolve('us-east-1') },
            destroy: () => undefined,
          };
        });
      }
    }
    return out;
  };
}

vi.mock('@aws-sdk/client-appsync', sdkClientsMock());
vi.mock('@aws-sdk/client-apigatewayv2', sdkClientsMock());
vi.mock('@aws-sdk/client-dynamodb', sdkClientsMock());
vi.mock('@aws-sdk/client-pipes', sdkClientsMock());
vi.mock('@aws-sdk/client-ec2', sdkClientsMock());
vi.mock('@aws-sdk/client-efs', sdkClientsMock());
vi.mock('@aws-sdk/client-s3', sdkClientsMock());
vi.mock('@aws-sdk/client-ssm', sdkClientsMock());
vi.mock('@aws-sdk/client-ecs', sdkClientsMock());
vi.mock('@aws-sdk/client-sts', sdkClientsMock());

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  const client = { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } };
  return {
    ...orig,
    getAwsClients: () =>
      new Proxy(
        {},
        {
          get: (_t, prop) => (prop === 'region' ? 'us-east-1' : client),
        }
      ),
  };
});

import type { ImmutableProperty } from '../../../src/provisioning/immutable-property-guard.js';
import type {
  CloudFormationTemplate,
  ResourceProvider,
  UpdateContext,
} from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { AppSyncProvider } from '../../../src/provisioning/providers/appsync-provider.js';
import { GRAPHQL_API_IMMUTABLE_PROPERTIES } from '../../../src/provisioning/providers/appsync/create-update.js';
import { ApiGatewayV2Provider } from '../../../src/provisioning/providers/apigatewayv2-provider.js';
import { APIGWV2_API_IMMUTABLE_PROPERTIES } from '../../../src/provisioning/providers/apigatewayv2/api.js';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { GLOBAL_TABLE_IMMUTABLE_PROPERTIES } from '../../../src/provisioning/providers/dynamodb-globaltable/update.js';
import { PipesPipeProvider } from '../../../src/provisioning/providers/pipes-provider.js';
import { PIPE_IMMUTABLE_PROPERTIES } from '../../../src/provisioning/providers/pipes/update.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { SUBNET_IMMUTABLE_PROPERTIES } from '../../../src/provisioning/providers/ec2/subnet.js';
import { EFSProvider } from '../../../src/provisioning/providers/efs-provider.js';
import { EFS_FILE_SYSTEM_IMMUTABLE_PROPERTIES } from '../../../src/provisioning/providers/efs/file-system.js';
import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import { S3_BUCKET_IMMUTABLE_PROPERTIES } from '../../../src/provisioning/providers/s3-bucket/update-delete.js';
import {
  SSMDocumentProvider,
  SSM_DOCUMENT_IMMUTABLE_PROPERTIES,
} from '../../../src/provisioning/providers/ssm-document-provider.js';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import { ECS_SERVICE_IMMUTABLE_PROPERTIES } from '../../../src/provisioning/providers/ecs/service-update.js';

/** A value of `key` that is neither the other sample nor the AWS default. */
type Samples = Record<string, readonly [unknown, unknown]>;

interface GuardRow {
  /** The provider source holding the guard, relative to src/provisioning/providers. */
  source: string;
  type: string;
  provider: () => ResourceProvider;
  physicalId: string;
  /** Properties every case carries, none of them a guarded key. */
  base: Record<string, unknown>;
  specs: readonly ImmutableProperty[];
  /** Two distinct non-default values per guarded key. */
  samples: Samples;
  /** Matches the guard's refusal message. */
  refusal: RegExp;
  /**
   * Keys whose change the guard compares against something other than the
   * previous side (S3 compares a declared name with the physical id), so only
   * the removal arm is driven here.
   */
  removalOnly?: ReadonlySet<string>;
}

const ROWS: GuardRow[] = [
  {
    source: 'appsync/create-update.ts',
    type: 'AWS::AppSync::GraphQLApi',
    provider: () => new AppSyncProvider(),
    physicalId: 'api-1',
    base: { Name: 'api', AuthenticationType: 'API_KEY' },
    specs: GRAPHQL_API_IMMUTABLE_PROPERTIES,
    samples: { ApiType: ['MERGED', 'OTHER'], Visibility: ['PRIVATE', 'OTHER'] },
    refusal: /GraphqlApi\.\w+ is immutable/,
  },
  {
    source: 'apigatewayv2/api.ts',
    type: 'AWS::ApiGatewayV2::Api',
    provider: () => new ApiGatewayV2Provider(),
    physicalId: 'api-1',
    base: { Name: 'api' },
    specs: APIGWV2_API_IMMUTABLE_PROPERTIES,
    samples: { ProtocolType: ['WEBSOCKET', 'OTHER'] },
    refusal: /ProtocolType is immutable/,
  },
  {
    source: 'dynamodb-globaltable/update.ts',
    type: 'AWS::DynamoDB::GlobalTable',
    provider: () => new DynamoDBGlobalTableProvider(),
    physicalId: 'table-a',
    base: {
      AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
      Replicas: [{ Region: 'us-east-1' }],
      BillingMode: 'PAY_PER_REQUEST',
    },
    specs: GLOBAL_TABLE_IMMUTABLE_PROPERTIES,
    samples: {
      TableName: ['table-a', 'table-b'],
      KeySchema: [
        [{ AttributeName: 'pk', KeyType: 'HASH' }],
        [{ AttributeName: 'sk', KeyType: 'HASH' }],
      ],
    },
    refusal: /(TableName|KeySchema) is immutable on AWS::DynamoDB::GlobalTable/,
  },
  {
    source: 'pipes/update.ts',
    type: 'AWS::Pipes::Pipe',
    provider: () => new PipesPipeProvider(),
    physicalId: 'pipe-a',
    base: {
      Target: 'arn:aws:sqs:us-east-1:123456789012:t',
      RoleArn: 'arn:aws:iam::123456789012:role/r',
    },
    specs: PIPE_IMMUTABLE_PROPERTIES,
    samples: {
      Name: ['pipe-a', 'pipe-b'],
      Source: ['arn:aws:sqs:us-east-1:123456789012:a', 'arn:aws:sqs:us-east-1:123456789012:b'],
    },
    refusal: /(Name|Source) is create-only/,
  },
  {
    source: 'ec2/subnet.ts',
    type: 'AWS::EC2::Subnet',
    provider: () => new EC2Provider(),
    physicalId: 'subnet-1',
    base: {},
    specs: SUBNET_IMMUTABLE_PROPERTIES,
    samples: {
      VpcId: ['vpc-1', 'vpc-2'],
      CidrBlock: ['10.0.0.0/24', '10.0.1.0/24'],
      AvailabilityZone: ['us-east-1a', 'us-east-1b'],
      AvailabilityZoneId: ['use1-az1', 'use1-az2'],
      Ipv4IpamPoolId: ['ipam-pool-0a', 'ipam-pool-0b'],
      Ipv4NetmaskLength: [24, 25],
      Ipv6IpamPoolId: ['ipam-pool-0c', 'ipam-pool-0d'],
      Ipv6NetmaskLength: [64, 60],
      Ipv6Native: [true, true],
    },
    refusal: /\w+ is immutable in AWS/,
  },
  {
    source: 'efs/file-system.ts',
    type: 'AWS::EFS::FileSystem',
    provider: () => new EFSProvider(),
    physicalId: 'fs-1',
    base: {},
    specs: EFS_FILE_SYSTEM_IMMUTABLE_PROPERTIES,
    samples: {
      Encrypted: [true, true],
      KmsKeyId: ['arn:aws:kms:us-east-1:123456789012:key/a', 'arn:aws:kms:us-east-1:123456789012:key/b'],
      PerformanceMode: ['maxIO', 'maxIO2'],
      AvailabilityZoneName: ['us-east-1a', 'us-east-1b'],
    },
    refusal: /AWS EFS FileSystem \w+ is immutable on AWS/,
  },
  {
    source: 's3-bucket/update-delete.ts',
    type: 'AWS::S3::Bucket',
    provider: () => new S3BucketProvider(),
    physicalId: 'bucket-a',
    base: {},
    specs: S3_BUCKET_IMMUTABLE_PROPERTIES,
    samples: { BucketName: ['bucket-a', 'bucket-b'] },
    refusal: /BucketName .*cannot be changed after creation/,
    removalOnly: new Set(['BucketName']),
  },
  {
    source: 'ssm-document-provider.ts',
    type: 'AWS::SSM::Document',
    provider: () => new SSMDocumentProvider(),
    physicalId: 'doc-a',
    base: { Content: { schemaVersion: '2.2', mainSteps: [] } },
    specs: SSM_DOCUMENT_IMMUTABLE_PROPERTIES,
    samples: { Name: ['doc-a', 'doc-b'], DocumentType: ['Automation', 'Session'] },
    refusal: /a change to [\w, ]*(Name|DocumentType)[\w, ]* replaces the document/,
  },
  {
    source: 'ecs/service-update.ts',
    type: 'AWS::ECS::Service',
    provider: () => new ECSProvider(),
    physicalId: 'arn:aws:ecs:us-east-1:123456789012:service/c/svc-a',
    base: { Cluster: 'c', TaskDefinition: 'td:1' },
    specs: ECS_SERVICE_IMMUTABLE_PROPERTIES,
    samples: { ServiceName: ['svc-a', 'svc-b'] },
    refusal: /Cannot update ServiceName/,
  },
];

/** Whether `update()` refused with the row's guard message. */
async function refused(
  row: GuardRow,
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  context?: UpdateContext
): Promise<boolean> {
  try {
    await row.provider().update('L', row.physicalId, row.type, desired, previous, context);
    return false;
  } catch (error) {
    return row.refusal.test(error instanceof Error ? error.message : String(error));
  }
}

const READBACK: UpdateContext = { desiredFromAwsReadback: true };
const REPLAY: UpdateContext = { replayingState: true };

beforeEach(() => {
  mockSend.mockReset();
  // Any call past the guard surfaces as this sentinel, never as the refusal.
  mockSend.mockRejectedValue(new Error('REACHED_AWS'));
});

describe.each(ROWS)('$type immutable guards (go-to-k/cdkd#8092)', (row) => {
  const cases = row.specs.flatMap((spec) => {
    const [a, b] = row.samples[spec.key] ?? [];
    if (a === undefined) throw new Error(`no samples for ${row.type}.${spec.key}`);
    return [{ spec, a, b }];
  });

  it.each(cases)('refuses a REMOVAL of $spec.key on the template path', async ({ spec, a }) => {
    expect(await refused(row, { ...row.base }, { ...row.base, [spec.key]: a })).toBe(true);
  });

  it.each(cases)('refuses an ADDITION of $spec.key on the template path', async ({ spec, a }) => {
    if (row.removalOnly?.has(spec.key)) return;
    expect(await refused(row, { ...row.base, [spec.key]: a }, { ...row.base })).toBe(true);
  });

  it.each(cases.filter(({ a, b }) => JSON.stringify(a) !== JSON.stringify(b)))(
    'refuses a CHANGE of $spec.key',
    async ({ spec, a, b }) => {
      if (row.removalOnly?.has(spec.key)) return;
      expect(
        await refused(row, { ...row.base, [spec.key]: b }, { ...row.base, [spec.key]: a })
      ).toBe(true);
    }
  );

  it.each(cases)('passes an unchanged $spec.key', async ({ spec, a }) => {
    expect(
      await refused(row, { ...row.base, [spec.key]: a }, { ...row.base, [spec.key]: a })
    ).toBe(false);
  });

  it.each(cases)(
    'passes a $spec.key removal on a drift --revert read-back (an absent key can mean "not read back")',
    async ({ spec, a }) => {
      expect(await refused(row, { ...row.base }, { ...row.base, [spec.key]: a }, READBACK)).toBe(
        false
      );
    }
  );

  // The rollback revert's bag is a state record. `apigatewayv2/api.ts`
  // receives only the read-back flag from its dispatcher, so it refuses here
  // (a revert can only carry a removal a forward update applied, which the
  // guard now refuses).
  it.each(cases)('on a rollback revert, a $spec.key removal', async ({ spec, a }) => {
    const out = await refused(row, { ...row.base }, { ...row.base, [spec.key]: a }, REPLAY);
    expect(out).toBe(row.source === 'apigatewayv2/api.ts');
  });

  it.each(cases.filter(({ a, b }) => JSON.stringify(a) !== JSON.stringify(b)))(
    'refuses a CHANGE of $spec.key on a state-borne bag too',
    async ({ spec, a, b }) => {
      if (row.removalOnly?.has(spec.key)) return;
      const desired = { ...row.base, [spec.key]: b };
      const previous = { ...row.base, [spec.key]: a };
      expect(await refused(row, desired, previous, READBACK)).toBe(true);
    }
  );

  const defaulted = cases.filter(({ spec }) => spec.awsDefault !== undefined);
  if (defaulted.length > 0) {
    it.each(defaulted)(
      'passes a removal or addition of $spec.key AT the AWS default',
      async ({ spec }) => {
        const atDefault = { ...row.base, [spec.key]: spec.awsDefault };
        expect(await refused(row, { ...row.base }, atDefault)).toBe(false);
        expect(await refused(row, atDefault, { ...row.base })).toBe(false);
      }
    );
  }
});

/**
 * What the DIFF plans for each guarded removal today. A `replace` row means the
 * provider guard is a backstop the ordinary deploy never reaches; the guard
 * cases above pin what `update()` does when another path brings it there
 * anyway (rollback revert, `drift --revert`). A row that flips to an in-place
 * plan (a removal-arm change, go-to-k/cdkd#8079) fails here, so its guard's
 * refusal becomes the deploy's outcome on purpose, not by accident.
 */
describe('diff plan for each guarded removal (go-to-k/cdkd#8092)', () => {
  const cases = ROWS.flatMap((row) =>
    row.specs.map((spec) => ({ row, key: spec.key, a: row.samples[spec.key]![0] }))
  );

  /**
   * Removals the diff plans IN PLACE, so the provider's refusal is the
   * deploy's outcome. `KeySchema` is required by CloudFormation's GlobalTable
   * documentation, so a template without it is not one CloudFormation runs.
   */
  const IN_PLACE = new Set(['AWS::DynamoDB::GlobalTable#KeySchema']);

  it.each(cases)('$row.type removal of $key: the plan', async ({ row, key, a }) => {
    const state = {
      version: 16,
      stackName: 'S',
      region: 'us-east-1',
      resources: {
        R: {
          physicalId: row.physicalId,
          resourceType: row.type,
          properties: { ...row.base, [key]: a },
          attributes: {},
          dependencies: [],
        },
      },
      outputs: {},
      lastModified: 0,
    } as StackState;
    const template = {
      Resources: { R: { Type: row.type, Properties: { ...row.base } } },
    } as CloudFormationTemplate;
    const changes = await new DiffCalculator().calculateDiff(state, template, (v: unknown) =>
      Promise.resolve(v)
    );
    const change = changes.get('R');
    expect(change?.changeType).toBe('UPDATE');
    const row_ = change?.propertyChanges?.find((pc) => pc.path === key);
    expect(row_?.requiresReplacement).toBe(!IN_PLACE.has(`${row.type}#${key}`));
  });
});

describe('population (go-to-k/cdkd#8092)', () => {
  const root = join(__dirname, '../../../src/provisioning/providers');
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? walk(path) : path.endsWith('.ts') ? [path] : [];
    });

  it('every provider source using the immutable-property guard has a row', () => {
    const users = walk(root)
      .filter((path) => /from '[./]+immutable-property-guard\.js'/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(root, path))
      .sort();
    expect(users.length).toBeGreaterThanOrEqual(9);
    expect(users).toEqual([...new Set(ROWS.map((row) => row.source))].sort());
  });

  /**
   * The defect's commonest spelling, `if (a !== undefined && b !== undefined &&
   * ...) { throw ...`, in front of a refusal: a new guard written that way
   * skips a removal. Each remaining site is one a template cannot reach with
   * a removal (a REQUIRED property) or one that is not an immutable-property
   * guard. Calibrated on the pre-fix tree, where it also listed the AppSync,
   * ApiGatewayV2 Api, GlobalTable KeySchema, Subnet (2) and EFS guards.
   */
  const BOTH_SIDES_ONLY_ALLOWED: Record<string, string> = {
    'apigatewayv2/authorizer.ts': 'ApiId is required',
    'apigatewayv2/integration.ts': 'ApiId is required',
    'apigatewayv2/route.ts': 'ApiId is required',
    'apigatewayv2/stage.ts': 'ApiId is required',
    'dynamodb-table/table-settings.ts': 'a TTL attribute rename while enabled, not a create-only key',
    'ec2/igw-eip.ts': 'RouteTable / NetworkAcl VpcId is required',
  };

  it('no other refusal compares only when both sides declare the key', () => {
    const shape =
      /if \(\s*[^()]*? !== undefined &&\s*[^()]*? !== undefined &&[^{]*?\{\s*throw new (?:ResourceUpdateNotSupportedError|ProvisioningError)\(/s;
    const hits = walk(root)
      .filter((path) => shape.test(readFileSync(path, 'utf8')))
      .map((path) => relative(root, path))
      .sort();
    expect(hits).toEqual(Object.keys(BOTH_SIDES_ONLY_ALLOWED).sort());
  });
});
