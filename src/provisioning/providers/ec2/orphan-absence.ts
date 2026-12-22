import { coerceCfnBoolean } from '../../config-shape.js';
import {
  DescribeInternetGatewaysCommand,
  DescribeNetworkAclsCommand,
  DescribeRouteTablesCommand,
  DescribeSecurityGroupsCommand,
  DescribeVpnGatewaysCommand,
  type EC2Client,
} from '@aws-sdk/client-ec2';
import { errorNamed, readAbsenceInRegion, type AbsenceProbe } from '../../resource-absence.js';
import { sgProtocolKey } from '../../sg-rule-identity.js';
import { findResourceRoute } from './cidr-spelling.js';

type Read = { probe: AbsenceProbe; notFound: string[] };

const idOf = (prefix: string, id: string | undefined): id is string =>
  id !== undefined && new RegExp(`^${prefix}-[0-9a-f]+$`).test(id);

/** AWS reports ports back as sent only for these protocols. */
const PORTED_PROTOCOLS: ReadonlySet<unknown> = new Set(['tcp', 'udp', 'icmp', 'icmpv6']);

export async function readEc2ResourceAbsence(
  client: EC2Client,
  physicalId: string,
  resourceType: string,
  expectedRegion: string
): Promise<boolean | undefined> {
  const read = ec2AbsenceRead(client, physicalId, resourceType);
  if (read === undefined) return undefined;
  return readAbsenceInRegion(client, expectedRegion, read.probe, (e) =>
    errorNamed(e, ...read.notFound)
  );
}

