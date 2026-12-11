import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { cdkdRemedy } from '../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { displayMasked, logOperand, maskValueLeaves } from './masking-display.js';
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

/**
 * `constructAttribute`'s per-type handlers for AWS::Logs::LogGroup through AWS::RDS::DBProxy, moved
 * verbatim and in order (issue #4337). Returns {@link NOT_CONSTRUCTED} when none
 * matched. Keep the `constructAttributeFor*` name and the `getatt-construct-*.ts`
 * file name: `scripts/gen-sdk-attr-coverage.ts` finds the handlers by both and
 * credits an attribute only for an explicit arm (a `case` that answers a value).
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
  // CloudWatch Logs Log Group
  if (resourceType === 'AWS::Logs::LogGroup') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:logs:${region}:${accountId}:log-group:${physicalId}:*`;
      case 'LogGroupArn':
        // The read-only attribute AWS added in 2026-12 (schema refresh #8013):
        // the same ARN WITHOUT the `:*` suffix, measured against CloudFormation
        // (`arn:aws:logs:us-east-1:<acct>:log-group:<name>`). Without this arm
        // it fell to the shape guard below and hard-failed the deploy.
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

  // ECR Repository
  if (resourceType === 'AWS::ECR::Repository') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:ecr:${region}:${accountId}:repository/${physicalId}`;
      case 'RepositoryUri':
        // The URL SUFFIX is derived for the same reason the partition is
        // (issue #1730 review): an ECR registry host is
        // `<acct>.dkr.ecr.<region>.amazonaws.com.cn` in `aws-cn`, so a
        // hardcoded `amazonaws.com` is the identical defect one field over —
        // and this is the very attribute whose account embedding the
        // unknown-account guard matches by bare substring for.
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

  // ECS Cluster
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

  // ECS Service — derive `Name` from the service ARN. The provider stores
  // the service ARN as the physical id (with an optional composite
  // `|<suffix>` used by some internal paths — readCurrentState's
  // `<clusterArn>|<serviceName>` form, and a `<serviceArn>|<clusterName>`
  // shape that has been observed at deploy time). Both shapes are
  // disambiguated by checking the LHS for `:service/`:
  //   - LHS is a service ARN (contains `:service/`) → last `/` segment
  //     is the service name (works for plain ARN and `<serviceArn>|x`).
  //   - LHS is a cluster ARN → the RHS after `|` is the service name
  //     (matches the import/readCurrentState `<clusterArn>|<serviceName>`
  //     format).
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
        // Documented GetAtt whose correct value IS the physicalId: the SDK
        // provider stores the service ARN as the physical ID, so return it
        // verbatim instead of routing through the guard — on imported /
        // legacy state without cached attributes, --strict-getatt would
        // otherwise reject a CORRECT fallback (review of issue #1111).
        // Compound `<a>|<b>` ids (import / readCurrentState shapes) are
        // disambiguated like `Name` above: the `:service/`-containing side
        // is the service ARN.
        const pipeIdx = physicalId.indexOf('|');
        if (pipeIdx < 0) return physicalId;
        const left = physicalId.substring(0, pipeIdx);
        if (left.includes(':service/')) return left; // <serviceArn>|<clusterName>
        // `<clusterArn>|<serviceName>`: the (new-format, long-ARN) service
        // ARN is `arn:...:service/<clusterName>/<serviceName>`, derivable
        // from the cluster ARN side.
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

  // EC2 Security Group
  if (resourceType === 'AWS::EC2::SecurityGroup') {
    switch (attributeName) {
      case 'GroupId':
        return physicalId; // Physical ID is already the group ID (sg-xxx)
      case 'VpcId': {
        // Reached only when the record OMITS the key: `resolveGetAtt`'s flat
        // lookup serves any present value first. `EC2Provider` records
        // `VpcId` from a post-create / post-update `DescribeSecurityGroups`
        // and omits the key when that read failed (issue #3097), so this arm
        // re-reads the same thing the provider could not. It used to answer
        // `undefined` (`// Would need API call`), which `Fn::Join` /
        // `Fn::Sub` render as the literal `'undefined'` — so a group declared
        // without `VpcId` (a hand-written L1 landing in the default VPC)
        // resolved to `''` from the record or `'undefined'` from here, where
        // CloudFormation answers the default VPC's id. A `sg-...` can never
        // satisfy a `vpc-...` slot, so a read that fails or finds nothing
        // REFUSES instead; unmarked, because the read can succeed on a retry.
        // The id is sent as a `GroupIds` member, not a filter, so `*` / `?`
        // carry no wildcard meaning there — the shape guard exists because
        // the id keys the cache below, and EC2 rejects a malformed id with
        // `InvalidGroupId.Malformed` anyway (#3125 pattern). Refused BEFORE
        // the cache read AND the describe, and marked: the verdict is read
        // off the persisted record, which no retry rewrites, and the message
        // interpolates the logical id (#1838).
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

  // EC2 Subnet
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
        // Create-only, so a value the #1852 heal re-reads through `import()` is
        // persisted and served from the record on every later deploy; the live
        // read answers only what that re-read does not return.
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

  // EC2 Instance — IP / DNS / AZ attributes are AWS-assigned at launch and
  // are NOT derivable from the instance id, so they require a live
  // `DescribeInstances` lookup (cached per (physicalId, attribute) for the
  // deploy lifetime). Falling back to the physical id — as the previous
  // default did — handed the instance id to a downstream consumer expecting
  // an IP (e.g. an ELBv2 IP-target group registration, which rejects
  // `i-...` with `not a valid IPv4 address`).
  //
  // `PublicIp` / `PublicDnsName` always reach this arm (always live,
  // go-to-k/cdkd#8028). The other members are reached only when the record
  // OMITS them: `resolveGetAtt`'s
  // flat lookup serves any stored value first, `''` included. Since issue
  // #3077 `EC2Provider` omits a public member only while the instance is
  // `pending` (a `--no-wait` create) and records a settled instance's
  // missing public address as the known `''` CloudFormation reports.
  if (resourceType === 'AWS::EC2::Instance') {
    switch (attributeName) {
      case 'InstanceId':
        // The physical id IS the instance id — a known-correct fallback,
        // so it must not route through the unknown-attribute guard.
        return physicalId;
      case 'PrivateIp':
      case 'PublicIp':
      case 'PrivateDnsName':
      case 'PublicDnsName':
      case 'AvailabilityZone': {
        const cacheKey = `${physicalId}#${attributeName}`;
        // go-to-k/cdkd#8028: the public pair is always live
        // (`isAlwaysLiveAttribute`): an EIPAssociation or an EIP with
        // `InstanceId` replaces it after the create, so it is re-read on every
        // resolution and never memoized. CloudFormation measured (us-east-1,
        // 2026-12-11): a reader after the association and every Output see the
        // Elastic IP. The private address and zone never change, so they stay cached.
        const cacheable = attributeName !== 'PublicIp' && attributeName !== 'PublicDnsName';
        const cached = cacheable ? cachedEc2InstanceAttributes[cacheKey] : undefined;
        if (cached !== undefined) {
          return cached;
        }
        let value: string | undefined;
        let stateName: string | undefined;
        const readyReason = `Fn::GetAtt ${displayMasked(resolver, attributeName, context)} needs a value it reports only once running`;
        const describe = async (firstRead = true): Promise<void> => {
          try {
            // Region-sensitive: an instance id only resolves in its own region,
            // and a foreign-region client answers `InvalidInstanceID.NotFound`,
            // which lands in the catch below (issue #1957).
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
            // go-to-k/cdkd#6940: an instance this deploy launched under
            // `--no-wait` can read NotFound for a moment after RunInstances
            // (eventual consistency): wait for its deferred `running`, read once more.
            const ready =
              firstRead &&
              (err as { name?: unknown } | undefined)?.name === 'InvalidInstanceID.NotFound'
                ? context.deferredReadiness?.awaitReady(logicalId, readyReason)
                : undefined;
            if (ready !== undefined) {
              await ready;
              return describe(false);
            }
            // The instance id is the WRONG value for every one of these
            // attributes, so a failed read is a refusal, not a fallback (issue
            // #3096). Unmarked: the read can succeed on a retry.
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
        // go-to-k/cdkd#6940: an instance this deploy launched under `--no-wait`
        // is still `pending`, with no address yet. Wait for the `running` its
        // create skipped (one shared wait per instance), then read again.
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
        // The SAME three-state rule `EC2Provider.describedInstanceAttributes`
        // records by (issue #3077), through the ONE shared predicate
        // (`isSettledInstanceState`), applied at resolution time: a SETTLED
        // instance (any reported state but `pending`) with no public address
        // is a private-subnet instance, and CloudFormation answers `''` for
        // `PublicIp` / `PublicDnsName` there. It is a known value, but like an
        // address it is not cached (an EIP can still attach, go-to-k/cdkd#8028).
        // Without this arm a `--no-wait` create in a
        // private subnet — whose record omits the pair and is never rewritten
        // by a no-change deploy — would refuse on every later resolution
        // (the residual that provider's doc comment tracked on #3096).
        const settled = isSettledInstanceState(stateName);
        const publicMember = attributeName === 'PublicIp' || attributeName === 'PublicDnsName';
        // go-to-k/cdkd#8028: a stopped (or stopping / shutting-down /
        // terminated) instance without an Elastic IP reports no public address
        // until it runs again. That says nothing about the address readers were
        // given, so the RECORDED value (what CloudFormation resolved them with)
        // is served, never '': serving '' would rewrite every reader on the next
        // unrelated deploy. Only a `running` instance's missing address is the
        // known ''; with no record either, the rule below applies as before.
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
        // Still `pending` (a `--no-wait` create read moments after launch),
        // or a settled instance with no private address / zone at all (a
        // terminated one, or a describe that returned no instance). Before
        // #3096 this warned `returning physical ID` and handed the instance
        // id to the consumer — an Output or an export carried it silently.
        // Nothing is cached: the next resolution re-describes, when the
        // instance may have settled. Unmarked for the same reason.
        // `stateName` is an EC2 state enum value (`pending` / `running` /
        // ...) from the describe, never a resolved template value.
        const observedState = stateName === undefined ? 'no instance state' : `state ${stateName}`;
        refuseUnservedAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          physicalId,
          context,
          observed: `DescribeInstances reports no ${displayMasked(resolver, attributeName, context)} yet (${observedState})`,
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

  // EC2 NatGateway (go-to-k/cdkd#2762) — `RouteTableId`, `EniId` and the two
  // automatic-mode flags appear only once the gateway is AVAILABLE, so a
  // `--no-wait` create records none but the flags. The gateway id is the
  // wrong value for every one of these, so the arm reads the gateway live
  // and, while it is still `pending`, WAITS for it on demand (bounded,
  // Ctrl-C aware): only a REFERENCED attribute pays for the wait, so
  // `--no-wait` still skips it for every unreferenced gateway, and a
  // same-deploy reference keeps working as it did on the Cloud Control route,
  // whose create waited. Anything else that leaves no value — a gateway that
  // stays pending past the bound, is failed / deleted, or is available but
  // reports none (a regional gateway's `EniId`) — is REFUSED with that cause.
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
      // Bounded by its own cap: a referencing resource's property resolution
      // runs inside its --resource-timeout deadline, but that deadline races
      // rather than aborts (resource-deadline.ts), so there is no signal to
      // observe here and a shorter deadline leaves this wait polling to the cap.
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
      // The cause rides on the remedy, chosen among literals by the gateway's
      // state (an EC2 enum value, never a resolved template value).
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
        observed: `DescribeNatGateways reports no ${displayMasked(resolver, attributeName, context)}`,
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

  // EC2 LaunchTemplate — `LatestVersionNumber` / `DefaultVersionNumber`
  // are AWS-derived integers that cdkd does not capture in state.
  // Resolve via `DescribeLaunchTemplates`. Return as a string so
  // downstream consumers (`AWS::AutoScaling::AutoScalingGroup`'s
  // `LaunchTemplate.Version`) get the form AWS accepts. Falling back
  // to the physical ID — as the previous default did — produced
  // `Invalid launch template version: either '$Default', '$Latest',
  // or a numeric version are allowed.` on `CreateAutoScalingGroup`.
  if (resourceType === 'AWS::EC2::LaunchTemplate') {
    if (attributeName === 'LatestVersionNumber' || attributeName === 'DefaultVersionNumber') {
      try {
        // Region-sensitive for the same reason as `DescribeInstances` above:
        // a launch-template id is regional (issue #1957).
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
        // The id through the builder (issue #3479), as the SDK message
        // beside it already was: a state-record id is not always
        // AWS-assigned (see the VPC `Ipv6CidrBlocks` arm).
        resolver.logger.warn(
          `DescribeLaunchTemplates(${logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' })}) failed for ${displayMasked(resolver, attributeName, context)}: ${logOperand(resolver, describeAwsFailure(err).detail, context, { render: 'plain' })}`
        );
      }
      // Fallback to "$Latest" / "$Default" — both are AWS-accepted
      // strings for the corresponding semantic, and let AWS pick the
      // version at API call time. Better than the resource-id
      // physicalId fallback which AWS rejects.
      return attributeName === 'LatestVersionNumber' ? '$Latest' : '$Default';
    }
    if (attributeName === 'LaunchTemplateId') {
      // The physical id IS the launch template id (lt-...) — a
      // known-correct fallback, so it must not route through the
      // unknown-attribute guard.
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

  // CloudFront Distribution — `DomainName` is the AWS-assigned hostname
  // (`d111111abcdef8.cloudfront.net`), recorded by the provider from the
  // create / update response and omitted when that response lacked it
  // (issue #3077). The distribution id can never stand in for a hostname,
  // so the arm re-reads it live rather than falling to
  // `guardedPhysicalIdFallback` (issue #3096). `Id` IS the physical id.
  if (resourceType === 'AWS::CloudFront::Distribution') {
    switch (attributeName) {
      case 'Id':
        return physicalId;
      case 'DomainName': {
        // A distribution id is `E` + upper-case alphanumerics, of no fixed
        // length (`E` + 12 and `E` + 13 both measured, 2026-11-18). Refused
        // before the cache read (keyed by this id) and the `GetDistribution`
        // it would parameterise; marked, since the record decides it.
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
          // CloudFront is a global service; `AwsClients.cloudFront` answers
          // for any region, so the ambient / `--region` bag is the right one.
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

  // RDS DBProxy / DBProxyEndpoint — `VpcId` is read from `DescribeDBProxies`
  // / `DescribeDBProxyEndpoints` by the provider and omitted when the
  // response lacked it (issue #3077). The proxy / endpoint NAME can never
  // satisfy a `VpcId` position, and this file has no RDS client to re-read
  // it with (`AwsClients` exposes none), so the arm is a refusal only — a
  // VALUE-TYPED one, decided from the omitted key and the attribute name
  // (issue #3096). Marked non-retryable, unlike the live-read arms above:
  // no retry of this deploy rewrites the state record it is read from, and
  // the message interpolates the logical id (#1838). The next `update()` of
  // the resource records the key.
  if (resourceType === 'AWS::RDS::DBProxy' || resourceType === 'AWS::RDS::DBProxyEndpoint') {
    if (attributeName === 'VpcId') {
      // Issue #1852: the same no-change gap as the shared fallback — "its next
      // deploy records the value" is true only of a deploy that UPDATES the
      // proxy — and both providers' `import()` report `VpcId`, so let the heal
      // wrapper re-read the record before this refuses.
      if (context.staleAttributeHeal?.phase === 'probe') throw new StaleAttributeMissSignal();
      const vpcIdHealOutcome =
        context.staleAttributeHeal?.phase === 'settled'
          ? context.staleAttributeHeal.outcome
          : undefined;
      // not-in-class(resourceType): the enclosing `if` compared it for EQUALITY
      // with two literals, so it carries no control character (issue #3441).
      throw markNonRetryable(
        new IntrinsicResolutionRefusalError(
          `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${resourceType}: ` +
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

/**
 * How long `Fn::GetAtt` on a still-`pending` NAT gateway waits for it
 * (go-to-k/cdkd#2762): 10 minutes in 10 s polls, the provider's own create
 * wait cadence, well inside the default 30-minute --resource-timeout of the
 * resource that references it. A mutable seam so tests do not sleep.
 */
