import {
  GetServiceAttributesCommand,
  GetNamespaceCommand,
  GetServiceCommand,
  ListTagsForResourceCommand,
  NamespaceNotFound,
  ResourceNotFoundException,
  ServiceNotFound,
} from '@aws-sdk/client-servicediscovery';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import {
  type ResourceNotFound,
  type ResourceIdentityVerdict,
  RESOURCE_NOT_FOUND,
} from '../../../types/resource.js';
import type { ServiceDiscoveryProvider } from '../servicediscovery-provider.js';
import { NAMESPACE_KIND_BY_TYPE, NAMESPACE_ID_PATTERN, SERVICE_ID_PATTERN } from './shared.js';

export async function getAttribute(
  this: ServiceDiscoveryProvider,
  physicalId: string,
  resourceType: string,
  attributeName: string
): Promise<unknown> {
  switch (resourceType) {
    case 'AWS::ServiceDiscovery::PrivateDnsNamespace':
    case 'AWS::ServiceDiscovery::HttpNamespace':
    case 'AWS::ServiceDiscovery::PublicDnsNamespace': {
      if (attributeName === 'Id') return physicalId;
      if (attributeName !== 'Arn' && attributeName !== 'HostedZoneId') return undefined;
      try {
        const resp = await this.getClient().send(new GetNamespaceCommand({ Id: physicalId }));
        if (attributeName === 'Arn') return resp.Namespace?.Arn;
        return resp.Namespace?.Properties?.DnsProperties?.HostedZoneId;
      } catch (err) {
        if (err instanceof NamespaceNotFound) return undefined;
        throw err;
      }
    }
    case 'AWS::ServiceDiscovery::Service': {
      if (attributeName === 'Id') return physicalId;
      if (attributeName !== 'Arn' && attributeName !== 'Name') return undefined;
      try {
        const resp = await this.getClient().send(new GetServiceCommand({ Id: physicalId }));
        return attributeName === 'Arn' ? resp.Service?.Arn : resp.Service?.Name;
      } catch (err) {
        if (err instanceof ServiceNotFound) return undefined;
        throw err;
      }
    }
    default:
      return undefined;
  }
}

/**
 * 'different' needs the record to read back under its own id and the journaled id to read back as
 * itself or be gone; any other read is 'unknown' or throws.
 */
export async function isSameResource(
  this: ServiceDiscoveryProvider,
  journaledPhysicalId: string,
  record: { physicalId: string },
  resourceType: string,
  context: { expectedRegion: string }
): Promise<ResourceIdentityVerdict> {
  let pattern: RegExp;
  let read: (id: string) => Promise<string | undefined>;
  const namespaceKind = NAMESPACE_KIND_BY_TYPE.get(resourceType);
  if (namespaceKind !== undefined) {
    pattern = NAMESPACE_ID_PATTERN;
    read = (id) => this.readNamespaceIdForIdentity(id, namespaceKind);
  } else if (resourceType === 'AWS::ServiceDiscovery::Service') {
    pattern = SERVICE_ID_PATTERN;
    read = (id) => this.readServiceIdForIdentity(id);
  } else {
    return 'unknown';
  }
  if (!pattern.test(journaledPhysicalId) || !pattern.test(record.physicalId)) return 'unknown';
  if (journaledPhysicalId === record.physicalId) return 'same';
  const clientRegion = await this.getClient().config.region();
  if (clientRegion !== context.expectedRegion) return 'unknown';
  if ((await read(record.physicalId)) !== record.physicalId) return 'unknown';
  const journaledRead = await read(journaledPhysicalId);
  return journaledRead === undefined || journaledRead === journaledPhysicalId
    ? 'different'
    : 'unknown';
}

export async function readNamespaceIdForIdentity(
  this: ServiceDiscoveryProvider,
  namespaceId: string,
  kind: string
): Promise<string | undefined> {
  let response;
  try {
    response = await this.getClient().send(new GetNamespaceCommand({ Id: namespaceId }));
  } catch (error) {
    if (error instanceof NamespaceNotFound) return undefined;
    throw error;
  }
  const namespace = response.Namespace;
  if (typeof namespace?.Id !== 'string' || namespace.Type !== kind) {
    throw new Error('GetNamespace did not return a namespace of the kind asked for');
  }
  return namespace.Id;
}

export async function readServiceIdForIdentity(
  this: ServiceDiscoveryProvider,
  serviceId: string
): Promise<string | undefined> {
  let response;
  try {
    response = await this.getClient().send(new GetServiceCommand({ Id: serviceId }));
  } catch (error) {
    if (error instanceof ServiceNotFound) return undefined;
    throw error;
  }
  if (typeof response.Service?.Id !== 'string') {
    throw new Error('GetService did not return the service asked for');
  }
  return response.Service.Id;
}

