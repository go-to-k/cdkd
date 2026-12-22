import type { CloudControlProvider } from '../cloud-control-provider.js';
import { dbInstanceAttributes } from '../providers/rds/instance-attributes.js';
import { dbClusterAttributes } from '../providers/rds/cluster-attributes.js';
import { DescribeTableCommand } from '@aws-sdk/client-dynamodb';
import {
  DescribeDBClustersCommand,
  DescribeDBInstancesCommand,
  RDSClient,
} from '@aws-sdk/client-rds';
import { GetRestApiCommand } from '@aws-sdk/client-api-gateway';
import { GetCloudFrontOriginAccessIdentityCommand } from '@aws-sdk/client-cloudfront';
import { GetFunctionUrlConfigCommand } from '@aws-sdk/client-lambda';
import {
  DescribeConnectionCommand,
  DescribeApiDestinationCommand,
} from '@aws-sdk/client-eventbridge';
import { DescribeReplicationGroupsCommand, ElastiCacheClient } from '@aws-sdk/client-elasticache';
import { DescribeClustersCommand, RedshiftClient } from '@aws-sdk/client-redshift';
import { DescribeDomainCommand, OpenSearchClient } from '@aws-sdk/client-opensearch';
import { canonicalizeRegion, derivePartitionAndUrlSuffix } from '../../utils/aws-partition.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { s3BucketArn } from '../../utils/s3-endpoints.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import type { IdLogSink } from './id-log.js';

/**
 * Narrowing to GetAtt attributes happens later in maskDeployedNonAttributeKeys; this sees the
 * whole resource model.
 */
