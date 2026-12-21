/**
 * go-to-k/cdkd#8077: members of a LIST ELEMENT that are not configuration, so
 * the drift comparator leaves them out of every element on BOTH sides.
 *
 * The comparator walks objects by the baseline's keys, but it compares a list
 * element whole (`deepEqual` counts its keys). So a member AWS adds to every
 * element on read made the whole list drift, on an untouched resource, and hid
 * a real change to a declared member beside it. Two kinds are removed:
 *
 * - A READ-ONLY member, from the registry schema's pointers through `*`
 *   (`read-only-element-paths.generated.ts`, the subset
 *   `readOnlyPathsFromSegments` sets aside as `elementPaths`). Not when the
 *   template declares it in any element of that list: a declared position
 *   stays compared, as `readOnlyUncomparedDriftPaths` keeps a declared dotted
 *   one (go-to-k/cdkd#6485). Decided per LIST, not per element (elements of an
 *   unordered list cannot be paired before the sort): one declaring element
 *   keeps the member compared in every element.
 * - A writable member holding a value the service is MEASURED to fill when
 *   the template omits it ({@link ARRAY_ELEMENT_FILLED_DEFAULTS}). Only that
 *   value: any other value of the member (set out of band) stays on its side
 *   and is compared, and a member every element holding its container
 *   declares is never removed (go-to-k/cdkd#8430). Never a value AWS treats differently
 *   from the omission (go-to-k/cdkd#6852's rule for folds).
 *
 * Both are decided by schema or measurement per type and position, never by
 * the shape of one read, and are removed from both sides through this one
 * helper, so a baseline that captured them (an observed model) and one that
 * never held them (the template) compare alike. Synchronous and offline: no
 * AWS call. A list's ORDER and every other member are left untouched; the
 * element strip runs before the comparator's unordered sort, so both sides
 * sort on the same members.
 */
// The committed subset only, never the live DescribeType `elementPaths`: the
// comparator is synchronous and makes no AWS call, so a type registered after
// the capture gets no element strip until the next refresh.
import { READ_ONLY_ELEMENT_PATHS } from '../provisioning/read-only-element-paths.generated.js';
import { hasPlainPrototype } from '../utils/own-keys.js';
import { sameScalarText } from './drift-scalar-text.js';
import { stripZoneIdSiblings } from './drift-zone-id-siblings.js';
import { canonicalizeListenerRuleConditions } from './drift-listener-rule-condition-echo.js';

/** One measured filled default inside a list element. */
interface FilledElementDefault {
  /** Segments after the top-level property, `*` for every element; the last names the member. */
  readonly path: readonly string[];
  /**
   * The value(s) the service fills the member with when the template omits
   * it, compared by JSON form, a scalar by its text (`drift-scalar-text.ts`).
   */
  readonly values?: readonly unknown[];
  /**
   * For a filled value DERIVED from a sibling member (an ELBv2 forward
   * action's one-target `ForwardConfig`): whether `value` is exactly what the
   * service derives from `parent`, the object holding the member.
   */
  readonly derived?: (value: unknown, parent: Record<string, unknown>) => boolean;
  /**
   * Which containers of the member can hold it (an ELBv2 forward action for
   * `ForwardConfig`); absent: every container. Only those count when deciding
   * whether the template declares the member everywhere it applies.
   */
  readonly holds?: (container: Record<string, unknown>) => boolean;
}

/**
 * go-to-k/cdkd#8430: the members AWS fills in an ELBv2 action the template
 * omitted them from. One `Action` type serves a listener's `DefaultActions`
 * and a rule's `Actions`, read by DescribeListeners / DescribeRules (SDK) and
 * Cloud Control alike. Measured us-east-1 (2026-12-16) on a listener and on
 * rules created without each member, through both reads; Cloud Control alone
 * adds `AuthenticationRequestExtraParams: {}` and a listener's
 * `UseExistingClientSecret: false`.
 */
