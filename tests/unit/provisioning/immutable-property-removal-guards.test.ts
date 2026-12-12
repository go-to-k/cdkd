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

import {
  warnImmutablesKeptOnRevert,
  type ImmutableProperty,
} from '../../../src/provisioning/immutable-property-guard.js';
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
import { VPC_IMMUTABLE_PROPERTIES } from '../../../src/provisioning/providers/ec2/vpc.js';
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
  /** Other sources importing the helper for this type (EFS's dispatch wraps the update). */
  alsoSources?: readonly string[];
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
      Ipv6Native: [true, false],
    },
    refusal: /\w+ is immutable in AWS/,
  },
  {
    source: 'ec2/vpc.ts',
    type: 'AWS::EC2::VPC',
    provider: () => new EC2Provider(),
    physicalId: 'vpc-1',
    base: { CidrBlock: '10.0.0.0/16' },
    // Only the pool id goes through the shared guard; the other create-only
    // inputs are compared on every path, absent or not.
    specs: VPC_IMMUTABLE_PROPERTIES.filter((spec) => spec.key === 'Ipv4IpamPoolId'),
    samples: { Ipv4IpamPoolId: ['ipam-pool-0a', 'ipam-pool-0b'] },
    refusal: /Ipv4IpamPoolId can be set only when the VPC is created/,
  },
  {
    source: 'efs/file-system.ts',
    alsoSources: ['efs/core.ts'],
    type: 'AWS::EFS::FileSystem',
    provider: () => new EFSProvider(),
    physicalId: 'fs-1',
    base: {},
    specs: EFS_FILE_SYSTEM_IMMUTABLE_PROPERTIES,
    samples: {
      Encrypted: [true, false],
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
const PATHS: { name: string; context: UpdateContext }[] = [
  { name: 'drift --revert read-back', context: READBACK },
  { name: 'rollback revert', context: { replayingState: true } },
];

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

  // The state-borne paths: `drift --revert` (`desiredFromAwsReadback`) and a
  // rollback revert (`replayingState`). Each flag must reach the guard
  // through the provider's own dispatch (go-to-k/cdkd#8092: ApiGatewayV2 Api's
  // dropped `replayingState`), where an absent key can mean "not read back".
  const stateBorne = PATHS.flatMap((path) =>
    cases.flatMap((c) => [
      { ...c, path, move: 'removal' as const },
      { ...c, path, move: 'addition' as const },
    ])
  );
  it.each(stateBorne)(
    'passes a $spec.key $move on the $path.name path',
    async ({ spec, a, path, move }) => {
      const withKey = { ...row.base, [spec.key]: a };
      const desired = move === 'removal' ? { ...row.base } : withKey;
      const previous = move === 'removal' ? withKey : { ...row.base };
      expect(await refused(row, desired, previous, path.context)).toBe(false);
    }
  );

  it.each(
    PATHS.flatMap((path) =>
      cases.filter(({ a, b }) => JSON.stringify(a) !== JSON.stringify(b)).map((c) => ({ ...c, path }))
    )
  )('refuses a CHANGE of $spec.key on the $path.name path too', async ({ spec, a, b, path }) => {
    if (row.removalOnly?.has(spec.key)) return;
    const desired = { ...row.base, [spec.key]: b };
    const previous = { ...row.base, [spec.key]: a };
    expect(await refused(row, desired, previous, path.context)).toBe(true);
  });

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

/** What a settle wait polls for, so an update completes; every other call answers `{}`. */
const SETTLED_ANSWERS: Record<string, unknown> = {
  DescribeTableCommand: { Table: { TableName: 'table-a', TableStatus: 'ACTIVE' } },
  UpdatePipeCommand: { LastModifiedTime: new Date(0) },
  DescribePipeCommand: { CurrentState: 'RUNNING' },
  DescribeServicesCommand: {
    services: [
      {
        status: 'ACTIVE',
        deployments: [{ status: 'PRIMARY', rolloutState: 'COMPLETED' }],
        runningCount: 0,
        desiredCount: 0,
      },
    ],
  },
};

/**
 * go-to-k/cdkd#8115: the state-borne removal arm above passes, but not
 * silently on `drift --revert`. A baseline omitting a guarded key that AWS's
 * read-back (the previous side) holds sends nothing for it and warns once that
 * the revert cannot reset it; the result is the provider's own, so the record
 * gains nothing AWS was not sent. On a rollback revert the diff runs BACKWARD:
 * the previous side is the forward record, whose key AWS never took, so the
 * restored record already matches AWS and nothing is warned or kept.
 * Driven through each provider's real `update()`, with each AWS call
 * answering what lets the update complete.
 */
describe.each(ROWS)('$type: a state-borne record omitting a guarded key (go-to-k/cdkd#8115)', (row) => {
  /** Run `update()` to completion, with the provider's warnings captured. */
  const run = async (
    desired: Record<string, unknown>,
    previous: Record<string, unknown>,
    context?: UpdateContext
  ) => {
    mockSend.mockImplementation((command: object) =>
      Promise.resolve(SETTLED_ANSWERS[command.constructor.name] ?? {})
    );
    const provider = row.provider();
    const logger = (provider as unknown as { logger: { warn: (m: string) => void } }).logger;
    const warn = vi.spyOn(logger, 'warn');
    try {
      const result = await provider.update('L', row.physicalId, row.type, desired, previous, context);
      return { result, warnings: warn.mock.calls.map(([m]) => String(m)) };
    } finally {
      warn.mockRestore();
    }
  };
  const keptLine = (key: string) =>
    new RegExp(`^${row.type} L: drift --revert cannot reset ${key}: AWS fixes it at creation`);
  const anyKeptLine = /drift --revert cannot reset /;

  const specCases = row.specs.map((spec) => ({ spec, a: row.samples[spec.key]![0] }));
  const cases = PATHS.flatMap((path) => specCases.map((c) => ({ ...c, path })));

  it.each(specCases)(
    'warns once on drift --revert when the baseline omits $spec.key, recording nothing new',
    async ({ spec, a }) => {
      const { result, warnings } = await run({ ...row.base }, { ...row.base, [spec.key]: a }, READBACK);
      expect(warnings.filter((w) => keptLine(spec.key).test(w))).toHaveLength(1);
      expect(warnings.filter((w) => anyKeptLine.test(w))).toHaveLength(1);
      expect(result.effectiveProperties?.[spec.key]).toBeUndefined();
    }
  );

  it.each(specCases)(
    'warns about nothing on a rollback revert whose forward record held $spec.key',
    async ({ spec, a }) => {
      const { result, warnings } = await run(
        { ...row.base },
        { ...row.base, [spec.key]: a },
        { replayingState: true }
      );
      expect(warnings.filter((w) => anyKeptLine.test(w))).toEqual([]);
      expect(result.effectiveProperties?.[spec.key]).toBeUndefined();
    }
  );

  it.each(cases)(
    'warns about nothing when the desired side declares $spec.key ($path.name)',
    async ({ spec, path, a }) => {
      const { warnings } = await run({ ...row.base, [spec.key]: a }, { ...row.base }, path.context);
      expect(warnings.filter((w) => anyKeptLine.test(w))).toEqual([]);
    }
  );

  const defaulted = specCases.filter(({ spec }) => spec.awsDefault !== undefined);
  if (defaulted.length > 0) {
    it.each(defaulted)(
      'warns about nothing when the read-back $spec.key is the AWS default',
      async ({ spec }) => {
        const { warnings } = await run(
          { ...row.base },
          { ...row.base, [spec.key]: spec.awsDefault },
          READBACK
        );
        expect(warnings.filter((w) => anyKeptLine.test(w))).toEqual([]);
      }
    );
  }
});

describe('warnImmutablesKeptOnRevert (go-to-k/cdkd#8115)', () => {
  const SPECS: ImmutableProperty[] = [{ key: 'K' }];
  const target = (warn: (m: string) => void, maskSecrets?: (t: string) => string) => ({
    resourceType: 'AWS::X::Y',
    logicalId: 'L',
    logger: { warn },
    maskSecrets,
  });
  const ok = { physicalId: 'p', wasReplaced: false };

  it.each([{ context: undefined }, { context: { replayingState: true } }])(
    'warns about nothing on the template path or a rollback revert ($context)',
    async ({ context }) => {
      const warn = vi.fn();
      const result = await warnImmutablesKeptOnRevert(SPECS, {}, { K: 'v' }, context, target(warn), () =>
        Promise.resolve(ok)
      );
      expect(result).toBe(ok);
      expect(warn).not.toHaveBeenCalled();
    }
  );

  it("returns the provider's result untouched and masks the line", async () => {
    const warn = vi.fn();
    const own = { ...ok, effectiveProperties: { A: 'narrowed' } };
    const result = await warnImmutablesKeptOnRevert(
      SPECS,
      { A: 'desired' },
      { K: 'v' },
      { desiredFromAwsReadback: true },
      target(warn, (t) => t.replace('AWS::X::Y', '***')),
      () => Promise.resolve(own)
    );
    expect(result).toBe(own);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/^\*\*\* L: drift --revert cannot reset K/);
    expect(warn.mock.calls[0]![0]).not.toContain('v;');
  });

  it('warns about nothing when the update replaced the resource, and rethrows a failure', async () => {
    const warn = vi.fn();
    const replaced = { ...ok, wasReplaced: true };
    const readback = { desiredFromAwsReadback: true };
    expect(
      await warnImmutablesKeptOnRevert(SPECS, {}, { K: 'v' }, readback, target(warn), () =>
        Promise.resolve(replaced)
      )
    ).toBe(replaced);
    await expect(
      warnImmutablesKeptOnRevert(SPECS, {}, { K: 'v' }, readback, target(warn), () =>
        Promise.reject(new Error('boom'))
      )
    ).rejects.toThrow('boom');
    expect(warn).not.toHaveBeenCalled();
  });
});

/**
 * What the DIFF plans for each guarded removal today. A `replace` row means the
 * provider guard is a backstop the ordinary deploy never reaches; the guard
 * cases above pin what `update()` does when another path brings it there
 * anyway (rollback revert, `drift --revert`). A row that flips to an in-place
 * plan (a removal-arm change, go-to-k/cdkd#8079) fails here, so its guard's
 * refusal becomes the deploy's outcome on purpose, not by accident.
 */
describe('diff plan for each guarded removal and addition (go-to-k/cdkd#8092)', () => {
  const cases = ROWS.flatMap((row) =>
    row.specs.map((spec) => ({ row, key: spec.key, a: row.samples[spec.key]![0] }))
  );

  /**
   * Moves the diff plans IN PLACE, so the provider's refusal is the
   * deploy's outcome. `KeySchema` is required by CloudFormation's GlobalTable
   * documentation, so a template without it is not one CloudFormation runs.
   */
  const IN_PLACE = new Set(['AWS::DynamoDB::GlobalTable#KeySchema']);
  // Planned in place on a REMOVAL only (the provider's update() refuses it, #8112 / #8113;
  // CloudFormation fails it); an addition still replaces.
  const REMOVAL_IN_PLACE = new Set([
    ...IN_PLACE,
    'AWS::AppSync::GraphQLApi#ApiType',
    'AWS::AppSync::GraphQLApi#Visibility',
  ]);

  const planOf = async (
    row: GuardRow,
    recorded: Record<string, unknown>,
    declared: Record<string, unknown>,
    key: string
  ): Promise<boolean | undefined> => {
    const state = {
      version: 16,
      stackName: 'S',
      region: 'us-east-1',
      resources: {
        R: {
          physicalId: row.physicalId,
          resourceType: row.type,
          properties: recorded,
          attributes: {},
          dependencies: [],
        },
      },
      outputs: {},
      lastModified: 0,
    } as StackState;
    const template = {
      Resources: { R: { Type: row.type, Properties: declared } },
    } as CloudFormationTemplate;
    const changes = await new DiffCalculator().calculateDiff(state, template, (v: unknown) =>
      Promise.resolve(v)
    );
    const change = changes.get('R');
    expect(change?.changeType).toBe('UPDATE');
    return change?.propertyChanges?.find((pc) => pc.path === key)?.requiresReplacement;
  };

  it.each(cases)('$row.type removal of $key: the plan', async ({ row, key, a }) => {
    const replaces = await planOf(row, { ...row.base, [key]: a }, { ...row.base }, key);
    expect(replaces).toBe(!REMOVAL_IN_PLACE.has(`${row.type}#${key}`));
  });

  it.each(cases)('$row.type addition of $key: the plan', async ({ row, key, a }) => {
    const replaces = await planOf(row, { ...row.base }, { ...row.base, [key]: a }, key);
    expect(replaces).toBe(!IN_PLACE.has(`${row.type}#${key}`));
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
    expect(users.length).toBeGreaterThanOrEqual(10);
    expect(users).toEqual(
      [...new Set(ROWS.flatMap((row) => [row.source, ...(row.alsoSources ?? [])]))].sort()
    );
  });

  /**
   * The defect's shape in front of a refusal: a condition (an `if` whose body
   * opens with the throw, or a `.filter` callback a throw follows) that gates
   * two operands on presence -- `a !== undefined && b !== undefined`, the
   * truthy `a && b &&`, or an `a === undefined || b === undefined` escape --
   * and then compares the same two. Calibrated on the pre-fix tree, where it
   * listed every `if` / `.filter` guard this PR migrated (AppSync,
   * ApiGatewayV2 Api, GlobalTable x2, Subnet x2, EFS, Pipes, ECS, VPC) beside
   * the rows below. The single-sided S3 / SSM spellings are covered by their
   * rows above, not by this scan. Each remaining hit, by file and count:
   */
  const BOTH_SIDES_ONLY_ALLOWED: Record<string, { hits: number; reason: string }> = {
    'apigatewayv2/authorizer.ts': { hits: 1, reason: 'ApiId is required' },
    'apigatewayv2/integration.ts': { hits: 1, reason: 'ApiId is required' },
    'apigatewayv2/route.ts': { hits: 1, reason: 'ApiId is required' },
    'apigatewayv2/stage.ts': { hits: 2, reason: 'ApiId and StageName are required' },
    'appsync/update-children.ts': {
      hits: 4,
      reason:
        'GraphQLSchema / ApiKey ApiId, DataSource ApiId + Name, Resolver ApiId + TypeName + FieldName are all required',
    },
    'dynamodb-table/table-settings.ts': {
      hits: 1,
      reason: 'a TTL attribute rename while enabled on both sides, not a create-only key',
    },
    'ec2/igw-eip.ts': { hits: 1, reason: 'RouteTable / NetworkAcl VpcId is required' },
    'firehose/update.ts': {
      hits: 1,
      reason:
        'a destination-type switch between two declared blocks; a removed destination block is refused before it',
    },
    'gamelift-game-server-group-provider.ts': {
      hits: 1,
      reason: 'GameServerGroupName is required',
    },
  };

  const esc = (x: string): string => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  /** Whether `cond` gates two operands on presence and then uses both again. */
  const bothSidesOnly = (raw: string): boolean => {
    const cond = raw.replace(/\s+/g, ' ');
    const operand = String.raw`[\w.?'[\]]+`;
    const gates: [RegExp, (op: string) => string][] = [
      [new RegExp(`(${operand}) !== undefined`, 'g'), (op) => `${op} !== undefined`],
      [
        new RegExp(
          String.raw`(${operand}) === undefined(?= \|\||\))|(?<=\|\| )(${operand})(?= === undefined)`,
          'g'
        ),
        (op) => `${op} === undefined`,
      ],
      [/(?<=^\s*|&& )(\w+)(?= &&)/g, (op) => `${op} &&`],
    ];
    for (const [find, clause] of gates) {
      const ops = [...new Set([...cond.matchAll(find)].map((m) => (m[1] ?? m[2])!))];
      if (ops.length < 2) continue;
      let rest = cond;
      for (const op of ops) rest = rest.split(clause(op)).join(' ');
      const used = (op: string): boolean =>
        new RegExp(`(^|[^\\w.'])${esc(op)}($|[^\\w'])`).test(rest);
      for (let i = 0; i < ops.length; i++) {
        for (let j = i + 1; j < ops.length; j++) if (used(ops[i]!) && used(ops[j]!)) return true;
      }
    }
    return false;
  };

  it('no other refusal compares only when both sides declare the key', () => {
    const refusal = String.raw`throw new (?:ResourceUpdateNotSupportedError|ProvisioningError)\(`;
    const ifGuard = new RegExp(
      String.raw`if \(((?:[^{};]|\{(?:[^{};]|\{[^{};]*\})*\})*?)\)\s*\{\s*` + refusal,
      'g'
    );
    const filterGuard = new RegExp(
      String.raw`\.filter\(\s*\(?\w+\)?\s*=>([^;]*?)\);[\s\S]{0,300}?` + refusal,
      'g'
    );
    const hits = Object.fromEntries(
      walk(root)
        .map((path): [string, number] => {
          const text = readFileSync(path, 'utf8');
          const n = [...text.matchAll(ifGuard), ...text.matchAll(filterGuard)].filter((m) =>
            bothSidesOnly(m[1]!)
          ).length;
          return [relative(root, path), n];
        })
        .filter(([, n]) => n > 0)
    );
    expect(hits).toEqual(
      Object.fromEntries(
        Object.entries(BOTH_SIDES_ONLY_ALLOWED).map(([file, { hits: n }]) => [file, n])
      )
    );
  });
});
