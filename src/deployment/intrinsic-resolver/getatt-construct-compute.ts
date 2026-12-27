import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { cdkdRemedy } from '../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import {
  displayMasked,
  logOperand,
  maskValueLeaves,
  displayAttributeName,
} from './masking-display.js';
import { safeMsg } from '../../utils/display-safe.js';
import {
  isSettledButNotRunningInstanceState,
  isSettledInstanceState,
} from '../../provisioning/ec2-instance-state.js';
import type { ResourceState } from '../../types/state.js';
import { derivePartitionAndUrlSuffix } from '../../utils/aws-partition.js';
import { IntrinsicResolutionRefusalError } from '../../utils/error-handler.js';
import {
  type ResolverContext,
  cachedCloudFrontDomainNames,
  cachedEc2InstanceAttributes,
  cachedSecurityGroupVpcIds,
  quotedRender,
} from './support.js';
import { markNonRetryable } from '../retryable-errors.js';
import { StaleAttributeMissSignal } from '../stale-attribute-heal.js';
import { GetDistributionCommand } from '@aws-sdk/client-cloudfront';
import {
  DescribeInstancesCommand,
  DescribeLaunchTemplatesCommand,
  DescribeNatGatewaysCommand,
  DescribeNetworkAclsCommand,
  DescribeSecurityGroupsCommand,
  DescribeSubnetsCommand,
  type Subnet,
} from '@aws-sdk/client-ec2';
import { NOT_CONSTRUCTED } from './getatt-construct-core.js';
import { startInterruptWatch } from '../../provisioning/interrupt-watch.js';
import {
  describeFailureObserved,
  guardedPhysicalIdFallback,
  refuseUnservedAttribute,
} from './getatt-refusals.js';
import { healBeforeConstructing, staleRecordRemedy } from './getatt-heal.js';
import { deadlineSleep } from '../resource-deadline.js';

/**
 * Keep the `constructAttributeFor*` and `getatt-construct-*.ts` names: gen-sdk-attr-coverage.ts
 * finds handlers by them; only explicit arms count.
 */
