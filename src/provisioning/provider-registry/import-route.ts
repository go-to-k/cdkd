import { isDeepStrictEqual } from 'node:util';
import { findUnrecognizedProperties } from '../property-coverage.js';
import type {
  ProviderRegistry,
  ProviderRoutingDecision,
  ProvisionedBy,
} from '../provider-registry.js';

/**
 * The route `cdkd import` reads and records a resource through: the one a
 * deploy of the same template takes (go-to-k/cdkd#8468). A template declaring
 * a property the type's SDK provider leaves to Cloud Control (a Firehose
 * `SnowflakeDestinationConfiguration`, a Route 53 `HostedZoneConfig.HostedZoneTier`)
 * is recorded `cc-api`, as its deploy records it; routing on the type alone
 * recorded `sdk`, and `cdkd drift` then read the resource through a provider
 * that does not carry the property.
 *
 * `properties` is the bag the provider's `import` receives, resolved here as
 * far as the deploy's resolved bag can be known before any read: at every
 * depth, `AWS::NoValue` removes its key or list element, and an `Fn::If` on a
 * condition `conditions` decides takes its selected branch. An `Fn::If` on a
 * condition it does not decide (one reading a parameter, or a nested child's
 * parent-fed one) is the union of its two resolved branches: whatever either
 * branch declares counts as present, so a member under either routes as it
 * does on a deploy selecting that branch. `previous` is the existing record on a re-import: its properties
 * are the baseline a deploy routes an unrecognized key against (#3713), and a
 * `cc-api` record keeps a deploy on Cloud Control (the sticky rule).
 *
 * A template no route can manage (a property only Cloud Control takes, on a
 * type Cloud Control cannot provision, or a nested stack's) is routed by its
 * type alone: the deploy refuses it with its own remedy, and the type's SDK
 * provider is the only layer that could record it. Any other refusal is
 * thrown.
 *
 * Shared with the deploy's name-collision advice (`name-collision.ts`), whose
 * `cdkd import` command must name a resource this route can import.
 */
export function importRouteFor(
  registry: Pick<ProviderRegistry, 'getProviderFor' | 'ccRouteUnavailableReason'>,
  resourceType: string,
  properties: Record<string, unknown>,
  options: {
    conditions?: Readonly<Record<string, boolean>> | undefined;
    previous?:
      | {
          properties?: Record<string, unknown> | undefined;
          provisionedBy?: ProvisionedBy | undefined;
        }
      | undefined;
    quiet?: boolean;
  } = {}
): ProviderRoutingDecision {
  const resolved = resolveDecided(properties, options.conditions);
  const routed = resolved === NO_VALUE ? {} : (resolved as Record<string, unknown>);
  // An unrecognized key is routed against the record's value (#3713), which a
  // union of two branches is not: such a key behind an undecided `Fn::If`
  // keeps its raw value, an unresolved intrinsic the baseline leaves alone.
  for (const key of findUnrecognizedProperties(resourceType, routed)) {
    if (Object.hasOwn(properties, key) && holdsUndecidedIf(properties[key], options.conditions)) {
      Object.defineProperty(routed, key, {
        value: properties[key],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  const quiet = options.quiet === true;
  const previous = options.previous;
  try {
    return registry.getProviderFor({
      resourceType,
      properties: routed,
      ...(previous?.properties !== undefined && { previousProperties: previous.properties }),
      ...(previous?.provisionedBy !== undefined && { provisionedBy: previous.provisionedBy }),
      quiet,
    });
  } catch (error) {
    if (registry.ccRouteUnavailableReason(resourceType) === undefined) throw error;
    return registry.getProviderFor({ resourceType, quiet });
  }
}

const NO_VALUE: unique symbol = Symbol('AWS::NoValue');

/** True when `value` holds, at any depth, an `Fn::If` whose condition `conditions` does not decide. */
function holdsUndecidedIf(
  value: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined
): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => holdsUndecidedIf(item, conditions));
  const obj = value as Record<string, unknown>;
  const args = obj['Fn::If'];
  if (Object.keys(obj).length === 1 && Array.isArray(args) && typeof args[0] === 'string') {
    const decided =
      conditions !== undefined &&
      typeof conditions[args[0]] === 'boolean' &&
      Object.hasOwn(conditions, args[0]);
    if (!decided) return true;
  }
  return Object.values(obj).some((inner) => holdsUndecidedIf(inner, conditions));
}

function isPlainBag(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return !(keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::')));
}

/**
 * Both branches of an undecided `Fn::If`: objects merged key by key, lists
 * joined, and a container beside anything else kept whole, so no member under
 * either branch is hidden. Two different leaves stay an `Fn::If`, an
 * unresolved intrinsic to routing, so neither is compared as if it were the
 * value (a recorded baseline, an `aws-cn` ARN).
 */
function union(condition: string, a: unknown, b: unknown): unknown {
  if (a === NO_VALUE) return b;
  if (b === NO_VALUE) return a;
  if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b];
  if (isPlainBag(a) && isPlainBag(b)) {
    const merged: Record<string, unknown> = Object.fromEntries(Object.entries(a));
    for (const [key, value] of Object.entries(b)) {
      Object.defineProperty(merged, key, {
        value: Object.hasOwn(merged, key) ? union(condition, merged[key], value) : value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return merged;
  }
  const aContainer = Array.isArray(a) || isPlainBag(a);
  const bContainer = Array.isArray(b) || isPlainBag(b);
  if (aContainer !== bContainer) return aContainer ? a : b;
  if (isDeepStrictEqual(a, b)) return a;
  return { 'Fn::If': [condition, a, b] };
}

function resolveDecided(
  value: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined
): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => resolveDecided(item, conditions)).filter((v) => v !== NO_VALUE);
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 1 && keys[0] === 'Ref' && obj['Ref'] === 'AWS::NoValue') return NO_VALUE;
  if (keys.length === 1 && keys[0] === 'Fn::If') {
    const args = obj['Fn::If'];
    if (
      Array.isArray(args) &&
      args.length === 3 &&
      typeof args[0] === 'string' &&
      conditions !== undefined &&
      Object.hasOwn(conditions, args[0]) &&
      typeof conditions[args[0]] === 'boolean'
    ) {
      return resolveDecided(conditions[args[0]] ? args[1] : args[2], conditions);
    }
    if (!Array.isArray(args) || args.length !== 3 || typeof args[0] !== 'string') return value;
    return union(args[0], resolveDecided(args[1], conditions), resolveDecided(args[2], conditions));
  }
  if (keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'))) return value;
  // `Object.fromEntries` defines own keys, so a template key `__proto__` stays a key.
  return Object.fromEntries(
    keys
      .map((key) => [key, resolveDecided(obj[key], conditions)] as const)
      .filter(([, v]) => v !== NO_VALUE)
  );
}