export async function enrichResourceAttributes(
  this: CloudControlProvider,
  resourceType: string,
  physicalId: string,
  attributes: Record<string, unknown>,
  log: IdLogSink = this.logger
): Promise<Record<string, unknown>> {
  const enriched: Record<string, unknown> = { ...attributes };

  switch (resourceType) {
    case 'AWS::S3::Bucket':
      if (!enriched['Arn']) {
        try {
          enriched['Arn'] = s3BucketArn(physicalId, await this.cloudControlClient.config.region());
        } catch (error) {
          log.debug(
            `Failed to construct S3 Bucket Arn for ${physicalId}: ${describeAwsFailure(error).detail}`
          );
        }
      }
      break;

    case 'AWS::RDS::DBCluster':
      try {
        const rdsClient = new RDSClient({ ...ambientClientDefaults() });
        const describeResponse = await rdsClient.send(
          new DescribeDBClustersCommand({ DBClusterIdentifier: physicalId })
        );
        const cluster = describeResponse.DBClusters?.[0];
        if (cluster) {
          Object.assign(enriched, dbClusterAttributes(cluster));
          log.debug(
            `Enriched RDS DBCluster ${physicalId} with Endpoint/Port/Arn from DescribeDBClusters`
          );
        }
      } catch (error) {
        log.debug(
          `Failed to enrich RDS DBCluster ${physicalId}: ${describeAwsFailure(error).detail}`
        );
      }
      break;

    case 'AWS::RDS::DBInstance':
      try {
        const rdsClient = new RDSClient({ ...ambientClientDefaults() });
        const describeResponse = await rdsClient.send(
          new DescribeDBInstancesCommand({ DBInstanceIdentifier: physicalId })
        );
        const inst = describeResponse.DBInstances?.[0];
        if (inst) {
          Object.assign(enriched, dbInstanceAttributes(inst, { settled: true }));
          log.debug(
            `Enriched RDS DBInstance ${physicalId} with Endpoint/Port/Arn from DescribeDBInstances`
          );
        }
      } catch (error) {
        log.debug(
          `Failed to enrich RDS DBInstance ${physicalId}: ${describeAwsFailure(error).detail}`
        );
      }
      break;

    case 'AWS::DynamoDB::Table':
      if (!enriched['StreamArn']) {
        try {
          const dynamoDBClient = getAwsClients().dynamoDB;
          const describeResponse = await dynamoDBClient.send(
            new DescribeTableCommand({ TableName: physicalId })
          );
          const latestStreamArn = describeResponse.Table?.LatestStreamArn;
          if (latestStreamArn) {
            enriched['StreamArn'] = latestStreamArn;
            log.debug(`Enriched DynamoDB StreamArn for ${physicalId}: ${latestStreamArn}`);
          }
        } catch (error) {
          log.debug(
            `Failed to get DynamoDB StreamArn for ${physicalId}: ${describeAwsFailure(error).detail}`
          );
        }
      }
      break;

    case 'AWS::ApiGateway::RestApi':
      if (!enriched['RootResourceId']) {
        try {
          const apiGatewayClient = getAwsClients().apiGateway;
          const getRestApiResponse = await apiGatewayClient.send(
            new GetRestApiCommand({ restApiId: physicalId })
          );
          if (getRestApiResponse.rootResourceId) {
            enriched['RootResourceId'] = getRestApiResponse.rootResourceId;
            log.debug(
              `Enriched RestApi RootResourceId for ${physicalId}: ${getRestApiResponse.rootResourceId}`
            );
          }
        } catch (error) {
          log.debug(
            `Failed to get RestApi RootResourceId for ${physicalId}: ${describeAwsFailure(error).detail}`
          );
        }
      }
      if (!enriched['RestApiId']) {
        enriched['RestApiId'] = physicalId;
      }
      break;

    case 'AWS::CloudFront::CloudFrontOriginAccessIdentity':
      if (!enriched['S3CanonicalUserId']) {
        try {
          const cloudFrontClient = getAwsClients().cloudFront;
          const oaiResponse = await cloudFrontClient.send(
            new GetCloudFrontOriginAccessIdentityCommand({ Id: physicalId })
          );
          const s3CanonicalUserId = oaiResponse.CloudFrontOriginAccessIdentity?.S3CanonicalUserId;
          if (s3CanonicalUserId) {
            enriched['S3CanonicalUserId'] = s3CanonicalUserId;
            log.debug(
              `Enriched CloudFront OAI S3CanonicalUserId for ${physicalId}: ${s3CanonicalUserId}`
            );
          }
        } catch (error) {
          log.debug(
            `Failed to get CloudFront OAI S3CanonicalUserId for ${physicalId}: ${describeAwsFailure(error).detail}`
          );
        }
      }
      break;

    case 'AWS::KMS::Key':
      if (!enriched['Arn']) {
        try {
          const kmsAccountInfo = await this.accountInfoForSynthesizedArn(
            resourceType,
            'Arn',
            physicalId,
            log
          );
          if (kmsAccountInfo) {
            // Fold the region: an assembly can carry a raw spelling, and IAM ARN matching is
            // case-sensitive.
            enriched['Arn'] =
              `arn:${kmsAccountInfo.partition}:kms:${canonicalizeRegion(kmsAccountInfo.region)}:${kmsAccountInfo.accountId}:key/${physicalId}`;
            log.debug(`Enriched KMS Key Arn for ${physicalId}: ${String(enriched['Arn'])}`);
          }
        } catch (error) {
          log.debug(
            `Failed to construct KMS Key Arn for ${physicalId}: ${describeAwsFailure(error).detail}`
          );
        }
      }
      if (!enriched['KeyId']) {
        enriched['KeyId'] = physicalId;
      }
      break;

    case 'AWS::CloudFront::OriginAccessControl':
      if (!enriched['Id']) enriched['Id'] = physicalId;
      break;

    case 'AWS::Route53::HealthCheck':
      if (!enriched['HealthCheckId']) enriched['HealthCheckId'] = physicalId;
      break;

    case 'AWS::ECR::Repository':
      if (!enriched['Arn']) {
        try {
          const ecrAccountInfo = await this.accountInfoForSynthesizedArn(
            resourceType,
            'Arn',
            physicalId,
            log
          );
          if (ecrAccountInfo) {
            enriched['Arn'] =
              `arn:${ecrAccountInfo.partition}:ecr:${canonicalizeRegion(ecrAccountInfo.region)}:${ecrAccountInfo.accountId}:repository/${physicalId}`;
            log.debug(`Enriched ECR Repository Arn for ${physicalId}: ${String(enriched['Arn'])}`);
          }
        } catch (error) {
          log.debug(`Failed to construct ECR Repository Arn: ${describeAwsFailure(error).detail}`);
        }
      }
      if (!enriched['RepositoryUri']) {
        try {
          const ecrAccountInfo = await this.accountInfoForSynthesizedArn(
            resourceType,
            'RepositoryUri',
            physicalId,
            log
          );
          if (ecrAccountInfo) {
            const { urlSuffix } = derivePartitionAndUrlSuffix(ecrAccountInfo.region);
            enriched['RepositoryUri'] =
              `${ecrAccountInfo.accountId}.dkr.ecr.${canonicalizeRegion(ecrAccountInfo.region)}.${urlSuffix}/${physicalId}`;
          }
        } catch {
          /** best effort */
        }
      }
      break;

    case 'AWS::EC2::EIP':
      if (physicalId.includes('|')) {
        const [publicIp, allocationId] = physicalId.split('|');
        if (!enriched['AllocationId']) enriched['AllocationId'] = allocationId;
        if (!enriched['PublicIp']) enriched['PublicIp'] = publicIp;
        log.debug(`Enriched EIP attributes: AllocationId=${allocationId}, PublicIp=${publicIp}`);
      }
      break;

    case 'AWS::Lambda::Version':
      if (!enriched['Version']) {
        const versionSegments = physicalId.split(':');
        const versionNumber = versionSegments[versionSegments.length - 1];
        enriched['Version'] = versionNumber;
        log.debug(`Enriched Lambda Version for ${physicalId}: ${versionNumber}`);
      }
      break;

    case 'AWS::Kinesis::Stream':
      if (!enriched['Arn']) {
        try {
          const kinesisAccountInfo = await this.accountInfoForSynthesizedArn(
            resourceType,
            'Arn',
            physicalId,
            log
          );
          if (kinesisAccountInfo) {
            enriched['Arn'] =
              `arn:${kinesisAccountInfo.partition}:kinesis:${canonicalizeRegion(kinesisAccountInfo.region)}:${kinesisAccountInfo.accountId}:stream/${physicalId}`;
            log.debug(`Enriched Kinesis Stream Arn for ${physicalId}: ${String(enriched['Arn'])}`);
          }
        } catch (error) {
          log.debug(
            `Failed to construct Kinesis Stream Arn for ${physicalId}: ${describeAwsFailure(error).detail}`
          );
        }
      }
      break;

    case 'AWS::Lambda::Url':
      if (!enriched['FunctionUrl']) {
        try {
          const lambdaClient = getAwsClients().lambda;
          const urlConfig = await lambdaClient.send(
            new GetFunctionUrlConfigCommand({ FunctionName: physicalId })
          );
          if (urlConfig.FunctionUrl) {
            enriched['FunctionUrl'] = urlConfig.FunctionUrl;
            log.debug(
              `Enriched Lambda URL FunctionUrl for ${physicalId}: ${urlConfig.FunctionUrl}`
            );
          }
          if (urlConfig.FunctionArn) {
            enriched['FunctionArn'] = urlConfig.FunctionArn;
          }
        } catch (error) {
          log.debug(
            `Failed to get Lambda URL config for ${physicalId}: ${describeAwsFailure(error).detail}`
          );
        }
      }
      break;

    case 'AWS::Events::Connection':
      if (!enriched['Arn'] || !enriched['SecretArn'] || !enriched['ArnForPolicy']) {
        try {
          const eventBridgeClient = getAwsClients().eventBridge;
          const conn = await eventBridgeClient.send(
            new DescribeConnectionCommand({ Name: physicalId })
          );
          if (conn.ConnectionArn) {
            if (!enriched['Arn']) enriched['Arn'] = conn.ConnectionArn;
            // ArnForPolicy is the connection ARN without the trailing `/<uuid>`;
            // DescribeConnection does not return it.
            if (!enriched['ArnForPolicy']) {
              const lastSlash = conn.ConnectionArn.lastIndexOf('/');
              if (lastSlash > 0) {
                enriched['ArnForPolicy'] = conn.ConnectionArn.slice(0, lastSlash);
              }
            }
          }
          if (conn.SecretArn && !enriched['SecretArn']) {
            enriched['SecretArn'] = conn.SecretArn;
          }
          log.debug(
            `Enriched Events Connection ${physicalId} with Arn/SecretArn/ArnForPolicy from DescribeConnection`
          );
        } catch (error) {
          log.debug(
            `Failed to enrich Events Connection ${physicalId}: ${describeAwsFailure(error).detail}`
          );
        }
      }
      break;

    case 'AWS::Events::ApiDestination':
      if (!enriched['Arn'] || !enriched['ArnForPolicy']) {
        try {
          const eventBridgeClient = getAwsClients().eventBridge;
          const dest = await eventBridgeClient.send(
            new DescribeApiDestinationCommand({ Name: physicalId })
          );
          if (dest.ApiDestinationArn) {
            if (!enriched['Arn']) enriched['Arn'] = dest.ApiDestinationArn;
            if (!enriched['ArnForPolicy']) {
              const lastSlash = dest.ApiDestinationArn.lastIndexOf('/');
              if (lastSlash > 0) {
                enriched['ArnForPolicy'] = dest.ApiDestinationArn.slice(0, lastSlash);
              }
            }
          }
          log.debug(
            `Enriched Events ApiDestination ${physicalId} with Arn/ArnForPolicy from DescribeApiDestination`
          );
        } catch (error) {
          log.debug(
            `Failed to enrich Events ApiDestination ${physicalId}: ${describeAwsFailure(error).detail}`
          );
        }
      }
      break;

    case 'AWS::ElastiCache::ReplicationGroup': {
      // CFn attribute names spell `EndPoint` (capital P); the SDK fields spell `Endpoint`.
      try {
        const elastiCacheClient = new ElastiCacheClient({ ...ambientClientDefaults() });
        const describeResponse = await elastiCacheClient.send(
          new DescribeReplicationGroupsCommand({ ReplicationGroupId: physicalId })
        );
        const rg = describeResponse.ReplicationGroups?.[0];
        if (rg) {
          const primaryNode = rg.NodeGroups?.[0];
          if (primaryNode?.PrimaryEndpoint?.Address) {
            enriched['PrimaryEndPoint.Address'] = primaryNode.PrimaryEndpoint.Address;
          }
          if (primaryNode?.PrimaryEndpoint?.Port !== undefined) {
            enriched['PrimaryEndPoint.Port'] = String(primaryNode.PrimaryEndpoint.Port);
          }
          if (primaryNode?.ReaderEndpoint?.Address) {
            enriched['ReaderEndPoint.Address'] = primaryNode.ReaderEndpoint.Address;
          }
          if (primaryNode?.ReaderEndpoint?.Port !== undefined) {
            enriched['ReaderEndPoint.Port'] = String(primaryNode.ReaderEndpoint.Port);
          }
          if (rg.ConfigurationEndpoint?.Address) {
            enriched['ConfigurationEndPoint.Address'] = rg.ConfigurationEndpoint.Address;
          }
          if (rg.ConfigurationEndpoint?.Port !== undefined) {
            enriched['ConfigurationEndPoint.Port'] = String(rg.ConfigurationEndpoint.Port);
          }
          // CFn's ReadEndPoint lists include the primary as well as the replicas.
          const readEndpoints = (rg.NodeGroups ?? []).flatMap((ng) => [
            ng.PrimaryEndpoint,
            ng.ReaderEndpoint,
          ]);
          const readAddrs = readEndpoints
            .map((ep) => ep?.Address)
            .filter((a): a is string => typeof a === 'string' && a.length > 0);
          const readPorts = readEndpoints
            .map((ep) => ep?.Port)
            .filter((p): p is number => p !== undefined);
          if (readAddrs.length > 0) {
            enriched['ReadEndPoint.Addresses'] = readAddrs.join(',');
          }
          if (readPorts.length > 0) {
            enriched['ReadEndPoint.Ports'] = readPorts.map(String).join(',');
          }
          log.debug(
            `Enriched ElastiCache ReplicationGroup ${physicalId} with endpoint attributes from DescribeReplicationGroups`
          );
        }
      } catch (error) {
        log.debug(
          `Failed to enrich ElastiCache ReplicationGroup ${physicalId}: ${describeAwsFailure(error).detail}`
        );
      }
      break;
    }

    case 'AWS::Redshift::Cluster': {
      try {
        const redshiftClient = new RedshiftClient({ ...ambientClientDefaults() });
        const describeResponse = await redshiftClient.send(
          new DescribeClustersCommand({ ClusterIdentifier: physicalId })
        );
        const cluster = describeResponse.Clusters?.[0];
        if (cluster?.Endpoint) {
          if (cluster.Endpoint.Address) {
            enriched['Endpoint.Address'] = cluster.Endpoint.Address;
          }
          if (cluster.Endpoint.Port !== undefined) {
            enriched['Endpoint.Port'] = String(cluster.Endpoint.Port);
          }
          log.debug(
            `Enriched Redshift Cluster ${physicalId} with Endpoint.Address/Port from DescribeClusters`
          );
        }
      } catch (error) {
        log.debug(
          `Failed to enrich Redshift Cluster ${physicalId}: ${describeAwsFailure(error).detail}`
        );
      }
      break;
    }

    case 'AWS::OpenSearchService::Domain': {
      try {
        const openSearchClient = new OpenSearchClient({ ...ambientClientDefaults() });
        const describeResponse = await openSearchClient.send(
          new DescribeDomainCommand({ DomainName: physicalId })
        );
        const domain = describeResponse.DomainStatus;
        if (domain) {
          const endpoint = domain.Endpoint ?? domain.Endpoints?.['vpc'];
          if (endpoint) {
            enriched['DomainEndpoint'] = endpoint;
          }
          if (domain.ARN) {
            enriched['Arn'] = domain.ARN;
            enriched['DomainArn'] = domain.ARN;
          }
          if (domain.DomainId) {
            enriched['Id'] = domain.DomainId;
          }
          log.debug(
            `Enriched OpenSearch Domain ${physicalId} with DomainEndpoint/Arn from DescribeDomain`
          );
        }
      } catch (error) {
        log.debug(
          `Failed to enrich OpenSearch Domain ${physicalId}: ${describeAwsFailure(error).detail}`
        );
      }
      break;
    }

    case 'AWS::Backup::BackupVault': {
      if (!enriched['BackupVaultArn']) {
        const model = await this.readCcResourceModel(resourceType, physicalId, log);
        if (model) {
          if (typeof model['BackupVaultArn'] === 'string') {
            enriched['BackupVaultArn'] = model['BackupVaultArn'];
          }
          if (!enriched['BackupVaultName'] && typeof model['BackupVaultName'] === 'string') {
            enriched['BackupVaultName'] = model['BackupVaultName'];
          }
          log.debug(
            `Enriched Backup BackupVault ${physicalId} with BackupVaultArn from CC GetResource`
          );
        }
      }
      if (!enriched['BackupVaultName']) {
        enriched['BackupVaultName'] = physicalId;
      }
      break;
    }

    case 'AWS::Backup::BackupPlan': {
      if (!enriched['BackupPlanArn'] || !enriched['VersionId']) {
        const model = await this.readCcResourceModel(resourceType, physicalId, log);
        if (model) {
          if (!enriched['BackupPlanArn'] && typeof model['BackupPlanArn'] === 'string') {
            enriched['BackupPlanArn'] = model['BackupPlanArn'];
          }
          if (!enriched['VersionId'] && typeof model['VersionId'] === 'string') {
            enriched['VersionId'] = model['VersionId'];
          }
          if (!enriched['BackupPlanId'] && typeof model['BackupPlanId'] === 'string') {
            enriched['BackupPlanId'] = model['BackupPlanId'];
          }
          log.debug(
            `Enriched Backup BackupPlan ${physicalId} with BackupPlanArn/VersionId from CC GetResource`
          );
        }
      }
      if (!enriched['BackupPlanId']) {
        enriched['BackupPlanId'] = physicalId;
      }
      break;
    }

    case 'AWS::Backup::BackupSelection': {
      // The CC id is `<SelectionId>_<BackupPlanId>`, joined by an underscore.
      if (!enriched['SelectionId'] || !enriched['BackupPlanId']) {
        const firstUnderscore = physicalId.indexOf('_');
        if (firstUnderscore > 0) {
          if (!enriched['SelectionId']) {
            enriched['SelectionId'] = physicalId.substring(0, firstUnderscore);
          }
          if (!enriched['BackupPlanId']) {
            enriched['BackupPlanId'] = physicalId.substring(firstUnderscore + 1);
          }
        }
        const model = await this.readCcResourceModel(resourceType, physicalId, log);
        if (model) {
          if (typeof model['SelectionId'] === 'string') {
            enriched['SelectionId'] = model['SelectionId'];
          }
          if (typeof model['BackupPlanId'] === 'string') {
            enriched['BackupPlanId'] = model['BackupPlanId'];
          }
          log.debug(
            `Enriched Backup BackupSelection ${physicalId} with SelectionId from CC GetResource`
          );
        }
      }
      break;
    }

    case 'AWS::Pipes::Pipe': {
      if (!enriched['Arn']) {
        const model = await this.readCcResourceModel(resourceType, physicalId, log);
        if (model) {
          if (typeof model['Arn'] === 'string') {
            enriched['Arn'] = model['Arn'];
          }
          if (!enriched['CurrentState'] && typeof model['CurrentState'] === 'string') {
            enriched['CurrentState'] = model['CurrentState'];
          }
          if (!enriched['StateReason'] && typeof model['StateReason'] === 'string') {
            enriched['StateReason'] = model['StateReason'];
          }
          if (!enriched['CreationTime'] && typeof model['CreationTime'] === 'string') {
            enriched['CreationTime'] = model['CreationTime'];
          }
          if (!enriched['LastModifiedTime'] && typeof model['LastModifiedTime'] === 'string') {
            enriched['LastModifiedTime'] = model['LastModifiedTime'];
          }
          log.debug(`Enriched Pipes Pipe ${physicalId} with Arn from CC GetResource`);
        }
      }
      break;
    }

    case 'AWS::S3::AccessPoint': {
      if (!enriched['Arn'] || !enriched['Alias']) {
        const model = await this.readCcResourceModel(resourceType, physicalId, log);
        if (model) {
          if (!enriched['Arn'] && typeof model['Arn'] === 'string') {
            enriched['Arn'] = model['Arn'];
          }
          if (!enriched['Alias'] && typeof model['Alias'] === 'string') {
            enriched['Alias'] = model['Alias'];
          }
          if (!enriched['NetworkOrigin'] && typeof model['NetworkOrigin'] === 'string') {
            enriched['NetworkOrigin'] = model['NetworkOrigin'];
          }
          log.debug(`Enriched S3 AccessPoint ${physicalId} with Arn/Alias from CC GetResource`);
        }
      }
      break;
    }

    case 'AWS::ResourceGroups::Group': {
      if (!enriched['Arn']) {
        const model = await this.readCcResourceModel(resourceType, physicalId, log);
        if (model) {
          if (typeof model['Arn'] === 'string') {
            enriched['Arn'] = model['Arn'];
          }
          log.debug(`Enriched ResourceGroups Group ${physicalId} with Arn from CC GetResource`);
        }
      }
      break;
    }

    default:
      break;
  }

  return enriched;
}
