import type { TargetDescription } from '@aws-sdk/client-elastic-load-balancing-v2';
import { definedAttributes } from '../../attribute-map.js';
import { generateResourceNameWithFallback } from '../../resource-name.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import {
  createMaskedLogSinks,
  withDerivedNameMasks,
  type MaskerFn,
} from '../../masked-retry-logger.js';
import type { ResourceImportInput, SecretMasker } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { holdsSecretDerivedEntry } from '../../iam-policy-targets.js';
import type { ProtectionGuardSite } from '../deletion-protection-compensation.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';

export function loadBalancerNameFromArn(arn: string): string | undefined {
  return nameFromElbv2Arn(arn, ':loadbalancer/', 3);
}

export function targetGroupNameFromArn(arn: string): string | undefined {
  return nameFromElbv2Arn(arn, ':targetgroup/', 2);
}

/** `import()` shares this: its name probe must ask for exactly the name the create sends. */
export function sentElbv2Name(
  properties: Record<string, unknown>,
  logicalIdForFallback: string
): string {
  return generateResourceNameWithFallback(
    typeof properties['Name'] === 'number'
      ? String(properties['Name'])
      : (properties['Name'] as string | undefined),
    logicalIdForFallback,
    { maxLength: 32 }
  );
}

export function explicitElbv2Name(input: ResourceImportInput): string | undefined {
  const declared = input.properties['Name'];
  const usable =
    (typeof declared === 'string' && declared !== '') ||
    (typeof declared === 'number' && Number.isFinite(declared));
  return usable ? sentElbv2Name(input.properties, input.logicalId) : undefined;
}

/** An empty list without the not-found error is no answer: throw, never read the name as free. */
export function answeredHeld(items: unknown[] | undefined): true {
  if (items === undefined || items.length === 0) {
    throw new Error('ELBv2 answered no match and no not-found error for the name');
  }
  return true;
}

export function onlyNamedMatch<T>(
  items: T[] | undefined,
  arnOf: (item: T) => string | undefined,
  what: string
): { item: T; arn: string } {
  const found = items ?? [];
  const arn = found.length === 1 ? arnOf(found[0]!) : undefined;
  if (arn === undefined || arn === '') {
    throw new Error(
      `ELBv2 answered ${found.length} ${what}(s) for one name` +
        (found.length === 1 ? ' with no ARN' : '') +
        `, so cdkd cannot tell which resource holds it`
    );
  }
  return { item: found[0]!, arn };
}

export function nameFromElbv2Arn(
  arn: string,
  marker: string,
  segments: number
): string | undefined {
  const at = arn.indexOf(marker);
  if (at < 0) return undefined;
  const parts = arn.slice(at + marker.length).split('/');
  const name = parts[segments - 2];
  return parts.length === segments && name !== undefined && name !== '' ? name : undefined;
}

/**
 * After a secret rotation the ARN still carries the old name, which this deploy's masker never
 * resolved.
 */
export function recordedNameMask(
  maskSecrets: SecretMasker | undefined,
  previousName: unknown,
  recordedName: string | undefined
): MaskerFn {
  const logger = { debug: () => {}, warn: () => {} };
  return withDerivedNameMasks(logger, createMaskedLogSinks(logger, maskSecrets), [
    [previousName, recordedName],
  ]).mask;
}

export const capacityReservationDelays = {
  sleep: (ms: number) => deadlineSleep(ms),
};

export interface CfnTargetDescription {
  Id?: string;
  Port?: number | string;
  AvailabilityZone?: string;
  QuicServerId?: string;
}

export type TargetsSide = 'desired' | 'recorded';

export type TargetsRead =
  | { kind: 'list'; items: CfnTargetDescription[] }
  | { kind: 'malformed'; onlySecret: boolean };

export function isTargetPort(value: unknown): boolean {
  if (typeof value === 'number') return Number.isInteger(value);
  return typeof value === 'string' && /^\d+$/.test(value);
}

/**
 * A recorded `Id` may be a `{{resolve:...}}` reference from a secret; only a desired one is
 * malformed.
 */
