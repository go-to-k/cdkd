import {
  ACCOUNT,
  createOnlyOf,
  DECLARED_DEFAULT,
  record,
  setOutputOverrides,
  TAG_THROWS,
  wire,
  wrapClientModule,
  type Bag,
  type BagCase,
  type Throw,
  type TypeCase,
} from './sdk-wire-harness.js';
import { describe, expect, it } from 'vite-plus/test';
import type { ResourceProvider } from '../../../src/types/resource.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import * as ssmModule from '@aws-sdk/client-ssm';

/** go-to-k/cdkd#5630: an SSM client whose requests the harness captures. */
const { SSMClient: WireSSMClient } = wrapClientModule(
  ssmModule as unknown as Record<string, unknown>,
  'SSMClient'
) as unknown as typeof ssmModule;
/**
 * A captured SSM client. A runner that already `vi.mock`s the package with
 * `wrapClientModule` (`sdk-wire-coverage.test.ts`) hands out a captured class,
 * which a second wrap would capture twice (a duplicate middleware): use it
 * as is there.
 */
const capturedSsmClient = (): InstanceType<typeof ssmModule.SSMClient> => {
  const plain = new ssmModule.SSMClient({});
  const captured = plain.middlewareStack
    .identify()
    .some((entry) => entry.startsWith('wireCapture'));
  return captured ? plain : new WireSSMClient({});
};

/**
 * The sixteenth batch's EC2 wire cases (#3723): every type `EC2Provider`
 * handles, run by `sdk-wire-coverage-16-ec2.test.ts`.
 */

/**
 * A copy sharing no object with any other bag: the harness's `without` is a
 * `structuredClone`, which KEEPS shared references.
 */
const fresh = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const SRC = 'ec2-provider.ts';
const TAGS = [
  { Key: 'k1', Value: 'v1' },
  { Key: 'k2', Value: 'v2' },
];
const ALL = ['create', 'update-add', 'update-remove'];

/**
 * The provider with its retry / settle delays answered at once: the fake
 * reads answer the settled state on the first poll, so a delay only slows the
 * run. Nothing it sends changes.
 */
const ec2 = (): ResourceProvider => {
  const provider = new EC2Provider();
  return Object.assign(provider, {
    sleep: () => new Promise<void>((resolve) => setImmediate(resolve)),
    // go-to-k/cdkd#5630: the Instance SsmAssociations calls' client, captured
    // like the EC2 one (the test's `getAwsClients()` answers no SSM client).
    awsClients: { ...provider.awsClients, ssm: capturedSsmClient() },
  }) as ResourceProvider;
};

/**
 * A provider whose `update()` is answered in place. The two association types'
 * real `update()` always refuses (no in-place API, ${SRC}:5737-5748 and
 * 1890-1896), and every handled property is create-only, so the engine
 * replaces on any change and the bag probes skip every update comparison; only
 * the harness's no-op `settled` update would reach it. `describeEc2Extras`
 * pins the real refusal, with nothing on the wire.
 */
const refusingUpdate = (): ResourceProvider => {
  const real = ec2();
  return Object.assign(Object.create(real) as ResourceProvider, {
    update: async (_logicalId: string, physicalId: string) => ({ physicalId, wasReplaced: false }),
  });
};

/** go-to-k/cdkd#5632: EC2 cannot move an IPv6-native subnet's block in place. */
const nativeBlockRefusal: Throw = {
  why: 'update() refuses an Ipv6Native subnet Ipv6CidrBlock change before any call (go-to-k/cdkd#5632)',
  says: /An IPv6-only \(Ipv6Native\) subnet cannot change its Ipv6CidrBlock in place/,
};

const required = (top: string, says: RegExp, line: string): Throw => ({
  why: `create() refuses a missing ${top} before any call (${SRC}:${line})`,
  says,
});

/**
 * go-to-k/cdkd#5633: a VPC takes its primary CIDR from `CidrBlock` or an IPAM
 * pool, so with neither `createVpc` refuses before any call.
 */
const VPC_CIDR_SOURCE_REQUIRED = (top: string): Throw => ({
  why: `create() refuses a VPC missing ${top} with no other CIDR source before any call (${SRC}, createVpc)`,
  says: /CidrBlock or Ipv4IpamPoolId is required for VPC/,
});

/**
 * Declaring a non-default `InstanceTenancy` on a VPC that lacks it is a
 * replacement (`vpcInstanceTenancyChangeReplaces`, replacement-rules/predicates.ts:5,
 * CloudFormation measured, go-to-k/cdkd#5449); only `drift --revert` reaches
 * `update()` with it, which refuses before any call.
 */
const TENANCY_REFUSED: Throw = {
  why: `default -> dedicated replaces the VPC in the engine (replacement-rules/rules.ts:460); update() refuses that direction before any call (${SRC}:2463-2479)`,
  says: /AWS changes InstanceTenancy in place only to default/,
};

const EIP_KEPT = (member: string): string =>
  `a ${member} change is deliberately not applied: CloudFormation neither replaces the address nor changes it (change set "Modify, RequiresRecreation: Never", measured, go-to-k/cdkd#5449), and AWS has no call to move one (${SRC}:3607-3612)`;

const GATEWAY_REQUIRED: Throw = {
  why: `VpcId and exactly one of InternetGatewayId / VpnGatewayId are refused before any call when missing (${SRC}:3775-3792)`,
  says: /VpcId and exactly one of InternetGatewayId \/ VpnGatewayId are required/,
};

const NAT_UNCHANGEABLE: Throw = {
  why: `update() refuses a changed secondary address set before any call, naming the replacement (${SRC}:4660-4668)`,
  says: /cdkd cannot change Secondary\w+ of an existing NAT gateway/,
};
const NAT_SUBNET_REQUIRED: Throw = {
  why: `create() refuses a zonal NAT gateway with no SubnetId before any call (${SRC}:4492-4499)`,
  says: /SubnetId is required for NatGateway/,
};
const NAT_ZONE_UNUSABLE: Throw = {
  why: `an AvailabilityZoneAddresses entry missing its zone or allocation ids is refused before any call (${SRC}:775-795)`,
  says: /each entry needs AvailabilityZone or AvailabilityZoneId and a non-empty AllocationIds list/,
};
const ROUTE_REQUIRED: Throw = {
  why: `create() refuses a route with no RouteTableId or destination before any call (${SRC}:5294-5300)`,
  says: /RouteTableId and one of DestinationCidrBlock/,
};

const INGRESS_GROUP_REQUIRED = {
  'create:GroupId': required('GroupId', /GroupId is required for SecurityGroupIngress/, '6381-6387'),
  // go-to-k/cdkd#7580: never the all-traffic `-1` default.
  'create:IpProtocol': {
    why: `create() refuses a missing IpProtocol before any call, rather than send -1 (all traffic) (ec2/sg-support.ts, refuseIngressWithoutProtocol)`,
    says: /declares no IpProtocol/,
  },
};

const ACL_ENTRY_REQUIRED: Record<string, Throw> = {
  ...Object.fromEntries(
    ['NetworkAclId', 'RuleNumber', 'Protocol', 'RuleAction'].map((k) => [
      `create:${k}`,
      required(k, /NetworkAclId, RuleNumber, Protocol, and RuleAction are required/, '9671-9677'),
    ])
  ),
  ...Object.fromEntries(
    ['Protocol', 'RuleAction'].map((k) => [
      `update-remove:${k}`,
      {
        why: `Protocol and RuleAction are required by the CloudFormation schema; ReplaceNetworkAclEntry re-sends the whole entry, so update() refuses a missing one before any call (${SRC}:9851-9857)`,
        says: /Protocol and RuleAction are required for NetworkAclEntry/,
      },
    ])
  ),
};

