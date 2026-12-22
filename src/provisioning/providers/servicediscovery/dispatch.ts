import { ProvisioningError } from '../../../utils/error-handler.js';
import type { DeleteContext } from '../../region-check.js';
import { withRemovalDefaults } from '../../update-removal.js';
import type {
  ResourceCreateResult,
  ResourceUpdateResult,
  CreateContext,
  UpdateContext,
} from '../../../types/resource.js';
import type { ServiceDiscoveryProvider } from '../servicediscovery-provider.js';
import { namespaceCreatePreflight } from './namespace.js';
import { serviceCreatePreflight } from './service.js';

export function refuseCreate(
  this: ServiceDiscoveryProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): void {
  switch (resourceType) {
    case 'AWS::ServiceDiscovery::PrivateDnsNamespace':
    case 'AWS::ServiceDiscovery::HttpNamespace':
    case 'AWS::ServiceDiscovery::PublicDnsNamespace':
      namespaceCreatePreflight(logicalId, resourceType, properties);
      return;
    case 'AWS::ServiceDiscovery::Service':
      serviceCreatePreflight(logicalId, resourceType, properties);
      return;
    default:
      return;
  }
}

export async function create(
  this: ServiceDiscoveryProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  switch (resourceType) {
    case 'AWS::ServiceDiscovery::PrivateDnsNamespace':
      return this.createNamespace(logicalId, resourceType, properties, context?.maskSecrets);
    case 'AWS::ServiceDiscovery::HttpNamespace':
      return this.createHttpNamespace(logicalId, resourceType, properties, context?.maskSecrets);
    case 'AWS::ServiceDiscovery::PublicDnsNamespace':
      return this.createPublicDnsNamespace(
        logicalId,
        resourceType,
        properties,
        context?.maskSecrets
      );
    case 'AWS::ServiceDiscovery::Service':
      return this.createService(logicalId, resourceType, properties, context?.maskSecrets);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId
      );
  }
}

export function update(
  this: ServiceDiscoveryProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  properties = withRemovalDefaults(
    this.removalDefaults,
    resourceType,
    properties,
    previousProperties,
    context
  );
  switch (resourceType) {
    case 'AWS::ServiceDiscovery::PrivateDnsNamespace':
      return this.updateNamespace(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context?.maskSecrets
      );
    case 'AWS::ServiceDiscovery::HttpNamespace':
      return this.updateHttpNamespace(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context?.maskSecrets
      );
    case 'AWS::ServiceDiscovery::PublicDnsNamespace':
      return this.updatePublicDnsNamespace(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context?.maskSecrets
      );
    case 'AWS::ServiceDiscovery::Service':
      return this.updateService(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context?.maskSecrets,
        context?.changedProperties,
        context?.unsettledProperties
      );
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

export async function deleteImpl(
  this: ServiceDiscoveryProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  switch (resourceType) {
    case 'AWS::ServiceDiscovery::PrivateDnsNamespace':
    case 'AWS::ServiceDiscovery::HttpNamespace':
    case 'AWS::ServiceDiscovery::PublicDnsNamespace':
      return this.deleteNamespace(logicalId, physicalId, resourceType, context);
    case 'AWS::ServiceDiscovery::Service':
      return this.deleteService(logicalId, physicalId, resourceType, context);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}
