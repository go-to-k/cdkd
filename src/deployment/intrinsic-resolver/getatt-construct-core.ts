import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { displayMasked, logOperand, maskValueLeaves } from './masking-display.js';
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

/**
 * What a `constructAttribute` helper returns when none of its types matched,
 * so the caller tries the next group and finally the physical-id fallback.
 */
export const NOT_CONSTRUCTED: unique symbol = Symbol('NOT_CONSTRUCTED');

/**
 * `constructAttribute`'s per-type handlers for AWS::DynamoDB::Table through AWS::Kinesis::Stream, moved
 * verbatim and in order (issue #4337). Returns {@link NOT_CONSTRUCTED} when none
 * matched. Keep the `constructAttributeFor*` name and the `getatt-construct-*.ts`
 * file name: `scripts/gen-sdk-attr-coverage.ts` finds the handlers by both and
 * credits an attribute only for an explicit arm (a `case` that answers a value).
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
  // DynamoDB Table / GlobalTable (CDK TableV2 synthesizes as AWS::DynamoDB::GlobalTable; ARN format is identical)
  if (resourceType === 'AWS::DynamoDB::Table' || resourceType === 'AWS::DynamoDB::GlobalTable') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:dynamodb:${region}:${accountId}:table/${physicalId}`;
      case 'StreamArn':
        // Not buildable from the table name. Heal first (issue #3627): a
        // record imported before `import()` read it back lacks it, and
        // answering here never reached the #1852 re-read.
        healBeforeConstructing(resolver, context);
        refuseUnconstructibleAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          context,
          why: 'cdkd cannot build it from the table name',
          // The commonest way here is a table with no StreamSpecification:
          // it has no stream, so no re-read or re-import can produce one.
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

  // S3 Bucket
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

  // IAM Role
  if (resourceType === 'AWS::IAM::Role') {
    switch (attributeName) {
      case 'Arn':
        // The built ARN drops a non-`/` `Path`, so a record lacking `Arn` (one
        // imported before `import()` read it back) is re-read first; the
        // construction stays the answer when there is no heal (issue #3627).
        healBeforeConstructing(resolver, context);
        return `arn:${partition}:iam::${accountId}:role/${physicalId}`;
      case 'RoleId':
        // Not buildable from the role name: heal first (issue #3627).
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

  // VPC endpoint (go-to-k/cdkd#6939). The physical id is the endpoint id. A
  // `--no-wait` update records no `DnsEntries` / `NetworkInterfaceIds` while
  // `ModifyVpcEndpoint` has the endpoint `pending` (its interfaces are still
  // moving), so either is read live here and, while the endpoint is
  // `pending`, WAITED for through the deploy's deferred readiness of the
  // endpoint (go-to-k/cdkd#6940: one shared wait, bounded, Ctrl-C aware;
  // the provider's --no-wait create and modify defer it): only a REFERENCED value
  // pays for the wait. `CreationTimestamp` is read live without one. Nothing
  // is ever answered with the endpoint id: a read that leaves no value is
  // refused.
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
          `Fn::GetAtt ${displayMasked(resolver, attributeName, context)} needs a value it reports only once available`
        );
        if (ready !== undefined) {
          await ready;
          observed = await read();
        } else {
          // Not left pending by THIS deploy (an earlier --no-wait deploy's
          // modify): the bounded live wait, as the NAT / Connect arms do.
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

  // EC2 VPC - dynamic attributes (IPv6 CIDR requires DescribeVpcs after VPCCidrBlock association)
  if (resourceType === 'AWS::EC2::VPC') {
    switch (attributeName) {
      case 'VpcId':
        return physicalId;
      case 'CidrBlock':
        // Served out of the PERSISTED record, so it takes the note
        // (go-to-k/cdkd#2936). The operand that answers here is in practice
        // `properties`: `resolveGetAtt`'s flat lookup serves a PRESENT
        // `attributes.CidrBlock` first, with its own note. A whole-leaf
        // mask-only needle can still put `***` in `properties`, and served
        // unnoted it reaches the consumer's property with nothing recorded
        // for `refuseRedactedAttributeReads` to refuse.
        return noteAttributeSecrecy(
          resolver,
          logicalId,
          attributeName,
          resource.attributes?.['CidrBlock'] || resource.properties?.['CidrBlock'],
          context
        );
      case 'Ipv6CidrBlocks': {
        // Must fetch dynamically - IPv6 CIDR is added by VPCCidrBlock resource after VPC creation.
        // After CC API reports VPCCidrBlock CREATE success, the CIDR may still be in
        // 'associating' state. Retry up to 30s waiting for 'associated'.
        try {
          // Region-sensitive for the same reason as the `DescribeInstances`
          // / `DescribeLaunchTemplates` siblings below: a VPC id only
          // resolves in its own region, and a foreign-region client answers
          // `InvalidVpcID.NotFound`, which lands in the catch below and
          // degrades to an EMPTY list — a downstream `Fn::Select` on it then
          // fails, or a list-valued property ships empty. Routed through
          // `clientsForRegion` (issue #1994) rather than built here: the
          // per-call construction leaked one client + socket pool per
          // lookup and read `resolverRegion`, whose `AWS_REGION` /
          // `us-east-1` substitution is the FAIL-OPEN shape issue #1957
          // removed from the dynamic-reference lookups.
          const ec2 = resolver.clients.clientsForRegion(resolver.explicitRegion).ec2;
          const maxAttempts = 15;
          // Through the builder (issue #3479): the id is read off the STATE
          // RECORD, which is not always AWS-assigned (`cdkd import --resource
          // <id>=<physicalId>`, a record another binary or a hand edit
          // wrote), so being an id answers the secret question, not the
          // control-character one. Bound once for the five renders below.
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
                `Resolved VPC Ipv6CidrBlocks for ${loggedId}: ${logOperand(resolver, JSON.stringify(maskValueLeaves(resolver, blocks, context)), context, { render: 'plain' })}`
              );
              return blocks;
            }
            // Check if there are any associating CIDRs — if so, wait and retry
            const associating = associations.filter(
              (a) => a.Ipv6CidrBlockState?.State === 'associating'
            );
            if (associating.length === 0) {
              // No IPv6 CIDRs at all
              resolver.logger.debug(`No IPv6 CIDR associations found for VPC ${loggedId}`);
              return [];
            }
            // not-in-class(attempt): this loop's own counter, incremented by the `for` header — no template value can reach it.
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
          // go-to-k/cdkd#8837: a wait the deadline stopped is not "no blocks".
          rethrowIfDeadlineStopped(error);
          // The SDK message through the builder too: EC2's
          // `InvalidVpcID.NotFound` ECHOES the requested id, so sanitizing
          // only the id above would leave its copy in the message raw.
          // Rebuilt here rather than reusing `loggedId`, which the `try`
          // scopes away.
          resolver.logger.warn(
            `Failed to fetch VPC Ipv6CidrBlocks for ${logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' })}: ${logOperand(resolver, describeAwsFailure(error).detail, context, { render: 'plain' })}`
          );
          return [];
        }
      }
      case 'DefaultSecurityGroup': {
        // Reached only when the record OMITS the key: `resolveGetAtt`'s flat
        // lookup serves any present value first, `''` included.
        // `EC2Provider.createVpc` records the group id from a post-create
        // `DescribeSecurityGroups`, and omits the key when that read failed
        // (issue #3077), so this arm re-reads the same thing the provider
        // could not. It used to answer `attributes.DefaultSecurityGroup ||
        // physicalId` — the VPC id in a security-group position, with no
        // warning (issue #3096). A `vpc-...` can never satisfy an `sg-...`
        // slot, so a read that fails or finds nothing REFUSES instead;
        // unmarked, because the read can succeed on a retry.
        // The id goes into an EC2 FILTER value, and filters read `*` / `?`
        // as wildcards: a state record holding `vpc-*` would match every
        // VPC and serve another VPC's default group (#3096 security round).
        // Refused BEFORE the cache read AND the describe (the cache is keyed
        // by this id), and marked: the verdict is read off the persisted
        // record, which no retry rewrites, and the message interpolates the
        // logical id (#1838).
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
        // go-to-k/cdkd#6232: the `DefaultSecurityGroup` arm's twin. Reached
        // only when the record omits the key (`EC2Provider.createVpc` records
        // it from the same filtered read, absent when that read failed, and a
        // record written before #6232 lacks it). It used to fall back to the
        // VPC id with a warning. The id goes into an EC2 filter, hence the
        // same wildcard guard as above.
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
        // go-to-k/cdkd#6232: a LIST of association ids, which a
        // `VPCCidrBlock` sibling grows after the VPC is created, so it is read
        // live like `Ipv6CidrBlocks` (`isAlwaysLiveAttribute` skips a recorded
        // copy). The physical-id fallback handed `Fn::Select` the VPC id as a
        // string. A disassociated or failed association is left out, as the
        // `Ipv6CidrBlocks` arm leaves out an unassociated block.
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

  // IAM ManagedPolicy
  if (resourceType === 'AWS::IAM::ManagedPolicy') {
    switch (attributeName) {
      case 'PolicyArn':
        return physicalId;
      case 'PolicyId':
      case 'DefaultVersionId':
        // go-to-k/cdkd#6232: the provider records both from IAM's response;
        // a record written before that lacks them, so heal first. Neither
        // can be built from the ARN, so the physical-id fallback (the ARN,
        // with a warning) it used to take is refused.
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

  // IAM Policy
  if (resourceType === 'AWS::IAM::Policy') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:iam::${accountId}:policy/${physicalId}`;
      case 'PolicyId':
        // Not an attribute of this type: the CloudFormation schema's only
        // read-only property is `Id`, so CloudFormation rejects this
        // Fn::GetAtt at template validation.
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

  // IAM User
  if (resourceType === 'AWS::IAM::User') {
    switch (attributeName) {
      case 'Arn':
        // Path-less construction; heal first (issue #3627), as for the Role.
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

  // IAM Group
  if (resourceType === 'AWS::IAM::Group') {
    switch (attributeName) {
      case 'Arn':
        // Path-less construction; heal first (issue #3627), as for the Role.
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

  // IAM InstanceProfile
  if (resourceType === 'AWS::IAM::InstanceProfile') {
    switch (attributeName) {
      case 'Arn':
        // Path-less construction; heal first (issue #3627), as for the Role.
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

  // KMS Key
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

  // Cognito UserPool
  if (resourceType === 'AWS::Cognito::UserPool') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:cognito-idp:${region}:${accountId}:userpool/${physicalId}`;
      case 'UserPoolId':
        // The physical id IS the user pool id — a known-correct fallback,
        // so it must not route through the unknown-attribute guard.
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

  // Kinesis Stream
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

  // Route 53 HostedZone `HostedZoneFeatures.ChangeHistory` (go-to-k/cdkd#7822):
  // the record holds only `Id` / `NameServers`, and the struct changes after
  // the create (a tier change), so it is read live on every deploy
  // (`isAlwaysLiveAttribute`) through the provider's own read. Every other
  // attribute keeps the existing path below (the physical-id fallback).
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

  // ELBv2 TargetGroup `LoadBalancerArns` (go-to-k/cdkd#8021): a Listener /
  // ListenerRule attaches the load balancer after the group's create, so the
  // attribute is read live on every resolution (`isAlwaysLiveAttribute`).
  // A failed or empty-handed read is REFUSED, never answered from a stale
  // record or as an empty list it did not observe.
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
    // The id goes to AWS as a TargetGroupArns member: a record whose physical
    // id is not a target group ARN names nothing to read.
    if (!/^arn:[a-z-]+:elasticloadbalancing:[^:]+:\d{12}:targetgroup\//.test(physicalId)) {
      return refuse(
        "the state record's physical id is not a target group ARN",
        'Repair the record (cdkd import, or re-create the target group) and deploy again.'
      );
    }
    let loadBalancerArns: string[] | undefined;
    try {
      // Region-sensitive: a target group ARN only resolves in its own region,
      // which `elbv2Client` takes from `clientsForRegion(explicitRegion)`.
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

/**
 * How long `Fn::GetAtt [<EC2::VPCEndpoint>, DnsEntries | NetworkInterfaceIds]`
 * waits for a `pending` endpoint this deploy did not leave pending
 * (go-to-k/cdkd#6939; one this deploy left pending waits through its deferred
 * readiness, go-to-k/cdkd#6940): 10 minutes in 3 s polls, against the 30-60 s
 * an Interface endpoint measured. A mutable seam so tests do not sleep.
 */
export const vpcEndpointAttributeWait = {
  polls: 200,
  delayMs: 3_000,
  sleep: (ms: number): Promise<void> => deadlineSleep(ms),
};
