/**
 * go-to-k/cdkd#8667 -- the Cloud Control delete of a Cloud Control-recorded
 * record runs the SDK delete's steps around its delete call: the eleven rows
 * #8649's sweep left `gap` (an IAM role's mapping-interface wait and its own
 * holders, a group's own members, a mapping's registration for that wait, a
 * security group's Lambda interfaces, a VPC's IPAM release wait, the Cloud Map
 * namespaces' drain retry, an event bus's managed-rule wait, and the
 * table / vector bucket / ECR repository emptying under the SDK delete's
 * opt-ins).
 *
 * Generated over the population: no `sdk-coverage` row is left `gap`; every
 * `around` row, driven through `CloudControlProvider.delete` with nothing to
 * do, sends the Cloud Control delete alone and makes no other AWS call (the
 * performance rule); and no `around` type sits on a delete branch that skips
 * the dispatcher or would drop an identity-guard verdict. Then each row's
 * step, through the same entry point.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { ResourceState } from '../../../src/types/state.js';

const h = vi.hoisted(() => ({
  order: [] as string[],
  ccRegion: { value: 'us-east-1' },
  ec2Region: { value: '' as string },
  ccFailures: [] as Array<{ StatusMessage: string; ErrorCode: string }>,
  ccSend: vi.fn(),
  iamSend: vi.fn(),
  ec2Send: vi.fn(),
  ebSend: vi.fn(),
  ecrSend: vi.fn(),
  clientConfigs: [] as Array<{ name: string; region: unknown }>,
  roleSdkDelete: vi.fn(),
  groupSdkDelete: vi.fn(),
  eniCleanup: vi.fn(),
  ipamWait: vi.fn(),
  emptyTables: vi.fn(),
  emptyVectors: vi.fn(),
  roleEniWait: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: h.ccSend, config: { region: () => Promise.resolve(h.ccRegion.value) } },
    iam: { send: h.iamSend, config: { region: () => Promise.resolve(h.ccRegion.value) } },
    ec2: {
      send: h.ec2Send,
      config: { region: () => Promise.resolve(h.ec2Region.value || h.ccRegion.value) },
    },
  }),
}));
function fakeClient(name: string, send: ReturnType<typeof vi.fn>) {
  return class {
    send = send;
    destroy = vi.fn();
    constructor(config: { region?: unknown }) {
      h.clientConfigs.push({ name, region: config?.region });
    }
  };
}
vi.mock('@aws-sdk/client-eventbridge', async (orig) => ({
  ...(await orig<object>()),
  EventBridgeClient: fakeClient('eventbridge', h.ebSend),
}));
vi.mock('@aws-sdk/client-ecr', async (orig) => ({
  ...(await orig<object>()),
  ECRClient: fakeClient('ecr', h.ecrSend),
}));
vi.mock('@aws-sdk/client-s3tables', async (orig) => ({
  ...(await orig<object>()),
  S3TablesClient: fakeClient('s3tables', vi.fn()),
}));
vi.mock('@aws-sdk/client-s3vectors', async (orig) => ({
  ...(await orig<object>()),
  S3VectorsClient: fakeClient('s3vectors', vi.fn()),
}));
vi.mock('../../../src/provisioning/providers/iam-role-provider.js', async (orig) => ({
  ...(await orig<object>()),
  IAMRoleProvider: class {
    delete = h.roleSdkDelete;
  },
}));
vi.mock('../../../src/provisioning/providers/iam-user-group-provider.js', async (orig) => ({
  ...(await orig<object>()),
  IAMUserGroupProvider: class {
    delete = h.groupSdkDelete;
  },
}));
vi.mock('../../../src/provisioning/providers/ec2/lambda-eni-cleanup.js', async (orig) => ({
  ...(await orig<object>()),
  cleanupLambdaEnisInScope: h.eniCleanup,
}));
vi.mock('../../../src/provisioning/providers/ec2/vpc.js', async (orig) => ({
  ...(await orig<object>()),
  vpcIpamReleaseWaitWith: h.ipamWait,
}));
vi.mock('../../../src/provisioning/providers/s3-tables/table-bucket.js', async (orig) => ({
  ...(await orig<object>()),
  emptyTableBucket: h.emptyTables,
}));
vi.mock('../../../src/provisioning/providers/s3-vectors/empty.js', () => ({
  emptyVectorBucket: h.emptyVectors,
}));
vi.mock('../../../src/provisioning/esm-role-interface-wait.js', async (orig) => ({
  ...(await orig<object>()),
  waitForRoleMappingEnis: h.roleEniWait,
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => child),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { STICKY_CC_MIGRATION_EXEMPT } from '../../../src/provisioning/provider-registry/sticky-exempt.js';
import { SDK_PRE_DELETE_PARITY } from '../../../src/provisioning/cloud-control/sdk-pre-delete-parity.js';
import { vectorBucketNameOf } from '../../../src/provisioning/cloud-control/sdk-pre-delete-steps.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { CC_DELETE_IDENTITY_CHECKED_TYPES } from '../../../src/provisioning/cloud-control/delete-guards.js';
import { ccProtectionProperty } from '../../../src/provisioning/cc-protection-properties.js';
import { withStackRecords } from '../../../src/deployment/stack-records-scope.js';
import {
  pendingMappingsInRegion,
  resetPendingMappings,
} from '../../../src/provisioning/esm-role-interface-wait.js';
import type { DeleteContext } from '../../../src/provisioning/region-check.js';
import { RECORDED_IDENTITY_REREAD_DELAY_MS } from '../../../src/provisioning/recorded-identity.js';

/** The `sdk-coverage` rows allowed to stay `gap` (each with its tracked issue). */
const ALLOWED_GAPS: string[] = [];