export async function constructAttributeForComputeTypes(
  resolver: IntrinsicFunctionResolver,
  attributeName: string,
  context: ResolverContext,
  logicalId: string,
  resourceType: ResourceState['resourceType'],
  physicalId: ResourceState['physicalId'],
  accountId: string,
  partition: string,
  region: string
): Promise<unknown> {
  if (resourceType === 'AWS::Logs::LogGroup') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:logs:${region}:${accountId}:log-group:${physicalId}:*`;
      case 'LogGroupArn':
        // LogGroupArn has no `:*` suffix, unlike Arn.
        return `arn:${partition}:logs:${region}:${accountId}:log-group:${physicalId}`;
      default:
        return guardedPhysicalIdFallback(
          resolver,
          logicalId,
          attributeName,
          resourceType,
          physicalId,
          context
        );
    }
  }

  if (resourceType === 'AWS::ECR::Repository') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:ecr:${region}:${accountId}:repository/${physicalId}`;
      case 'RepositoryUri':
        return `${accountId}.dkr.ecr.${region}.${derivePartitionAndUrlSuffix(region).urlSuffix}/${physicalId}`;
      default:
        return guardedPhysicalIdFallback(
          resolver,
          logicalId,
          attributeName,
          resourceType,
          physicalId,
          context
        );
    }
  }

  if (resourceType === 'AWS::ECS::Cluster') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:ecs:${region}:${accountId}:cluster/${physicalId}`;
      default:
        return guardedPhysicalIdFallback(
          resolver,
          logicalId,
          attributeName,
          resourceType,
          physicalId,
          context
        );
    }
  }

  if (resourceType === 'AWS::ECS::Service') {
    switch (attributeName) {
      case 'Name': {
        const pipeIdx = physicalId.indexOf('|');
        const left = pipeIdx >= 0 ? physicalId.substring(0, pipeIdx) : physicalId;
        if (left.includes(':service/')) {
          const lastSlash = left.lastIndexOf('/');
          return lastSlash >= 0 ? left.substring(lastSlash + 1) : physicalId;
        }
        if (pipeIdx >= 0) {
          return physicalId.substring(pipeIdx + 1);
        }
        return physicalId;
      }
      case 'ServiceArn': {
        const pipeIdx = physicalId.indexOf('|');
        if (pipeIdx < 0) return physicalId;
        const left = physicalId.substring(0, pipeIdx);
        if (left.includes(':service/')) return left;
        const clusterIdx = left.indexOf(':cluster/');
        if (clusterIdx < 0) return physicalId;
        const clusterName = left.substring(clusterIdx + ':cluster/'.length);
        const serviceName = physicalId.substring(pipeIdx + 1);
        return `${left.substring(0, clusterIdx)}:service/${clusterName}/${serviceName}`;
      }
      default:
        return guardedPhysicalIdFallback(
          resolver,
          logicalId,
          attributeName,
          resourceType,
          physicalId,
          context
        );
    }
  }

  if (resourceType === 'AWS::EC2::SecurityGroup') {
    switch (attributeName) {
      case 'GroupId':
        return physicalId;
      case 'VpcId': {
        // A vpc- slot cannot take an sg- id: refuse on a failed read, never answer undefined or
        // the physical id.
        if (!/^sg-[0-9a-f]+$/.test(physicalId)) {
          throw markNonRetryable(
            new IntrinsicResolutionRefusalError(
              `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, VpcId] for AWS::EC2::SecurityGroup: the ` +
                `state record's physical id ${quotedRender(logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' }).slice(0, 64), '"')} ` +
                `is not a security group id (sg-<hex>), so cdkd will not look it up. Repair the ` +
                `record (cdkd import, or re-create the security group) and deploy again.`
            )
          );
        }
        const cachedVpcId = cachedSecurityGroupVpcIds[physicalId];
        if (cachedVpcId !== undefined) return cachedVpcId;
        let vpcId: string | undefined;
        try {
          const ec2 = resolver.clients.clientsForRegion(resolver.explicitRegion).ec2;
          const resp = await ec2.send(
            new DescribeSecurityGroupsCommand({ GroupIds: [physicalId] })
          );
          vpcId = resp.SecurityGroups?.[0]?.VpcId;
        } catch (err) {
          refuseUnservedAttribute(resolver, {
            logicalId,
            attributeName,
            resourceType,
            physicalId,
            context,
            observed: describeFailureObserved(resolver, 'DescribeSecurityGroups', err, context),
            remedy:
              'Fix the read (the ec2:DescribeSecurityGroups permission, or the region) and deploy again.',
          });
        }
        if (vpcId) {
          cachedSecurityGroupVpcIds[physicalId] = vpcId;
          return vpcId;
        }
        refuseUnservedAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          physicalId,
          context,
          observed: 'DescribeSecurityGroups reports no VpcId for the group',
          remedy:
            'Check the security group in the console, or reference the attribute from a later deploy.',
        });
      }
      default:
        return guardedPhysicalIdFallback(
          resolver,
          logicalId,
          attributeName,
          resourceType,
          physicalId,
          context
        );
    }
  }

  if (resourceType === 'AWS::EC2::Subnet') {
    switch (attributeName) {
      case 'SubnetId':
        return physicalId;
      case 'Ipv6CidrBlocks':
      case 'NetworkAclAssociationId':
      case 'BlockPublicAccessStates':
        return readSubnetAttributeLive(resolver, attributeName, context, logicalId, physicalId);
      case 'OutpostArn':
      case 'AvailabilityZone':
      case 'AvailabilityZoneId':
      case 'CidrBlock':
      case 'VpcId':
        healBeforeConstructing(resolver, context);
        return readSubnetAttributeLive(resolver, attributeName, context, logicalId, physicalId);
      default:
        if (attributeName.startsWith('BlockPublicAccessStates.')) {
          return readSubnetAttributeLive(resolver, attributeName, context, logicalId, physicalId);
        }
        return guardedPhysicalIdFallback(
          resolver,
          logicalId,
          attributeName,
          resourceType,
          physicalId,
          context
        );
    }
  }

  if (resourceType === 'AWS::EC2::Instance') {
    switch (attributeName) {
      case 'InstanceId':
        return physicalId;
      case 'PrivateIp':
      case 'PublicIp':
      case 'PrivateDnsName':
      case 'PublicDnsName':
      case 'AvailabilityZone': {
        const cacheKey = `${physicalId}#${attributeName}`;
        // Public IP/DNS are never cached: an EIP association can replace them after create.
        const cacheable = attributeName !== 'PublicIp' && attributeName !== 'PublicDnsName';
        const cached = cacheable ? cachedEc2InstanceAttributes[cacheKey] : undefined;
        if (cached !== undefined) {
          return cached;
        }
        let value: string | undefined;
        let stateName: string | undefined;
        const readyReason = `Fn::GetAtt ${displayAttributeName(resolver, attributeName, context)} needs a value it reports only once running`;
        const describe = async (firstRead = true): Promise<void> => {
          try {
            const clients = resolver.clients.clientsForRegion(resolver.explicitRegion);
            const response = await clients.ec2.send(
              new DescribeInstancesCommand({ InstanceIds: [physicalId] })
            );
            const instance = response.Reservations?.[0]?.Instances?.[0];
            stateName = instance?.State?.Name;
            switch (attributeName) {
              case 'PrivateIp':
                value = instance?.PrivateIpAddress;
                break;
              case 'PublicIp':
                value = instance?.PublicIpAddress;
                break;
              case 'PrivateDnsName':
                value = instance?.PrivateDnsName;
                break;
              case 'PublicDnsName':
                value = instance?.PublicDnsName;
                break;
              case 'AvailabilityZone':
                value = instance?.Placement?.AvailabilityZone;
                break;
            }
          } catch (err) {
            const ready =
              firstRead &&
              (err as { name?: unknown } | undefined)?.name === 'InvalidInstanceID.NotFound'
                ? context.deferredReadiness?.awaitReady(logicalId, readyReason)
                : undefined;
            if (ready !== undefined) {
              await ready;
              return describe(false);
            }
            refuseUnservedAttribute(resolver, {
              logicalId,
              attributeName,
              resourceType,
              physicalId,
              context,
              observed: describeFailureObserved(resolver, 'DescribeInstances', err, context),
              remedy:
                'Fix the read (the ec2:DescribeInstances permission, or the region) and deploy again.',
            });
          }
        };
        await describe();
        if (
          (value === undefined || value === null || value === '') &&
          !isSettledInstanceState(stateName)
        ) {
          const ready = context.deferredReadiness?.awaitReady(logicalId, readyReason);
          if (ready !== undefined) {
            await ready;
            await describe(false);
          }
        }
        if (value !== undefined && value !== null && value !== '') {
          if (cacheable) cachedEc2InstanceAttributes[cacheKey] = value;
          return value;
        }
        // A settled (not `pending`) instance with no public address answers `''`, uncached, unless
        // it is not running and has a recorded address.
        const settled = isSettledInstanceState(stateName);
        const publicMember = attributeName === 'PublicIp' || attributeName === 'PublicDnsName';
        // A stopped instance serves the recorded public address, not '': '' would rewrite every
        // reader on the next deploy.
        if (publicMember && isSettledButNotRunningInstanceState(stateName)) {
          const record = Object.hasOwn(context.resources, logicalId)
            ? context.resources[logicalId]?.attributes
            : undefined;
          const recorded =
            record !== undefined && Object.hasOwn(record, attributeName)
              ? record[attributeName]
              : undefined;
          if (typeof recorded === 'string') return recorded;
        }
        if (settled && publicMember) {
          return '';
        }
        const observedState = stateName === undefined ? 'no instance state' : `state ${stateName}`;
        refuseUnservedAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          physicalId,
          context,
          observed: `DescribeInstances reports no ${displayAttributeName(resolver, attributeName, context)} yet (${observedState})`,
          remedy: settled
            ? 'Check the instance in the console; a terminated or stopped instance has no such attribute to serve.'
            : 'Deploy without --no-wait so the instance is running before its attributes are read, or reference the attribute from a later deploy once it is.',
        });
      }
      default:
        return guardedPhysicalIdFallback(
          resolver,
          logicalId,
          attributeName,
          resourceType,
          physicalId,
          context
        );
    }
  }

  if (resourceType === 'AWS::EC2::NatGateway') {
    if (attributeName === 'NatGatewayId') return physicalId;
    if (
      attributeName === 'RouteTableId' ||
      attributeName === 'EniId' ||
      attributeName === 'AutoProvisionZones' ||
      attributeName === 'AutoScalingIps'
    ) {
      const read = async (): Promise<{
        state: string | undefined;
        regional: boolean;
        value: string | undefined;
      }> => {
        try {
          const clients = resolver.clients.clientsForRegion(resolver.explicitRegion);
          const response = await clients.ec2.send(
            new DescribeNatGatewaysCommand({ NatGatewayIds: [physicalId] })
          );
          const gateway = response.NatGateways?.find((g) => g.NatGatewayId === physicalId);
          const addresses = gateway?.NatGatewayAddresses ?? [];
          const primary = addresses.find((a) => a.IsPrimary === true) ?? addresses[0];
          const value =
            attributeName === 'RouteTableId'
              ? gateway?.RouteTableId
              : attributeName === 'AutoProvisionZones'
                ? gateway?.AutoProvisionZones
                : attributeName === 'AutoScalingIps'
                  ? gateway?.AutoScalingIps
                  : gateway?.AvailabilityMode === 'regional'
                    ? undefined
                    : primary?.NetworkInterfaceId;
          return {
            state: gateway?.State,
            regional: gateway?.AvailabilityMode === 'regional',
            value: typeof value === 'string' && value !== '' ? value : undefined,
          };
        } catch (err) {
          return refuseUnservedAttribute(resolver, {
            logicalId,
            attributeName,
            resourceType,
            physicalId,
            context,
            observed: describeFailureObserved(resolver, 'DescribeNatGateways', err, context),
            remedy:
              'Fix the read (the ec2:DescribeNatGateways permission, or the region) and deploy again.',
          });
        }
      };
      let observedRead = await read();
      if (observedRead.value === undefined && observedRead.state === 'pending') {
        const watch = startInterruptWatch(`NAT gateway ${logicalId} attribute wait`);
        try {
          for (
            let poll = 0;
            poll < natGatewayAttributeWait.polls && observedRead.state === 'pending';
            poll++
          ) {
            if (watch.isInterrupted()) throw watch.onInterrupted();
            await natGatewayAttributeWait.sleep(natGatewayAttributeWait.delayMs);
            observedRead = await read();
          }
        } finally {
          watch.dispose();
        }
      }
      if (observedRead.value !== undefined) return observedRead.value;
      if (observedRead.state === 'pending') {
        return refuseUnservedAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          physicalId,
          context,
          observed: 'the NAT gateway was still pending when the attribute wait ran out',
          remedy:
            'Check the gateway with `aws ec2 describe-nat-gateways`, then deploy again once it is available.',
        });
      }
      const remedy =
        observedRead.state === 'available'
          ? attributeName === 'EniId' && observedRead.regional
            ? 'The gateway is available and has no such value: a regional NAT gateway reports no single EniId. Reference another attribute.'
            : attributeName !== 'EniId' && !observedRead.regional
              ? 'The gateway is available, and AWS reports no such value for this zonal gateway; the attribute is set on regional NAT gateways. Reference another attribute.'
              : 'The gateway is available and AWS reports no such value for it; check it with `aws ec2 describe-nat-gateways`.'
          : observedRead.state === 'failed'
            ? 'The gateway is failed and has no such attribute to serve; fix the gateway and deploy again.'
            : observedRead.state === undefined
              ? 'DescribeNatGateways no longer returns the gateway; check it in the console.'
              : 'The gateway is deleted or being deleted and has no such attribute to serve.';
      return refuseUnservedAttribute(resolver, {
        logicalId,
        attributeName,
        resourceType,
        physicalId,
        context,
        observed: `DescribeNatGateways reports no ${displayAttributeName(resolver, attributeName, context)}`,
        remedy,
      });
    }
    return guardedPhysicalIdFallback(
      resolver,
      logicalId,
      attributeName,
      resourceType,
      physicalId,
      context
    );
  }

  if (resourceType === 'AWS::EC2::LaunchTemplate') {
    if (attributeName === 'LatestVersionNumber' || attributeName === 'DefaultVersionNumber') {
      // The heal records what it reads, so a later revert knows the number a reader holds.
      if (context.staleAttributeHeal?.phase === 'probe') throw new StaleAttributeMissSignal();
      try {
        const clients = resolver.clients.clientsForRegion(resolver.explicitRegion);
        const response = await clients.ec2.send(
          new DescribeLaunchTemplatesCommand({ LaunchTemplateIds: [physicalId] })
        );
        const lt = response.LaunchTemplates?.[0];
        const value =
          attributeName === 'LatestVersionNumber'
            ? lt?.LatestVersionNumber
            : lt?.DefaultVersionNumber;
        if (value !== undefined && value !== null) {
          return String(value);
        }
      } catch (err) {
        resolver.logger.warn(
          `DescribeLaunchTemplates(${logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' })}) failed for ${displayAttributeName(resolver, attributeName, context)}: ${logOperand(resolver, describeAwsFailure(err).detail, context, { render: 'plain' })}`
        );
      }
      return attributeName === 'LatestVersionNumber' ? '$Latest' : '$Default';
    }
    if (attributeName === 'LaunchTemplateId') {
      return physicalId;
    }
    return guardedPhysicalIdFallback(
      resolver,
      logicalId,
      attributeName,
      resourceType,
      physicalId,
      context
    );
  }

  if (resourceType === 'AWS::CloudFront::Distribution') {
    switch (attributeName) {
      case 'Id':
        return physicalId;
      case 'DomainName': {
        if (!/^[A-Z0-9]+$/.test(physicalId)) {
          throw markNonRetryable(
            new IntrinsicResolutionRefusalError(
              `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, DomainName] for AWS::CloudFront::Distribution: the ` +
                `state record's physical id ${quotedRender(logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' }).slice(0, 64), '"')} ` +
                `is not a distribution id (upper-case alphanumerics), so cdkd will not look it up. Repair the ` +
                `record (cdkd import, or re-create the distribution) and deploy again.`
            )
          );
        }
        const cachedDomainName = cachedCloudFrontDomainNames[physicalId];
        if (cachedDomainName !== undefined) return cachedDomainName;
        let domainName: string | undefined;
        try {
          const cloudFront = resolver.clients.clientsForRegion(resolver.explicitRegion).cloudFront;
          const resp = await cloudFront.send(new GetDistributionCommand({ Id: physicalId }));
          domainName = resp.Distribution?.DomainName;
        } catch (err) {
          refuseUnservedAttribute(resolver, {
            logicalId,
            attributeName,
            resourceType,
            physicalId,
            context,
            observed: describeFailureObserved(resolver, 'GetDistribution', err, context),
            remedy: 'Fix the read (the cloudfront:GetDistribution permission) and deploy again.',
          });
        }
        if (domainName) {
          cachedCloudFrontDomainNames[physicalId] = domainName;
          return domainName;
        }
        refuseUnservedAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          physicalId,
          context,
          observed: 'GetDistribution reports no DomainName',
          remedy:
            'Check the distribution in the console, or reference the attribute from a later deploy.',
        });
      }
      default:
        return guardedPhysicalIdFallback(
          resolver,
          logicalId,
          attributeName,
          resourceType,
          physicalId,
          context
        );
    }
  }

  if (resourceType === 'AWS::RDS::DBProxy' || resourceType === 'AWS::RDS::DBProxyEndpoint') {
    if (attributeName === 'VpcId') {
      // In the probe phase, signal a miss so the heal can re-read VpcId through `import()` before
      // this refuses.
      if (context.staleAttributeHeal?.phase === 'probe') throw new StaleAttributeMissSignal();
      const vpcIdHealOutcome =
        context.staleAttributeHeal?.phase === 'settled'
          ? context.staleAttributeHeal.outcome
          : undefined;
      throw markNonRetryable(
        new IntrinsicResolutionRefusalError(
          `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayAttributeName(resolver, attributeName, context)}] for ${resourceType}: ` +
            `the state record holds no VpcId for it (the read-back that would have recorded it reported none), ` +
            `and the physical id ${quotedRender(logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' }), '"')} is a name, not a VPC id, so cdkd ` +
            `refuses to substitute it. ` +
            `${staleRecordRemedy(resolver, vpcIdHealOutcome, context)} Referencing the VPC directly also works.`
        )
      );
    }
    return guardedPhysicalIdFallback(
      resolver,
      logicalId,
      attributeName,
      resourceType,
      physicalId,
      context
    );
  }
  return NOT_CONSTRUCTED;
}