const tc = (
  resourceType: string,
  physicalId: string,
  bags: BagCase[],
  extra: Partial<TypeCase> = {}
): TypeCase => ({
  resourceType,
  provider: ec2,
  physicalId,
  createOnly: createOnlyOf(resourceType),
  exempt: {},
  targets: [],
  bags: bags.map((b) => ({ ...b, bag: fresh(b.bag) })),
  ...extra,
});

const tagTargets = (command = 'DeleteTagsCommand') => [
  { path: ['Tags', 0], command, names: 'k1', notNames: 'k2' },
  { path: ['Tags', 1], command, names: 'k2', notNames: 'k1' },
];

const INSTANCE_THROWS: Record<string, Throw> = {
  'create:ImageId': required('ImageId', /ImageId is required for EC2 Instance/, '7428-7434'),
  'update-remove:InstanceType': {
    why: `CloudFormation fails an update that removes InstanceType ("No attributes specified", measured, go-to-k/cdkd#5446), so update() refuses it before any call (${SRC}:8280-8286)`,
    says: /InstanceType was removed from the template, and CloudFormation fails that update/,
  },
};

/**
 * go-to-k/cdkd#5630: beside a LaunchTemplate the image may come from the
 * template, so a launch without ImageId goes out; a LaunchTemplate naming
 * neither an id nor a name is refused before RunInstances (EC2 refuses it).
 */
const { 'create:ImageId': _imageIdRequired, ...INSTANCE_THROWS_WITH_LT } = INSTANCE_THROWS;
const LT_UNNAMED = (member: string): Record<string, Throw> => ({
  [`create:LaunchTemplate.${member}`]: {
    why: 'a LaunchTemplate naming neither LaunchTemplateId nor LaunchTemplateName is refused by EC2, so the launch refuses it before RunInstances (go-to-k/cdkd#5630)',
    says: /LaunchTemplate must name a LaunchTemplateId or a LaunchTemplateName/,
  },
});

/**
 * go-to-k/cdkd#5630: the schema requires Device and VolumeId in each Volumes
 * entry; a list missing one is refused before any call (on an update too: read
 * as empty it would detach every volume the record lists).
 */
const VOLUMES_MEMBER_REQUIRED: Record<string, Throw> = Object.fromEntries(
  ['create', 'update-add', 'update-remove'].flatMap((d) =>
    [0, 1].flatMap((i) =>
      ['Device', 'VolumeId'].map((m) => [
        `${d}:Volumes.${i}.${m}`,
        {
          why: 'the schema requires Device and VolumeId in each Volumes entry; a list missing one is refused before any call (instanceVolumesRefusal, go-to-k/cdkd#5630)',
          says: new RegExp(`Volumes\\[${i}\\]\\.${m} is required`),
        },
      ])
    )
  )
);

/**
 * go-to-k/cdkd#5630: an SsmAssociations entry needs a DocumentName and each
 * parameter a Key and a Value list (schema), refused before any call on every
 * path (read as empty, the update would delete the association); and an
 * association on an instance with no IamInstanceProfile is refused by AWS
 * every time (CloudFormation fails it before RunInstances, measured), so it
 * is refused before any call too.
 */
const SSM_MEMBER_REQUIRED = (member: string, says: RegExp): Record<string, Throw> =>
  Object.fromEntries(
    ALL.map((d) => [
      `${d}:SsmAssociations.0.${member}`,
      {
        why: 'the schema requires DocumentName in each SsmAssociations entry and Key / Value in each parameter; an entry missing one is refused before any call (instanceSsmAssociationsRefusal, go-to-k/cdkd#5630)',
        says,
      },
    ])
  );
const SSM_THROWS: Record<string, Throw> = {
  ...SSM_MEMBER_REQUIRED('DocumentName', /SsmAssociations\[0\]\.DocumentName is required/),
  ...[0, 1].reduce<Record<string, Throw>>(
    (acc, i) => ({
      ...acc,
      ...SSM_MEMBER_REQUIRED(
        `AssociationParameters.${i}.Key`,
        new RegExp(`AssociationParameters\\[${i}\\]\\.Key is required`)
      ),
      ...SSM_MEMBER_REQUIRED(
        `AssociationParameters.${i}.Value`,
        new RegExp(`AssociationParameters\\[${i}\\]\\.Value must be a list of strings`)
      ),
    }),
    {}
  ),
  ...Object.fromEntries(
    ALL.map((d) => [
      `${d}:IamInstanceProfile`,
      {
        why: 'Systems Manager refuses an association on an instance with no IAM role, and CloudFormation fails it before RunInstances (measured, go-to-k/cdkd#5630), so a bag declaring SsmAssociations without an IamInstanceProfile is refused before any call',
        says: /SsmAssociations needs an IamInstanceProfile/,
      },
    ])
  ),
};

const INSTANCE_KEPT = (member: string): string =>
  `kept on removal: CloudFormation leaves a removed ${member} as it is (real CloudFormation A/B, #1160), so a removed one sends nothing (${SRC}:8110-8115)`;

/**
 * A BlockDeviceMappings change other than a DeleteOnTermination-only one is a
 * replacement (`instanceBlockDeviceMappingsChangeReplaces`,
 * replacement-rules/predicates.ts:47, rules.ts:525; CloudFormation measured, go-to-k/cdkd#5446),
 * so `update()` never applies it (${SRC}:8371-8381). The DeleteOnTermination
 * flips themselves reach the wire (ModifyInstanceAttribute), which the
 * update-add probe of `Ebs.DeleteOnTermination` observes (its update-remove is
 * refused, go-to-k/cdkd#7905); its
 * update-vary drops the whole Ebs block from the base, a replacing change.
 */
const BDM_REASON = `a BlockDeviceMappings change other than a DeleteOnTermination-only one is routed to replacement (replacement-rules.ts:96, 1098; go-to-k/cdkd#5446), so update() applies none of it (${SRC}:8371-8381)`;
const BDM_PATHS = [
  '',
  '.0',
  '.0.DeviceName',
  '.0.Ebs',
  '.0.Ebs.Encrypted',
  '.0.Ebs.Iops',
  '.0.Ebs.KmsKeyId',
  '.0.Ebs.SnapshotId',
  '.0.Ebs.Throughput',
  '.0.Ebs.VolumeSize',
  '.0.Ebs.VolumeType',
  '.1',
  '.1.DeviceName',
  '.1.VirtualName',
  '.2',
  '.2.DeviceName',
  '.2.NoDevice',
];
const BDM_VARIED = [
  '.0.DeviceName',
  '.0.Ebs.DeleteOnTermination',
  '.0.Ebs.Encrypted',
  '.0.Ebs.Iops',
  '.0.Ebs.KmsKeyId',
  '.0.Ebs.SnapshotId',
  '.0.Ebs.Throughput',
  '.0.Ebs.VolumeSize',
  '.0.Ebs.VolumeType',
  '.1.DeviceName',
  '.1.VirtualName',
  '.2.DeviceName',
];
const BDM_REPLACES: Record<string, string> = Object.fromEntries([
  ...BDM_PATHS.flatMap((p) =>
    ['update-add', 'update-remove'].map((d) => [`${d}:BlockDeviceMappings${p}`, BDM_REASON])
  ),
  ...BDM_VARIED.map((p) => [`update-vary:BlockDeviceMappings${p}`, BDM_REASON]),
]);

/**
 * go-to-k/cdkd#5630: CloudFormation applies PropagateTagsToVolumeOnCreation at
 * launch only (measured us-east-1, 2026-11-04: a Tags change and the flag's
 * removal both left the volume tags as they were), so update() sends nothing
 * for it.
 */
const PROPAGATE_REASON =
  'PropagateTagsToVolumeOnCreation acts at launch only (CloudFormation measured, go-to-k/cdkd#5630), so an update sends nothing for it';
