import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import {
  displayMasked,
  logOperand,
  maskValueLeaves,
  displayAttributeName,
} from './masking-display.js';
import { startInterruptWatch } from '../../provisioning/interrupt-watch.js';
import type { ResourceState } from '../../types/state.js';
import { IntrinsicResolutionRefusalError } from '../../utils/error-handler.js';
import {
  s3BucketArn,
  s3BucketDomainName,
  s3BucketDualStackDomainName,
  s3BucketRegionalDomainName,
  s3BucketWebsiteUrl,
} from '../../utils/s3-endpoints.js';
import { type ResolverContext, cachedVpcDefaultSecurityGroups, quotedRender } from './support.js';
import {
  isThrottlingError,
  isTransientServerError,
  markNonRetryable,
} from '../retryable-errors.js';
import {
  DescribeNetworkAclsCommand,
  DescribeSecurityGroupsCommand,
  DescribeVpcEndpointsCommand,
  DescribeVpcsCommand,
  type VpcEndpoint,
} from '@aws-sdk/client-ec2';
import { isoTimestampAttribute } from '../../provisioning/attribute-timestamp.js';
import { readTargetGroupLoadBalancerArns } from '../../provisioning/providers/elbv2/target-group-load-balancers.js';
import { dnsEntryStrings } from '../../provisioning/vpc-endpoint-dns-entries.js';
import {
  HOSTED_ZONE_CHANGE_HISTORY_ATTRIBUTE,
  readHostedZoneChangeHistory,
} from '../../provisioning/providers/route53/change-history.js';
import {
  describeFailureObserved,
  guardedPhysicalIdFallback,
  refuseUnconstructibleAttribute,
  refuseUndefinedAttribute,
  refuseUnservedAttribute,
} from './getatt-refusals.js';
import { healBeforeConstructing } from './getatt-heal.js';
import { noteAttributeSecrecy } from './getatt.js';
import { deadlineSleep, rethrowIfDeadlineStopped } from '../resource-deadline.js';

export const NOT_CONSTRUCTED: unique symbol = Symbol('NOT_CONSTRUCTED');

/**
 * Keep the `constructAttributeFor*` and `getatt-construct-*.ts` names: gen-sdk-attr-coverage.ts
 * finds handlers by them; only explicit arms count.
 */