export const natGatewayAttributeWait = {
  polls: 60,
  delayMs: 10_000,
  sleep: (ms: number): Promise<void> => deadlineSleep(ms),
};

/** The fixed wait must stay within what account-drain.ts sizes its hang guard against. */
export const subnetIpv6AttributeWait = {
  attempts: 15,
  delayMs: 2_000,
  sleep: (ms: number): Promise<void> => deadlineSleep(ms),
};

async function readSubnetAttributeLive(
  resolver: IntrinsicFunctionResolver,
  attributeName: string,
  context: ResolverContext,
  logicalId: string,
  physicalId: string
): Promise<unknown> {
  const resourceType = 'AWS::EC2::Subnet';
  // `*`/`?` are wildcards in EC2 filter values, and the state-record id is not always
  // AWS-assigned.
  if (!/^subnet-[0-9a-f]+$/.test(physicalId)) {
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayAttributeName(resolver, attributeName, context)}] for AWS::EC2::Subnet: the ` +
          `state record's physical id ${quotedRender(logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' }).slice(0, 64), '"')} ` +
          `is not a subnet id (subnet-<hex>), so cdkd will not look it up. Repair the ` +
          `record (cdkd import, or re-create the subnet) and deploy again.`
      )
    );
  }
  const ec2 = resolver.clients.clientsForRegion(resolver.explicitRegion).ec2;
  const refuse = (observed: string, remedy: string): never =>
    refuseUnservedAttribute(resolver, {
      logicalId,
      attributeName,
      resourceType,
      physicalId,
      context,
      observed,
      remedy,
    });

  if (attributeName === 'NetworkAclAssociationId') {
    let associationId: string | undefined;
    try {
      const resp = await ec2.send(
        new DescribeNetworkAclsCommand({
          Filters: [{ Name: 'association.subnet-id', Values: [physicalId] }],
        })
      );
      associationId = resp.NetworkAcls?.flatMap((acl) => acl.Associations ?? []).find(
        (a) => a.SubnetId === physicalId
      )?.NetworkAclAssociationId;
    } catch (err) {
      refuse(
        describeFailureObserved(resolver, 'DescribeNetworkAcls', err, context),
        'Fix the read (the ec2:DescribeNetworkAcls permission, or the region) and deploy again.'
      );
    }
    if (associationId) return associationId;
    return refuse(
      'DescribeNetworkAcls reports no network ACL association for the subnet',
      'Check the subnet in the console, or reference the attribute from a later deploy.'
    );
  }

  const describe = async (): Promise<Subnet | undefined> => {
    try {
      const resp = await ec2.send(new DescribeSubnetsCommand({ SubnetIds: [physicalId] }));
      return resp.Subnets?.[0];
    } catch (err) {
      return refuse(
        describeFailureObserved(resolver, 'DescribeSubnets', err, context),
        'Fix the read (the ec2:DescribeSubnets permission, or the region) and deploy again.'
      );
    }
  };
  const notFound = (): never =>
    refuse(
      'DescribeSubnets returned no subnet for it',
      `Check that the subnet still exists in this region, or repair the record with ${cdkdRemedy('cdkd import')}.`
    );

  if (attributeName === 'Ipv6CidrBlocks') {
    const loggedId = logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, {
      render: 'plain',
    });
    const { attempts, delayMs } = subnetIpv6AttributeWait;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const subnet = (await describe()) ?? notFound();
      const associations = subnet.Ipv6CidrBlockAssociationSet ?? [];
      const blocks = associations
        .filter((a) => a.Ipv6CidrBlockState?.State === 'associated' && a.Ipv6CidrBlock)
        .map((a) => a.Ipv6CidrBlock as string);
      if (blocks.length > 0) {
        resolver.logger.debug(
          safeMsg`Resolved Subnet ${displayAttributeName(resolver, attributeName, context)} for ${loggedId}: ${logOperand(resolver, JSON.stringify(maskValueLeaves(resolver, blocks, context)), context, { render: 'plain' })}`
        );
        return blocks;
      }
      if (!associations.some((a) => a.Ipv6CidrBlockState?.State === 'associating')) {
        resolver.logger.debug(safeMsg`No IPv6 CIDR associations found for Subnet ${loggedId}`);
        return [];
      }
      if (attempt < attempts) {
        resolver.logger.debug(
          safeMsg`Subnet ${loggedId} IPv6 CIDR still associating (attempt ${attempt}/${attempts}), waiting...`
        );
        await subnetIpv6AttributeWait.sleep(delayMs);
      }
    }
    return refuse(
      `the subnet's IPv6 CIDR block was still associating after ${attempts} reads`,
      'Deploy again once the block is associated.'
    );
  }

  const subnet = (await describe()) ?? notFound();
  let value: unknown;
  switch (attributeName) {
    case 'BlockPublicAccessStates':
      value = subnet.BlockPublicAccessStates;
      break;
    case 'OutpostArn':
      value = subnet.OutpostArn;
      break;
    case 'AvailabilityZone':
      value = subnet.AvailabilityZone;
      break;
    case 'AvailabilityZoneId':
      value = subnet.AvailabilityZoneId;
      break;
    case 'CidrBlock':
      value = subnet.CidrBlock;
      break;
    case 'VpcId':
      value = subnet.VpcId;
      break;
    default: {
      value = subnet.BlockPublicAccessStates;
      for (const part of attributeName.split('.').slice(1)) {
        value =
          value !== null && typeof value === 'object' && Object.hasOwn(value, part)
            ? (value as Record<string, unknown>)[part]
            : undefined;
      }
    }
  }
  if (value !== undefined && value !== null && value !== '') return value;
  let observed = 'DescribeSubnets reports no value for the subnet';
  if (attributeName === 'OutpostArn') {
    observed = 'DescribeSubnets reports no OutpostArn: the subnet is not on an Outpost';
  } else if (attributeName === 'CidrBlock') {
    observed = 'DescribeSubnets reports no CidrBlock: an IPv6-only subnet has no IPv4 block';
  }
  return refuse(
    observed,
    'Reference an attribute the subnet has, or check the subnet in the console.'
  );
}