function elbv2ActionFilledDefaults(list: string): FilledElementDefault[] {
  const authDefaults = (config: string): FilledElementDefault[] => [
    { path: [list, '*', config, 'Scope'], values: ['openid'] },
    { path: [list, '*', config, 'SessionCookieName'], values: ['AWSELBAuthSessionCookie'] },
    // CDK synthesizes the listener's as the string `"604800"`.
    { path: [list, '*', config, 'SessionTimeout'], values: [604800] },
    { path: [list, '*', config, 'OnUnauthenticatedRequest'], values: ['authenticate'] },
    { path: [list, '*', config, 'AuthenticationRequestExtraParams'], values: [{}] },
  ];
  return [
    ...authDefaults('AuthenticateOidcConfig'),
    { path: [list, '*', 'AuthenticateOidcConfig', 'UseExistingClientSecret'], values: [false] },
    ...authDefaults('AuthenticateCognitoConfig'),
    { path: [list, '*', 'FixedResponseConfig', 'ContentType'], values: ['text/plain'] },
    { path: [list, '*', 'RedirectConfig', 'Protocol'], values: ['#{protocol}'] },
    { path: [list, '*', 'RedirectConfig', 'Port'], values: ['#{port}'] },
    { path: [list, '*', 'RedirectConfig', 'Host'], values: ['#{host}'] },
    { path: [list, '*', 'RedirectConfig', 'Path'], values: ['/#{path}'] },
    { path: [list, '*', 'RedirectConfig', 'Query'], values: ['#{query}'] },
    // A forward action to one target group is read back with the
    // `ForwardConfig` that one target means (go-to-k/cdkd#8332 measured it on
    // Cloud Control, #8430 on DescribeListeners / DescribeRules). Only that
    // exact expansion: a weight, a second group or stickiness stays compared.
    {
      path: [list, '*', 'ForwardConfig'],
      derived: isSingleTargetForwardExpansion,
      holds: (action) => action['Type'] === 'forward',
    },
    // go-to-k/cdkd#8442: a `ForwardConfig` declared without stickiness reads
    // back with it disabled (measured on a weighted forward over two target
    // groups, a listener and a rule, DescribeListeners / DescribeRules and
    // Cloud Control alike).
    {
      path: [list, '*', 'ForwardConfig', 'TargetGroupStickinessConfig'],
      values: [{ Enabled: false }],
    },
  ];
}

/** Whether `value` is the `ForwardConfig` AWS derives from `action`'s one `TargetGroupArn`. */
function isSingleTargetForwardExpansion(value: unknown, action: Record<string, unknown>): boolean {
  const target = action['TargetGroupArn'];
  if (action['Type'] !== 'forward' || typeof target !== 'string' || target === '') return false;
  if (!isPlainObject(value) || definedKeyCount(value) !== 2) return false;
  const groups = value['TargetGroups'];
  const stickiness = value['TargetGroupStickinessConfig'];
  if (!Array.isArray(groups) || groups.length !== 1 || !isPlainObject(groups[0])) return false;
  const group = groups[0];
  return (
    definedKeyCount(group) === 2 &&
    group['TargetGroupArn'] === target &&
    sameJsonOrScalarText(group['Weight'], 1) &&
    isPlainObject(stickiness) &&
    definedKeyCount(stickiness) === 1 &&
    sameJsonOrScalarText(stickiness['Enabled'], false)
  );
}

/**
 * Writable list-element members a service fills when the template omits them,
 * by type. Applied on every route by value, order-independent; a provider that
 * projects its own declared shape positionally uses `filledDefaultsFrom`
 * (`provisioning/drift-declared-projection.ts`, #6854) instead. Each row is MEASURED (a deploy that omitted the member read it back
 * with exactly this value); add a row only from such a measurement.
 */
export const ARRAY_ELEMENT_FILLED_DEFAULTS: Readonly<
  Record<string, readonly FilledElementDefault[]>
> = {
  // go-to-k/cdkd#8077: measured us-east-1 through Cloud Control, every rule
  // of a group whose template omitted the member.
  'AWS::Route53Resolver::FirewallRuleGroup': [
    {
      path: ['FirewallRules', '*', 'FirewallDomainRedirectionAction'],
      values: ['INSPECT_REDIRECTION_DOMAIN'],
    },
  ],
  'AWS::ElasticLoadBalancingV2::Listener': elbv2ActionFilledDefaults('DefaultActions'),
  'AWS::ElasticLoadBalancingV2::ListenerRule': elbv2ActionFilledDefaults('Actions'),
};

/**
 * `bag` with every non-configuration list-element member of `resourceType`
 * removed (see the module header). `declared` is the template's properties
 * (the record's `properties`); a read-only member any element of its list
 * declares is kept. A zone named by name and zone id keeps only the spelling
 * the template declares (`drift-zone-id-siblings.ts`, go-to-k/cdkd#8711), and a
 * listener-rule condition takes its canonical spelling
 * (`drift-listener-rule-condition-echo.ts`, #8827). Pure;
 * returns `bag` itself when nothing is removed.
 */