const PROPAGATE_SILENT: Record<string, string> = Object.fromEntries(
  ['update-add', 'update-remove', 'update-vary'].map((d) => [
    `${d}:PropagateTagsToVolumeOnCreation`,
    PROPAGATE_REASON,
  ])
);

/**
 * go-to-k/cdkd#5630: adding AdditionalInfo to a running instance, or removing
 * it, completes with no change in CloudFormation (measured us-east-1,
 * 2026-11-04; EC2 refuses it at launch), so update() sends nothing for it.
 */
const ADDITIONAL_INFO_REASON =
  'AdditionalInfo is a launch-only input; CloudFormation changes nothing for it on an update (measured, go-to-k/cdkd#5630), so update() sends nothing';
const ADDITIONAL_INFO_SILENT: Record<string, string> = Object.fromEntries(
  ['update-add', 'update-remove', 'update-vary'].map((d) => [
    `${d}:AdditionalInfo`,
    ADDITIONAL_INFO_REASON,
  ])
);

/**
 * go-to-k/cdkd#5630, CloudFormation measured (us-east-1, 2026-11-04): removing
 * the whole PrivateDnsNameOptions block creates a new instance (the engine's
 * conditional replacement; `update()` refuses one that reaches it). A removed
 * HostnameType is refused before any call: resetting it to `ip-name` needs a
 * stopped instance (go-to-k/cdkd#8006). A removed EnableResourceName* flag
 * resets to `false` instead (go-to-k/cdkd#8006).
 */
const DNS_MEMBER_REMOVAL: Throw = {
  why: 'resetting a removed PrivateDnsNameOptions.HostnameType to ip-name needs a stopped instance (go-to-k/cdkd#8006, dated cfn-verdict ec2-instance-private-dns-removal), so update() refuses it before any call (planPrivateDnsNameOptions)',
  says: /HostnameType was removed from the template, and resetting it to ip-name needs the instance stopped/,
};
const DNS_THROWS: Record<string, Throw> = {
  'update-remove:PrivateDnsNameOptions': {
    why: 'removing the whole PrivateDnsNameOptions block creates a new instance in CloudFormation (measured, go-to-k/cdkd#5630; instancePrivateDnsNameOptionsChangeReplaces), so a removal reaching update() is refused',
    says: /CloudFormation creates a new instance when PrivateDnsNameOptions is removed/,
  },
  'update-remove:PrivateDnsNameOptions.HostnameType': DNS_MEMBER_REMOVAL,
};

/**
 * go-to-k/cdkd#5630: EC2 has no call that clears an instance's Affinity,
 * HostId, kernel or RAM disk, and CloudFormation does not document what a
 * removal does, so update() refuses one before any call
 * (planInstanceStoppedMembers).
 */
const STOPPED_MEMBER_REMOVALS: Record<string, Throw> = Object.fromEntries(
  ['Affinity', 'HostId', 'KernelId', 'RamdiskId'].map((key) => [
    `update-remove:${key}`,
    {
      why: `EC2 has no call that clears ${key} on an existing instance and CloudFormation does not document a removal, so update() refuses it before any call (planInstanceStoppedMembers, go-to-k/cdkd#5630)`,
      says: new RegExp(`${key} was removed from the template\\. EC2 has no call that clears it`),
    },
  ])
);

/** The query parameters of the last request on the wire whose Action is in `actions`. */
function lastWrite(actions: readonly string[]): URLSearchParams | undefined {
  return wire
    .map((line) => {
      const [, , , , , body] = JSON.parse(line) as unknown[];
      return new URLSearchParams(typeof body === 'string' ? body : '');
    })
    .filter((p) => actions.includes(p.get('Action') ?? ''))
    .at(-1);
}

/**
 * The ARN of the profile the last associate / replace on the wire named
 * (go-to-k/cdkd#7132: the wait after it matches the association by it), else
 * the bags' `profile`.
 */
function profileArn(): string {
  const last = lastWrite([
    'AssociateIamInstanceProfile',
    'ReplaceIamInstanceProfileAssociation',
  ]);
  return (
    last?.get('IamInstanceProfile.Arn') ??
    `arn:aws:iam::${ACCOUNT}:instance-profile/${last?.get('IamInstanceProfile.Name') ?? 'profile'}`
  );
}

/**
 * go-to-k/cdkd#7132: what DescribeInstances reads once the instance's last
 * MonitorInstances / UnmonitorInstances and ModifyInstanceMetadataOptions
 * settled: the monitoring state that call asked for, and the metadata options
 * it sent, `applied`. Nothing for a member no call on the wire wrote.
 */
function instanceSettledReads(): Record<string, unknown> {
  const monitoring = lastWrite(['MonitorInstances', 'UnmonitorInstances']);
  const metadata = lastWrite(['ModifyInstanceMetadataOptions']);
  const sentMetadata = (keys: readonly string[]): Record<string, string> =>
    Object.fromEntries(
      keys.flatMap((k) => {
        const v = metadata?.get(k);
        return v === null || v === undefined ? [] : [[k, v]];
      })
    );
  return {
    ...(monitoring && {
      Monitoring: {
        State: monitoring.get('Action') === 'MonitorInstances' ? 'enabled' : 'disabled',
      },
    }),
    ...(metadata && {
      MetadataOptions: {
        State: 'applied',
        ...sentMetadata([
          'HttpEndpoint',
          'HttpProtocolIpv6',
          'HttpPutResponseHopLimit',
          'HttpTokens',
          'InstanceMetadataTags',
        ]),
      },
    }),
  };
}

