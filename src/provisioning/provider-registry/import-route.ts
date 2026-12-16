import { resolvesToNoValue } from '../top-level-required.js';
import type { ProviderRegistry, ProviderRoutingDecision } from '../provider-registry.js';

/**
 * The route `cdkd import` reads and records a resource through: the one a
 * fresh deploy of the same template takes (go-to-k/cdkd#8468). A template
 * declaring a property the type's SDK provider leaves to Cloud Control (a
 * Firehose `SnowflakeDestinationConfiguration`) is recorded `cc-api`, as its
 * deploy records it; routing on the type alone recorded `sdk`, and `cdkd drift`
 * then read the resource through a provider that does not carry the property.
 *
 * `properties` is the bag the provider's `import` receives. A top-level key
 * whose value resolves to `AWS::NoValue` under `conditions` is absent, as the
 * deploy's resolved bag has it; an `Fn::If` on a condition `conditions` does
 * not decide (one reading a parameter) counts as present. `previousProperties`
 * is the existing record's bag on a re-import, the baseline a deploy routes an
 * unrecognized key against (#3713).
 *
 * A template no route can manage (a property only Cloud Control takes, on a
 * type Cloud Control cannot provision, or a nested stack's) is routed by its
 * type alone: the deploy refuses it with its own remedy, and the type's SDK
 * provider is the only layer that could record it.
 *
 * Shared with the deploy's name-collision advice (`name-collision.ts`), whose
 * `cdkd import` command must name a resource this route can import.
 */
export function importRouteFor(
  registry: Pick<ProviderRegistry, 'getProviderFor'>,
  resourceType: string,
  properties: Record<string, unknown>,
  options: {
    conditions?: Readonly<Record<string, boolean>> | undefined;
    previousProperties?: Record<string, unknown> | undefined;
    quiet?: boolean;
  } = {}
): ProviderRoutingDecision {
  const present = Object.fromEntries(
    Object.entries(properties).filter(([, value]) => !resolvesToNoValue(value, options.conditions))
  );
  const quiet = options.quiet === true;
  try {
    return registry.getProviderFor({
      resourceType,
      properties: present,
      ...(options.previousProperties !== undefined && {
        previousProperties: options.previousProperties,
      }),
      quiet,
    });
  } catch {
    return registry.getProviderFor({ resourceType, quiet });
  }
}
