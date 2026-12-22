import { isNonProvisionable, unsupportedTypeIssueUrl } from '../unsupported-types.js';
import { CC_REFUSES_EVERY_REQUEST } from '../cc-refused-types.js';
import {
  buildMutuallyExclusiveMessage,
  findMutuallyExclusiveViolations,
} from '../mutually-exclusive-properties.js';
import { buildNestedRequiredMessage, findNestedRequiredViolations } from '../nested-required.js';
import {
  buildRequiredAlternativesMessage,
  findRequiredAlternativesViolations,
} from '../required-alternatives.js';
import {
  buildTopLevelRequiredMessage,
  findTopLevelRequiredViolation,
} from '../top-level-required.js';
import { validatePropertyShapes } from '../property-shape.js';
import {
  buildSecureReferenceMessage,
  findSecureReferencePaths,
} from '../custom-resource-secure-references.js';
import type { ProviderRegistry } from '../provider-registry.js';

export function validateResourceTypes(this: ProviderRegistry, resourceTypes: Set<string>): void {
  const unsupportedTypes: string[] = [];

  for (const resourceType of resourceTypes) {
    if (!this.hasProvider(resourceType)) {
      unsupportedTypes.push(resourceType);
    }
  }

  if (unsupportedTypes.length > 0) {
    const details = unsupportedTypes
      .map((type) => {
        const refusal = CC_REFUSES_EVERY_REQUEST.get(type);
        const reason = refusal
          ? `cdkd has no SDK provider for this type, and ${refusal}`
          : isNonProvisionable(type)
            ? 'AWS reports this type as NON_PROVISIONABLE (Cloud Control API cannot manage it) and cdkd has no SDK provider for it.'
            : "cdkd does not currently support this type — no SDK provider is registered, and the type is either on cdkd's Cloud Control blocklist (pending a dedicated SDK provider) or is not an AWS:: namespace.";
        return `  - ${type}\n      ${reason}\n      Request support: ${unsupportedTypeIssueUrl(type)}`;
      })
      .join('\n');
    const retryable = unsupportedTypes.filter((t) => !CC_REFUSES_EVERY_REQUEST.has(t));
    throw new Error(
      `The following resource types are not supported by cdkd:\n` +
        details +
        (retryable.length === 0
          ? ''
          : `\n\nTo attempt deployment anyway (Cloud Control will likely fail for NON_PROVISIONABLE types), ` +
            `re-run with: --allow-unsupported-types ${retryable.join(',')}`)
    );
  }

  this.logger.debug(`Validated ${resourceTypes.size} resource types: all have available providers`);
}

/**
 * Must run after validateResourceTypes.
 * (cfn-verdict: validate-mutually-exclusive (dated in scripts/cfn-verdicts.ts, #8006))
 */
export function validateResourceProperties(
  this: ProviderRegistry,
  resources: Iterable<{
    logicalId: string;
    resourceType: string;
    properties: Record<string, unknown> | undefined;
    provisionedBy?: 'sdk' | 'cc-api' | undefined;
    previousProperties?: Record<string, unknown> | undefined;
  }>,
  conditions?: Readonly<Record<string, boolean>>
): void {
  // Materialized because it is iterated more than once and may be a generator.
  const materialized = [...resources];
  for (const check of RESOURCE_PROPERTY_CHECKS) check.run(this, materialized, conditions);
}

export interface PropertyCheckResource {
  logicalId: string;
  resourceType: string;
  properties: Record<string, unknown> | undefined;
  provisionedBy?: 'sdk' | 'cc-api' | undefined;
  previousProperties?: Record<string, unknown> | undefined;
}

/** Order matters: property-shape must run first; `cdkd diff` keys its verdict on `id`. */
export const RESOURCE_PROPERTY_CHECKS = [
  {
    id: 'property-shape',
    run: (_registry: ProviderRegistry, resources: PropertyCheckResource[]): void =>
      validatePropertyShapes(resources),
  },
  {
    id: 'mutually-exclusive',
    run: (registry: ProviderRegistry, resources: PropertyCheckResource[]): void =>
      registry.validateMutuallyExclusiveProperties(resources),
  },
  {
    id: 'top-level-required',
    run: (
      _registry: ProviderRegistry,
      resources: PropertyCheckResource[],
      conditions?: Readonly<Record<string, boolean>>
    ): void => validateTopLevelRequiredProperties(resources, conditions),
  },
  {
    id: 'nested-required',
    run: (registry: ProviderRegistry, resources: PropertyCheckResource[]): void =>
      registry.validateNestedRequiredProperties(resources),
  },
  {
    id: 'required-alternatives',
    run: (_registry: ProviderRegistry, resources: PropertyCheckResource[]): void =>
      validateRequiredAlternatives(resources),
  },
  {
    id: 'custom-resource-secure-references',
    run: (registry: ProviderRegistry, resources: PropertyCheckResource[]): void =>
      registry.validateCustomResourceSecureReferences(resources),
  },
  {
    id: 'sdk-unwired',
    run: (registry: ProviderRegistry, resources: PropertyCheckResource[]): void =>
      registry.reportSdkUnwiredDecisions(resources),
  },
] as const satisfies ReadonlyArray<{
  id: string;
  run: (
    registry: ProviderRegistry,
    resources: PropertyCheckResource[],
    conditions?: Readonly<Record<string, boolean>>
  ) => void;
}>;