const INSTANCE_CASE: TypeCase = tc(
    'AWS::EC2::Instance',
    'i-1',
    [
      {
        name: 'subnet and group ids',
        bag: {
          ImageId: 'ami-1',
          InstanceType: 't3.small',
          KeyName: 'key',
          SecurityGroupIds: ['sg-1', 'sg-2'],
          SubnetId: 'subnet-1',
          IamInstanceProfile: 'profile',
          UserData: 'ZWNobw==',
          BlockDeviceMappings: [
            {
              DeviceName: '/dev/xvda',
              Ebs: {
                DeleteOnTermination: false,
                Encrypted: true,
                Iops: 3000,
                KmsKeyId: 'key-1',
                SnapshotId: 'snap-1',
                Throughput: 250,
                VolumeSize: 20,
                VolumeType: 'gp3',
              },
            },
            { DeviceName: '/dev/sdb', VirtualName: 'ephemeral0' },
            { DeviceName: '/dev/sdc', NoDevice: {} },
          ],
          Tags: TAGS,
          AvailabilityZone: 'us-east-1a',
          DisableApiTermination: true,
          MetadataOptions: {
            HttpEndpoint: 'enabled',
            HttpProtocolIpv6: 'disabled',
            HttpPutResponseHopLimit: 2,
            HttpTokens: 'required',
            InstanceMetadataTags: 'enabled',
          },
          Monitoring: true,
          EbsOptimized: true,
          CreditSpecification: { CPUCredits: 'unlimited' },
          // go-to-k/cdkd#5630.
          CpuOptions: { CoreCount: 1, ThreadsPerCore: 1 },
          HibernationOptions: { Configured: true },
          InstanceInitiatedShutdownBehavior: 'terminate',
          SourceDestCheck: false,
          Tenancy: 'dedicated',
          PlacementGroupName: 'pg-1',
          PrivateIpAddress: '10.0.1.5',
          PropagateTagsToVolumeOnCreation: true,
          AdditionalInfo: 'reserved',
          Ipv6AddressCount: 1,
          PrivateDnsNameOptions: {
            HostnameType: 'resource-name',
            EnableResourceNameDnsARecord: true,
            EnableResourceNameDnsAAAARecord: false,
          },
          // go-to-k/cdkd#5630.
          LaunchTemplate: { LaunchTemplateId: 'lt-1', Version: '3' },
          Volumes: [
            { Device: '/dev/sdf', VolumeId: 'vol-1' },
            { Device: '/dev/sdg', VolumeId: 'vol-2' },
          ],
          // go-to-k/cdkd#5630 (final slice).
          Affinity: 'host',
          HostId: 'h-1',
          HostResourceGroupArn: 'arn:aws:resource-groups:us-east-1:123456789012:group/hosts',
          KernelId: 'aki-1',
          RamdiskId: 'ari-1',
          EnclaveOptions: { Enabled: true },
        },
        variants: {
          UserData: 'ZWNobyAy',
          InstanceInitiatedShutdownBehavior: 'stop',
          SourceDestCheck: true,
        },
        expectedRemovalThrows: {
          ...TAG_THROWS(ALL, 2),
          ...INSTANCE_THROWS_WITH_LT,
          ...LT_UNNAMED('LaunchTemplateId'),
          ...VOLUMES_MEMBER_REQUIRED,
          ...DNS_THROWS,
          ...STOPPED_MEMBER_REMOVALS,
          'update-remove:BlockDeviceMappings.0.Ebs.DeleteOnTermination': {
            why: 'CloudFormation fails an update that removes Ebs.DeleteOnTermination with the Ebs kept (InternalFailure, rolled back, the volume kept false; measured, go-to-k/cdkd#7905), so update() refuses it before any call (planDeleteOnTerminationFlips) instead of sending the launch default true',
            says: /BlockDeviceMappings Ebs\.DeleteOnTermination of \/dev\/xvda was removed from the template, and CloudFormation fails that update/,
          },
          'update-remove:EbsOptimized': {
            why: 'EbsOptimized has an instance-type-dependent default and changes only on a stopped instance, so update() refuses its removal before any call (planInstanceEbsOptimized; dated cfn-verdict ec2-instance-ebs-optimized-removal, go-to-k/cdkd#8006)',
            says: /EbsOptimized was removed from the template; its default depends on the instance type/,
          },
        },
        expectedSilent: {
          'update-remove:MetadataOptions': INSTANCE_KEPT('MetadataOptions'),
          'update-remove:CreditSpecification': INSTANCE_KEPT('CreditSpecification'),
          'update-remove:CreditSpecification.CPUCredits': INSTANCE_KEPT('CreditSpecification'),
          'update-remove:PrivateDnsNameOptions.EnableResourceNameDnsAAAARecord':
            'a removed EnableResourceName* flag resets to false (go-to-k/cdkd#8006); this bag declares it false already, so the reset sends nothing (planPrivateDnsNameOptions)',
          ...PROPAGATE_SILENT,
          ...ADDITIONAL_INFO_SILENT,
          ...BDM_REPLACES,
        },
      },
      {
        name: 'classic group names',
        bag: {
          ImageId: 'ami-1',
          InstanceType: 't3.small',
          SecurityGroups: ['default', 'web'],
          // go-to-k/cdkd#7768: a bag without AvailabilityZone, which EC2
          // refuses beside it.
          AvailabilityZoneId: 'use1-az1',
          // go-to-k/cdkd#5630.
          Ipv6Addresses: [{ Ipv6Address: '2001:db8::7' }],
          LaunchTemplate: { LaunchTemplateName: 'lt-name', Version: '$Latest' },
        },
        expectedRemovalThrows: {
          ...INSTANCE_THROWS_WITH_LT,
          ...LT_UNNAMED('LaunchTemplateName'),
          'create:Ipv6Addresses.0.Ipv6Address': {
            why: 'the schema requires Ipv6Address in each Ipv6Addresses entry; a launch without it would drop an address the template declared, so it is refused before RunInstances (go-to-k/cdkd#5630)',
            says: /Ipv6Addresses\[0\]\.Ipv6Address is required/,
          },
        },
      },
      {
        // go-to-k/cdkd#5630: a bag of its own, so the association's need for
        // an IamInstanceProfile leaves the first bag's profile probes alone.
        name: 'license and SSM association',
        bag: {
          ImageId: 'ami-1',
          InstanceType: 't3.small',
          SubnetId: 'subnet-1',
          IamInstanceProfile: 'profile',
          LicenseSpecifications: [
            {
              LicenseConfigurationArn: `arn:aws:license-manager:us-east-1:${ACCOUNT}:license-configuration:lic-1`,
            },
          ],
          SsmAssociations: [
            {
              DocumentName: 'AWS-RunShellScript',
              AssociationParameters: [
                { Key: 'commands', Value: ['echo one', 'echo two'] },
                { Key: 'workingDirectory', Value: ['/tmp'] },
              ],
            },
          ],
        },
        expectedRemovalThrows: {
          ...INSTANCE_THROWS,
          ...SSM_THROWS,
          'create:LicenseSpecifications.0.LicenseConfigurationArn': {
            why: 'the schema requires LicenseConfigurationArn in each LicenseSpecifications entry; a launch without it would drop a license configuration the template declared, so it is refused before RunInstances (go-to-k/cdkd#5630)',
            says: /LicenseSpecifications\[0\]\.LicenseConfigurationArn is required/,
          },
        },
      },
      {
        name: 'network interfaces',
        bag: {
          ImageId: 'ami-1',
          InstanceType: 't3.small',
          NetworkInterfaces: [
            {
              DeviceIndex: '0',
              AssociatePublicIpAddress: true,
              AssociateCarrierIpAddress: false,
              DeleteOnTermination: true,
              Description: 'eth0',
              EnaSrdSpecification: {
                EnaSrdEnabled: true,
                EnaSrdUdpSpecification: { EnaSrdUdpEnabled: true },
              },
              GroupSet: ['sg-1', 'sg-2'],
              Ipv6AddressCount: 1,
              PrivateIpAddress: '10.0.1.10',
              SecondaryPrivateIpAddressCount: 1,
              SubnetId: 'subnet-1',
            },
            {
              DeviceIndex: '1',
              NetworkInterfaceId: 'eni-1',
            },
            {
              DeviceIndex: '2',
              SubnetId: 'subnet-1',
              Ipv6Addresses: [{ Ipv6Address: '2001:db8::1' }],
              PrivateIpAddresses: [
                { Primary: true, PrivateIpAddress: '10.0.1.20' },
                { Primary: false, PrivateIpAddress: '10.0.1.21' },
              ],
            },
          ],
        },
        expectedRemovalThrows: INSTANCE_THROWS,
      },
    ],
    {
      targets: tagTargets(),
      arm: (_id, bag) =>
        setOutputOverrides({
          RunInstancesCommand: () => ({ Instances: [{ InstanceId: 'i-1' }] }),
          // go-to-k/cdkd#5630: a volume reads attached at the device of its
          // last AttachVolume, and unattached after a DetachVolume (or none).
          DescribeVolumesCommand: (input) => {
            const volumeId = (input['VolumeIds'] as string[] | undefined)?.[0];
            const last = wire
              .map((line) => {
                const [, , , , , body] = JSON.parse(line) as unknown[];
                return new URLSearchParams(typeof body === 'string' ? body : '');
              })
              .filter((p) => p.get('VolumeId') === volumeId)
              .at(-1);
            const attached = last?.get('Action') === 'AttachVolume';
            return {
              Volumes: [
                {
                  VolumeId: volumeId,
                  Attachments: attached
                    ? [{ InstanceId: 'i-1', Device: last?.get('Device'), State: 'attached' }]
                    : [],
                },
              ],
            };
          },
          // go-to-k/cdkd#5630: the instance's SSM association, listed until a
          // DeleteAssociation is the last write.
          CreateAssociationCommand: () => ({
            AssociationDescription: { AssociationId: 'assoc-1' },
          }),
          ListAssociationsCommand: () => ({
            Associations: wire.at(-1)?.includes('DeleteAssociation')
              ? []
              : [{ AssociationId: 'assoc-1', InstanceId: 'i-1', Name: 'AWS-RunShellScript' }],
          }),
          // The VPC's default group, which a removed SecurityGroupIds puts in place.
          DescribeSecurityGroupsCommand: () => ({ SecurityGroups: [{ GroupId: 'sg-default' }] }),
          // go-to-k/cdkd#7132: an associate / replace answers the association
          // `associating` under the id the list reads, as EC2 does, so the
          // wait after it finds it there.
          AssociateIamInstanceProfileCommand: () => ({
            IamInstanceProfileAssociation: {
              AssociationId: 'iip-assoc-1',
              InstanceId: 'i-1',
              State: 'associating',
              IamInstanceProfile: { Arn: profileArn() },
            },
          }),
          ReplaceIamInstanceProfileAssociationCommand: () => ({
            IamInstanceProfileAssociation: {
              AssociationId: 'iip-assoc-1',
              InstanceId: 'i-1',
              State: 'associating',
              IamInstanceProfile: { Arn: profileArn() },
            },
          }),
          // The profile association: present once the instance has a profile,
          // until a disassociate is the last write.
          DescribeIamInstanceProfileAssociationsCommand: () => ({
            IamInstanceProfileAssociations:
              (bag['IamInstanceProfile'] !== undefined || wire.length > 0) &&
              !wire.at(-1)?.includes('DisassociateIamInstanceProfile')
                ? [
                    {
                      AssociationId: 'iip-assoc-1',
                      InstanceId: 'i-1',
                      State: 'associated',
                      IamInstanceProfile: { Arn: profileArn() },
                    },
                  ]
                : [],
          }),
          DescribeInstancesCommand: () => ({
            Reservations: [
              {
                Instances: [
                  {
                    InstanceId: 'i-1',
                    // Stopped once a StopInstances is the last write (the
                    // in-place InstanceType / UserData path), else running.
                    State: wire.at(-1)?.includes('StopInstances')
                      ? { Name: 'stopped', Code: 80 }
                      : { Name: 'running', Code: 16 },
                    InstanceType: bag['InstanceType'] ?? 't3.micro',
                    VpcId: 'vpc-1',
                    // go-to-k/cdkd#7132: monitoring and the metadata options
                    // read as their last write set them, as EC2 settles them,
                    // so the waits after those writes end on their first poll.
                    ...instanceSettledReads(),
                  },
                ],
              },
            ],
          }),
        }),
    }
  );