export function isWellFormedTarget(
  entry: unknown,
  side: TargetsSide,
  ignoreSecrets = false
): boolean {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
  const e = entry as Record<string, unknown>;
  const id = e['Id'];
  if (typeof id !== 'string' || id.length === 0) return false;
  if (
    side === 'desired' &&
    !ignoreSecrets &&
    (holdsSecretDerivedEntry(id) || holdsSecretDerivedEntry(e['QuicServerId']))
  ) {
    return false;
  }
  if (e['Port'] != null && !isTargetPort(e['Port'])) return false;
  const az = e['AvailabilityZone'];
  const quic = e['QuicServerId'];
  if (quic != null && (typeof quic !== 'string' || quic.length === 0)) return false;
  return az == null || (typeof az === 'string' && az.length > 0);
}

// Never read malformed `Targets` as empty: the update diff would deregister every target.
export function readTargets(value: unknown, side: TargetsSide): TargetsRead {
  if (value === undefined || value === null) return { kind: 'list', items: [] };
  if (Array.isArray(value) && value.every((entry) => isWellFormedTarget(entry, side))) {
    return { kind: 'list', items: value as CfnTargetDescription[] };
  }
  return {
    kind: 'malformed',
    onlySecret:
      Array.isArray(value) && value.every((entry) => isWellFormedTarget(entry, side, true)),
  };
}

export function removableRecordedTargets(items: CfnTargetDescription[]): CfnTargetDescription[] {
  return items.filter(
    (e) => !holdsSecretDerivedEntry(e.Id) && !holdsSecretDerivedEntry(e.QuicServerId)
  );
}

/**
 * Default an omitted Port to the group port, as AWS does, or the update diff deregisters the live
 * target.
 */
export function toTargetDescriptions(
  items: CfnTargetDescription[],
  groupPort?: unknown
): TargetDescription[] {
  const defaultPort =
    groupPort === undefined || groupPort === null || Number.isNaN(Number(groupPort))
      ? undefined
      : Number(groupPort);
  return items.map((e) => {
    const port = e.Port != null ? Number(e.Port) : defaultPort;
    return {
      Id: e.Id as string,
      ...(port !== undefined && { Port: port }),
      ...(e.AvailabilityZone != null && { AvailabilityZone: e.AvailabilityZone }),
      ...(e.QuicServerId != null && { QuicServerId: e.QuicServerId }),
    };
  });
}

export function targetsSecretCause(read: TargetsRead): string {
  return read.kind === 'malformed' && read.onlySecret
    ? ' (an Id or QuicServerId holds a dynamic reference or its mask, which names no target Elastic Load ' +
        'Balancing accepts)'
    : '';
}

export const TARGETS_WHAT =
  'targets, each with a string Id and, where given, an integer Port, a string AvailabilityZone and a string QuicServerId';

/** A removed attribute key is never sent: CloudFormation keeps its live value too. */
export const RETAIN_REMOVED_ATTRIBUTE = (): undefined => undefined;

export const LOG_DELIVERY_ATTRIBUTE = /^[a-z_]+_logs\.s3\./;

export const MISLEADING_IF_KEPT_ATTRIBUTE =
  /^routing\.http\.(response\.access_control_|request\.[a-z0-9_]+\.header_name$)/;

export function loadBalancerAttributes(
  lb: {
    DNSName?: string | undefined;
    CanonicalHostedZoneId?: string | undefined;
    LoadBalancerName?: string | undefined;
  },
  lbArn: string
): Record<string, unknown> {
  return definedAttributes({
    DNSName: lb.DNSName,
    CanonicalHostedZoneID: lb.CanonicalHostedZoneId,
    LoadBalancerArn: lbArn,
    LoadBalancerFullName: lbArn.split('/').slice(1).join('/'),
    LoadBalancerName: lb.LoadBalancerName,
  });
}

export function targetGroupAttributes(
  tg: { TargetGroupName?: string | undefined },
  tgArn: string
): Record<string, unknown> {
  return definedAttributes({
    TargetGroupArn: tgArn,
    // CloudFormation's value keeps the `targetgroup/` prefix.
    TargetGroupFullName: tgArn.split(':').pop(),
    TargetGroupName: tg.TargetGroupName,
  });
}

export const ATTRIBUTE_BAG_BY_TYPE: ReadonlyMap<string, string> = new Map([
  ['AWS::ElasticLoadBalancingV2::LoadBalancer', 'LoadBalancerAttributes'],
  ['AWS::ElasticLoadBalancingV2::TargetGroup', 'TargetGroupAttributes'],
  ['AWS::ElasticLoadBalancingV2::Listener', 'ListenerAttributes'],
]);

export function attributeEntryKey(entry: unknown): string | undefined {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  const key = (entry as { Key?: unknown }).Key;
  return typeof key === 'string' ? key : undefined;
}

