import type { RDSDBProxyProvider } from '../rds-dbproxy-provider.js';
import {
  DescribeDBProxiesCommand,
  ListTagsForResourceCommand,
  DBProxyNotFoundFault,
} from '@aws-sdk/client-rds';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { normalizeAwsTagsToCfn, resolveExplicitPhysicalId } from '../../import-helpers.js';
import type {
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { injectiveKey } from '../../../state/record-keys.js';

export async function getAttribute(
  this: RDSDBProxyProvider,
  physicalId: string,
  _resourceType: string,
  attributeName: string
): Promise<unknown> {
  const cacheKey = injectiveKey(physicalId, attributeName);
  const cached = this.attributeCache.get(cacheKey);
  if (cached !== undefined) return cached;

  if (attributeName !== 'Endpoint' && attributeName !== 'DBProxyArn' && attributeName !== 'VpcId') {
    this.logger.warn(
      `Unknown attribute ${attributeName} for AWS::RDS::DBProxy, returning undefined`
    );
    return undefined;
  }

  try {
    const describe = await this.getClient().send(
      new DescribeDBProxiesCommand({ DBProxyName: physicalId })
    );
    const proxy = describe.DBProxies?.[0];
    if (!proxy) return undefined;
    const map: Record<string, unknown> = {
      Endpoint: proxy.Endpoint,
      DBProxyArn: proxy.DBProxyArn,
      VpcId: proxy.VpcId,
    };
    const value = map[attributeName];
    if (value !== undefined) this.attributeCache.set(cacheKey, value);
    return value;
  } catch (error) {
    if (error instanceof DBProxyNotFoundFault) return undefined;
    throw error;
  }
}

export async function importImpl(
  this: RDSDBProxyProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'DBProxyName');
  if (explicit) {
    return this.buildImportResult(explicit);
  }

  return null;
}

export async function readCurrentState(
  this: RDSDBProxyProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound> {
  const client = this.getClient();
  let proxy: unknown;
  try {
    const describe = await client.send(new DescribeDBProxiesCommand({ DBProxyName: physicalId }));
    proxy = describe.DBProxies?.[0];
    if (!proxy) return RESOURCE_NOT_FOUND;
  } catch (error) {
    if (error instanceof DBProxyNotFoundFault) return RESOURCE_NOT_FOUND;
    throw error;
  }
  const p = proxy as {
    DBProxyName?: string;
    DBProxyArn?: string;
    EngineFamily?: string;
    RoleArn?: string;
    VpcSubnetIds?: string[];
    VpcSecurityGroupIds?: string[];
    RequireTLS?: boolean;
    IdleClientTimeout?: number;
    DebugLogging?: boolean;
    DefaultAuthScheme?: string;
    EndpointNetworkType?: string;
    TargetConnectionNetworkType?: string;
    Auth?: Array<{
      Description?: string;
      UserName?: string;
      AuthScheme?: string;
      SecretArn?: string;
      IAMAuth?: string;
      ClientPasswordAuthType?: string;
    }>;
  };
  const result: Record<string, unknown> = {
    DBProxyName: p.DBProxyName,
    EngineFamily: p.EngineFamily,
    RoleArn: p.RoleArn,
    VpcSubnetIds: p.VpcSubnetIds ?? [],
    VpcSecurityGroupIds: p.VpcSecurityGroupIds ?? [],
    RequireTLS: p.RequireTLS ?? false,
    IdleClientTimeout: p.IdleClientTimeout,
    DebugLogging: p.DebugLogging ?? false,
    // Omit unreported members, never set undefined: JSON drops them and the array drift comparison
    // then reports phantom Auth drift.
    Auth: (p.Auth ?? []).map((a) => ({
      ...(a.Description !== undefined && { Description: a.Description }),
      ...(a.UserName !== undefined && { UserName: a.UserName }),
      ...(a.AuthScheme !== undefined && { AuthScheme: a.AuthScheme }),
      ...(a.SecretArn !== undefined && { SecretArn: a.SecretArn }),
      ...(a.IAMAuth !== undefined && { IAMAuth: a.IAMAuth }),
      ...(a.ClientPasswordAuthType !== undefined && {
        ClientPasswordAuthType: a.ClientPasswordAuthType,
      }),
    })),
    ...(p.DefaultAuthScheme !== undefined && { DefaultAuthScheme: p.DefaultAuthScheme }),
    ...(p.EndpointNetworkType !== undefined && { EndpointNetworkType: p.EndpointNetworkType }),
    ...(p.TargetConnectionNetworkType !== undefined && {
      TargetConnectionNetworkType: p.TargetConnectionNetworkType,
    }),
  };

  if (p.DBProxyArn) {
    try {
      const tagResp = await client.send(
        new ListTagsForResourceCommand({ ResourceName: p.DBProxyArn })
      );
      result['Tags'] = normalizeAwsTagsToCfn(tagResp.TagList ?? []);
    } catch (error) {
      if (!(error instanceof DBProxyNotFoundFault)) throw error;
      this.logger.debug(
        `ListTagsForResource failed for ${physicalId}: ${describeAwsFailure(error).detail}`
      );
      result['Tags'] = [];
    }
  } else {
    result['Tags'] = [];
  }

  return result;
}

export async function buildImportResult(
  this: RDSDBProxyProvider,
  physicalId: string
): Promise<ResourceImportResult> {
  try {
    const describe = await this.getClient().send(
      new DescribeDBProxiesCommand({ DBProxyName: physicalId })
    );
    const proxy = describe.DBProxies?.[0];
    return {
      physicalId,
      attributes: {
        ...(proxy?.DBProxyArn && { DBProxyArn: proxy.DBProxyArn }),
        ...(proxy?.Endpoint && { Endpoint: proxy.Endpoint }),
        ...(proxy?.VpcId && { VpcId: proxy.VpcId }),
      },
    };
  } catch {
    return { physicalId, attributes: {} };
  }
}