export async function constructAttributeForCoreTypes(
  resolver: IntrinsicFunctionResolver,
  resource: ResourceState,
  attributeName: string,
  context: ResolverContext,
  logicalId: string,
  resourceType: ResourceState['resourceType'],
  physicalId: ResourceState['physicalId'],
  accountId: string,
  partition: string,
  region: string
): Promise<unknown> {
  if (resourceType === 'AWS::DynamoDB::Table' || resourceType === 'AWS::DynamoDB::GlobalTable') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:dynamodb:${region}:${accountId}:table/${physicalId}`;
      case 'StreamArn':
        healBeforeConstructing(resolver, context);
        refuseUnconstructibleAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          context,
          why: 'cdkd cannot build it from the table name',
          remedyWhenHealCompleted:
            'A table with no StreamSpecification has no stream, and CloudFormation cannot ' +
            'return a StreamArn for it either: add a StreamSpecification to the table. If ' +
            'it already has one, change any property of the table so its next update ' +
            're-records the attributes.',
        });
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

  if (resourceType === 'AWS::S3::Bucket') {
    switch (attributeName) {
      case 'Arn':
        return s3BucketArn(physicalId, region);
      case 'DomainName':
        return s3BucketDomainName(physicalId, region);
      case 'RegionalDomainName':
        return s3BucketRegionalDomainName(physicalId, region);
      case 'DualStackDomainName':
        return s3BucketDualStackDomainName(physicalId, region);
      case 'WebsiteURL':
        return s3BucketWebsiteUrl(physicalId, region);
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

  if (resourceType === 'AWS::IAM::Role') {
    switch (attributeName) {
      case 'Arn':
        healBeforeConstructing(resolver, context);
        return `arn:${partition}:iam::${accountId}:role/${physicalId}`;
      case 'RoleId':
        healBeforeConstructing(resolver, context);
        refuseUnconstructibleAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          context,
          why: 'cdkd cannot build it from the role name',
        });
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

  if (resourceType === 'AWS::EC2::VPCEndpoint') {
    if (attributeName === 'Id') return physicalId;
    if (
      attributeName === 'DnsEntries' ||
      attributeName === 'NetworkInterfaceIds' ||
      attributeName === 'CreationTimestamp'
    ) {
      const read = async (): Promise<{ endpoint?: VpcEndpoint; transient?: true }> => {
        try {
          const ec2 = resolver.clients.clientsForRegion(resolver.explicitRegion).ec2;
          const resp = await ec2.send(
            new DescribeVpcEndpointsCommand({ VpcEndpointIds: [physicalId] })
          );
          const endpoint = resp.VpcEndpoints?.find((e) => e.VpcEndpointId === physicalId);
          return endpoint === undefined ? {} : { endpoint };
        } catch (err) {
          if (isThrottlingError(err) || isTransientServerError(err)) return { transient: true };
          return refuseUnservedAttribute(resolver, {
            logicalId,
            attributeName,
            resourceType,
            physicalId,
            context,
            observed: describeFailureObserved(resolver, 'DescribeVpcEndpoints', err, context),
            remedy:
              'Fix the read (the ec2:DescribeVpcEndpoints permission, or the region) and deploy again.',
          });
        }
      };
      const pending = (observed: { endpoint?: VpcEndpoint; transient?: true }): boolean =>
        observed.transient === true ||
        (attributeName !== 'CreationTimestamp' &&
          observed.endpoint?.State?.toLowerCase() === 'pending');
      let observed = await read();
      if (pending(observed)) {
        const ready = context.deferredReadiness?.awaitReady(
          logicalId,
          `Fn::GetAtt ${displayAttributeName(resolver, attributeName, context)} needs a value it reports only once available`
        );
        if (ready !== undefined) {
          await ready;
          observed = await read();
        } else {
          const watch = startInterruptWatch(`VPC endpoint ${logicalId} attribute wait`);
          try {
            for (let poll = 0; poll < vpcEndpointAttributeWait.polls && pending(observed); poll++) {
              if (watch.isInterrupted()) throw watch.onInterrupted();
              await vpcEndpointAttributeWait.sleep(vpcEndpointAttributeWait.delayMs);
              observed = await read();
            }
          } finally {
            watch.dispose();
          }
        }
      }
      const endpoint = observed.endpoint;
      const refusal = {
        logicalId,
        attributeName,
        resourceType,
        physicalId,
        context,
        remedy:
          'Check the endpoint with `aws ec2 describe-vpc-endpoints`, then deploy again once it is available.',
      };
      if (observed.transient === true) {
        return refuseUnservedAttribute(resolver, {
          ...refusal,
          observed: 'DescribeVpcEndpoints stayed throttled or failing past the attribute wait',
        });
      }
      if (endpoint === undefined) {
        return refuseUnservedAttribute(resolver, {
          ...refusal,
          observed: 'DescribeVpcEndpoints reported no such endpoint',
        });
      }
      if (pending(observed)) {
        return refuseUnservedAttribute(resolver, {
          ...refusal,
          observed: 'the VPC endpoint stayed pending past the attribute wait',
        });
      }
      if (attributeName === 'DnsEntries') return dnsEntryStrings(endpoint);
      if (attributeName === 'NetworkInterfaceIds') return [...(endpoint.NetworkInterfaceIds ?? [])];
      const created = isoTimestampAttribute(endpoint.CreationTimestamp);
      if (created !== undefined) return created;
      return refuseUnservedAttribute(resolver, {
        ...refusal,
        observed: 'DescribeVpcEndpoints reported no CreationTimestamp for the endpoint',
      });
    }
  }

  if (resourceType === 'AWS::EC2::VPC') {
    switch (attributeName) {
      case 'VpcId':
        return physicalId;
      case 'CidrBlock':
        // noteAttributeSecrecy: `properties` can hold a masked `***` that must be recorded before
        // it reaches a consumer.
        return noteAttributeSecrecy(
          resolver,
          logicalId,
          attributeName,
          resource.attributes?.['CidrBlock'] || resource.properties?.['CidrBlock'],
          context
        );
      case 'Ipv6CidrBlocks': {
        // The IPv6 CIDR may still be `associating` after VPCCidrBlock CREATE succeeds, so wait for
        // `associated`.
        try {
          const ec2 = resolver.clients.clientsForRegion(resolver.explicitRegion).ec2;
          const maxAttempts = 15;
          const loggedId = logOperand(
            resolver,
            displayPhysicalId(resourceType, physicalId),
            context,
            { render: 'plain' }
          );
          for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const resp = await ec2.send(new DescribeVpcsCommand({ VpcIds: [physicalId] }));
            const associations = resp.Vpcs?.[0]?.Ipv6CidrBlockAssociationSet || [];
            const blocks = associations
              .filter((a) => a.Ipv6CidrBlockState?.State === 'associated')
              .map((a) => a.Ipv6CidrBlock);
            if (blocks.length > 0) {
              resolver.logger.debug(
                `Resolved VPC ${displayAttributeName(resolver, attributeName, context)} for ${loggedId}: ${logOperand(resolver, JSON.stringify(maskValueLeaves(resolver, blocks, context)), context, { render: 'plain' })}`
              );
              return blocks;
            }
            const associating = associations.filter(
              (a) => a.Ipv6CidrBlockState?.State === 'associating'
            );
            if (associating.length === 0) {
              resolver.logger.debug(`No IPv6 CIDR associations found for VPC ${loggedId}`);
              return [];
            }
            resolver.logger.debug(
              `VPC ${loggedId} IPv6 CIDR still associating (attempt ${attempt}/${maxAttempts}), waiting...`
            );
            await deadlineSleep(2000);
          }
          resolver.logger.warn(
            `VPC ${loggedId} IPv6 CIDR did not reach 'associated' state after ${maxAttempts} attempts`
          );
          return [];
        } catch (error) {
          rethrowIfDeadlineStopped(error);
          // EC2's NotFound message echoes the requested id, so sanitize the error message too.
          resolver.logger.warn(
            `Failed to fetch VPC ${displayAttributeName(resolver, attributeName, context)} for ${logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' })}: ${logOperand(resolver, describeAwsFailure(error).detail, context, { render: 'plain' })}`
          );
          return [];
        }
      }
      case 'DefaultSecurityGroup': {
        // `*`/`?` are wildcards in EC2 filters: `vpc-*` would return another VPC's default group,
        // so check the id shape first.
        if (!/^vpc-[0-9a-f]+$/.test(physicalId)) {
          throw markNonRetryable(
            new IntrinsicResolutionRefusalError(
              `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, DefaultSecurityGroup] for AWS::EC2::VPC: the ` +
                `state record's physical id ${quotedRender(logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' }).slice(0, 64), '"')} ` +
                `is not a VPC id (vpc-<hex>), so cdkd will not use it as an EC2 filter value. Repair the ` +
                `record (cdkd import, or re-create the VPC) and deploy again.`
            )
          );
        }
        const cachedGroupId = cachedVpcDefaultSecurityGroups[physicalId];
        if (cachedGroupId !== undefined) return cachedGroupId;
        let groupId: string | undefined;
        try {
          const ec2 = resolver.clients.clientsForRegion(resolver.explicitRegion).ec2;
          const resp = await ec2.send(
            new DescribeSecurityGroupsCommand({
              Filters: [
                { Name: 'vpc-id', Values: [physicalId] },
                { Name: 'group-name', Values: ['default'] },
              ],
            })
          );
          groupId = resp.SecurityGroups?.[0]?.GroupId;
        } catch (err) {
          refuseUnservedAttribute(resolver, {
            logicalId,
            attributeName,
            resourceType,
            physicalId,
            context,
            observed: describeFailureObserved(resolver, 'DescribeSecurityGroups', err, context),
            remedy:
              'Fix the read (the vpc-id / group-name filtered DescribeSecurityGroups permission, or the region) and deploy again.',
          });
        }
        if (groupId) {
          cachedVpcDefaultSecurityGroups[physicalId] = groupId;
          return groupId;
        }
        refuseUnservedAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          physicalId,
          context,
          observed: 'DescribeSecurityGroups found no group named "default" in the VPC',
          remedy: 'Check the VPC in the console, or reference the attribute from a later deploy.',
        });
      }
      case 'DefaultNetworkAcl': {
        // The id goes into an EC2 filter where `*`/`?` are wildcards, so check its shape first.
        if (!/^vpc-[0-9a-f]+$/.test(physicalId)) {
          throw markNonRetryable(
            new IntrinsicResolutionRefusalError(
              `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, DefaultNetworkAcl] for AWS::EC2::VPC: the ` +
                `state record's physical id ${quotedRender(logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' }).slice(0, 64), '"')} ` +
                `is not a VPC id (vpc-<hex>), so cdkd will not use it as an EC2 filter value. Repair the ` +
                `record (cdkd import, or re-create the VPC) and deploy again.`
            )
          );
        }
        let aclId: string | undefined;
        try {
          const ec2 = resolver.clients.clientsForRegion(resolver.explicitRegion).ec2;
          const resp = await ec2.send(
            new DescribeNetworkAclsCommand({
              Filters: [
                { Name: 'vpc-id', Values: [physicalId] },
                { Name: 'default', Values: ['true'] },
              ],
            })
          );
          aclId = resp.NetworkAcls?.[0]?.NetworkAclId;
        } catch (err) {
          refuseUnservedAttribute(resolver, {
            logicalId,
            attributeName,
            resourceType,
            physicalId,
            context,
            observed: describeFailureObserved(resolver, 'DescribeNetworkAcls', err, context),
            remedy:
              'Fix the read (the vpc-id / default filtered DescribeNetworkAcls permission, or the region) and deploy again.',
          });
        }
        if (aclId) return aclId;
        refuseUnservedAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          physicalId,
          context,
          observed: 'DescribeNetworkAcls found no default network ACL in the VPC',
          remedy: 'Check the VPC in the console, or reference the attribute from a later deploy.',
        });
      }
      case 'CidrBlockAssociations': {
        let associationIds: string[] | undefined;
        let vpcFound = false;
        try {
          const ec2 = resolver.clients.clientsForRegion(resolver.explicitRegion).ec2;
          const resp = await ec2.send(new DescribeVpcsCommand({ VpcIds: [physicalId] }));
          const vpc = resp.Vpcs?.[0];
          if (vpc) {
            vpcFound = true;
            associationIds = (vpc.CidrBlockAssociationSet ?? [])
              .filter((a) => {
                const state = a.CidrBlockState?.State;
                return state === 'associated' || state === 'associating';
              })
              .map((a) => a.AssociationId)
              .filter((id): id is string => typeof id === 'string' && id !== '');
          }
        } catch (err) {
          refuseUnservedAttribute(resolver, {
            logicalId,
            attributeName,
            resourceType,
            physicalId,
            context,
            observed: describeFailureObserved(resolver, 'DescribeVpcs', err, context),
            remedy: 'Fix the read (the DescribeVpcs permission, or the region) and deploy again.',
          });
        }
        if (associationIds && associationIds.length > 0) return associationIds;
        if (!vpcFound) {
          refuseUnservedAttribute(resolver, {
            logicalId,
            attributeName,
            resourceType,
            physicalId,
            context,
            observed: 'DescribeVpcs found no VPC with this id',
            remedy: 'Check the VPC in the console, or reference the attribute from a later deploy.',
          });
        }
        refuseUnservedAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          physicalId,
          context,
          observed: 'DescribeVpcs returned no associated CIDR block for the VPC',
          remedy: 'Check the VPC in the console, or reference the attribute from a later deploy.',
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

  if (resourceType === 'AWS::IAM::ManagedPolicy') {
    switch (attributeName) {
      case 'PolicyArn':
        return physicalId;
      case 'PolicyId':
      case 'DefaultVersionId':
        healBeforeConstructing(resolver, context);
        refuseUnconstructibleAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          context,
          why: 'cdkd cannot build it from the policy ARN',
        });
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

  if (resourceType === 'AWS::IAM::Policy') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:iam::${accountId}:policy/${physicalId}`;
      case 'PolicyId':
        refuseUndefinedAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          context,
          defined: 'Id',
        });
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

  if (resourceType === 'AWS::IAM::User') {
    switch (attributeName) {
      case 'Arn':
        healBeforeConstructing(resolver, context);
        return `arn:${partition}:iam::${accountId}:user/${physicalId}`;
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

  if (resourceType === 'AWS::IAM::Group') {
    switch (attributeName) {
      case 'Arn':
        healBeforeConstructing(resolver, context);
        return `arn:${partition}:iam::${accountId}:group/${physicalId}`;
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

  if (resourceType === 'AWS::IAM::InstanceProfile') {
    switch (attributeName) {
      case 'Arn':
        healBeforeConstructing(resolver, context);
        return `arn:${partition}:iam::${accountId}:instance-profile/${physicalId}`;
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

  if (resourceType === 'AWS::KMS::Key') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:kms:${region}:${accountId}:key/${physicalId}`;
      case 'KeyId':
        return physicalId;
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

  if (resourceType === 'AWS::Cognito::UserPool') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:cognito-idp:${region}:${accountId}:userpool/${physicalId}`;
      case 'UserPoolId':
        return physicalId;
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

  if (resourceType === 'AWS::Kinesis::Stream') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:kinesis:${region}:${accountId}:stream/${physicalId}`;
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

  if (
    resourceType === 'AWS::Route53::HostedZone' &&
    attributeName === HOSTED_ZONE_CHANGE_HISTORY_ATTRIBUTE
  ) {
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
    let history: Awaited<ReturnType<typeof readHostedZoneChangeHistory>>;
    try {
      history = await readHostedZoneChangeHistory(
        resolver.clients.clientsForRegion(resolver.explicitRegion).route53,
        physicalId
      );
    } catch (err) {
      return refuse(
        describeFailureObserved(resolver, 'GetHostedZone', err, context),
        'Fix the read (the route53:GetHostedZone permission) and deploy again.'
      );
    }
    if (history !== undefined) return history;
    return refuse(
      'GetHostedZone reports no Features.ChangeHistory for the hosted zone',
      'AWS does not report change history for this hosted zone; remove the reference to this attribute.'
    );
  }

  // Refuse a failed read; never answer a stale record or an empty list that was not observed.
  if (
    resourceType === 'AWS::ElasticLoadBalancingV2::TargetGroup' &&
    attributeName === 'LoadBalancerArns'
  ) {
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
    if (!/^arn:[a-z-]+:elasticloadbalancing:[^:]+:\d{12}:targetgroup\//.test(physicalId)) {
      return refuse(
        "the state record's physical id is not a target group ARN",
        'Repair the record (cdkd import, or re-create the target group) and deploy again.'
      );
    }
    let loadBalancerArns: string[] | undefined;
    try {
      loadBalancerArns = await readTargetGroupLoadBalancerArns(
        await resolver.clients.elbv2Client(),
        physicalId
      );
    } catch (err) {
      return refuse(
        describeFailureObserved(resolver, 'DescribeTargetGroups', err, context),
        'Fix the read (the elasticloadbalancing:DescribeTargetGroups permission, or the region) and deploy again.'
      );
    }
    if (loadBalancerArns !== undefined) return loadBalancerArns;
    return refuse(
      'DescribeTargetGroups reports no LoadBalancerArns for the target group',
      'Check that the target group still exists, and deploy again.'
    );
  }
  return NOT_CONSTRUCTED;
}

export const vpcEndpointAttributeWait = {
  polls: 200,
  delayMs: 3_000,
  sleep: (ms: number): Promise<void> => deadlineSleep(ms),
};