export const natGatewayAttributeWait = {
  polls: 60,
  delayMs: 10_000,
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * How long `Fn::GetAtt [<Subnet>, Ipv6CidrBlocks]` waits for an `associating`
 * IPv6 block (go-to-k/cdkd#5944): the VPC arm's budget, 15 reads 2 s apart, so
 * the resolver's largest fixed wait stays what `account-drain.ts` sizes its
 * hang guard against. A mutable seam so tests do not sleep.
 */
export const subnetIpv6AttributeWait = {
  attempts: 15,
  delayMs: 2_000,
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * `Fn::GetAtt` on an `AWS::EC2::Subnet`, read live (go-to-k/cdkd#5944).
 *
 * The SDK provider records only `SubnetId`, `AvailabilityZone`,
 * `AvailabilityZoneId`, `CidrBlock` and `VpcId` at create (the last three
 * since go-to-k/cdkd#5946, so an older record lacks them), and its `update()`
 * returns no attributes, so every other CloudFormation
 * return value used to land on `guardedPhysicalIdFallback` and serve the
 * SUBNET ID with a warning. `Ipv6CidrBlocks`, `NetworkAclAssociationId` and
 * `BlockPublicAccessStates` change on a live subnet (an `Ipv6CidrBlock`
 * update, a `SubnetNetworkAclAssociation`, a VPC block-public-access
 * exclusion), so `resolveGetAtt` sends them here even when a record holds a
 * value; the create-only rest arrive only when the record lacks the key, after
 * the #1852 heal. Nothing is memoized, as in the VPC `Ipv6CidrBlocks` arm: a
 * mutable value cached for the deploy would be stale after an in-deploy update.
 *
 * A value AWS does not report REFUSES (`refuseUnservedAttribute`, unmarked:
 * a later read can succeed) instead of degrading — an `OutpostArn` on a
 * subnet not on an Outpost, a `CidrBlock` on an IPv6-only one, a failed
 * read. The one empty answer is `Ipv6CidrBlocks` on a subnet with no
 * associated or associating IPv6 block: `[]`, as the VPC arm answers.
 */
async function readSubnetAttributeLive(
  resolver: IntrinsicFunctionResolver,
  attributeName: string,
  context: ResolverContext,
  logicalId: string,
  physicalId: string
): Promise<unknown> {
  const resourceType = 'AWS::EC2::Subnet';
  // The id goes into an EC2 FILTER value for `NetworkAclAssociationId`, where
  // `*` / `?` are wildcards (the #3096 VPC DefaultSecurityGroup rule), and is
  // read off a state record that is not always AWS-assigned. Refused before
  // any read, and marked: no retry rewrites the record.
  if (!/^subnet-[0-9a-f]+$/.test(physicalId)) {
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for AWS::EC2::Subnet: the ` +
          `state record's physical id ${quotedRender(logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' }).slice(0, 64), '"')} ` +
          `is not a subnet id (subnet-<hex>), so cdkd will not look it up. Repair the ` +
          `record (cdkd import, or re-create the subnet) and deploy again.`
      )
    );
  }
  // Region-pinned like the VPC `Ipv6CidrBlocks` arm: a subnet id resolves only
  // in its own region (issue #1994).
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
          safeMsg`Resolved Subnet Ipv6CidrBlocks for ${loggedId}: ${logOperand(resolver, JSON.stringify(maskValueLeaves(resolver, blocks, context)), context, { render: 'plain' })}`
        );
        return blocks;
      }
      if (!associations.some((a) => a.Ipv6CidrBlockState?.State === 'associating')) {
        resolver.logger.debug(safeMsg`No IPv6 CIDR associations found for Subnet ${loggedId}`);
        return [];
      }
      if (attempt < attempts) {
        // not-in-class(attempt): this loop's own counter, incremented by the `for` header — no template value can reach it.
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
      // `BlockPublicAccessStates.<member>`: the dotted spelling of a nested
      // read-only member, walked over the live object by OWN keys only (the
      // #2767 rule `resolveGetAtt`'s own dotted walk follows).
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