export function stripArrayElementMembers(
  bag: Record<string, unknown>,
  resourceType: string,
  declared: unknown
): Record<string, unknown> {
  // go-to-k/cdkd#8711: a zone named twice keeps only its declared spelling;
  // #8827: a listener-rule condition takes its one canonical spelling.
  let out = canonicalizeListenerRuleConditions(
    stripZoneIdSiblings(bag, resourceType, declared),
    resourceType
  );
  for (const path of READ_ONLY_ELEMENT_PATHS.get(resourceType) ?? []) {
    if (declaresPath(declared, path)) continue;
    out = stripAt(out, path, 0, () => true) as Record<string, unknown>;
  }
  for (const { path, values, derived, holds } of ARRAY_ELEMENT_FILLED_DEFAULTS[resourceType] ??
    []) {
    // go-to-k/cdkd#8430: a member EVERY template element holding its
    // container declares stays on both sides, so `--accept` records it and a
    // revert's list pairing still finds the template's item; the declared
    // value compares as it is. A list declaring it in only some elements is
    // stripped as before (#8077): the elements cannot be paired before the
    // sort, and keeping it would make the undeclared ones drift.
    if (declaredByEveryHolder(declared, path, holds)) continue;
    out = stripAt(
      out,
      path,
      0,
      (value, parent) =>
        (values ?? []).some((d) => sameJsonOrScalarText(value, d)) ||
        (derived !== undefined && derived(value, parent))
    ) as Record<string, unknown>;
  }
  return out;
}

/**
 * `node` without the member `path` names, where `strip` accepts its value.
 * `*` descends into every element of a list; a position whose shape differs
 * (a list where an object is expected, a missing key) is left as it is.
 */
function stripAt(
  node: unknown,
  path: readonly string[],
  index: number,
  strip: (value: unknown, parent: Record<string, unknown>) => boolean
): unknown {
  const segment = path[index];
  if (segment === undefined) return node;
  if (segment === '*') {
    if (!Array.isArray(node)) return node;
    let changed = false;
    const next = node.map((element: unknown) => {
      const stripped = stripAt(element, path, index + 1, strip);
      if (stripped !== element) changed = true;
      return stripped;
    });
    return changed ? next : node;
  }
  if (!isPlainObject(node) || !Object.hasOwn(node, segment)) return node;
  if (index === path.length - 1) {
    if (!strip(node[segment], node)) return node;
    const next = { ...node };
    delete next[segment];
    return next;
  }
  const child = stripAt(node[segment], path, index + 1, strip);
  if (child === node[segment]) return node;
  return { ...node, [segment]: child };
}

/** Whether `properties` holds a value at `path`, `*` matching any element. */
function declaresPath(properties: unknown, path: readonly string[], index = 0): boolean {
  const segment = path[index];
  if (segment === undefined) return properties !== undefined && properties !== null;
  if (segment === '*') {
    return Array.isArray(properties) && properties.some((e) => declaresPath(e, path, index + 1));
  }
  if (!isPlainObject(properties) || !Object.hasOwn(properties, segment)) return false;
  return declaresPath(properties[segment], path, index + 1);
}

/**
 * Whether `properties` declares the member at `path` in every place its
 * container exists (`*`: each element holding the container) and `holds`
 * accepts (go-to-k/cdkd#8430: only forward actions hold a `ForwardConfig`),
 * and in one at least. The last segment names the member, the one before its container.
 */
function declaredByEveryHolder(
  properties: unknown,
  path: readonly string[],
  holds: (container: Record<string, unknown>) => boolean = () => true
): boolean {
  const holders = valuesAt(properties, path.slice(0, -1)).filter(
    (h) => !isPlainObject(h) || holds(h)
  );
  const member = path[path.length - 1]!;
  return (
    holders.length > 0 &&
    holders.every(
      (h) =>
        isPlainObject(h) &&
        Object.hasOwn(h, member) &&
        h[member] !== undefined &&
        h[member] !== null
    )
  );
}

/** Every value at `path` under `node` (`*`: each list element); a missing segment yields none. */
function valuesAt(node: unknown, path: readonly string[], index = 0): unknown[] {
  const segment = path[index];
  if (segment === undefined) return node === undefined || node === null ? [] : [node];
  if (segment === '*') {
    return Array.isArray(node) ? node.flatMap((e) => valuesAt(e, path, index + 1)) : [];
  }
  if (!isPlainObject(node) || !Object.hasOwn(node, segment)) return [];
  return valuesAt(node[segment], path, index + 1);
}

/** The keys of `value` holding a defined value (an SDK read leaves absent members `undefined`). */
function definedKeyCount(value: Record<string, unknown>): number {
  return Object.values(value).filter((v) => v !== undefined).length;
}

/** One value by JSON form, or one scalar spelled in two types (`drift-scalar-text.ts`). */
function sameJsonOrScalarText(a: unknown, b: unknown): boolean {
  return sameScalarText(a, b) || JSON.stringify(a) === JSON.stringify(b);
}

/** A plain object (a non-plain one, a `Date`, is left by identity, #3121). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && hasPlainPrototype(value)
  );
}