const SDK_COVERAGE = [...STICKY_CC_MIGRATION_EXEMPT]
  .filter(([, entry]) => entry.mode === 'sdk-coverage')
  .map(([type]) => type);

const AROUND_TYPES = [...SDK_PRE_DELETE_PARITY]
  .filter(([, row]) => row.kind === 'cc-runs' && 'around' in row)
  .map(([type]) => type)
  .sort();

/** A record id of the type's Cloud Control identifier shape. */
const ID: Record<string, string> = {
  'AWS::EC2::SecurityGroup': 'sg-0123456789abcdef0',
  'AWS::EC2::VPC': 'vpc-0123456789abcdef0',
  'AWS::ECR::Repository': 'repo',
  'AWS::Events::EventBus': 'bus',
  'AWS::IAM::Group': 'group',
  'AWS::IAM::Role': 'role',
  'AWS::Lambda::EventSourceMapping': '0f6f9a1e-1111-2222-3333-444455556666',
  'AWS::S3Tables::TableBucket': 'arn:aws:s3tables:us-east-1:123456789012:bucket/tb',
  'AWS::S3Vectors::VectorBucket': 'arn:aws:s3vectors:us-east-1:123456789012:bucket/vb',
  'AWS::ServiceDiscovery::HttpNamespace': 'ns-1',
  'AWS::ServiceDiscovery::PrivateDnsNamespace': 'ns-2',
};

