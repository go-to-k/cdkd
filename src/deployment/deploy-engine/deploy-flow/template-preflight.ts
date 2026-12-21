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

/** What every pre-flight step reads besides the resources. */
export interface TemplatePreflightInput {
  readonly registry: ProviderRegistry;
  /** This deploy's evaluated condition values (#7571). */
  readonly conditions: Readonly<Record<string, boolean>> | undefined;
  /** `--allow-unsupported-properties`; `cdkd diff` takes no such flag. */
  readonly allowedUnsupportedProperties: ReadonlySet<string>;
  /**
   * `DescribeType`, shared across every run of a check: `cdkd diff` re-runs
   * one per resource and per condition value, and reads each type once.
   * Absent: each run reads its own (the deploy runs each check once).
   */
  readonly describeType?: (resourceType: string) => Promise<{ Schema?: string | undefined }>;
}

/**
 * The deploy's template pre-flight, in ORDER: every step reads the template
 * alone and throws before anything is changed (go-to-k/cdkd#8796). The deploy
 * runs each `run`; `cdkd diff` previews each refusing check through the SAME
 * function, a composite step through its `parts`. A step's diff verdict is
 * keyed on its id (`diff-recursive/preflight-refusals.ts`), so the compiler
 * refuses a new step the diff has not classified.
 */
export const TEMPLATE_PREFLIGHT_STEPS = [
  {
    id: 'resource-types',
    run: (resources: PropertyCheckResource[], input: TemplatePreflightInput): void =>
      input.registry.validateResourceTypes(new Set(resources.map((r) => r.resourceType))),
  },
  {
    // A property the type does not have is refused FIRST (#7573): the
    // routing report would otherwise announce a Cloud Control route for it.
    // Its only AWS call (DescribeType) is made for a type with such a key.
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
    // Refuses nothing: a key CloudFormation IGNORES on its type (#7587) is
    // confirmed against the live registry schema, so the routing report and
    // every later route decision keep its resource on the SDK provider.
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
    // go-to-k/cdkd#7896: a template literal CloudFormation would not convert
    // to its schema's scalar type, all in one error; a resolved value is
    // converted or refused per resource (`coerce-resolved.ts`).
    id: 'scalar-types',
    run: (resources: PropertyCheckResource[]): Promise<void> => validateScalarTypes(resources),
  },
] as const;

/** A step of {@link TEMPLATE_PREFLIGHT_STEPS}, or a check a composite step runs. */
export type TemplatePreflightCheckId =
  | Exclude<(typeof TEMPLATE_PREFLIGHT_STEPS)[number]['id'], 'resource-properties'>
  | ResourcePropertyCheckId;
