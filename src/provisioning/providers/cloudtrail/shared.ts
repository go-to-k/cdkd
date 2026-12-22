import type { AdvancedEventSelector, EventSelector } from '@aws-sdk/client-cloudtrail';
import { safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { coerceCfnBoolean, requireConfigArray } from '../../config-shape.js';
import { definedAttributes } from '../../attribute-map.js';
import type { UpdateContext } from '../../../types/resource.js';

/** Reset value for removed EventSelectors: PutEventSelectors rejects `[]`. */
export const DEFAULT_EVENT_SELECTORS: readonly EventSelector[] = Object.freeze([
  Object.freeze({ ReadWriteType: 'All', IncludeManagementEvents: true }),
]) as readonly EventSelector[];

export function emptyToUndefined(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  return v as string;
}

/**
 * Absent pair: send neither (retained). Both '': clear. Half-populated or non-string: send neither
 * and warn.
 */
export function resolveCloudWatchLogsPair(properties: Record<string, unknown>): {
  logGroupArn: string | undefined;
  roleArn: string | undefined;
  unusable?: string;
} {
  const desiredGroup = properties['CloudWatchLogsLogGroupArn'];
  const desiredRole = properties['CloudWatchLogsRoleArn'];
  const groupAbsent = desiredGroup == null;
  const roleAbsent = desiredRole == null;
  if (groupAbsent && roleAbsent) return { logGroupArn: undefined, roleArn: undefined };

  if (typeof desiredGroup !== 'string' || typeof desiredRole !== 'string') {
    return {
      logGroupArn: undefined,
      roleArn: undefined,
      unusable:
        `CloudWatchLogsLogGroupArn / CloudWatchLogsRoleArn must both be strings ` +
        `(got ${describeValue(desiredGroup)} / ${describeValue(desiredRole)}) — check for ` +
        `an unresolved intrinsic or a half-written state record`,
    };
  }
  if ((desiredGroup === '') !== (desiredRole === '')) {
    return {
      logGroupArn: undefined,
      roleArn: undefined,
      unusable:
        `CloudWatchLogsLogGroupArn / CloudWatchLogsRoleArn are all-or-nothing on AWS, ` +
        `but only one of them carries a value — sending the pair would be rejected`,
    };
  }
  return { logGroupArn: desiredGroup, roleArn: desiredRole };
}

export type ListBlockRead =
  | { kind: 'absent' }
  | { kind: 'list'; value: Array<Record<string, unknown>> }
  | { kind: 'unusable'; detail: string };

export function readListBlock(raw: unknown, path: string): ListBlockRead {
  if (raw == null) return { kind: 'absent' };
  try {
    return { kind: 'list', value: requireConfigArray(raw, path) };
  } catch (error) {
    return { kind: 'unusable', detail: describeAwsFailure(error).detail };
  }
}

export function listOf(read: ListBlockRead): Array<Record<string, unknown>> | undefined {
  return read.kind === 'list' ? read.value : undefined;
}

export function retainPreviousLists(
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  keys: readonly string[],
  live?: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = Object.fromEntries(
    Object.entries(desired).filter(([key]) => !keys.includes(key))
  );
  for (const key of keys) {
    const prev = previous[key];
    if (Array.isArray(prev)) out[key] = structuredClone(prev);
    else if (prev != null && Array.isArray(live?.[key])) out[key] = structuredClone(live[key]);
  }
  return out;
}

/** AWS returns FieldSelectors sorted by Field, so every list in these blocks is compared as a set. */
export const UNORDERED_LIST_BLOCKS: readonly string[] = [
  'AdvancedEventSelectors',
  'AggregationConfigurations',
];

export function setKey(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return ['[', value.map(setKey).sort().join(','), ']'].join('');
  if (value !== null && typeof value === 'object') {
    const bag = value as Record<string, unknown>;
    const entries = Object.keys(bag)
      .filter((k) => bag[k] !== undefined)
      .sort()
      .map((k) => [JSON.stringify(k), setKey(bag[k])].join(':'));
    return ['{', entries.join(','), '}'].join('');
  }
  return JSON.stringify(value) ?? 'null';
}

export function nonEmptyListOf(read: ListBlockRead): Array<Record<string, unknown>> | undefined {
  return read.kind === 'list' && read.value.length > 0 ? read.value : undefined;
}

/**
 * PutEventSelectors rejects a DataResources element without Values, though CloudFormation accepts
 * it.
 */
export const BASIC_SELECTOR_WIRE_EMPTY_LISTS: readonly string[] = Object.freeze([
  'DataResources.*.Values',
]);

/** None: AWS refuses an EMPTY operator list, so never fill one in. */
export const ADVANCED_SELECTOR_WIRE_EMPTY_LISTS: readonly string[] = Object.freeze([]);

export function withWireListDefaults(
  selectors: Array<Record<string, unknown>>,
  paths: readonly string[]
): Array<Record<string, unknown>> {
  let out: unknown = selectors;
  for (const path of paths) out = fillAt(out, path.split('.'));
  return out as Array<Record<string, unknown>>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fillAt(node: unknown, segments: readonly string[]): unknown {
  if (Array.isArray(node)) {
    let changed = false;
    const next = node.map((element) => {
      const filled = fillMember(element, segments);
      if (filled !== element) changed = true;
      return filled;
    });
    return changed ? next : node;
  }
  return node;
}

function fillMember(node: unknown, segments: readonly string[]): unknown {
  if (!isPlainObject(node)) return node;
  const [head, ...rest] = segments;
  if (head === undefined) return node;
  if (rest.length === 0) return node[head] === undefined ? { ...node, [head]: [] } : node;
  const child = node[head];
  const filled = rest[0] === '*' ? fillAt(child, rest.slice(1)) : fillMember(child, rest);
  return filled === child ? node : { ...node, [head]: filled };
}

/**
 * PutEventSelectors replaces the whole set. If both kinds are declared, send both so AWS refuses
 * loudly; if neither is, reset to the default.
 */
export function eventSelectorRequest(
  basic: Array<Record<string, unknown>> | undefined,
  advanced: Array<Record<string, unknown>> | undefined
): {
  members: { EventSelectors?: EventSelector[]; AdvancedEventSelectors?: AdvancedEventSelector[] };
  isReset: boolean;
} {
  const hasBasic = basic !== undefined && basic.length > 0;
  const basicWire = hasBasic
    ? (withWireListDefaults(basic, BASIC_SELECTOR_WIRE_EMPTY_LISTS) as unknown as EventSelector[])
    : undefined;
  if (advanced !== undefined && advanced.length > 0) {
    return {
      members: {
        AdvancedEventSelectors: withWireListDefaults(
          advanced,
          ADVANCED_SELECTOR_WIRE_EMPTY_LISTS
        ) as unknown as AdvancedEventSelector[],
        ...(basicWire ? { EventSelectors: basicWire } : {}),
      },
      isReset: false,
    };
  }
  if (basicWire) {
    return { members: { EventSelectors: basicWire }, isReset: false };
  }
  return { members: { EventSelectors: [...DEFAULT_EVENT_SELECTORS] }, isReset: true };
}

export function advancedSelectorsToCfn(
  selectors: readonly AdvancedEventSelector[]
): Array<Record<string, unknown>> {
  return selectors.map((s) => ({
    ...(s.Name !== undefined && { Name: s.Name }),
    FieldSelectors: (s.FieldSelectors ?? []).map((f) =>
      Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined))
    ),
  }));
}