// A Tenancy change is a replacement (replacement-rules.ts; CloudFormation
// measured, go-to-k/cdkd#5630), so the update probes skip it, as the engine's
// replacement would. EbsOptimized is updated in place (go-to-k/cdkd#7023).
INSTANCE_CASE.createOnly = new Set([...INSTANCE_CASE.createOnly, 'Tenancy']);

export const CASES_16_EC2: TypeCase[] = [
  tc(
    'AWS::EC2::VPC',
    'vpc-1',
    [
      {
        name: 'full',
        bag: {
          CidrBlock: '10.0.0.0/16',
          InstanceTenancy: 'dedicated',
          EnableDnsHostnames: true,
          EnableDnsSupport: false,
          Tags: TAGS,
          // go-to-k/cdkd#5633: every writable member.
          VpcEncryptionControl: {
            Mode: 'enforce',
            InternetGatewayExclusion: 'enable',
            EgressOnlyInternetGatewayExclusion: 'disable',
            NatGatewayExclusion: 'enable',
            VirtualPrivateGatewayExclusion: 'disable',
            VpcPeeringExclusion: 'enable',
            LambdaExclusion: 'disable',
            VpcLatticeExclusion: 'enable',
            ElasticFileSystemExclusion: 'disable',
          },
        },
        expectedRemovalThrows: {
          ...TAG_THROWS(ALL, 2),
          'create:CidrBlock': VPC_CIDR_SOURCE_REQUIRED('CidrBlock'),
          'update-add:InstanceTenancy': TENANCY_REFUSED,
        },
        expectedSilent: {
          'update-vary:InstanceTenancy': `the varied update declares a non-default tenancy the base lacks, which is refused before any call (${SRC}:2474-2479), so neither side reaches the wire; the removal (dedicated -> default, ModifyVpcTenancy) is what update-remove observes`,
        },
      },
      {
        // go-to-k/cdkd#5633: the primary CIDR allocated from an IPAM pool.
        name: 'ipam allocation',
        bag: { Ipv4IpamPoolId: 'ipam-pool-1', Ipv4NetmaskLength: 28 },
        expectedRemovalThrows: {
          'create:Ipv4IpamPoolId': VPC_CIDR_SOURCE_REQUIRED('Ipv4IpamPoolId'),
        },
      },
    ],
    {
      targets: tagTargets(),
      // go-to-k/cdkd#5633: what DescribeVpcs reports back under
      // `EncryptionControl`; CreateVpc's VpcEncryptionControlConfiguration has
      // no such member, so a template cannot set one.
      nestedExempt: Object.fromEntries(
        [
          'State',
          'StateMessage',
          'VpcEncryptionControlId',
          'VpcId',
          'ResourceExclusions',
          ...[
            'EgressOnlyInternetGateway',
            'ElasticFileSystem',
            'InternetGateway',
            'Lambda',
            'NatGateway',
            'VirtualPrivateGateway',
            'VpcLattice',
            'VpcPeering',
          ].flatMap((r) => [
            `ResourceExclusions.${r}`,
            `ResourceExclusions.${r}.State`,
            `ResourceExclusions.${r}.StateMessage`,
          ]),
        ].map((p) => [
          `VpcEncryptionControl.${p}`,
          'read-only: reported by DescribeVpcs, not a CreateVpc input (buildVpcEncryptionControl)',
        ])
      ),
    }
  ),
  tc(
    'AWS::EC2::Subnet',
    'subnet-1',
    [
      {
        name: 'full',
        bag: {
          VpcId: 'vpc-1',
          CidrBlock: '10.0.1.0/24',
          AvailabilityZone: 'us-east-1a',
          MapPublicIpOnLaunch: true,
          EnableDns64: true,
          Ipv6CidrBlock: '2001:db8:1::/64',
          AssignIpv6AddressOnCreation: true,
          PrivateDnsNameOptionsOnLaunch: {
            HostnameType: 'resource-name',
            EnableResourceNameDnsARecord: true,
            EnableResourceNameDnsAAAARecord: true,
          },
          Tags: TAGS,
        },
        expectedSilent: {
          'update-remove:MapPublicIpOnLaunch': 'CloudFormation keeps the live value on property removal (measured A/B, go-to-k/cdkd#6342)',
          'update-remove:EnableDns64': 'CloudFormation preserves the live DNS64 value on property removal (measured, go-to-k/cdkd#5632)',
          'update-remove:AssignIpv6AddressOnCreation': 'a removal leaves the live value, as for EnableDns64 (go-to-k/cdkd#5632)',
          'update-remove:PrivateDnsNameOptionsOnLaunch': 'a removal leaves the live value, as for EnableDns64 (go-to-k/cdkd#5632)',
          'update-remove:PrivateDnsNameOptionsOnLaunch.HostnameType': 'a removed member leaves the live value (go-to-k/cdkd#5632)',
          'update-remove:PrivateDnsNameOptionsOnLaunch.EnableResourceNameDnsARecord': 'a removed member leaves the live value (go-to-k/cdkd#5632)',
          'update-remove:PrivateDnsNameOptionsOnLaunch.EnableResourceNameDnsAAAARecord': 'a removed member leaves the live value (go-to-k/cdkd#5632)',
        },
        expectedRemovalThrows: {
          ...TAG_THROWS(ALL, 2),
          'create:VpcId': required('VpcId', /VpcId and CidrBlock are required for Subnet/, '2724'),
          'create:CidrBlock': required('CidrBlock', /VpcId and CidrBlock are required for Subnet/, '2724'),
        },
      },
      {
        // go-to-k/cdkd#5632: an IPv6-only subnet carries no IPv4 block.
        name: 'ipv6-native',
        bag: { VpcId: 'vpc-1', Ipv6Native: true, Ipv6CidrBlock: '2001:db8:2::/64' },
        expectedSilent: {
          'create-vary:Ipv6Native': 'false leaves the subnet with no CidrBlock, which create() refuses before any call',
          'update-vary:Ipv6CidrBlock': 'an IPv6-native subnet cannot move its block in place, which update() refuses before any call (go-to-k/cdkd#5632)',
        },
        expectedRemovalThrows: {
          'create:VpcId': required('VpcId', /VpcId and CidrBlock are required for Subnet/, '2724'),
          'create:Ipv6Native': required(
            'Ipv6Native',
            /CidrBlock may be omitted only when Ipv6Native is true/,
            '5632'
          ),
          'update-add:Ipv6CidrBlock': nativeBlockRefusal,
          'update-remove:Ipv6CidrBlock': nativeBlockRefusal,
        },
      },
      {
        // go-to-k/cdkd#5632: the zone by id, and both blocks allocated from
        // IPAM pools instead of declared.
        name: 'ipam allocation',
        bag: {
          VpcId: 'vpc-1',
          AvailabilityZoneId: 'use1-az1',
          Ipv4IpamPoolId: 'ipam-pool-1',
          Ipv4NetmaskLength: 28,
          Ipv6IpamPoolId: 'ipam-pool-2',
          Ipv6NetmaskLength: 64,
        },
        expectedRemovalThrows: {
          'create:VpcId': required('VpcId', /VpcId and CidrBlock are required for Subnet/, '5632'),
          'create:Ipv4IpamPoolId': required(
            'Ipv4IpamPoolId',
            /CidrBlock may be omitted only when Ipv6Native is true or Ipv4IpamPoolId is set/,
            '5632'
          ),
        },
      },
    ],
    {
      targets: tagTargets(),
      arm: (_id, bag) => {
        let ipv6 = bag['Ipv6CidrBlock'];
        let dns64: unknown = bag['EnableDns64'] ?? false;
        let mapPublicIp: unknown = bag['MapPublicIpOnLaunch'] ?? false;
        const association = () => ({
          AssociationId: 'subnet-cidr-assoc-1',
          Ipv6CidrBlock: ipv6,
          Ipv6CidrBlockState: { State: 'associated' },
        });
        setOutputOverrides({
          CreateSubnetCommand: (input) => {
            // go-to-k/cdkd#5632: a pool allocates the block the create names.
            ipv6 =
              input['Ipv6CidrBlock'] ??
              (input['Ipv6IpamPoolId'] !== undefined ? '2001:db8:9::/64' : undefined);
            return { Subnet: { SubnetId: 'subnet-1', AvailabilityZone: 'us-east-1a', Ipv6CidrBlockAssociationSet: ipv6 === undefined ? [] : [association()] } };
          },
          DescribeSubnetsCommand: () => ({ Subnets: [{
            SubnetId: 'subnet-1', MapPublicIpOnLaunch: mapPublicIp, EnableDns64: dns64,
            Ipv6CidrBlockAssociationSet: ipv6 === undefined ? [] : [association()],
          }] }),
          ModifySubnetAttributeCommand: (input) => {
            const dns = input['EnableDns64'] as { Value?: boolean } | undefined;
            const pub = input['MapPublicIpOnLaunch'] as { Value?: boolean } | undefined;
            if (dns !== undefined) dns64 = dns.Value;
            if (pub !== undefined) mapPublicIp = pub.Value;
            return {};
          },
          DisassociateSubnetCidrBlockCommand: () => { ipv6 = undefined; return {}; },
          AssociateSubnetCidrBlockCommand: (input) => {
            ipv6 = input['Ipv6CidrBlock'];
            return { Ipv6CidrBlockAssociation: association() };
          },
        });
      },
    }
  ),
  tc(
    'AWS::EC2::InternetGateway',
    'igw-1',
    [{ name: 'full', bag: { Tags: TAGS }, expectedRemovalThrows: TAG_THROWS(ALL, 2) }],
    { targets: tagTargets() }
  ),
  tc(
    'AWS::EC2::EIP',
    'eipalloc-1',
    [
      {
        name: 'full',
        bag: {
          Domain: 'vpc',
          InstanceId: 'i-1',
          NetworkBorderGroup: 'us-east-1',
          PublicIpv4Pool: 'amazon',
          Tags: TAGS,
        },
        expectedRemovalThrows: TAG_THROWS(ALL, 2),
        expectedSilent: {
          'create:Domain': `${DECLARED_DEFAULT}: an absent Domain is sent as vpc (${SRC}:3392-3397), which create-vary observes changing`,
          'update-add:Domain': EIP_KEPT('Domain'),
          'update-remove:Domain': EIP_KEPT('Domain'),
          'update-vary:Domain': EIP_KEPT('Domain'),
          'update-add:PublicIpv4Pool': EIP_KEPT('PublicIpv4Pool'),
          'update-remove:PublicIpv4Pool': EIP_KEPT('PublicIpv4Pool'),
          'update-vary:PublicIpv4Pool': EIP_KEPT('PublicIpv4Pool'),
        },
      },
    ],
    {
      targets: tagTargets(),
      arm: (_id, bag) =>
        setOutputOverrides({
          DescribeAddressesCommand: () => ({
            Addresses: [
              {
                AllocationId: 'eipalloc-1',
                ...(bag['InstanceId'] ? { AssociationId: 'eipassoc-1', InstanceId: bag['InstanceId'] } : {}),
              },
            ],
          }),
        }),
    }
  ),
  tc(
    'AWS::EC2::VPCGatewayAttachment',
    'igw-1|vpc-1',
    [
      {
        name: 'internet gateway',
        bag: { VpcId: 'vpc-1', InternetGatewayId: 'igw-1' },
        expectedRemovalThrows: {
          'create:VpcId': GATEWAY_REQUIRED,
          'create:InternetGatewayId': GATEWAY_REQUIRED,
          'update-add:InternetGatewayId': GATEWAY_REQUIRED,
          'update-remove:InternetGatewayId': GATEWAY_REQUIRED,
        },
      },
      {
        name: 'VPN gateway',
        bag: { VpcId: 'vpc-1', VpnGatewayId: 'vgw-1' },
        expectedRemovalThrows: {
          'create:VpcId': GATEWAY_REQUIRED,
          'create:VpnGatewayId': GATEWAY_REQUIRED,
          'update-add:VpnGatewayId': GATEWAY_REQUIRED,
          'update-remove:VpnGatewayId': GATEWAY_REQUIRED,
        },
      },
    ],
    {
      // The live attachment: the previous bag's gateway on its VPC until a
      // write, then what the last attach / detach left, so each wait returns
      // on its first poll and an attach of a gateway not yet attached is sent.
      arm: (_id, bag) =>
        setOutputOverrides({
          DescribeVpnGatewaysCommand: (input) => {
            const id = (input['VpnGatewayIds'] as string[] | undefined)?.[0];
            const last = wire.at(-1) ?? '';
            const vpcId = /VpcId=([^&"\\]+)/.exec(last)?.[1] ?? bag['VpcId'];
            const attached =
              last === ''
                ? bag['VpnGatewayId'] === id
                : last.includes('AttachVpnGateway') && last.includes(`VpnGatewayId=${id}`);
            return {
              VpnGateways: [
                { VpnGatewayId: id, VpcAttachments: [{ VpcId: vpcId, State: attached ? 'attached' : 'detached' }] },
              ],
            };
          },
        }),
    }
  ),
  tc(
    'AWS::EC2::NatGateway',
    'nat-1',
    [
      {
        name: 'public, zonal',
        bag: {
          AllocationId: 'eipalloc-1',
          SubnetId: 'subnet-1',
          ConnectivityType: 'public',
          PrivateIpAddress: '10.0.1.10',
          SecondaryAllocationIds: ['eipalloc-2', 'eipalloc-3'],
          SecondaryPrivateIpAddresses: ['10.0.1.11', '10.0.1.12'],
          Tags: TAGS,
        },
        expectedRemovalThrows: {
          ...TAG_THROWS(ALL, 2),
          'create:SubnetId': NAT_SUBNET_REQUIRED,
          ...Object.fromEntries(
            ['SecondaryAllocationIds', 'SecondaryPrivateIpAddresses'].flatMap((top) =>
              ['', '.0', '.1'].flatMap((i) =>
                ['update-add', 'update-remove'].map((d) => [`${d}:${top}${i}`, NAT_UNCHANGEABLE])
              )
            )
          ),
        },
        expectedSilent: Object.fromEntries(
          ['SecondaryAllocationIds', 'SecondaryPrivateIpAddresses'].flatMap((top) =>
            [0, 1].map((i) => [`update-vary:${top}.${i}`, NAT_UNCHANGEABLE.why])
          )
        ),
      },
      {
        name: 'private, address count',
        bag: {
          SubnetId: 'subnet-1',
          ConnectivityType: 'private',
          SecondaryPrivateIpAddressCount: 2,
        },
        expectedRemovalThrows: {
          'create:SubnetId': NAT_SUBNET_REQUIRED,
          'update-add:SecondaryPrivateIpAddressCount': NAT_UNCHANGEABLE,
          'update-remove:SecondaryPrivateIpAddressCount': NAT_UNCHANGEABLE,
        },
        expectedSilent: { 'update-vary:SecondaryPrivateIpAddressCount': NAT_UNCHANGEABLE.why },
      },
      {
        name: 'regional',
        bag: {
          AvailabilityMode: 'regional',
          VpcId: 'vpc-1',
          ConnectivityType: 'public',
          AvailabilityZoneAddresses: [
            { AvailabilityZone: 'us-east-1a', AllocationIds: ['eipalloc-4'] },
            { AvailabilityZoneId: 'use1-az2', AllocationIds: ['eipalloc-5'] },
          ],
        },
        expectedRemovalThrows: {
          'create:AvailabilityMode': NAT_SUBNET_REQUIRED,
          'update-add:AvailabilityZoneAddresses': {
            why: `adding AvailabilityZoneAddresses to a gateway created without it is refused before any call, naming the replacement (${SRC}:4694-4700)`,
            says: /Adding AvailabilityZoneAddresses to a gateway created without it replaces the gateway/,
          },
          'update-remove:AvailabilityZoneAddresses': {
            why: `dropping AvailabilityZoneAddresses is refused before any call: the gateway does not return to automatic zone expansion, and CloudFormation refuses the same update (${SRC}:4794-4799)`,
            says: /cannot drop AvailabilityZoneAddresses/,
          },
          ...Object.fromEntries(
            [
              '0.AllocationIds',
              '0.AllocationIds.0',
              '0.AvailabilityZone',
              '1.AllocationIds',
              '1.AllocationIds.0',
              '1.AvailabilityZoneId',
            ].flatMap((p) =>
              ['create', 'update-remove'].map((d) => [
                `${d}:AvailabilityZoneAddresses.${p}`,
                NAT_ZONE_UNUSABLE,
              ])
            )
          ),
        },
        expectedSilent: {
          'create-vary:AvailabilityMode': `the varied (non-regional) mode is a zonal gateway, which needs the SubnetId this bag does not carry, so it is refused before any call (${SRC}:4492-4499); the removal probe observes the mode reaching the wire`,
        },
      },
    ],
    {
      targets: tagTargets(),
      arm: () =>
        setOutputOverrides({
          DescribeNatGatewaysCommand: () => ({
            NatGateways: [{ NatGatewayId: 'nat-1', State: 'available', NatGatewayAddresses: [] }],
          }),
        }),
    }
  ),
  tc('AWS::EC2::RouteTable', 'rtb-1', [
    {
      name: 'full',
      bag: { VpcId: 'vpc-1', Tags: TAGS },
      expectedRemovalThrows: {
        ...TAG_THROWS(ALL, 2),
        'create:VpcId': required('VpcId', /VpcId is required for RouteTable/, '5168-5174'),
      },
    },
  ], {
    targets: tagTargets(),
  }),
  tc(
    'AWS::EC2::Route',
    'rtb-1|0.0.0.0/0',
    [
      ['GatewayId', 'igw-1'],
      ['CarrierGatewayId', 'cagw-1'],
      ['CoreNetworkArn', `arn:aws:networkmanager::${ACCOUNT}:core-network/core-network-1`],
      ['LocalGatewayId', 'lgw-1'],
      ['NatGatewayId', 'nat-1'],
      ['EgressOnlyInternetGatewayId', 'eigw-1'],
      ['InstanceId', 'i-1'],
      ['NetworkInterfaceId', 'eni-1'],
      ['OdbNetworkArn', `arn:aws:odb:us-east-1:${ACCOUNT}:odb-network/odbnet_1`],
      ['TransitGatewayId', 'tgw-1'],
      ['VpcEndpointId', 'vpce-1'],
      ['VpcPeeringConnectionId', 'pcx-1'],
    ].map(([key, value]): BagCase => ({
      name: key!,
      bag: { RouteTableId: 'rtb-1', DestinationCidrBlock: '0.0.0.0/0', [key!]: value },
      expectedRemovalThrows: {
        'create:RouteTableId': ROUTE_REQUIRED,
        'create:DestinationCidrBlock': ROUTE_REQUIRED,
      },
    })).concat([
      {
        name: 'IPv6 destination',
        bag: { RouteTableId: 'rtb-1', DestinationIpv6CidrBlock: '::/0', GatewayId: 'igw-1' },
        expectedRemovalThrows: {
          'create:RouteTableId': ROUTE_REQUIRED,
          'create:DestinationIpv6CidrBlock': ROUTE_REQUIRED,
        },
      },
      {
        name: 'prefix-list destination',
        bag: { RouteTableId: 'rtb-1', DestinationPrefixListId: 'pl-1', GatewayId: 'igw-1' },
        expectedRemovalThrows: {
          'create:RouteTableId': ROUTE_REQUIRED,
          'create:DestinationPrefixListId': ROUTE_REQUIRED,
        },
      },
    ])
  ),
  tc(
    'AWS::EC2::SubnetRouteTableAssociation',
    'rtbassoc-1',
    [
      {
        name: 'full',
        bag: { SubnetId: 'subnet-1', RouteTableId: 'rtb-1' },
        expectedRemovalThrows: {
          'create:SubnetId': required('SubnetId', /SubnetId and RouteTableId are required/, '5694-5700'),
          'create:RouteTableId': required('RouteTableId', /SubnetId and RouteTableId are required/, '5694-5700'),
        },
      },
    ],
    { provider: refusingUpdate }
  ),
  tc(
    'AWS::EC2::SecurityGroup',
    'sg-1',
    [
      {
        name: 'full',
        bag: {
          GroupDescription: 'desc',
          GroupName: 'name',
          MaxRules: 80,
          VpcId: 'vpc-1',
          SecurityGroupIngress: [
            { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '10.0.0.0/8', Description: 'a' },
            { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIpv6: '::/0' },
            { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, SourcePrefixListId: 'pl-1' },
            {
              IpProtocol: 'tcp',
              FromPort: 23,
              ToPort: 23,
              SourceSecurityGroupId: 'sg-3',
              SourceSecurityGroupOwnerId: ACCOUNT,
            },
            // go-to-k/cdkd#5478: a default-VPC peer named by group name.
            { IpProtocol: 'tcp', FromPort: 25, ToPort: 25, SourceSecurityGroupName: 'peer-name' },
          ],
          SecurityGroupEgress: [
            { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '10.0.0.0/8', Description: 'e' },
            { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, DestinationSecurityGroupId: 'sg-2' },
            { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIpv6: '::/0' },
            { IpProtocol: 'tcp', FromPort: 23, ToPort: 23, DestinationPrefixListId: 'pl-2' },
          ],
          Tags: TAGS,
        },
        // The group holds the limit the last write set; before one, the recorded limit.
        arm: (_physicalId, bag) =>
          setOutputOverrides({
            DescribeSecurityGroupsCommand: () => {
              const last = wire
                .map((line) => {
                  const [, , , , , body] = JSON.parse(line) as unknown[];
                  return new URLSearchParams(typeof body === 'string' ? body : '');
                })
                .filter((p) => /^(Modify|Reset)SecurityGroupAttribute$/.test(p.get('Action') ?? ''))
                .at(-1);
              const value = last === undefined ? bag['MaxRules'] : last.get('MaxRules');
              return {
                SecurityGroups: [
                  {
                    GroupId: 'sg-1',
                    VpcId: 'vpc-1',
                    ...(value != null && { MaxRules: Number(value) }),
                  },
                ],
              };
            },
          }),
        expectedRemovalThrows: {
          ...TAG_THROWS(ALL, 2),
          'create:GroupDescription': required('GroupDescription', /GroupDescription is required/, '5805-5811'),
          // go-to-k/cdkd#7580: a rule with no IpProtocol is refused before any
          // call rather than authorized as -1 (all traffic).
          ...Object.fromEntries(
            (
              [
                ['SecurityGroupIngress', 5],
                ['SecurityGroupEgress', 4],
              ] as const
            ).flatMap(([list, count]) =>
              Array.from({ length: count }, (_, i) =>
                ['create', 'update-remove'].map((d) => [
                  `${d}:${list}.${i}.IpProtocol`,
                  {
                    why: 'an inline rule with no IpProtocol is refused before any call (ec2/sg-support.ts, refuseInlineRulesWithoutProtocol)',
                    says: /rule with no usable IpProtocol/,
                  },
                ])
              ).flat()
            )
          ),
        },
      },
    ],
    { targets: tagTargets() }
  ),
  tc(
    'AWS::EC2::SecurityGroupIngress',
    'sg-1|tcp|80|80',
    [
      {
        name: 'IPv4',
        bag: { GroupId: 'sg-1', IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '10.0.0.0/8', Description: 'd' },
        expectedRemovalThrows: INGRESS_GROUP_REQUIRED,
      },
      {
        name: 'IPv6',
        bag: { GroupId: 'sg-1', IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIpv6: '::/0' },
        expectedRemovalThrows: INGRESS_GROUP_REQUIRED,
      },
      {
        name: 'source group',
        bag: {
          GroupId: 'sg-1',
          IpProtocol: 'tcp',
          FromPort: 80,
          ToPort: 80,
          SourceSecurityGroupId: 'sg-2',
          SourceSecurityGroupOwnerId: ACCOUNT,
        },
        expectedRemovalThrows: INGRESS_GROUP_REQUIRED,
      },
      {
        name: 'prefix list',
        bag: { GroupId: 'sg-1', IpProtocol: 'tcp', FromPort: 80, ToPort: 80, SourcePrefixListId: 'pl-1' },
        expectedRemovalThrows: INGRESS_GROUP_REQUIRED,
      },
    ]
  ),
  INSTANCE_CASE,
  tc('AWS::EC2::NetworkAcl', 'acl-1', [
    {
      name: 'full',
      bag: { VpcId: 'vpc-1', Tags: TAGS },
      expectedRemovalThrows: {
        ...TAG_THROWS(ALL, 2),
        'create:VpcId': required('VpcId', /VpcId is required for NetworkAcl/, '9548-9554'),
      },
    },
  ], {
    targets: tagTargets(),
  }),
  tc(
    'AWS::EC2::NetworkAclEntry',
    'acl-1|100|true',
    [
      {
        name: 'IPv4 ports',
        bag: {
          NetworkAclId: 'acl-1',
          RuleNumber: 100,
          Protocol: 6,
          RuleAction: 'allow',
          Egress: true,
          CidrBlock: '10.0.0.0/8',
          PortRange: { From: 80, To: 80 },
        },
        expectedRemovalThrows: ACL_ENTRY_REQUIRED,
      },
      {
        name: 'IPv6 ICMP',
        bag: {
          NetworkAclId: 'acl-1',
          RuleNumber: 100,
          Protocol: 58,
          RuleAction: 'deny',
          Egress: true,
          Ipv6CidrBlock: '::/0',
          Icmp: { Code: -1, Type: -1 },
        },
        expectedRemovalThrows: ACL_ENTRY_REQUIRED,
      },
    ]
  ),
  tc(
    'AWS::EC2::SubnetNetworkAclAssociation',
    'aclassoc-1',
    [
      {
        name: 'full',
        bag: { SubnetId: 'subnet-1', NetworkAclId: 'acl-1' },
        expectedRemovalThrows: {
          'create:SubnetId': required('SubnetId', /NetworkAclId and SubnetId are required/, '9930-9936'),
          'create:NetworkAclId': required('NetworkAclId', /NetworkAclId and SubnetId are required/, '9930-9936'),
        },
      },
    ],
    {
      provider: refusingUpdate,
      // The subnet's current (default) ACL association, which the create replaces.
      arm: () =>
        setOutputOverrides({
          DescribeNetworkAclsCommand: (input) => ({
            NetworkAcls: [
              {
                NetworkAclId: 'acl-0',
                // go-to-k/cdkd#7433: a non-default ACL is another owner's and refuses the create.
                IsDefault: true,
                Associations: [
                  {
                    SubnetId: (input['Filters'] as { Values: string[] }[] | undefined)?.[0]?.Values[0],
                    // Named for the subnet: the replace call addresses the subnet
                    // through its current association, never by SubnetId.
                    NetworkAclAssociationId: `aclassoc-${String((input['Filters'] as { Values: string[] }[] | undefined)?.[0]?.Values[0])}`,
                  },
                ],
              },
            ],
          }),
        }),
    }
  ),
];

/** Direct-call checks the bag probes cannot make. */
export function describeEc2Extras(): void {
  describe('EC2 association update', () => {
    it.each([
      ['AWS::EC2::SubnetRouteTableAssociation', 'rtbassoc-1', { SubnetId: 'subnet-1', RouteTableId: 'rtb-1' }],
      ['AWS::EC2::SubnetNetworkAclAssociation', 'aclassoc-1', { SubnetId: 'subnet-1', NetworkAclId: 'acl-1' }],
    ])('%s refuses an in-place update and sends nothing', async (resourceType, physicalId, bag) => {
      setOutputOverrides(undefined);
      let thrown: unknown;
      const outcome = await record(async () => {
        try {
          await ec2().update('L', physicalId, resourceType, structuredClone(bag), structuredClone(bag));
        } catch (error) {
          thrown = error;
        }
      });
      expect(outcome).toEqual({ threw: false, wire: '' });
      expect(thrown).toBeInstanceOf(ResourceUpdateNotSupportedError);
    });
  });
}
