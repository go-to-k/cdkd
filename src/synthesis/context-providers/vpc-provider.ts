import {
  EC2Client,
  DescribeVpcsCommand,
  DescribeSubnetsCommand,
  DescribeRouteTablesCommand,
  DescribeVpnGatewaysCommand,
  type Route,
  type RouteTable,
  type Subnet,
  type Tag,
  type Vpc,
} from '@aws-sdk/client-ec2';
import type { ContextProvider, ContextProviderAwsConfig } from './index.js';
import { getLogger } from '../../utils/logger.js';
import { lookupClientConfig, type LookupCredentials } from './lookup-client.js';

const SUBNET_TYPES = ['Isolated', 'Private', 'Public'] as const;
type SubnetType = (typeof SUBNET_TYPES)[number];

interface SubnetInfo {
  subnetId: string;
  cidr: string | undefined;
  az: string;
  routeTableId: string;
  type: SubnetType;
  name: string;
}

interface SubnetGroup {
  readonly type: SubnetType;
  readonly name: string;
  readonly subnets: SubnetInfo[];
}

export class VpcContextProvider implements ContextProvider {
  private logger = getLogger().child('VpcContextProvider');
  private awsConfig: ContextProviderAwsConfig | undefined;

  constructor(awsConfig?: ContextProviderAwsConfig) {
    this.awsConfig = awsConfig;
  }

  async resolve(props: Record<string, unknown>, credentials?: LookupCredentials): Promise<unknown> {
    const filter = (props['filter'] as Record<string, string> | undefined) ?? {};
    const shownFilter = JSON.stringify(filter);
    this.logger.debug(`Looking up VPC (filter: ${shownFilter})`);

    const client = new EC2Client({ ...lookupClientConfig(props, this.awsConfig, credentials) });
    try {
      const response = await client.send(
        new DescribeVpcsCommand({
          Filters: Object.entries(filter).map(([name, value]) => ({
            Name: name,
            Values: [String(value)],
          })),
        })
      );
      const vpcs = response.Vpcs ?? [];
      if (vpcs.length === 0) {
        throw new Error(`No VPC found matching filter: ${shownFilter}`);
      }
      if (vpcs.length > 1) {
        throw new Error(
          `Multiple VPCs found matching filter: ${shownFilter}. ` +
            `Found: ${vpcs.map((v) => v.VpcId).join(', ')}`
        );
      }
      return await this.describe(client, vpcs[0]!, props);
    } finally {
      client.destroy();
    }
  }

  private async describe(
    client: EC2Client,
    vpc: Vpc,
    props: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const vpcId = vpc.VpcId!;
    const inVpc = { Filters: [{ Name: 'vpc-id', Values: [vpcId] }] };
    const { Subnets = [] } = await client.send(new DescribeSubnetsCommand(inVpc));
    const { RouteTables = [] } = await client.send(new DescribeRouteTablesCommand(inVpc));

    const groupNameTag = props['subnetGroupNameTag'] as string | undefined;
    const groups = groupSubnets(Subnets.map((s) => subnetInfo(s, RouteTables, groupNameTag)));

    const asymmetric = props['returnAsymmetricSubnets'] === true;
    if (!asymmetric) assertSameAzs(groups);
    const symmetricGroups = asymmetric ? [] : groups;

    const perType = (type: SubnetType) => {
      const ofType = symmetricGroups.filter((g) => g.type === type);
      const orUndefined = (values: string[]) => (values.length > 0 ? values : undefined);
      return {
        ids: orUndefined(ofType.flatMap((g) => g.subnets.map((s) => s.subnetId))),
        // One name per group: the construct library derives the group count from it.
        names: orUndefined(ofType.map((g) => g.name)),
        routeTableIds: orUndefined(ofType.flatMap((g) => g.subnets.map((s) => s.routeTableId))),
      };
    };
    const isolated = perType('Isolated');
    const privates = perType('Private');
    const publics = perType('Public');

    return {
      vpcId,
      vpcCidrBlock: vpc.CidrBlock,
      ownerAccountId: vpc.OwnerId,
      availabilityZones: symmetricGroups[0]?.subnets.map((s) => s.az) ?? [],
      isolatedSubnetIds: isolated.ids,
      isolatedSubnetNames: isolated.names,
      isolatedSubnetRouteTableIds: isolated.routeTableIds,
      privateSubnetIds: privates.ids,
      privateSubnetNames: privates.names,
      privateSubnetRouteTableIds: privates.routeTableIds,
      publicSubnetIds: publics.ids,
      publicSubnetNames: publics.names,
      publicSubnetRouteTableIds: publics.routeTableIds,
      vpnGatewayId:
        props['returnVpnGateways'] === false ? undefined : await vpnGatewayId(client, vpcId),
      subnetGroups: asymmetric
        ? groups.map((group) => ({
            name: group.name,
            type: group.type,
            subnets: group.subnets.map((s) => ({
              subnetId: s.subnetId,
              cidr: s.cidr,
              availabilityZone: s.az,
              routeTableId: s.routeTableId,
            })),
          }))
        : undefined,
    };
  }
}

