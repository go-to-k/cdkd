import type { RDSDBProxyProvider } from '../rds-dbproxy-provider.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import {
  CreateDBProxyCommand,
  DescribeDBProxiesCommand,
  DBProxyNotFoundFault,
  type UserAuthConfig,
  type DefaultAuthScheme,
  type EndpointNetworkType,
  type EngineFamily,
  type TargetConnectionNetworkType,
} from '@aws-sdk/client-rds';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { generatedNameFor } from '../../resource-name.js';
import { storedName } from '../../stored-name.js';
import {
  refuseMalformedDesiredTags,
  DBPROXY_TAG_OPTIONS,
  DBPROXY_TAGS_WHAT,
} from '../../tag-list.js';
import type { CreateContext, ResourceCreateResult } from '../../../types/resource.js';
import { definedAttributes } from '../../attribute-map.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource } from '../../created-resource-sink.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { POLL_TIMEOUT_MS, authRequired, pauseBeforeNextPoll } from './shared.js';
import { waitReads } from '../../status-read-again.js';

export function createPreflight(
  this: RDSDBProxyProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): {
  tags: ReturnType<typeof refuseMalformedDesiredTags>;
  dbProxyName: string;
  engineFamily: EngineFamily;
  auth: UserAuthConfig[] | undefined;
  roleArn: string;
  vpcSubnetIds: string[];
} {
  const tags = refuseMalformedDesiredTags(
    properties['Tags'],
    resourceType,
    logicalId,
    undefined,
    'Tags',
    DBPROXY_TAGS_WHAT,
    DBPROXY_TAG_OPTIONS
  );
  const dbProxyName = storedName(
    'AWS::RDS::DBProxy',
    (properties['DBProxyName'] as string | undefined) ||
      generatedNameFor('AWS::RDS::DBProxy', logicalId)
  );
  const engineFamily = properties['EngineFamily'] as EngineFamily | undefined;
  if (!engineFamily) {
    throw new ProvisioningError(
      `EngineFamily is required for AWS::RDS::DBProxy ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  const auth = properties['Auth'] as UserAuthConfig[] | undefined;
  if ((!auth || auth.length === 0) && authRequired(properties)) {
    throw new ProvisioningError(
      `Auth (at least one entry) is required for AWS::RDS::DBProxy ${logicalId} while DefaultAuthScheme is NONE or unset`,
      resourceType,
      logicalId
    );
  }
  const roleArn = properties['RoleArn'] as string | undefined;
  if (!roleArn) {
    throw new ProvisioningError(
      `RoleArn is required for AWS::RDS::DBProxy ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  const vpcSubnetIds = properties['VpcSubnetIds'] as string[] | undefined;
  if (!vpcSubnetIds || vpcSubnetIds.length === 0) {
    throw new ProvisioningError(
      `VpcSubnetIds (at least one) is required for AWS::RDS::DBProxy ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  return { tags, dbProxyName, engineFamily, auth, roleArn, vpcSubnetIds };
}

export async function create(
  this: RDSDBProxyProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const mask = maskerOrIdentity(context?.maskSecrets);
  const { tags, dbProxyName, engineFamily, auth, roleArn, vpcSubnetIds } = createPreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  const client = this.getClient();

  this.logger.debug(mask(`Creating DBProxy ${dbProxyName} (${engineFamily})`));

  try {
    await this.getCreateClient().send(
      new CreateDBProxyCommand({
        DBProxyName: dbProxyName,
        EngineFamily: engineFamily,
        Auth: auth && auth.length > 0 ? auth : undefined,
        DefaultAuthScheme: properties['DefaultAuthScheme'] as DefaultAuthScheme | undefined,
        EndpointNetworkType: properties['EndpointNetworkType'] as EndpointNetworkType | undefined,
        TargetConnectionNetworkType: properties['TargetConnectionNetworkType'] as
          | TargetConnectionNetworkType
          | undefined,
        RoleArn: roleArn,
        VpcSubnetIds: vpcSubnetIds,
        VpcSecurityGroupIds: properties['VpcSecurityGroupIds'] as string[] | undefined,
        RequireTLS: properties['RequireTLS'] as boolean | undefined,
        IdleClientTimeout: properties['IdleClientTimeout'] as number | undefined,
        DebugLogging: properties['DebugLogging'] as boolean | undefined,
        Tags: tags.length > 0 ? tags : undefined,
      })
    );
  } catch (error) {
    throw this.wrapCaughtError(error, 'CREATE', resourceType, logicalId, undefined, mask);
  }
  reportCreatedResource(logicalId, resourceType, dbProxyName);

  let endpoint: string | undefined;
  let dbProxyArn: string | undefined;
  let vpcId: string | undefined;
  const deadline = Date.now() + sdkWaitCapMs('AWS::RDS::DBProxy', POLL_TIMEOUT_MS);
  let status: string | undefined;
  const reads = waitReads(this.logger, `DBProxy ${dbProxyName}`, 'ends-on-interrupt', mask);
  const watch = startInterruptWatch(mask(`DBProxy ${dbProxyName} wait for available`));
  try {
    while (Date.now() < deadline) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      try {
        const describe = await reads.next(() =>
          client.send(new DescribeDBProxiesCommand({ DBProxyName: dbProxyName }))
        );
        const proxy = describe?.DBProxies?.[0];
        if (describe) status = proxy?.Status;
        if (status === 'available') {
          endpoint = proxy?.Endpoint;
          dbProxyArn = proxy?.DBProxyArn;
          vpcId = proxy?.VpcId;
          break;
        }
        if (status === 'incompatible-network' || status === 'insufficient-resource-limits') {
          throw new ProvisioningError(
            mask(`DBProxy ${dbProxyName} entered terminal failure state: ${status}`),
            resourceType,
            logicalId,
            dbProxyName
          );
        }
      } catch (error) {
        if (error instanceof DBProxyNotFoundFault) {
          // Not yet visible — keep polling.
        } else if (error instanceof ProvisioningError) {
          throw error;
        } else {
          throw this.wrapCaughtError(
            error,
            'CREATE (poll)',
            resourceType,
            logicalId,
            dbProxyName,
            mask
          );
        }
      }
      if (!(await pauseBeforeNextPoll(deadline, watch))) break;
    }
    if (!endpoint || !dbProxyArn) {
      throw new ProvisioningError(
        mask(
          `Timed out waiting for DBProxy ${dbProxyName} to become available (last status: ${status ?? 'unknown'})${reads.note()}`
        ),
        resourceType,
        logicalId,
        dbProxyName
      );
    }
  } catch (error) {
    markCreatedBeforeFailure(error, logicalId, resourceType, dbProxyName);
    throw error;
  } finally {
    watch.dispose();
  }

  return {
    physicalId: dbProxyName,
    attributes: definedAttributes({
      DBProxyArn: dbProxyArn,
      Endpoint: endpoint,
      VpcId: vpcId,
    }),
  };
}