function newProvider(): CloudControlProvider {
  const provider = new CloudControlProvider();
  (provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = () =>
    Promise.resolve();
  return provider;
}

const NO_RECORDS = { live: () => [], survivors: () => [], removing: () => [] };

function del(
  type: string,
  properties: Record<string, unknown> = {},
  context: DeleteContext = {},
  view: Parameters<typeof withStackRecords>[0] = NO_RECORDS
) {
  return withStackRecords(view, () =>
    newProvider().delete('Res', ID[type] ?? 'id-1', type, properties, {
      expectedRegion: h.ccRegion.value,
      ...context,
    })
  );
}

const SQS_ARN = 'arn:aws:sqs:us-east-1:123456789012:q';
const MSK_ARN = 'arn:aws:kafka:us-east-1:123456789012:cluster/c/1';

beforeEach(() => {
  vi.clearAllMocks();
  resetPendingMappings();
  h.order.length = 0;
  h.ccFailures.length = 0;
  h.clientConfigs.length = 0;
  h.ccRegion.value = 'us-east-1';
  h.ec2Region.value = '';
  h.ccSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
    h.order.push(cmd.constructor.name);
    if (cmd.constructor.name === 'DeleteResourceCommand') {
      return { ProgressEvent: { RequestToken: 'tok' } };
    }
    if (cmd.constructor.name === 'GetResourceRequestStatusCommand') {
      const failure = h.ccFailures.shift();
      return {
        ProgressEvent:
          failure === undefined
            ? { OperationStatus: 'SUCCESS' }
            : { OperationStatus: 'FAILED', ...failure },
      };
    }
    return {};
  });
  for (const [name, send] of [
    ['iam', h.iamSend],
    ['ec2', h.ec2Send],
    ['eventbridge', h.ebSend],
    ['ecr', h.ecrSend],
  ] as const) {
    send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      h.order.push(`${name}:${cmd.constructor.name}`);
      return {};
    });
  }
  for (const [label, fn] of [
    ['roleSdkDelete', h.roleSdkDelete],
    ['groupSdkDelete', h.groupSdkDelete],
    ['eniCleanup', h.eniCleanup],
    ['ipamWait', h.ipamWait],
    ['emptyTables', h.emptyTables],
    ['emptyVectors', h.emptyVectors],
    ['roleEniWait', h.roleEniWait],
  ] as const) {
    fn.mockImplementation(async () => {
      h.order.push(label);
    });
  }
});

describe('the parity table has no unreviewed gap, and every around row is reachable (#8667)', () => {
  it('no sdk-coverage row is left gap outside the reviewed list', () => {
    const gaps = [...SDK_PRE_DELETE_PARITY]
      .filter(([, row]) => row.kind === 'gap')
      .map(([type]) => type);
    expect(gaps).toEqual(ALLOWED_GAPS);
    expect(SDK_COVERAGE.length).toBeGreaterThanOrEqual(60);
  });

  it('the around rows are exactly the eleven types the sweep found', () => {
    expect(AROUND_TYPES).toEqual(Object.keys(ID).sort());
  });

  it.each(AROUND_TYPES)(
    '%s: no protection flip nor identity guard routes it past the dispatcher',
    (type) => {
      expect(ccProtectionProperty(type)).toBeUndefined();
      expect(CC_DELETE_IDENTITY_CHECKED_TYPES.has(type)).toBe(false);
      expect(type).not.toBe('AWS::EC2::Instance');
    }
  );

  it.each(AROUND_TYPES)(
    '%s: with nothing to do, the Cloud Control delete alone is sent and no other AWS call is made',
    async (type) => {
      // An ESM record of a kind with no VPC interfaces registers nothing.
      const properties = type === 'AWS::Lambda::EventSourceMapping' ? { EventSourceArn: SQS_ARN } : {};
      await del(type, properties);
      expect(h.order.filter((call) => call === 'DeleteResourceCommand')).toHaveLength(1);
      expect(h.order.filter((call) => call.includes(':'))).toEqual([]);
      expect(
        [h.roleSdkDelete, h.groupSdkDelete, h.eniCleanup, h.ipamWait, h.emptyTables, h.emptyVectors, h.roleEniWait].every(
          (fn) => fn.mock.calls.length === 0
        )
      ).toBe(true);
      expect(pendingMappingsInRegion('us-east-1')).toEqual([]);
    }
  );
});

