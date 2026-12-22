import {
  GetNamespaceCommand,
  GetServiceCommand,
  ListNamespacesCommand,
  NamespaceNotFound,
  ServiceNotFound,
} from '@aws-sdk/client-servicediscovery';
import type { ResourceImportInput, ResourceImportResult } from '../../../types/resource.js';
import { definedAttributes } from '../../attribute-map.js';
import { ServiceDiscoveryProvider } from '../servicediscovery-provider.js';

export async function importImpl(
  this: ServiceDiscoveryProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  switch (input.resourceType) {
    case 'AWS::ServiceDiscovery::PrivateDnsNamespace':
    case 'AWS::ServiceDiscovery::HttpNamespace':
    case 'AWS::ServiceDiscovery::PublicDnsNamespace':
      return this.importNamespaceResource(input);
    case 'AWS::ServiceDiscovery::Service':
      return this.importServiceResource(input);
    default:
      return null;
  }
}

export async function importNamespaceResource(
  this: ServiceDiscoveryProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const expectedKind = ServiceDiscoveryProvider.NAMESPACE_KIND_BY_TYPE[input.resourceType];

  if (input.knownPhysicalId) {
    try {
      const resp = await this.getClient().send(
        new GetNamespaceCommand({ Id: input.knownPhysicalId })
      );
      if (expectedKind && resp.Namespace?.Type && resp.Namespace.Type !== expectedKind) {
        this.logger.debug(
          `Namespace ${input.knownPhysicalId} is kind ${resp.Namespace.Type}, expected ${expectedKind} for ${input.resourceType} — refusing to adopt`
        );
        return null;
      }
      return { physicalId: input.knownPhysicalId, attributes: {} };
    } catch (err) {
      if (err instanceof NamespaceNotFound) return null;
      throw err;
    }
  }

  const desiredName =
    typeof input.properties?.['Name'] === 'string' ? input.properties['Name'] : undefined;
  if (!desiredName) return null;

  let token: string | undefined;
  do {
    const list = await this.getClient().send(
      new ListNamespacesCommand({ ...(token && { NextToken: token }) })
    );
    for (const ns of list.Namespaces ?? []) {
      if (!ns.Id || !ns.Arn) continue;
      if (expectedKind && ns.Type && ns.Type !== expectedKind) continue;
      if (ns.Name === desiredName) {
        return { physicalId: ns.Id, attributes: {} };
      }
    }
    token = list.NextToken;
  } while (token);
  return null;
}

export async function importServiceResource(
  this: ServiceDiscoveryProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    try {
      const resp = await this.getClient().send(
        new GetServiceCommand({ Id: input.knownPhysicalId })
      );
      return {
        physicalId: input.knownPhysicalId,
        attributes: definedAttributes({
          Id: input.knownPhysicalId,
          Arn: resp.Service?.Arn,
          Name: resp.Service?.Name,
        }),
      };
    } catch (err) {
      if (err instanceof ServiceNotFound) return null;
      throw err;
    }
  }

  return null;
}