function ec2AbsenceRead(
  client: EC2Client,
  physicalId: string,
  resourceType: string
): Read | undefined {
  const parts = physicalId.split('|');
  switch (resourceType) {
    case 'AWS::EC2::InternetGateway':
      if (!idOf('igw', physicalId)) return undefined;
      return {
        notFound: ['InvalidInternetGatewayID.NotFound'],
        probe: async () => {
          const r = await client.send(
            new DescribeInternetGatewaysCommand({
              InternetGatewayIds: [physicalId],
            })
          );
          return exactAnswer(r.InternetGateways, (g) => g.InternetGatewayId === physicalId);
        },
      };
    case 'AWS::EC2::RouteTable':
      if (!idOf('rtb', physicalId)) return undefined;
      return {
        notFound: ['InvalidRouteTableID.NotFound'],
        probe: async () => {
          const r = await client.send(
            new DescribeRouteTablesCommand({ RouteTableIds: [physicalId] })
          );
          return exactAnswer(r.RouteTables, (t) => t.RouteTableId === physicalId);
        },
      };
    case 'AWS::EC2::NetworkAcl':
      if (!idOf('acl', physicalId)) return undefined;
      return {
        notFound: ['InvalidNetworkAclID.NotFound'],
        probe: async () => {
          const r = await client.send(
            new DescribeNetworkAclsCommand({ NetworkAclIds: [physicalId] })
          );
          return exactAnswer(r.NetworkAcls, (a) => a.NetworkAclId === physicalId);
        },
      };
    case 'AWS::EC2::Route': {
      const [rtbId, destination] = parts;
      if (parts.length !== 2 || !idOf('rtb', rtbId) || !destination) return undefined;
      return {
        notFound: ['InvalidRouteTableID.NotFound'],
        probe: async () => {
          const r = await client.send(new DescribeRouteTablesCommand({ RouteTableIds: [rtbId] }));
          const table = single(r.RouteTables, (t) => t.RouteTableId === rtbId);
          if (table === null) return true;
          if (table === undefined) return undefined;
          return findResourceRoute(table.Routes, destination) === undefined;
        },
      };
    }
    case 'AWS::EC2::NetworkAclEntry': {
      const [aclId, rule, egress] = parts;
      if (
        parts.length !== 3 ||
        !idOf('acl', aclId) ||
        !/^\d+$/.test(rule ?? '') ||
        coerceCfnBoolean(egress) === undefined
      ) {
        return undefined;
      }
      return {
        notFound: ['InvalidNetworkAclID.NotFound'],
        probe: async () => {
          const r = await client.send(new DescribeNetworkAclsCommand({ NetworkAclIds: [aclId] }));
          const acl = single(r.NetworkAcls, (a) => a.NetworkAclId === aclId);
          if (acl === null) return true;
          if (acl === undefined) return undefined;
          const held = (acl.Entries ?? []).some(
            (e) => e.RuleNumber === Number(rule) && (e.Egress ?? false) === coerceCfnBoolean(egress)
          );
          return !held;
        },
      };
    }
    case 'AWS::EC2::SecurityGroupIngress': {
      const [groupId, protocol, from, to] = parts;
      if (
        parts.length !== 4 ||
        !idOf('sg', groupId) ||
        !protocol ||
        !/^-?\d+$/.test(from ?? '') ||
        !/^-?\d+$/.test(to ?? '')
      ) {
        return undefined;
      }
      const wanted = sgProtocolKey(protocol);
      const bound = (port: number | undefined): number | undefined =>
        port === undefined || port === -1 ? undefined : port;
      return {
        notFound: ['InvalidGroup.NotFound'],
        probe: async () => {
          const r = await client.send(new DescribeSecurityGroupsCommand({ GroupIds: [groupId] }));
          const sg = single(r.SecurityGroups, (g) => g.GroupId === groupId);
          if (sg === null) return true;
          if (sg === undefined) return undefined;
          const held = (sg.IpPermissions ?? []).some(
            (p) =>
              sgProtocolKey(p.IpProtocol) === wanted &&
              (!PORTED_PROTOCOLS.has(wanted) ||
                (bound(p.FromPort) === bound(Number(from)) &&
                  bound(p.ToPort) === bound(Number(to))))
          );
          return !held;
        },
      };
    }
    case 'AWS::EC2::SubnetRouteTableAssociation':
      if (!idOf('rtbassoc', physicalId)) return undefined;
      return {
        notFound: [],
        probe: async () => {
          const r = await client.send(
            new DescribeRouteTablesCommand({
              Filters: [
                {
                  Name: 'association.route-table-association-id',
                  Values: [physicalId],
                },
              ],
            })
          );
          const assoc = (r.RouteTables ?? [])
            .flatMap((t) => t.Associations ?? [])
            .find((a) => a.RouteTableAssociationId === physicalId);
          if (assoc === undefined) return r.NextToken ? undefined : true;
          const state = assoc.AssociationState?.State;
          return state === 'disassociated' ? true : state === 'failed' ? undefined : false;
        },
      };
    case 'AWS::EC2::SubnetNetworkAclAssociation':
      if (!idOf('aclassoc', physicalId)) return undefined;
      return {
        notFound: [],
        probe: async () => {
          const r = await client.send(
            new DescribeNetworkAclsCommand({
              Filters: [{ Name: 'association.association-id', Values: [physicalId] }],
            })
          );
          const held = (r.NetworkAcls ?? []).some((a) =>
            (a.Associations ?? []).some((x) => x.NetworkAclAssociationId === physicalId)
          );
          return held ? false : r.NextToken ? undefined : true;
        },
      };
    case 'AWS::EC2::VPCGatewayAttachment': {
      const [gatewayId, vpcId] = parts;
      if (parts.length !== 2 || !idOf('vpc', vpcId)) return undefined;
      if (idOf('igw', gatewayId)) {
        return {
          notFound: ['InvalidInternetGatewayID.NotFound'],
          probe: async () => {
            const r = await client.send(
              new DescribeInternetGatewaysCommand({
                InternetGatewayIds: [gatewayId],
              })
            );
            const igw = single(r.InternetGateways, (g) => g.InternetGatewayId === gatewayId);
            if (igw === null) return true;
            if (igw === undefined) return undefined;
            return !(igw.Attachments ?? []).some(
              (a) => a.VpcId === vpcId && a.State !== 'detached'
            );
          },
        };
      }
      if (idOf('vgw', gatewayId)) {
        return {
          notFound: ['InvalidVpnGatewayID.NotFound'],
          probe: async () => {
            const r = await client.send(
              new DescribeVpnGatewaysCommand({ VpnGatewayIds: [gatewayId] })
            );
            const vgw = single(r.VpnGateways, (g) => g.VpnGatewayId === gatewayId);
            if (vgw === null) return true;
            if (vgw === undefined) return undefined;
            if (vgw.State === 'deleted') return true;
            return !(vgw.VpcAttachments ?? []).some(
              (a) => a.VpcId === vpcId && a.State !== 'detached'
            );
          },
        };
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/** `null`: the id is gone. `undefined`: cannot tell. */
function single<T>(items: T[] | undefined, isAsked: (item: T) => boolean): T | null | undefined {
  if (items === undefined) return undefined;
  if (items.length === 0) return null;
  return items.length === 1 && isAsked(items[0]!) ? items[0] : undefined;
}

function exactAnswer<T>(
  items: T[] | undefined,
  isAsked: (item: T) => boolean
): boolean | undefined {
  const item = single(items, isAsked);
  return item === null ? true : item === undefined ? undefined : false;
}
