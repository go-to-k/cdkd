import { coerceCfnBoolean } from '../../config-shape.js';
import {
  DescribeVpcsCommand,
  DescribeInternetGatewaysCommand,
  DescribeRouteTablesCommand,
  DescribeVpnGatewaysCommand,
  DescribeNatGatewaysCommand,
  DescribeAddressesCommand,
  DescribeSubnetsCommand,
  DescribeSecurityGroupsCommand,
  DescribeSecurityGroupRulesCommand,
  DescribeInstancesCommand,
  DescribeNetworkAclsCommand,
} from '@aws-sdk/client-ec2';
import { findResourceRoute } from './cidr-spelling.js';
import {
  compositeIdSeparatorRefusal,
  logicalIdShown,
  packCompositeId,
} from '../../composite-id.js';
import { definedAttributes } from '../../attribute-map.js';
import {
  isPlainImportJson,
  refusalTypeShown,
  remedyLogicalId,
  VALUE_NOT_SHOWN,
} from '../../import-helpers.js';
import { commandHole } from '../../../utils/pasteable-command.js';
import type { ResourceImportInput, ResourceImportResult } from '../../../types/resource.js';
import { describedInstanceAttributes } from './instance-support.js';
import { natGatewayAttributes } from './nat-support.js';
import { vpcGatewayAttachmentAttributes } from './network-support.js';
import { SG_RULE_ID_PATTERN } from './sg-support.js';
import type { EC2Provider } from '../ec2-provider.js';

/** The rule is told apart by these three, so one that is not known is refused, never defaulted. */
function declaredAclEntry(input: ResourceImportInput): {
  networkAclId: string;
  ruleNumber: number;
  egress: boolean;
} {
  const deployed = input.cloudFormationDeployedProperties;
  const properties =
    input.knownPhysicalIdFromCloudFormation && deployed ? deployed : input.properties;
  const unknown = (property: string, shape: string): Error => {
    const value = properties[property];
    return new Error(
      `Cannot look up ${refusalTypeShown(input.resourceType)} ${logicalIdShown(input.logicalId)}: ` +
        `AWS finds it by its network ACL, rule number and direction, and ${property} ` +
        `${isPlainImportJson(value) ? JSON.stringify(value) : VALUE_NOT_SHOWN} is not known as ` +
        `${shape} during import. Import only this resource, without ` +
        `--migrate-from-cloudformation: --resource ${remedyLogicalId(input.logicalId)}=` +
        `${commandHole('networkAclId|ruleNumber|egress')}.`
    );
  };
  const { NetworkAclId: networkAclId, RuleNumber: rule, Egress: egress } = properties;
  if (typeof networkAclId !== 'string' || !/^acl-[0-9a-f]+$/.test(networkAclId)) {
    throw unknown('NetworkAclId', 'a network ACL id (acl-...)');
  }
  const ruleNumber = typeof rule === 'string' || typeof rule === 'number' ? Number(rule) : NaN;
  if (rule === '' || !Number.isInteger(ruleNumber)) throw unknown('RuleNumber', 'a number');
  const direction = egress === undefined ? false : coerceCfnBoolean(egress);
  if (typeof direction !== 'boolean') throw unknown('Egress', 'true or false');
  return { networkAclId, ruleNumber, egress: direction };
}

