import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import type { ResourceState } from '../../types/state.js';
import { type ResolverContext } from './support.js';
import { NOT_CONSTRUCTED } from './getatt-construct-core.js';
import {
  describeFailureObserved,
  guardedPhysicalIdFallback,
  refuseUnconstructibleAttribute,
  refuseUndefinedAttribute,
  refuseUnservedAttribute,
} from './getatt-refusals.js';
import { healBeforeConstructing } from './getatt-heal.js';
import { noteAttributeSecrecy } from './getatt.js';
import { graphQLSchemaCfnId } from './ref-values.js';
import { snsTopicPolicyRefFromPhysicalId } from './ref-values/type-refs.js';
import { DescribeAvailabilityZonesCommand } from '@aws-sdk/client-ec2';
import { secretPhysicalIdSegment } from '../../provisioning/secret-physical-id.js';
import { startInterruptWatch } from '../../provisioning/interrupt-watch.js';
import { isThrottlingError, isTransientServerError } from '../retryable-errors.js';
import { connectInstanceIdOf } from '../../provisioning/connect-instance-id.js';
import { deadlineSleep } from '../resource-deadline.js';

const MASTER_USER_SECRET_REMEDY =
  'RDS manages no master user secret for it: declare ManageMasterUserPassword: true, or remove the reference.';

/**
 * Keep the `constructAttributeFor*` and `getatt-construct-*.ts` names: gen-sdk-attr-coverage.ts
 * finds handlers by them; only explicit arms count.
 */