export function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'nothing';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'string') return value === '' ? "''" : 'a string';
  return `a ${typeof value}`;
}

export const ADVANCED_SELECTOR_PHRASE = /advanced[\s-]*event[\s-]*selector/i;

/** An access denial is never the benign advanced-selector rejection, whatever its text says. */
export const ACCESS_DENIAL_CLASS = /AccessDenied|NotAuthorized|Unauthorized|AccessPermission/i;

/** Cut ARNs and identifiers first, so a trail or role named like the phrase cannot match it. */
export function withoutTrailIdentifiers(text: string, physicalId: string): string {
  const trailName = physicalId.slice(physicalId.lastIndexOf('/') + 1);
  let out = text.replace(/\barn:[^\s;()'"]+/g, '');
  for (const id of new Set([physicalId, trailName])) {
    if (id === '' || !ADVANCED_SELECTOR_PHRASE.test(id)) continue;
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(^|[^A-Za-z0-9._-])${escaped}(?=$|[^A-Za-z0-9._-])`, 'g'), '$1');
  }
  return out;
}

/**
 * CloudFormation reads 'true'/'false' strings as booleans; other values pass through for AWS to
 * refuse.
 */
export function trailBoolean(value: unknown): boolean | undefined {
  return (coerceCfnBoolean(value) ?? value) as boolean | undefined;
}

export function removalsLeftInPlace(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined,
  globalEventsResetSkipped: boolean
): string[] {
  if (context?.desiredFromAwsReadback) return [];
  const removed = context?.removedProperties;
  const wasRemoved = (key: string): boolean =>
    previousProperties[key] != null &&
    properties[key] == null &&
    (removed === undefined || removed.has(key));
  const org = previousProperties['IsOrganizationTrail'];
  const globalEvents = previousProperties['IncludeGlobalServiceEvents'];
  const recursive = previousProperties['RecursiveLogging'];
  return [
    ...(wasRemoved('IsOrganizationTrail') && trailBoolean(org) !== false
      ? ['IsOrganizationTrail']
      : []),
    ...(wasRemoved('RecursiveLogging') && trailBoolean(recursive) !== true
      ? ['RecursiveLogging']
      : []),
    ...(globalEventsResetSkipped &&
    wasRemoved('IncludeGlobalServiceEvents') &&
    trailBoolean(globalEvents) !== false
      ? ['IncludeGlobalServiceEvents']
      : []),
  ];
}

export function leftInPlaceWarning(
  logicalId: string,
  names: readonly string[],
  caller: 'deploy' | 'rollback'
): string {
  const one = names.length === 1;
  const subject = one ? 'property' : 'properties';
  return caller === 'rollback'
    ? safeMsg`${logicalId} (AWS::CloudTrail::Trail): ${subject} ${names.join(', ')} ${one ? 'is' : 'are'} absent from the state being restored; UpdateTrail keeps a field it is not sent, so the rollback leaves the value the failed deploy applied in place.`
    : safeMsg`${logicalId} (AWS::CloudTrail::Trail): ${subject} ${names.join(', ')} ${one ? 'was' : 'were'} removed from the template; cdkd leaves the current AWS value in place (whether CloudFormation resets it is unmeasured). Declare the intended value explicitly to change it.`;
}

export function trailAttributes(
  trailArn: string | undefined,
  snsTopicArn: string | undefined
): Record<string, unknown> {
  return definedAttributes({ Arn: trailArn || undefined, SnsTopicArn: snsTopicArn || undefined });
}