export async function verifyExplicit(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown>,
  input?: ResourceImportInput
): Promise<ResourceImportResult | null> {
  try {
    switch (resourceType) {
      case 'AWS::EC2::VPC': {
        const resp = await this.ec2Client.send(new DescribeVpcsCommand({ VpcIds: [physicalId] }));
        const vpc = resp.Vpcs?.[0];
        return vpc
          ? {
              physicalId,
              attributes: definedAttributes({ VpcId: physicalId, CidrBlock: vpc.CidrBlock }),
            }
          : null;
      }
      case 'AWS::EC2::Subnet': {
        const resp = await this.ec2Client.send(
          new DescribeSubnetsCommand({ SubnetIds: [physicalId] })
        );
        const subnet = resp.Subnets?.[0];
        return subnet
          ? {
              physicalId,
              attributes: definedAttributes({
                SubnetId: physicalId,
                AvailabilityZone: subnet.AvailabilityZone,
                AvailabilityZoneId: subnet.AvailabilityZoneId,
                CidrBlock: subnet.CidrBlock,
                VpcId: subnet.VpcId,
              }),
            }
          : null;
      }
      case 'AWS::EC2::SecurityGroup': {
        const resp = await this.ec2Client.send(
          new DescribeSecurityGroupsCommand({ GroupIds: [physicalId] })
        );
        const group = resp.SecurityGroups?.[0];
        if (!group) return null;
        return {
          physicalId,
          attributes: definedAttributes({ GroupId: physicalId, VpcId: group.VpcId }),
        };
      }
      case 'AWS::EC2::SecurityGroupIngress': {
        // Anchored match: a composite id starting sgr- makes AWS throw Malformed, which
        // isNotFoundError misses, aborting the whole import.
        if (!SG_RULE_ID_PATTERN.test(physicalId)) return null;
        const resp = await this.ec2Client.send(
          new DescribeSecurityGroupRulesCommand({ SecurityGroupRuleIds: [physicalId] })
        );
        const rule = resp.SecurityGroupRules?.[0];
        // Reject egress rule ids: delete calls RevokeSecurityGroupIngress, which would silently do
        // nothing.
        if (!rule || rule.IsEgress === true) return null;
        if (!rule.GroupId || !rule.IpProtocol || !rule.SecurityGroupRuleId) return null;
        const segments = [
          { name: 'groupId', value: rule.GroupId },
          { name: 'ipProtocol', value: rule.IpProtocol },
          { name: 'fromPort', value: rule.FromPort ?? '-1' },
          { name: 'toPort', value: rule.ToPort ?? '-1' },
        ];
        const refusal = compositeIdSeparatorRefusal(
          'AWS::EC2::SecurityGroupIngress',
          logicalId,
          segments
        );
        if (refusal !== undefined) {
          this.logger.warn(`${refusal} Skipping import.`);
          return null;
        }
        return {
          physicalId: packCompositeId('AWS::EC2::SecurityGroupIngress', logicalId, segments),
          attributes: { Id: rule.SecurityGroupRuleId },
        };
      }
      case 'AWS::EC2::NatGateway': {
        const resp = await this.ec2Client.send(
          new DescribeNatGatewaysCommand({ NatGatewayIds: [physicalId] })
        );
        const gw = resp.NatGateways?.find((g) => g.State !== 'deleted' && g.State !== 'deleting');
        return gw ? { physicalId, attributes: natGatewayAttributes(gw) } : null;
      }
      case 'AWS::EC2::EIP': {
        const { allocationId, publicIp } = this.parseEipPhysicalId(physicalId);
        const filter = allocationId
          ? { AllocationIds: [allocationId] }
          : { PublicIps: publicIp ? [publicIp] : [] };
        const resp = await this.ec2Client.send(new DescribeAddressesCommand(filter));
        const addr = resp.Addresses?.[0];
        if (!addr?.AllocationId || !addr.PublicIp) return null;
        const eipRefusal = compositeIdSeparatorRefusal('AWS::EC2::EIP', logicalId, [
          { name: 'publicIp', value: addr.PublicIp },
          { name: 'allocationId', value: addr.AllocationId },
        ]);
        if (eipRefusal !== undefined) {
          this.logger.warn(`${eipRefusal} Skipping import.`);
          return null;
        }
        return {
          physicalId: this.eipPhysicalId(logicalId, addr.PublicIp, addr.AllocationId),
          attributes: { AllocationId: addr.AllocationId, PublicIp: addr.PublicIp },
        };
      }
      // Shape-check every id before the call: *.Malformed is not matched by isNotFoundError and
      // would abort the whole import.
      case 'AWS::EC2::RouteTable': {
        if (!/^rtb-[0-9a-f]+$/.test(physicalId)) return null;
        const resp = await this.ec2Client.send(
          new DescribeRouteTablesCommand({ RouteTableIds: [physicalId] })
        );
        return resp.RouteTables?.[0]
          ? { physicalId, attributes: { RouteTableId: physicalId } }
          : null;
      }
      case 'AWS::EC2::InternetGateway': {
        if (!/^igw-[0-9a-f]+$/.test(physicalId)) return null;
        const resp = await this.ec2Client.send(
          new DescribeInternetGatewaysCommand({ InternetGatewayIds: [physicalId] })
        );
        return resp.InternetGateways?.[0]
          ? { physicalId, attributes: { InternetGatewayId: physicalId } }
          : null;
      }
      case 'AWS::EC2::NetworkAcl': {
        if (!/^acl-[0-9a-f]+$/.test(physicalId)) return null;
        const resp = await this.ec2Client.send(
          new DescribeNetworkAclsCommand({ NetworkAclIds: [physicalId] })
        );
        return resp.NetworkAcls?.[0] ? { physicalId, attributes: { Id: physicalId } } : null;
      }
      case 'AWS::EC2::Route': {
        const [routeTableId, destination, ...rest] = physicalId.split('|');
        if (rest.length > 0 || !routeTableId || !destination) return null;
        if (!/^rtb-[0-9a-f]+$/.test(routeTableId)) return null;
        const resp = await this.ec2Client.send(
          new DescribeRouteTablesCommand({ RouteTableIds: [routeTableId] })
        );
        // AWS stores destinations canonical, so compare canonically but record the id as given. A
        // local or propagated route is not an AWS::EC2::Route.
        const found = findResourceRoute(resp.RouteTables?.[0]?.Routes, destination) !== undefined;
        return found ? { physicalId, attributes: {} } : null;
      }
      case 'AWS::EC2::VPCGatewayAttachment': {
        // CloudFormation ids are IGW|vpc or VGW|vpc (imported: vpc|IGW); cdkd's is gatewayId|vpc.
        const segments = physicalId.split('|');
        if (segments.length !== 2) return null;
        const vpcId =
          segments.find((seg) => /^vpc-[0-9a-f]+$/.test(seg)) ??
          (typeof properties['VpcId'] === 'string' ? properties['VpcId'] : undefined);
        if (!vpcId || !/^vpc-[0-9a-f]+$/.test(vpcId)) return null;
        const isVpn =
          segments.includes('VGW') ||
          segments.some((seg) => seg.startsWith('vgw-')) ||
          properties['VpnGatewayId'] !== undefined;
        if (isVpn && segments.some((seg) => seg === 'IGW' || seg.startsWith('igw-'))) {
          return null;
        }
        let gatewayId: string | undefined;
        if (isVpn) {
          const declared =
            segments.find((seg) => /^vgw-[0-9a-f]+$/.test(seg)) ??
            (typeof properties['VpnGatewayId'] === 'string'
              ? properties['VpnGatewayId']
              : undefined);
          if (declared !== undefined && !/^vgw-[0-9a-f]+$/.test(declared)) return null;
          const resp = await this.ec2Client.send(
            new DescribeVpnGatewaysCommand(
              declared
                ? { VpnGatewayIds: [declared] }
                : { Filters: [{ Name: 'attachment.vpc-id', Values: [vpcId] }] }
            )
          );
          gatewayId = resp.VpnGateways?.find(
            (g) =>
              g.State !== 'deleted' &&
              g.VpcAttachments?.some((a) => a.VpcId === vpcId && a.State === 'attached')
          )?.VpnGatewayId;
        } else {
          const declared =
            segments.find((seg) => /^igw-[0-9a-f]+$/.test(seg)) ??
            (typeof properties['InternetGatewayId'] === 'string'
              ? properties['InternetGatewayId']
              : undefined);
          if (declared !== undefined && !/^igw-[0-9a-f]+$/.test(declared)) return null;
          const resp = await this.ec2Client.send(
            new DescribeInternetGatewaysCommand(
              declared
                ? { InternetGatewayIds: [declared] }
                : { Filters: [{ Name: 'attachment.vpc-id', Values: [vpcId] }] }
            )
          );
          gatewayId = resp.InternetGateways?.find((g) =>
            g.Attachments?.some(
              // IGW attachments report state available, which the SDK's AttachmentStatus type does
              // not list.
              (a) => a.VpcId === vpcId && ['available', 'attached'].includes(String(a.State))
            )
          )?.InternetGatewayId;
        }
        if (!gatewayId) return null;
        const attachmentSegments = [
          { name: isVpn ? 'vpnGatewayId' : 'internetGatewayId', value: gatewayId },
          { name: 'vpcId', value: vpcId },
        ];
        const refusal = compositeIdSeparatorRefusal(resourceType, logicalId, attachmentSegments);
        if (refusal !== undefined) {
          this.logger.warn(`${refusal} Skipping import.`);
          return null;
        }
        return {
          physicalId: packCompositeId(resourceType, logicalId, attachmentSegments),
          attributes: vpcGatewayAttachmentAttributes(isVpn ? 'vgw' : 'igw'),
        };
      }
      case 'AWS::EC2::NetworkAclEntry': {
        const own = /^(acl-[0-9a-f]+)\|(\d+)\|(true|false)$/i.exec(physicalId);
        const address = own
          ? {
              networkAclId: own[1]!,
              ruleNumber: Number(own[2]),
              egress: coerceCfnBoolean(own[3]) === true,
            }
          : input && declaredAclEntry(input);
        if (address === undefined) return null;
        const { networkAclId, ruleNumber, egress } = address;
        const resp = await this.ec2Client.send(
          new DescribeNetworkAclsCommand({ NetworkAclIds: [networkAclId] })
        );
        const entry = resp.NetworkAcls?.[0]?.Entries?.find(
          (e) => e.RuleNumber === ruleNumber && (e.Egress ?? false) === egress
        );
        if (!entry) return null;
        const entrySegments = [
          { name: 'networkAclId', value: networkAclId },
          { name: 'ruleNumber', value: ruleNumber },
          { name: 'egress', value: egress },
        ];
        const refusal = compositeIdSeparatorRefusal(resourceType, logicalId, entrySegments);
        if (refusal !== undefined) {
          this.logger.warn(`${refusal} Skipping import.`);
          return null;
        }
        return {
          physicalId: packCompositeId(resourceType, logicalId, entrySegments),
          attributes: {},
        };
      }
      case 'AWS::EC2::SubnetRouteTableAssociation': {
        if (!/^rtbassoc-[0-9a-f]+$/.test(physicalId)) return null;
        const resp = await this.ec2Client.send(
          new DescribeRouteTablesCommand({
            Filters: [{ Name: 'association.route-table-association-id', Values: [physicalId] }],
          })
        );
        return resp.RouteTables?.[0] ? { physicalId, attributes: {} } : null;
      }
      case 'AWS::EC2::SubnetNetworkAclAssociation': {
        if (!/^aclassoc-[0-9a-f]+$/.test(physicalId)) return null;
        const resp = await this.ec2Client.send(
          new DescribeNetworkAclsCommand({
            Filters: [{ Name: 'association.association-id', Values: [physicalId] }],
          })
        );
        return resp.NetworkAcls?.[0]
          ? { physicalId, attributes: { AssociationId: physicalId } }
          : null;
      }
      case 'AWS::EC2::Instance': {
        if (!/^i-[0-9a-f]+$/.test(physicalId)) return null;
        const resp = await this.ec2Client.send(
          new DescribeInstancesCommand({ InstanceIds: [physicalId] })
        );
        const instance = resp.Reservations?.[0]?.Instances?.[0];
        const state = instance?.State?.Name;
        if (!instance || state === 'terminated' || state === 'shutting-down') return null;
        return { physicalId, attributes: describedInstanceAttributes(physicalId, instance) };
      }
      default:
        return null;
    }
  } catch (error) {
    if (this.isNotFoundError(error)) return null;
    throw error;
  }
}

export const verifyExplicitMethods = { verifyExplicit };