export function loadBalancerProtectionSite(
  loadBalancerArn: string,
  region: string | undefined
): ProtectionGuardSite {
  return {
    subject: 'ELBv2 LoadBalancer',
    guardName: 'deletion_protection.enabled',
    noun: 'load balancer',
    isNotFound: (error) =>
      typeof error === 'object' &&
      error !== null &&
      (error as { name?: unknown }).name === 'LoadBalancerNotFoundException',
    notFoundMeaning:
      'ELBv2 answered LoadBalancerNotFound. That most commonly means the load balancer is ' +
      'gone, and it can also mean it is not in this region or account.',
    commands: () => {
      const aws = pasteableAwsCommand();
      const regionArg = region ? aws` --region ${region}` : aws``;
      const restore = aws`aws elbv2 modify-load-balancer-attributes --load-balancer-arn ${loadBalancerArn}${regionArg} --attributes Key=deletion_protection.enabled,Value=true`;
      return {
        check:
          aws`aws elbv2 describe-load-balancer-attributes --load-balancer-arn ${loadBalancerArn}${regionArg}`.render(),
        restoreAfterNotFound: restore.render(),
        restoreLive: restore.render(),
      };
    },
  };
}

export function isElbv2NotFoundName(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return (
    name === 'LoadBalancerNotFoundException' ||
    name === 'TargetGroupNotFoundException' ||
    name === 'ListenerNotFoundException'
  );
}

export const ELBV2_ARN_PATTERNS: ReadonlyMap<string, RegExp> = new Map([
  [
    'AWS::ElasticLoadBalancingV2::LoadBalancer',
    /^arn:(aws[a-z-]*):elasticloadbalancing:([a-z0-9-]+):(\d{12}):loadbalancer\/(?:app|net|gwy)\/[A-Za-z0-9-]+\/[0-9a-f]+$/,
  ],
  [
    'AWS::ElasticLoadBalancingV2::TargetGroup',
    /^arn:(aws[a-z-]*):elasticloadbalancing:([a-z0-9-]+):(\d{12}):targetgroup\/[A-Za-z0-9-]+\/[0-9a-f]+$/,
  ],
  [
    'AWS::ElasticLoadBalancingV2::Listener',
    /^arn:(aws[a-z-]*):elasticloadbalancing:([a-z0-9-]+):(\d{12}):listener\/(?:app|net|gwy)\/[A-Za-z0-9-]+\/[0-9a-f]+\/[0-9a-f]+$/,
  ],
]);

export function elbv2ArnScope(resourceType: string, physicalId: string): string | undefined {
  const match = ELBV2_ARN_PATTERNS.get(resourceType)?.exec(physicalId);
  return match ? `${match[1]}:${match[2]}:${match[3]}` : undefined;
}

/** CloudFormation also keeps these on removal, so no reset is sent. */
export const LISTENER_LEFT_IN_PLACE_ON_REMOVAL = [
  'AlpnPolicy',
  'Certificates',
  'MutualAuthentication',
  'Port',
  'Protocol',
  'SslPolicy',
] as const;

/**
 * ModifyListener itself drops SslPolicy and Certificates on these changes, keyed by previous
 * protocol.
 */
export const LISTENER_TLS_DOWNGRADE: ReadonlyMap<string, string> = new Map([
  ['HTTPS', 'HTTP'],
  ['TLS', 'TCP'],
]);

export const CLEARED_BY_TLS_DOWNGRADE: ReadonlySet<string> = new Set(['SslPolicy', 'Certificates']);

export const listenerLeftInPlaceWarning = (
  logicalId: string,
  names: readonly string[],
  caller: 'deploy' | 'rollback'
): string => {
  const one = names.length === 1;
  const subject = one ? 'property' : 'properties';
  return caller === 'rollback'
    ? safeMsg`${logicalId} (AWS::ElasticLoadBalancingV2::Listener): ${subject} ${names.join(', ')} ${one ? 'is' : 'are'} absent from the state being restored; ModifyListener keeps a setting it is not sent, so the rollback leaves the value the failed deploy applied in place.`
    : safeMsg`${logicalId} (AWS::ElasticLoadBalancingV2::Listener): ${subject} ${names.join(', ')} ${one ? 'was' : 'were'} removed from the template and ${one ? 'keeps its' : 'keep their'} current AWS value, as CloudFormation leaves ${one ? 'it' : 'them'}; ModifyListener keeps a setting it is not sent. Declare the intended value explicitly to change it.`;
};
