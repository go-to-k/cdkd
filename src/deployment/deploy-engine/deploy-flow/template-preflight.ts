import type { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import {
  RESOURCE_PROPERTY_CHECKS,
  type PropertyCheckResource,
  type ResourcePropertyCheckId,
} from '../../../provisioning/provider-registry/validate.js';
import {
  registrySchemaProperties,
  validateUndeclaredProperties,
} from '../../../provisioning/undeclared-properties.js';
import { registryClosedObjects } from '../../../provisioning/nested-undeclared-properties.js';
import { resolveCfnIgnoredProperties } from '../../../provisioning/cfn-ignored-properties.js';
import { validateScalarTypes } from '../../../provisioning/schema-scalar-coerce.js';

export interface TemplatePreflightInput {
  readonly registry: ProviderRegistry;
  readonly conditions: Readonly<Record<string, boolean>> | undefined;
  readonly allowedUnsupportedProperties: ReadonlySet<string>;
  readonly describeType?: (resourceType: string) => Promise<{ Schema?: string | undefined }>;
}

/**
 * Steps run in order and must throw before anything changes; `cdkd diff` previews them through
 * these same functions.
 */
export const TEMPLATE_PREFLIGHT_STEPS = [
  {
    id: 'resource-types',
    run: (resources: PropertyCheckResource[], input: TemplatePreflightInput): void =>
      input.registry.validateResourceTypes(new Set(resources.map((r) => r.resourceType))),
  },
  {
    // Must precede the routing report, which would otherwise announce a Cloud Control route for an
    // undeclared property.
    id: 'undeclared-properties',
    run: (resources: PropertyCheckResource[], input: TemplatePreflightInput): Promise<void> => {
      const { describeType } = input;
      return describeType === undefined
        ? validateUndeclaredProperties(
            resources,
            input.conditions,
            input.allowedUnsupportedProperties
          )
        : validateUndeclaredProperties(
            resources,
            input.conditions,
            input.allowedUnsupportedProperties,
            (type) => registrySchemaProperties(type, describeType),
            undefined,
            (type) => registryClosedObjects(type, describeType)
          );
    },
  },
  {
    id: 'cfn-ignored-properties',
    run: (resources: PropertyCheckResource[], input: TemplatePreflightInput): Promise<void> =>
      resolveCfnIgnoredProperties(resources, input.conditions, input.allowedUnsupportedProperties),
  },
  {
    id: 'resource-properties',
    run: (resources: PropertyCheckResource[], input: TemplatePreflightInput): void =>
      input.registry.validateResourceProperties(resources, input.conditions),
    parts: RESOURCE_PROPERTY_CHECKS,
  },
  {
    id: 'scalar-types',
    run: (resources: PropertyCheckResource[]): Promise<void> => validateScalarTypes(resources),
  },
] as const;

export type TemplatePreflightCheckId =
  | Exclude<(typeof TEMPLATE_PREFLIGHT_STEPS)[number]['id'], 'resource-properties'>
  | ResourcePropertyCheckId;