export async function constructAttributeForAppTypes(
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
  // ServiceRole exists only once the instance is ACTIVE; never answer any attribute with the ARN
  // as a fallback.
  if (resourceType === 'AWS::Connect::Instance') {
    if (attributeName === 'Arn') return physicalId;
    if (attributeName === 'Id') return connectInstanceIdOf(physicalId);
    if (
      attributeName === 'ServiceRole' ||
      attributeName === 'CreatedTime' ||
      attributeName === 'InstanceStatus'
    ) {
      const read = async (): Promise<{
        status: string | undefined;
        value: string | undefined;
        transient?: true;
      }> => {
        try {
          const { DescribeInstanceCommand } = await import('@aws-sdk/client-connect');
          const connect = await resolver.clients.connectClient();
          const resp = await connect.send(
            new DescribeInstanceCommand({ InstanceId: connectInstanceIdOf(physicalId) })
          );
          const instance = resp.Instance;
          const value =
            attributeName === 'ServiceRole'
              ? instance?.ServiceRole
              : attributeName === 'CreatedTime'
                ? instance?.CreatedTime?.toISOString()
                : instance?.InstanceStatus;
          return {
            status: instance?.InstanceStatus,
            value: typeof value === 'string' && value !== '' ? value : undefined,
          };
        } catch (err) {
          if (isThrottlingError(err) || isTransientServerError(err)) {
            return { status: undefined, value: undefined, transient: true };
          }
          return refuseUnservedAttribute(resolver, {
            logicalId,
            attributeName,
            resourceType,
            physicalId,
            context,
            observed: describeFailureObserved(resolver, 'DescribeInstance', err, context),
            remedy:
              'Fix the read (the connect:DescribeInstance permission, or the region) and deploy again.',
          });
        }
      };
      let observed = await read();
      const pending = (): boolean =>
        observed.value === undefined &&
        (observed.status === 'CREATION_IN_PROGRESS' || observed.transient === true);
      if (attributeName === 'ServiceRole' ? pending() : observed.transient === true) {
        const watch = startInterruptWatch(`Connect instance ${logicalId} attribute wait`);
        try {
          for (
            let poll = 0;
            poll < connectInstanceAttributeWait.polls &&
            (attributeName === 'ServiceRole' ? pending() : observed.transient === true);
            poll++
          ) {
            if (watch.isInterrupted()) throw watch.onInterrupted();
            await connectInstanceAttributeWait.sleep(connectInstanceAttributeWait.delayMs);
            observed = await read();
          }
        } finally {
          watch.dispose();
        }
      }
      if (observed.value !== undefined) return observed.value;
      const refusal = {
        logicalId,
        attributeName,
        resourceType,
        physicalId,
        context,
        remedy:
          'Check the instance with `aws connect describe-instance` (a CREATION_FAILED one names its StatusReason), then deploy again once it is ACTIVE.',
      };
      if (observed.transient === true) {
        return refuseUnservedAttribute(resolver, {
          ...refusal,
          observed: 'DescribeInstance stayed throttled or failing past the attribute wait',
        });
      }
      if (observed.status === 'CREATION_IN_PROGRESS') {
        return refuseUnservedAttribute(resolver, {
          ...refusal,
          observed: 'the Connect instance stayed CREATION_IN_PROGRESS past the attribute wait',
        });
      }
      if (observed.status === 'CREATION_FAILED') {
        return refuseUnservedAttribute(resolver, {
          ...refusal,
          observed: 'the Connect instance is CREATION_FAILED',
        });
      }
      return refuseUnservedAttribute(resolver, {
        ...refusal,
        observed: 'DescribeInstance reported no such value for the Connect instance',
      });
    }
  }

  if (resourceType === 'AWS::Events::Rule') {
    switch (attributeName) {
      case 'Arn': {
        if (physicalId.startsWith('arn:')) {
          return physicalId;
        }
        // noteAttributeSecrecy before embedding: the whole-leaf mask test cannot see a masked bus
        // name inside the built ARN.
        const busRaw = noteAttributeSecrecy(
          resolver,
          logicalId,
          attributeName,
          resource.properties?.['EventBusName'],
          context
        );
        const bus = typeof busRaw === 'string' && busRaw && busRaw !== 'default' ? busRaw : '';
        const busName = bus.startsWith('arn:') ? bus.split('/').pop() || '' : bus;
        return busName
          ? `arn:${partition}:events:${region}:${accountId}:rule/${busName}/${physicalId}`
          : `arn:${partition}:events:${region}:${accountId}:rule/${physicalId}`;
      }
      case 'RuleName':
        return physicalId.startsWith('arn:')
          ? physicalId.slice(physicalId.lastIndexOf('/') + 1)
          : physicalId;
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

  if (resourceType === 'AWS::Events::EventBus') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:events:${region}:${accountId}:event-bus/${physicalId}`;
      case 'Name':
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

  if (resourceType === 'AWS::EFS::FileSystem') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:elasticfilesystem:${region}:${accountId}:file-system/${physicalId}`;
      case 'FileSystemId':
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

  if (resourceType === 'AWS::KinesisFirehose::DeliveryStream') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:firehose:${region}:${accountId}:deliverystream/${physicalId}`;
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

  if (resourceType === 'AWS::CodeBuild::Project') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:codebuild:${region}:${accountId}:project/${physicalId}`;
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

  if (resourceType === 'AWS::CloudTrail::Trail') {
    switch (attributeName) {
      case 'Arn':
        if (physicalId.startsWith('arn:')) {
          return physicalId;
        }
        return `arn:${partition}:cloudtrail:${region}:${accountId}:trail/${physicalId}`;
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

  if (resourceType === 'AWS::AppSync::GraphQLApi') {
    // The SDK route records the api id, Cloud Control the ARN.
    const isArn = physicalId.startsWith('arn:');
    switch (attributeName) {
      case 'Arn':
        return isArn
          ? physicalId
          : `arn:${partition}:appsync:${region}:${accountId}:apis/${physicalId}`;
      case 'ApiId':
        return isArn ? physicalId.slice(physicalId.lastIndexOf('/') + 1) : physicalId;
      case 'GraphQLEndpointArn':
      case 'RealtimeUrl': {
        // GraphQLEndpointArn and RealtimeUrl use the endpoint id (first label of the GraphQL
        // host), not the api id.
        const host =
          typeof resource.attributes?.['GraphQLDns'] === 'string'
            ? (resource.attributes['GraphQLDns'] as string)
            : urlHost(resource.attributes?.['GraphQLUrl']);
        const match = host === undefined ? null : /^([a-z0-9]+)\.appsync-api\.(.+)$/.exec(host);
        if (match) {
          const [, endpointId, rest] = match;
          return attributeName === 'GraphQLEndpointArn'
            ? `arn:${partition}:appsync:${region}:${accountId}:endpoints/graphql-api/${endpointId}`
            : `wss://${endpointId}.appsync-realtime-api.${rest}/graphql`;
        }
        healBeforeConstructing(resolver, context);
        refuseUnconstructibleAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          context,
          why: "it is built on the endpoint id of the API's GraphQL host, which the record does not hold",
        });
      }
      case 'GraphQLDns':
      case 'RealtimeDns': {
        if (attributeName === 'GraphQLDns') {
          const host = urlHost(resource.attributes?.['GraphQLUrl']);
          if (host !== undefined) {
            return noteAttributeSecrecy(resolver, logicalId, attributeName, host, context);
          }
        }
        healBeforeConstructing(resolver, context);
        refuseUnconstructibleAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          context,
          why: 'AppSync serves the host under an endpoint id that is not the api id',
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

  if (resourceType === 'AWS::AppSync::ApiKey' && attributeName === 'ApiKeyId') {
    const keyId = secretPhysicalIdSegment(resourceType, physicalId);
    if (keyId !== undefined && keyId !== physicalId) return keyId;
    refuseUnconstructibleAttribute(resolver, {
      logicalId,
      attributeName,
      resourceType,
      context,
      why: 'the physical id is neither the `<apiId>|<keyId>` pair nor the key ARN it is read from',
    });
  }

  // `Id` takes the same value as `Ref`, `<apiId>GraphQLSchema`; CloudFormation itself never serves
  // this attribute.
  if (resourceType === 'AWS::AppSync::GraphQLSchema' && attributeName === 'Id') {
    return graphQLSchemaCfnId(physicalId);
  }

  if (resourceType === 'AWS::ApiGatewayV2::Api') {
    switch (attributeName) {
      case 'ExecuteApiArn':
        return `arn:${partition}:execute-api:${region}:${accountId}:${physicalId}`;
      case 'ApiId':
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

  if (
    resourceType === 'AWS::ServiceDiscovery::PrivateDnsNamespace' ||
    resourceType === 'AWS::ServiceDiscovery::HttpNamespace' ||
    resourceType === 'AWS::ServiceDiscovery::PublicDnsNamespace'
  ) {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:servicediscovery:${region}:${accountId}:namespace/${physicalId}`;
      case 'Id':
        return physicalId;
      case 'HostedZoneId': {
        if (resourceType === 'AWS::ServiceDiscovery::HttpNamespace') {
          refuseUndefinedAttribute(resolver, {
            logicalId,
            attributeName,
            resourceType,
            context,
            defined: 'Arn, Id',
          });
        }
        let hostedZoneId: string | undefined;
        try {
          const { GetNamespaceCommand } = await import('@aws-sdk/client-servicediscovery');
          const sd = await resolver.clients.serviceDiscoveryClient();
          const resp = await sd.send(new GetNamespaceCommand({ Id: physicalId }));
          hostedZoneId = resp.Namespace?.Properties?.DnsProperties?.HostedZoneId;
        } catch (err) {
          refuseUnservedAttribute(resolver, {
            logicalId,
            attributeName,
            resourceType,
            physicalId,
            context,
            observed: describeFailureObserved(resolver, 'GetNamespace', err, context),
            remedy:
              'Fix the read (the servicediscovery:GetNamespace permission, or the region) and deploy again.',
          });
        }
        if (hostedZoneId) return hostedZoneId;
        refuseUnservedAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          physicalId,
          context,
          observed: 'GetNamespace reported no DnsProperties.HostedZoneId for the namespace',
          remedy: 'Check the namespace in the Cloud Map console, and deploy again.',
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

  if (resourceType === 'AWS::ServiceDiscovery::Service') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:servicediscovery:${region}:${accountId}:service/${physicalId}`;
      case 'Id':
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

  if (resourceType === 'AWS::CloudWatch::Alarm') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:cloudwatch:${region}:${accountId}:alarm:${physicalId}`;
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

  if (resourceType === 'AWS::CloudWatch::CompositeAlarm') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:cloudwatch:${region}:${accountId}:alarm:${physicalId}`;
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
    resourceType === 'AWS::AutoScaling::AutoScalingGroup' &&
    attributeName === 'AutoScalingGroupARN'
  ) {
    const recorded = resource.attributes?.['Arn'];
    if (typeof recorded === 'string' && recorded.startsWith('arn:')) {
      return noteAttributeSecrecy(resolver, logicalId, attributeName, recorded, context);
    }
    healBeforeConstructing(resolver, context);
    refuseUnconstructibleAttribute(resolver, {
      logicalId,
      attributeName,
      resourceType,
      context,
      why: 'its ARN carries a group id cdkd cannot build from the group name',
    });
  }

  if (resourceType === 'AWS::ElastiCache::CacheCluster') {
    switch (attributeName) {
      case 'RedisEndpoint':
      case 'RedisEndpoint.Address':
      case 'RedisEndpoint.Port':
      case 'ConfigurationEndpoint':
      case 'ConfigurationEndpoint.Address':
      case 'ConfigurationEndpoint.Port':
        healBeforeConstructing(resolver, context);
        refuseUnconstructibleAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          context,
          why: 'cdkd cannot build it from the cache cluster id',
          remedyWhenHealCompleted:
            'ElastiCache does not report it for the cluster yet (it may still be creating): deploy again once the cluster is available.',
        });
    }
  }

  if (
    resourceType === 'AWS::RDS::DBInstance' ||
    resourceType === 'AWS::DocDB::DBInstance' ||
    resourceType === 'AWS::Neptune::DBInstance'
  ) {
    switch (attributeName) {
      case 'DBInstanceArn':
      case 'Arn':
        return `arn:${partition}:rds:${region}:${accountId}:db:${physicalId}`;
      case 'MasterUserSecret.SecretArn':
        if (resourceType !== 'AWS::RDS::DBInstance') break;
        healBeforeConstructing(resolver, context);
        refuseUnconstructibleAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          context,
          why: 'cdkd cannot build it from the DB instance identifier',
          remedyWhenHealCompleted: MASTER_USER_SECRET_REMEDY,
        });
        break;
      case 'DbiResourceId':
      case 'Endpoint':
      case 'ListenerEndpoint':
      case 'CertificateDetails':
      case 'Endpoint.HostedZoneId':
      case 'ListenerEndpoint.Address':
      case 'ListenerEndpoint.Port':
      case 'ListenerEndpoint.HostedZoneId':
      case 'CertificateDetails.CAIdentifier':
      case 'CertificateDetails.ValidTill':
        if (resourceType !== 'AWS::RDS::DBInstance') break;
        healBeforeConstructing(resolver, context);
        refuseUnconstructibleAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          context,
          why: 'cdkd cannot build it from the DB instance identifier',
          remedyWhenHealCompleted: attributeName.startsWith('ListenerEndpoint')
            ? 'This DB instance has no listener endpoint, and CloudFormation cannot return one for it either: remove the reference, or use Endpoint.Address.'
            : 'RDS does not report it for the instance yet (it may still be creating): deploy again once the instance is available.',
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

  if (
    resourceType === 'AWS::RDS::DBCluster' ||
    resourceType === 'AWS::DocDB::DBCluster' ||
    resourceType === 'AWS::Neptune::DBCluster'
  ) {
    switch (attributeName) {
      case 'DBClusterArn':
      case 'Arn':
        return `arn:${partition}:rds:${region}:${accountId}:cluster:${physicalId}`;
      case 'Endpoint':
      case 'ReadEndpoint':
        // DocDB/Neptune `Endpoint` is an address string, not an object, so only RDS clusters go
        // past here.
        if (resourceType !== 'AWS::RDS::DBCluster') break;
        healBeforeConstructing(resolver, context);
        refuseUnconstructibleAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          context,
          why: 'cdkd cannot build it from the DB cluster identifier',
          remedyWhenHealCompleted:
            'RDS does not report it for the cluster yet (it may still be creating): deploy again once the cluster is available.',
        });
        break;
      case 'MasterUserSecret.SecretArn':
        if (resourceType !== 'AWS::RDS::DBCluster') break;
        healBeforeConstructing(resolver, context);
        refuseUnconstructibleAttribute(resolver, {
          logicalId,
          attributeName,
          resourceType,
          context,
          why: 'cdkd cannot build it from the DB cluster identifier',
          remedyWhenHealCompleted: MASTER_USER_SECRET_REMEDY,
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

  // Take the LAST `--<zone-id>--x-s3`: a base name may itself contain `--`.
  if (
    resourceType === 'AWS::S3Express::DirectoryBucket' &&
    attributeName === 'AvailabilityZoneName'
  ) {
    const zoneId = /--([a-z0-9]+(?:-[a-z0-9]+)*)--x-s3$/.exec(physicalId)?.[1];
    if (zoneId === undefined) {
      refuseUnservedAttribute(resolver, {
        logicalId,
        attributeName,
        resourceType,
        physicalId,
        context,
        observed: 'the bucket name carries no --<zone-id>--x-s3 suffix',
        remedy: 'Check the directory bucket in the console.',
      });
    }
    let zoneName: string | undefined;
    try {
      const ec2 = resolver.clients.clientsForRegion(resolver.explicitRegion).ec2;
      const resp = await ec2.send(new DescribeAvailabilityZonesCommand({ ZoneIds: [zoneId] }));
      zoneName = resp.AvailabilityZones?.[0]?.ZoneName;
    } catch (err) {
      refuseUnservedAttribute(resolver, {
        logicalId,
        attributeName,
        resourceType,
        physicalId,
        context,
        observed: describeFailureObserved(resolver, 'DescribeAvailabilityZones', err, context),
        remedy:
          'Fix the read (the DescribeAvailabilityZones permission, or the region) and deploy again.',
      });
    }
    if (zoneName) return zoneName;
    refuseUnservedAttribute(resolver, {
      logicalId,
      attributeName,
      resourceType,
      physicalId,
      context,
      observed: 'DescribeAvailabilityZones returned no zone for that zone ID',
      remedy:
        'Check the directory bucket in the console, or reference the attribute from a later deploy.',
    });
  }

  if (resourceType === 'AWS::S3Express::DirectoryBucket') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:s3express:${region}:${accountId}:bucket/${physicalId}`;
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
    resourceType === 'AWS::S3Tables::Table' &&
    (attributeName === 'WarehouseLocation' || attributeName === 'VersionToken')
  ) {
    healBeforeConstructing(resolver, context);
    refuseUnconstructibleAttribute(resolver, {
      logicalId,
      attributeName,
      resourceType,
      context,
      why: 'only GetTable reports it',
    });
  }

  if (resourceType === 'AWS::Lambda::Function') {
    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:lambda:${region}:${accountId}:function:${physicalId}`;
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

  if (resourceType === 'AWS::SQS::Queue') {
    let queueName = physicalId;
    if (physicalId.startsWith('https://')) {
      const parts = physicalId.split('/');
      queueName = parts[parts.length - 1] || physicalId;
    }

    switch (attributeName) {
      case 'Arn':
        return `arn:${partition}:sqs:${region}:${accountId}:${queueName}`;
      case 'QueueUrl':
        return physicalId;
      case 'QueueName':
        return queueName;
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

  // A record without `Id` has a physical id joining every topic ARN with `,`; CFN Ref is one ARN.
  if (resourceType === 'AWS::SNS::TopicPolicy' && attributeName === 'Id') {
    return snsTopicPolicyRefFromPhysicalId(physicalId);
  }

  if (resourceType === 'AWS::SNS::Topic') {
    switch (attributeName) {
      case 'TopicArn':
        return physicalId.startsWith('arn:')
          ? physicalId
          : `arn:${partition}:sns:${region}:${accountId}:${physicalId}`;
      case 'TopicName':
        return physicalId.startsWith('arn:') ? physicalId.split(':').pop() : physicalId;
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
  return NOT_CONSTRUCTED;
}

function urlHost(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^https:\/\/[^/]+\//.test(value)) return undefined;
  try {
    return new URL(value).host;
  } catch {
    return undefined;
  }
}

export const connectInstanceAttributeWait = {
  polls: 120,
  delayMs: 5_000,
  sleep: (ms: number): Promise<void> => deadlineSleep(ms),
};