describe('each row runs its SDK step on the Cloud Control delete (#8667)', () => {
  it('IAM role: a recorded VPC mapping delete makes the role wait for its interfaces, by RoleId, before the delete', async () => {
    h.iamSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      h.order.push(`iam:${cmd.constructor.name}`);
      return { Role: { RoleId: 'AROAEXAMPLE' } };
    });
    await del('AWS::Lambda::EventSourceMapping', { EventSourceArn: MSK_ARN });
    expect(pendingMappingsInRegion('us-east-1')).toEqual(['Res']);
    h.order.length = 0;
    await del('AWS::IAM::Role');
    expect(h.roleEniWait).toHaveBeenCalledTimes(1);
    expect(h.roleEniWait.mock.calls[0]![0]).toMatchObject({ roleId: 'AROAEXAMPLE' });
    expect(h.order).toEqual([
      'iam:GetRoleCommand',
      'roleEniWait',
      'DeleteResourceCommand',
      'GetResourceRequestStatusCommand',
    ]);
  });

  it('IAM role: a role already gone waits for nothing and leaves the outcome to the delete', async () => {
    const { NoSuchEntityException } = await import('@aws-sdk/client-iam');
    h.iamSend.mockRejectedValue(new NoSuchEntityException({ message: 'gone', $metadata: {} }));
    await del('AWS::Lambda::EventSourceMapping', {});
    await del('AWS::IAM::Role');
    expect(h.roleEniWait).not.toHaveBeenCalled();
    expect(h.order).toContain('DeleteResourceCommand');
  });

  it.each([
    ['AWS::IAM::Role', 'roleSdkDelete'],
    ['AWS::IAM::Group', 'groupSdkDelete'],
  ] as const)(
    '%s: a delete-first that may strip its own holders goes to the SDK provider whole',
    async (type, label) => {
      const sdk = type === 'AWS::IAM::Role' ? h.roleSdkDelete : h.groupSdkDelete;
      await del(type, { Path: '/' }, { stackHoldersStillAttached: true });
      expect(h.order).toEqual([label]);
      expect(sdk.mock.calls[0]!.slice(0, 4)).toEqual(['Res', ID[type], type, { Path: '/' }]);
      expect(sdk.mock.calls[0]![4]).toMatchObject({ stackHoldersStillAttached: true });
    }
  );

  it('event source mapping: a kind that can hold VPC interfaces registers in the Cloud Control region; one that cannot does not', async () => {
    h.ccRegion.value = 'eu-west-1';
    await del('AWS::Lambda::EventSourceMapping', { EventSourceArn: SQS_ARN });
    expect(pendingMappingsInRegion('eu-west-1')).toEqual([]);
    for (const properties of [
      { EventSourceArn: MSK_ARN },
      { SelfManagedEventSource: { Endpoints: {} } },
      {}, // an unread kind registers, as the SDK delete's `unknown`
    ]) {
      resetPendingMappings();
      h.order.length = 0;
      await del('AWS::Lambda::EventSourceMapping', properties);
      expect(pendingMappingsInRegion('eu-west-1')).toEqual(['Res']);
      expect(h.order[0]).toBe('DeleteResourceCommand');
    }
  });

  it('security group: in a stack holding a VPC Lambda function or mapping, its Lambda interfaces are cleaned before the delete', async () => {
    const owners: Array<[string, Record<string, unknown>]> = [
      ['AWS::Lambda::Function', { VpcConfig: { SecurityGroupIds: ['sg-1'], SubnetIds: ['subnet-1'] } }],
      ['AWS::Lambda::EventSourceMapping', { EventSourceArn: MSK_ARN }],
    ];
    for (const [owner, properties] of owners) {
      h.order.length = 0;
      h.eniCleanup.mockClear();
      const records = () =>
        [['Fn', { physicalId: 'f', resourceType: owner, properties }]] as unknown as Array<
          [string, ResourceState]
        >;
      await del('AWS::EC2::SecurityGroup', {}, {}, { live: records, survivors: records, removing: () => [] });
      expect(h.eniCleanup).toHaveBeenCalledTimes(1);
      const [client, , , scope] = h.eniCleanup.mock.calls[0]!;
      expect(await client.config.region()).toBe('us-east-1');
      expect(scope).toEqual({ name: 'group-id', id: ID['AWS::EC2::SecurityGroup'] });
      expect(h.order.indexOf('eniCleanup')).toBeLessThan(h.order.indexOf('DeleteResourceCommand'));
    }
  });

  it('security group: the cleanup repeats, spaced, until no Lambda interface is left; a run that deleted a VPC mapping cleans with no records', async () => {
    h.eniCleanup.mockImplementationOnce(async () => {
      h.order.push('eniCleanup');
      return 2;
    });
    h.eniCleanup.mockImplementationOnce(async () => {
      h.order.push('eniCleanup');
      return 0;
    });
    // No stack records (a rollback dropped them): the run's mapping delete gates it.
    await del('AWS::Lambda::EventSourceMapping', { EventSourceArn: MSK_ARN });
    h.order.length = 0;
    await del('AWS::EC2::SecurityGroup');
    expect(h.order.filter((c) => c === 'eniCleanup')).toHaveLength(2);
    expect(h.order.lastIndexOf('eniCleanup')).toBeLessThan(h.order.indexOf('DeleteResourceCommand'));
  });

  it('security group: a function outside a VPC or an SQS mapping makes no cleanup call', async () => {
    for (const [owner, properties] of [
      ['AWS::Lambda::Function', {}],
      ['AWS::Lambda::EventSourceMapping', { EventSourceArn: SQS_ARN }],
    ] as const) {
      const records = () =>
        [['Fn', { physicalId: 'f', resourceType: owner, properties }]] as unknown as Array<
          [string, ResourceState]
        >;
      await del('AWS::EC2::SecurityGroup', {}, {}, { live: records, survivors: records, removing: () => [] });
    }
    expect(h.eniCleanup).not.toHaveBeenCalled();
  });

  it('security group: the handler\'s dependent-object refusal cleans, then re-sends the delete once', async () => {
    const DEPENDENT = {
      StatusMessage:
        'resource sg-0123456789abcdef0 has a dependent object (Service: Ec2, Status Code: 400)',
      ErrorCode: 'ResourceConflict',
    };
    h.ccFailures.push(DEPENDENT);
    await del('AWS::EC2::SecurityGroup');
    expect(h.order.filter((c) => c === 'DeleteResourceCommand')).toHaveLength(2);
    expect(h.order.indexOf('eniCleanup')).toBeGreaterThan(h.order.indexOf('DeleteResourceCommand'));
    h.order.length = 0;
    h.ccFailures.push(DEPENDENT, DEPENDENT);
    await expect(del('AWS::EC2::SecurityGroup')).rejects.toThrow(/dependent object/);
    expect(h.order.filter((c) => c === 'DeleteResourceCommand')).toHaveLength(2);
  });

  it('security group and VPC: an EC2 client in another region than Cloud Control\'s is refused before any call', async () => {
    h.ec2Region.value = 'eu-west-1';
    const records = () =>
      [['Esm', { physicalId: 'e', resourceType: 'AWS::Lambda::EventSourceMapping', properties: { EventSourceArn: MSK_ARN } }]] as unknown as Array<[string, ResourceState]>;
    await expect(
      del('AWS::EC2::SecurityGroup', {}, {}, { live: records, survivors: records, removing: () => [] })
    ).rejects.toThrow(/Refusing to delete/);
    expect(h.eniCleanup).not.toHaveBeenCalled();
    expect(h.order).not.toContain('DeleteResourceCommand');
    await expect(del('AWS::EC2::VPC', { Ipv4IpamPoolId: 'ipam-pool-0123456789abcdef0' })).rejects.toThrow(
      /Refusing to delete/
    );
    expect(h.ipamWait).not.toHaveBeenCalled();
  });

  it('IAM: an unresolvable Cloud Control region refuses the hand-off; a failed GetRole stops the role delete', async () => {
    h.ccRegion.value = '';
    await expect(del('AWS::IAM::Group', {}, { stackHoldersStillAttached: true })).rejects.toThrow(
      /could not\s+resolve/
    );
    expect(h.groupSdkDelete).not.toHaveBeenCalled();
    h.ccRegion.value = 'us-east-1';
    await del('AWS::Lambda::EventSourceMapping', {});
    h.order.length = 0;
    h.iamSend.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
    await expect(del('AWS::IAM::Role')).rejects.toThrow('denied');
    expect(h.roleEniWait).not.toHaveBeenCalled();
    expect(h.order).not.toContain('DeleteResourceCommand');
  });

  it('VPC: a recorded IPAM pool waits for the release after the delete', async () => {
    await del('AWS::EC2::VPC', { Ipv4IpamPoolId: 'ipam-pool-0123456789abcdef0' });
    expect(h.ipamWait).toHaveBeenCalledTimes(1);
    const call = h.ipamWait.mock.calls[0]!;
    expect(call[1]).toBe(ID['AWS::EC2::VPC']);
    expect(await call[0].ec2Client.config.region()).toBe('us-east-1');
    expect(h.order.indexOf('ipamWait')).toBeGreaterThan(h.order.indexOf('DeleteResourceCommand'));
  });

  it.each(['AWS::ServiceDiscovery::HttpNamespace', 'AWS::ServiceDiscovery::PrivateDnsNamespace'])(
    '%s: the delete is re-sent while services drain; another failure is not',
    async (type) => {
      h.ccFailures.push({
        StatusMessage:
          'Namespace has associated services; delete the services before deleting the namespace (Service: ServiceDiscovery, Status Code: 409)',
        ErrorCode: 'ResourceConflict',
      });
      await del(type);
      expect(h.order.filter((c) => c === 'DeleteResourceCommand')).toHaveLength(2);
      h.order.length = 0;
      h.ccFailures.push({ StatusMessage: 'Access denied', ErrorCode: 'AccessDenied' });
      await expect(del(type)).rejects.toThrow(/Access denied/);
      expect(h.order.filter((c) => c === 'DeleteResourceCommand')).toHaveLength(1);
    }
  );

  it('event bus: a refusal for rules an AWS service manages is waited out and re-sent; an unmanaged rule is refused by name', async () => {
    const HAS_RULES = {
      StatusMessage:
        "EventBus can't be deleted since it has rules. (Service: EventBridge, Status Code: 400)",
      ErrorCode: 'GeneralServiceException',
    };
    h.ccRegion.value = 'eu-west-1';
    h.ccFailures.push(HAS_RULES);
    h.ebSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      h.order.push(`eventbridge:${cmd.constructor.name}`);
      return { Rules: [{ Name: 'managed', ManagedBy: 'schemas.amazonaws.com' }] };
    });
    await del('AWS::Events::EventBus');
    expect(h.order.filter((c) => c === 'DeleteResourceCommand')).toHaveLength(2);
    expect(h.order).toContain('eventbridge:ListRulesCommand');
    expect(h.clientConfigs).toContainEqual({ name: 'eventbridge', region: 'eu-west-1' });

    h.order.length = 0;
    h.ccFailures.push(HAS_RULES);
    h.ebSend.mockResolvedValue({ Rules: [{ Name: 'someone-elses' }] });
    await expect(del('AWS::Events::EventBus')).rejects.toThrow(/someone-elses/);
    expect(h.order.filter((c) => c === 'DeleteResourceCommand')).toHaveLength(1);
  });

  it.each([
    ['AWS::S3Tables::TableBucket', 's3tables', 'emptyTables'],
    ['AWS::S3Vectors::VectorBucket', 's3vectors', 'emptyVectors'],
  ] as const)(
    '%s: emptied in the Cloud Control region before the delete under forceDataDelete only',
    async (type, client, label) => {
      h.ccRegion.value = 'eu-west-1';
      await del(type, {}, { forceDataDelete: true });
      expect(h.order.indexOf(label)).toBeGreaterThanOrEqual(0);
      expect(h.order.indexOf(label)).toBeLessThan(h.order.indexOf('DeleteResourceCommand'));
      expect(h.clientConfigs).toEqual([{ name: client, region: 'eu-west-1' }]);
      if (type === 'AWS::S3Vectors::VectorBucket') {
        expect(h.emptyVectors.mock.calls[0]![3]).toBe('vb');
      } else {
        expect(h.emptyTables.mock.calls[0]![0]).toBe(ID[type]);
      }
    }
  );

  it.each(['AWS::S3Tables::TableBucket', 'AWS::S3Vectors::VectorBucket'])(
    '%s: a bucket gone while emptying leaves the outcome to the delete; another failure stops it',
    async (type) => {
      const fn = type === 'AWS::S3Tables::TableBucket' ? h.emptyTables : h.emptyVectors;
      fn.mockRejectedValueOnce(Object.assign(new Error('gone'), { name: 'NotFoundException' }));
      await del(type, {}, { forceDataDelete: true });
      expect(h.order).toContain('DeleteResourceCommand');
      h.order.length = 0;
      fn.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
      await expect(del(type, {}, { forceDataDelete: true })).rejects.toThrow('denied');
      expect(h.order).not.toContain('DeleteResourceCommand');
    }
  );

  it.each([
    ['forceDataDelete', {}, { forceDataDelete: true }],
    ['the autoDeleteImages tag', { Tags: [{ Key: 'aws-cdk:auto-delete-images', Value: 'true' }] }, {}],
    ['a declared EmptyOnDelete', { EmptyOnDelete: true }, {}],
  ] as const)('ECR repository: %s sends the forced delete instead of DeleteResource', async (_label, properties, context) => {
    const { RepositoryNotFoundException } = await import('@aws-sdk/client-ecr');
    h.ecrSend.mockImplementation(async (cmd: { constructor: { name: string }; input: any }) => {
      h.order.push(`ecr:${cmd.constructor.name}`);
      if (cmd.constructor.name === 'DeleteRepositoryCommand') {
        expect(cmd.input).toEqual({ repositoryName: 'repo', force: true });
        return {};
      }
      throw new RepositoryNotFoundException({ message: 'gone', $metadata: {} });
    });
    await withStackRecords(NO_RECORDS, () =>
      newProvider().delete('Repo', 'repo', 'AWS::ECR::Repository', properties, {
        expectedRegion: 'us-east-1',
        ...context,
      })
    );
    expect(h.order).toContain('ecr:DeleteRepositoryCommand');
    expect(h.order).not.toContain('DeleteResourceCommand');
  });

  it('ECR repository: a recorded CreatedAt refuses a same-name repository created at another time before the forced delete', async () => {
    const { RepositoryNotFoundException } = await import('@aws-sdk/client-ecr');
    const recorded = new Date('2026-01-01T00:00:00Z');
    let live = new Date('2026-02-01T00:00:00Z');
    h.ecrSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      h.order.push(`ecr:${cmd.constructor.name}`);
      if (cmd.constructor.name === 'DeleteRepositoryCommand') return {};
      if (h.order.includes('ecr:DeleteRepositoryCommand')) {
        throw new RepositoryNotFoundException({ message: 'gone', $metadata: {} });
      }
      return { repositories: [{ repositoryName: 'repo', createdAt: live }] };
    });
    const { identityTimestamp } = await import('../../../src/deployment/recorded-identity-attributes.js');
    const context = {
      forceDataDelete: true,
      recordedAttributes: { CreatedAt: identityTimestamp(recorded) },
    } as unknown as DeleteContext;
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const refused = del('AWS::ECR::Repository', {}, context);
      const settled = expect(refused).rejects.toThrow(/ECR repository/);
      await vi.advanceTimersByTimeAsync(RECORDED_IDENTITY_REREAD_DELAY_MS);
      await settled;
    } finally {
      vi.useRealTimers();
    }
    expect(h.order.filter((c) => c === 'ecr:DescribeRepositoriesCommand')).toHaveLength(2);
    expect(h.order).not.toContain('ecr:DeleteRepositoryCommand');
    expect(h.order).not.toContain('DeleteResourceCommand');
    h.order.length = 0;
    live = recorded;
    await del('AWS::ECR::Repository', {}, context);
    expect(h.order).toContain('ecr:DeleteRepositoryCommand');
  });

  it('vectorBucketNameOf reads the name from the Cloud Control ARN and passes a name through', () => {
    expect(vectorBucketNameOf('arn:aws:s3vectors:us-east-1:123456789012:bucket/my-vb')).toBe('my-vb');
    expect(vectorBucketNameOf('arn:aws-cn:s3vectors:cn-north-1:123456789012:bucket/b')).toBe('b');
    expect(vectorBucketNameOf('my-vb')).toBe('my-vb');
  });
});
