import { CloudControlProvider } from '../cloud-control-provider.js';
import { findActionableSdkUnwired } from '../property-coverage.js';
import { safeMsg } from '../../utils/display-safe.js';
import {
  isCustomResource,
  wouldReturnToSdkProvider,
  type GetProviderForInput,
  type ProviderRegistry,
  type ProviderRoutingDecision,
} from '../provider-registry.js';

export function getProviderFor(
  this: ProviderRegistry,
  input: GetProviderForInput
): ProviderRoutingDecision {
  const debug = (message: string): void => {
    if (input.quiet !== true) this.logger.debug(message);
  };
  const { resourceType, properties, provisionedBy } = input;

  if (isCustomResource(resourceType)) {
    debug(`Using Custom Resource provider for ${resourceType}`);
    return { provider: this.customResourceProvider, provisionedBy: 'sdk' };
  }

  // Sticky exemptions must fall through to rules 3-5, not return the SDK provider here.
  let returningToSdk = false;
  if (provisionedBy === 'cc-api') {
    const canReturn = wouldReturnToSdkProvider({
      resourceType,
      desiredProperties: properties,
      previousProperties: input.previousProperties,
      allowedUnsupportedProperties: this.allowedUnsupportedProperties,
      forceCcApi: input.forceCcApi === true,
    });
    if (!canReturn) {
      debug(`Routing ${resourceType} via Cloud Control (state-recorded provisionedBy=cc-api)`);
      return { provider: this.cloudControlProvider, provisionedBy: 'cc-api' };
    }
    returningToSdk = true;
  }

  const specificProvider = this.providers.get(resourceType);
  if (specificProvider) {
    const actionableDrops = findActionableSdkUnwired(
      resourceType,
      properties,
      this.allowedUnsupportedProperties,
      input.previousProperties
    );
    if (actionableDrops.length === 0) {
      debug(`Using specific SDK provider for ${resourceType}`);
      if (returningToSdk) {
        debug(
          `${resourceType} is returning to its SDK provider from a ` +
            `state-recorded cc-api route; the resource is updated in place`
        );
        return { provider: specificProvider, provisionedBy: 'sdk', sdkMigration: true };
      }
      return { provider: specificProvider, provisionedBy: 'sdk' };
    }
    const unroutable = this.ccRouteUnavailableReason(resourceType);
    if (unroutable !== undefined) {
      throw new Error(
        this.buildUnroutableSdkUnwiredMessage(resourceType, actionableDrops, unroutable)
      );
    }
    debug(
      `Auto-routing ${resourceType} via Cloud Control (SDK-unwired properties: ${actionableDrops
        .map((d) => d.property)
        .join(', ')})`
    );
    return {
      provider: this.cloudControlProvider,
      provisionedBy: 'cc-api',
      ccRouteReason: { properties: actionableDrops.map((d) => d.property) },
    };
  }

  if (CloudControlProvider.isSupportedResourceType(resourceType)) {
    debug(`Using Cloud Control API provider for ${resourceType}`);
    return { provider: this.cloudControlProvider, provisionedBy: 'cc-api' };
  }

  if (this.allowedUnsupportedTypes.has(resourceType)) {
    debug(`Routing escape-hatch-allowed type ${resourceType} through Cloud Control API`);
    return { provider: this.cloudControlProvider, provisionedBy: 'cc-api' };
  }

  throw new Error(
    `No provider available for resource type: ${resourceType}. ` +
      `This resource type is not supported by Cloud Control API and no SDK provider is registered.`
  );
}

export function buildUnroutableSdkUnwiredMessage(
  this: ProviderRegistry,
  resourceType: string,
  drops: ReadonlyArray<{ property: string; rationale: string }>,
  reason: string
): string {
  const details = drops.map((d) => safeMsg`  - ${d.property}: ${d.rationale}`).join('\n');
  const overrideHint = drops.map((d) => safeMsg`${resourceType}:${d.property}`).join(',');
  return (
    safeMsg`${resourceType} uses properties cdkd's SDK Provider does not handle, and ` +
    safeMsg`this type cannot fall back to Cloud Control API (${reason}):\n` +
    `${details}\n` +
    `Remove the properties, or force the SDK provider path and accept leaving them unwritten via ` +
    `--prefer-sdk-route ${overrideHint} ` +
    `(the provider may still reject the resource if the property is required).`
  );
}
