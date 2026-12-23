import { READ_ONLY_ELEMENT_PATHS } from '../provisioning/read-only-element-paths.generated.js';
import { hasPlainPrototype } from '../utils/own-keys.js';
import { sameScalarText } from './drift-scalar-text.js';
import { stripZoneIdSiblings } from './drift-zone-id-siblings.js';
import { canonicalizeListenerRuleConditions } from './drift-listener-rule-condition-echo.js';

interface FilledElementDefault {
  readonly path: readonly string[];
  readonly values?: readonly unknown[];
  readonly derived?: (
    value: unknown,
    parent: Record<string, unknown>,
    bag: Record<string, unknown>
  ) => boolean;
  readonly holds?: (container: Record<string, unknown>) => boolean;
}

function elbv2ActionFilledDefaults(list: string): FilledElementDefault[] {
  const authDefaults = (config: string): FilledElementDefault[] => [
    { path: [list, '*', config, 'Scope'], values: ['openid'] },
    { path: [list, '*', config, 'SessionCookieName'], values: ['AWSELBAuthSessionCookie'] },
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
    {
      path: [list, '*', 'ForwardConfig'],
      derived: isSingleTargetForwardExpansion,
      holds: (action) => action['Type'] === 'forward',
    },
    {
      path: [list, '*', 'ForwardConfig', 'TargetGroupStickinessConfig'],
      values: [{ Enabled: false }],
    },
  ];
}

const BACKUP_RULE_DEFAULTS: Readonly<Record<string, unknown>> = {
  CompletionWindowMinutes: 10080,
  StartWindowMinutes: 480,
  ScheduleExpression: 'cron(0 5 ? * * *)',
  ScheduleExpressionTimezone: 'Etc/UTC',
  RecoveryPointTags: {},
  CopyActions: [],
};

const CONTAINERS = ['ContainerDefinitions', '*'] as const;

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
 * Add a row only from a measurement: a deploy that omitted the member read it back with exactly
 * this value.
 */
export const ARRAY_ELEMENT_FILLED_DEFAULTS: Readonly<
  Record<string, readonly FilledElementDefault[]>
> = {
  'AWS::Route53Resolver::FirewallRuleGroup': [
    {
      path: ['FirewallRules', '*', 'FirewallDomainRedirectionAction'],
      values: ['INSPECT_REDIRECTION_DOMAIN'],
    },
  ],
  'AWS::S3::Bucket': [
    {
      path: ['BucketEncryption', 'ServerSideEncryptionConfiguration', '*', 'BucketKeyEnabled'],
      values: [false],
    },
    {
      path: [
        'BucketEncryption',
        'ServerSideEncryptionConfiguration',
        '*',
        'BlockedEncryptionTypes',
      ],
      values: [{ EncryptionType: ['SSE-C'] }],
    },
  ],
  'AWS::Backup::BackupPlan': Object.entries(BACKUP_RULE_DEFAULTS).map(([member, value]) => ({
    path: ['BackupPlan', 'BackupPlanRule', '*', member],
    values: [value],
  })),
  'AWS::SSM::PatchBaseline': [
    { path: ['ApprovalRules', 'PatchRules', '*', 'EnableNonSecurity'], values: [false] },
    { path: ['ApprovalRules', 'PatchRules', '*', 'ComplianceLevel'], values: ['UNSPECIFIED'] },
  ],
  'AWS::ECS::TaskDefinition': [
    { path: [...CONTAINERS, 'Essential'], values: [true] },
    { path: [...CONTAINERS, 'PortMappings', '*', 'Protocol'], values: ['tcp'] },
    {
      // Under bridge networking 0 means a port chosen at run time, and any other value a fixed one.
      path: [...CONTAINERS, 'PortMappings', '*', 'HostPort'],
      derived: (value, mapping, bag) =>
        sameJsonOrScalarText(
          value,
          bag['NetworkMode'] === 'awsvpc' || bag['NetworkMode'] === 'host'
            ? mapping['ContainerPort']
            : 0
        ),
    },
  ],
  'AWS::ElasticLoadBalancingV2::Listener': elbv2ActionFilledDefaults('DefaultActions'),
  'AWS::ElasticLoadBalancingV2::ListenerRule': elbv2ActionFilledDefaults('Actions'),
};

export function stripArrayElementMembers(
  bag: Record<string, unknown>,
  resourceType: string,
  declared: unknown
): Record<string, unknown> {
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
    // A member every holding element declares stays, so --accept records it and revert list
    // pairing finds the item.
    if (declaredByEveryHolder(declared, path, holds)) continue;
    out = stripAt(
      out,
      path,
      0,
      (value, parent) =>
        (values ?? []).some((d) => sameJsonOrScalarText(value, d)) ||
        (derived !== undefined && derived(value, parent, bag))
    ) as Record<string, unknown>;
  }
  return out;
}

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

function declaresPath(properties: unknown, path: readonly string[], index = 0): boolean {
  const segment = path[index];
  if (segment === undefined) return properties !== undefined && properties !== null;
  if (segment === '*') {
    return Array.isArray(properties) && properties.some((e) => declaresPath(e, path, index + 1));
  }
  if (!isPlainObject(properties) || !Object.hasOwn(properties, segment)) return false;
  return declaresPath(properties[segment], path, index + 1);
}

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

function valuesAt(node: unknown, path: readonly string[], index = 0): unknown[] {
  const segment = path[index];
  if (segment === undefined) return node === undefined || node === null ? [] : [node];
  if (segment === '*') {
    return Array.isArray(node) ? node.flatMap((e) => valuesAt(e, path, index + 1)) : [];
  }
  if (!isPlainObject(node) || !Object.hasOwn(node, segment)) return [];
  return valuesAt(node[segment], path, index + 1);
}

function definedKeyCount(value: Record<string, unknown>): number {
  return Object.values(value).filter((v) => v !== undefined).length;
}

function sameJsonOrScalarText(a: unknown, b: unknown): boolean {
  return sameScalarText(a, b) || JSON.stringify(a) === JSON.stringify(b);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && hasPlainPrototype(value)
  );
}