export async function readCurrentState(
  this: ServiceDiscoveryProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  switch (resourceType) {
    case 'AWS::ServiceDiscovery::PrivateDnsNamespace':
    case 'AWS::ServiceDiscovery::PublicDnsNamespace':
      return this.readNamespace(physicalId, { includeProperties: true });
    case 'AWS::ServiceDiscovery::HttpNamespace':
      return this.readNamespace(physicalId, { includeProperties: false });
    case 'AWS::ServiceDiscovery::Service':
      return this.readService(physicalId);
    default:
      return undefined;
  }
}

/** GetNamespace does not return the VPC ID, so comparing Vpc would always report false drift. */
export function getDriftUnknownPaths(
  this: ServiceDiscoveryProvider,
  resourceType: string
): string[] {
  if (resourceType === 'AWS::ServiceDiscovery::PrivateDnsNamespace') {
    return ['Vpc'];
  }
  return [];
}

export async function readNamespace(
  this: ServiceDiscoveryProvider,
  physicalId: string,
  options: { includeProperties: boolean }
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let ns;
  try {
    const resp = await this.getClient().send(new GetNamespaceCommand({ Id: physicalId }));
    ns = resp.Namespace;
  } catch (err) {
    if (err instanceof NamespaceNotFound) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!ns) return undefined;

  const result: Record<string, unknown> = {};
  if (ns.Name !== undefined) result['Name'] = ns.Name;
  result['Description'] = ns.Description ?? '';
  if (options.includeProperties) {
    const soa = ns.Properties?.DnsProperties?.SOA;
    if (soa?.TTL !== undefined) {
      result['Properties'] = { DnsProperties: { SOA: { TTL: soa.TTL } } };
    } else {
      result['Properties'] = {};
    }
  }
  if (ns.Arn) await this.attachTags(result, ns.Arn);
  return result;
}

export async function readService(
  this: ServiceDiscoveryProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let svc;
  try {
    const resp = await this.getClient().send(new GetServiceCommand({ Id: physicalId }));
    svc = resp.Service;
  } catch (err) {
    if (err instanceof ServiceNotFound) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!svc) return undefined;

  const result: Record<string, unknown> = {};
  if (svc.Name !== undefined) result['Name'] = svc.Name;
  if (svc.NamespaceId !== undefined) result['NamespaceId'] = svc.NamespaceId;
  result['Description'] = svc.Description ?? '';
  if (svc.Type !== undefined) result['Type'] = svc.Type;
  if (svc.DnsConfig) {
    result['DnsConfig'] = svc.DnsConfig as unknown as Record<string, unknown>;
  }
  if (svc.HealthCheckConfig) {
    result['HealthCheckConfig'] = svc.HealthCheckConfig as unknown as Record<string, unknown>;
  }
  if (svc.HealthCheckCustomConfig) {
    result['HealthCheckCustomConfig'] = svc.HealthCheckCustomConfig as unknown as Record<
      string,
      unknown
    >;
  }

  try {
    const attrsResp = await this.getClient().send(
      new GetServiceAttributesCommand({ ServiceId: physicalId })
    );
    result['ServiceAttributes'] = attrsResp.ServiceAttributes?.Attributes ?? {};
  } catch (err) {
    if (!(err instanceof ServiceNotFound)) throw err;
    this.logger.debug(
      `ServiceDiscovery GetServiceAttributes(${physicalId}) failed: ${describeAwsFailure(err).detail}`
    );
  }

  if (svc.Arn) await this.attachTags(result, svc.Arn);
  return result;
}

export function normalizeServiceAttributes(
  this: ServiceDiscoveryProvider,
  raw: unknown
): Record<string, string> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = String(v);
    }
  }
  return out;
}

export async function attachTags(
  this: ServiceDiscoveryProvider,
  result: Record<string, unknown>,
  arn: string
): Promise<void> {
  try {
    const tagsResp = await this.getClient().send(
      new ListTagsForResourceCommand({ ResourceARN: arn })
    );
    const tags = normalizeAwsTagsToCfn(tagsResp.Tags);
    result['Tags'] = tags;
  } catch (err) {
    if (!(err instanceof ResourceNotFoundException)) throw err;
    this.logger.debug(
      `ServiceDiscovery ListTagsForResource(${arn}) failed: ${describeAwsFailure(err).detail}`
    );
  }
}