export type ResourcePropertyCheckId = (typeof RESOURCE_PROPERTY_CHECKS)[number]['id'];

export function validateMutuallyExclusiveProperties(
  this: ProviderRegistry,
  resources: Iterable<{
    logicalId: string;
    resourceType: string;
    properties: Record<string, unknown> | undefined;
  }>
): void {
  const lines: string[] = [];
  for (const { logicalId, resourceType, properties } of resources) {
    for (const violation of findMutuallyExclusiveViolations(resourceType, properties)) {
      lines.push(buildMutuallyExclusiveMessage(logicalId, violation));
    }
  }
  if (lines.length === 0) return;

  // cfn-verdict: validate-mutually-exclusive (dated in scripts/cfn-verdicts.ts, #8006)
  throw new Error(
    `The following resources declare mutually exclusive properties:\n` +
      lines.join('\n') +
      `\n\nCloudFormation rejects these combinations too — edit the template to ` +
      `declare only one of each set.`
  );
}

export function validateTopLevelRequiredProperties(
  resources: Iterable<{
    logicalId: string;
    resourceType: string;
    properties: Record<string, unknown> | undefined;
  }>,
  conditions?: Readonly<Record<string, boolean>>,
  outcome = 'nothing was deployed'
): void {
  const lines: string[] = [];
  for (const { logicalId, resourceType, properties } of resources) {
    const violation = findTopLevelRequiredViolation(resourceType, properties, conditions);
    if (violation) lines.push(buildTopLevelRequiredMessage(logicalId, violation));
  }
  if (lines.length === 0) return;

  // cfn-verdict: validate-required-top-level (dated in scripts/cfn-verdicts.ts, #8006)
  throw new Error(
    `The following resources do not declare a property their type requires:\n` +
      lines.join('\n') +
      `\n\nCloudFormation refuses the same template ("Required property [...] not found"), ` +
      `so ${outcome}. Declare the missing properties in the template.`
  );
}

export function validateNestedRequiredProperties(
  this: ProviderRegistry,
  resources: Iterable<{
    logicalId: string;
    resourceType: string;
    properties: Record<string, unknown> | undefined;
  }>
): void {
  const lines: string[] = [];
  for (const { logicalId, resourceType, properties } of resources) {
    for (const violation of findNestedRequiredViolations(resourceType, properties)) {
      lines.push(buildNestedRequiredMessage(logicalId, violation));
    }
  }
  if (lines.length === 0) return;

  // cfn-verdict: validate-nested-required (dated in scripts/cfn-verdicts.ts, #8006)
  throw new Error(
    `The following resources declare a nested property block without a member it requires:\n` +
      lines.join('\n') +
      `\n\nCloudFormation rejects these blocks too. ` +
      `Declare the missing members; leaving a whole block out is not a violation.`
  );
}

export function validateRequiredAlternatives(
  resources: Iterable<{
    logicalId: string;
    resourceType: string;
    properties: Record<string, unknown> | undefined;
  }>
): void {
  const lines: string[] = [];
  for (const { logicalId, resourceType, properties } of resources) {
    for (const violation of findRequiredAlternativesViolations(resourceType, properties)) {
      lines.push(buildRequiredAlternativesMessage(logicalId, violation));
    }
  }
  if (lines.length === 0) return;

  // cfn-verdict: validate-required-alternatives (dated in scripts/cfn-verdicts.ts, #8006)
  throw new Error(
    `The following resources declare a property block that matches none, or more than one, ` +
      `of its alternatives:\n` +
      lines.join('\n') +
      `\n\nCloudFormation rejects these blocks too. ` +
      `Declare exactly the alternative you mean.`
  );
}

export function validateCustomResourceSecureReferences(
  this: ProviderRegistry,
  resources: Iterable<{
    logicalId: string;
    resourceType: string;
    properties: Record<string, unknown> | undefined;
  }>
): void {
  const lines: string[] = [];
  for (const { logicalId, resourceType, properties } of resources) {
    const paths = findSecureReferencePaths(resourceType, properties);
    if (paths.length > 0) lines.push(buildSecureReferenceMessage(logicalId, paths));
  }
  if (lines.length === 0) return;

  throw new Error(
    `The following custom resources pass a secure dynamic reference ` +
      `({{resolve:secretsmanager:...}} / {{resolve:ssm-secure:...}}) in their properties:\n` +
      lines.join('\n') +
      `\n\nCloudFormation does not support secure dynamic references in custom resources, ` +
      `so the template is rejected before anything is resolved. Have the handler read the ` +
      `secret itself (pass its name or ARN instead), or use a plain {{resolve:ssm:...}} ` +
      `parameter for a value that is not secret.`
  );
}