async function vpnGatewayId(client: EC2Client, vpcId: string): Promise<string | undefined> {
  const { VpnGateways = [] } = await client.send(
    new DescribeVpnGatewaysCommand({
      Filters: [
        { Name: 'attachment.vpc-id', Values: [vpcId] },
        { Name: 'attachment.state', Values: ['attached'] },
        { Name: 'state', Values: ['available'] },
      ],
    })
  );
  return VpnGateways.length === 1 ? VpnGateways[0]!.VpnGatewayId : undefined;
}

function tagValue(tags: Tag[] | undefined, key: string): string | undefined {
  return tags?.find((tag) => tag.Key === key)?.Value;
}

function subnetInfo(
  subnet: Subnet,
  routeTables: RouteTable[],
  groupNameTag: string | undefined
): SubnetInfo {
  const routeTable =
    routeTables.find((rt) => rt.Associations?.some((a) => a.SubnetId === subnet.SubnetId)) ??
    routeTables.find((rt) => rt.Associations?.some((a) => a.Main));
  if (!routeTable?.RouteTableId) {
    throw new Error(
      `Subnet ${subnet.SubnetId} has no associated route table, and its VPC has no main route table`
    );
  }

  const type = subnetType(subnet, routeTable.Routes ?? []);
  if (groupNameTag && !tagValue(subnet.Tags, groupNameTag)) {
    throw new Error(
      `Invalid subnetGroupNameTag: subnet ${subnet.SubnetId} has no tag with key '${groupNameTag}'`
    );
  }
  return {
    subnetId: subnet.SubnetId!,
    cidr: subnet.CidrBlock,
    az: subnet.AvailabilityZone!,
    routeTableId: routeTable.RouteTableId,
    type,
    name: tagValue(subnet.Tags, groupNameTag || 'aws-cdk:subnet-name') || type,
  };
}

/** The tag the CDK puts on its subnets decides; the group's name says nothing about the type. */
function subnetType(subnet: Subnet, routes: Route[]): SubnetType {
  const tagged = tagValue(subnet.Tags, 'aws-cdk:subnet-type');
  if (tagged !== undefined) {
    const known = SUBNET_TYPES.find((type) => type === tagged);
    if (known) return known;
    throw new Error(
      `Subnet ${subnet.SubnetId} has invalid subnet type ${tagged} in its aws-cdk:subnet-type ` +
        `tag (must be Public, Private or Isolated)`
    );
  }
  if (subnet.MapPublicIpOnLaunch || routes.some((r) => r.GatewayId?.startsWith('igw-'))) {
    return 'Public';
  }
  const hasEgress = routes.some(
    (r) => (r.NatGatewayId || r.TransitGatewayId) && r.DestinationCidrBlock === '0.0.0.0/0'
  );
  return hasEgress ? 'Private' : 'Isolated';
}

function groupSubnets(subnets: SubnetInfo[]): SubnetGroup[] {
  const groups = new Map<string, SubnetGroup>();
  for (const subnet of subnets) {
    const key = `${subnet.type},${subnet.name}`;
    const group = groups.get(key);
    if (group) group.subnets.push(subnet);
    else groups.set(key, { type: subnet.type, name: subnet.name, subnets: [subnet] });
  }
  for (const group of groups.values()) group.subnets.sort((a, b) => a.az.localeCompare(b.az));
  return [...groups.values()];
}

function assertSameAzs(groups: SubnetGroup[]): void {
  const azsOf = (group: SubnetGroup) => group.subnets.map((s) => s.az).join(',');
  for (const group of groups) {
    if (azsOf(group) !== azsOf(groups[0]!)) {
      throw new Error(
        `Not all subnets in the VPC have the same AZs: ${azsOf(group)} vs ${azsOf(groups[0]!)}`
      );
    }
  }
}
