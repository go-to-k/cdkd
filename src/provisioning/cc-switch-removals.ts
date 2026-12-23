import { displaySafe, safeMsg } from '../utils/display-safe.js';
import { has, wasRecorded } from './cc-unread-previous.js';
import type { JsonPatchOp } from './json-patch-generator.js';
import type { ResourceUpdateResult, UpdateContext } from '../types/resource.js';

type Bag = Readonly<Record<string, unknown>>;

interface Switch {
  readonly property: string;
  readonly writeOnly: string;
  /** What Cloud Control reads back once it is off. */
  readonly off: string;
  readonly id: string;
}

const COGNITO = 'AWS::Cognito::UserPool';
export const NAT_GATEWAY_ATTACHMENT_TYPES = [
  'AWS::NetworkManager::ConnectAttachment',
  'AWS::NetworkManager::DirectConnectGatewayAttachment',
  'AWS::NetworkManager::SiteToSiteVpnAttachment',
  'AWS::NetworkManager::VpcAttachment',
] as const;
const NAT: Switch = {
  property: 'NatGatewaySupport',
  writeOnly: 'NatGatewayRules',
  off: 'DISABLE',
  id: 'AttachmentId',
};

/**
 * Cloud Control reports success for a lone `remove` of the switch and leaves the feature on: the
 * handler also has to see the write-only setting go.
 */
export const CC_SWITCHES: ReadonlyMap<string, Switch> = new Map<string, Switch>([
  [
    COGNITO,
    { property: 'MfaConfiguration', writeOnly: 'EnabledMfas', off: 'OFF', id: 'UserPoolId' },
  ],
  ...NAT_GATEWAY_ATTACHMENT_TYPES.map((type): [string, Switch] => [type, NAT]),
]);

/**
 * Who turned on the feature this update no longer declares: a recorded declaration, this stack's
 * own failed update (AWS showed it off before), or unknown. Never turn off an unknown one.
 */
export function switchOwner(
  resourceType: string,
  physicalId: string,
  previous: Bag,
  desired: Bag,
  context: UpdateContext | undefined
): 'record' | 'attempt' | 'unknown' | undefined {
  const row = CC_SWITCHES.get(resourceType);
  if (row === undefined || !has(previous, row.property)) return undefined;
  if (has(desired, row.property)) return undefined;
  if (has(desired, row.writeOnly)) return 'unknown';
  const { property, writeOnly } = row;
  const recorded = (key: string) => wasRecorded(key, previous, context);
  if (recorded(property) && recorded(writeOnly)) return 'record';
  // An unsettled mark proves that AWS accepted the write; a journaled attempt alone does not.
  const sent = (key: string) => recorded(key) || context?.unsettledProperties?.has(key) === true;
  const asked =
    context?.previousIsAttempted === undefined
      ? context?.unsettledForwardValues
      : context.unsettledRecordedValues;
  const replaying = context?.replayingState === true;
  const before = replaying
    ? context.restoredObservedProperties
    : context?.currentRecordObservedProperties;
  const wasOff = before?.[property] === row.off && before[row.id] === physicalId;
  // MFA protects sign-ins: on a deploy, someone may have turned it on since the failed update.
  const attempted =
    sent(property) &&
    asked?.[property] !== row.off &&
    (resourceType === COGNITO ? replaying : sent(writeOnly));
  return wasOff && attempted ? 'attempt' : 'unknown';
}

export function withNatGatewayRulesRemoved(
  resourceType: string,
  physicalId: string,
  patch: JsonPatchOp[],
  previous: Bag,
  desired: Bag,
  context?: UpdateContext
): JsonPatchOp[] {
  if (CC_SWITCHES.get(resourceType) !== NAT) return patch;
  const owner = switchOwner(resourceType, physicalId, previous, desired, context);
  if (owner !== 'record' && owner !== 'attempt') return patch;
  return [...patch, { op: 'add', path: '/NatGatewayRules', value: [] }];
}

/** `read` runs only when cdkd left something as it is. */
export async function switchWarning(
  ids: {
    logicalId: string;
    resourceType: string;
    physicalId: string;
    previous?: Bag | undefined;
    desired: Bag;
    context: UpdateContext | undefined;
  },
  result: ResourceUpdateResult,
  read: () => Promise<Bag | undefined>
): Promise<string | undefined> {
  const { previous = {}, context } = ids;
  const owner = switchOwner(ids.resourceType, ids.physicalId, previous, ids.desired, context);
  const row = CC_SWITCHES.get(ids.resourceType);
  if (row === undefined || owner === 'record') return undefined;
  const recorded = (key: string) => wasRecorded(key, previous, context);
  const { property, writeOnly } = row;
  const unread =
    context?.unsettledProperties?.has(writeOnly) === true &&
    !recorded(writeOnly) &&
    !has(ids.desired, writeOnly) &&
    // The rollback executor names it itself.
    context.replayingState !== true;
  if (owner === undefined && !unread) return undefined;
  const where = safeMsg`${displaySafe(ids.logicalId)} (${displaySafe(ids.physicalId)})`;
  if (owner === 'attempt') {
    const value = previous[property];
    if (value === row.off || recorded(property) || result.leftUnsettled?.includes(property)) {
      return undefined;
    }
    return safeMsg`${where}: cdkd turned ${property} off (it was ${displaySafe(value)}): a failed update of this stack had set it, and AWS showed it off before that update.`;
  }
  const model = await read().catch(() => undefined);
  const held = model === undefined ? 'a value cdkd could not read' : (model[property] ?? 'unset');
  if (owner === undefined) {
    return safeMsg`${where}: a failed update of this stack asked for ${writeOnly}, which the template does not declare and AWS never returns. cdkd left it as it is, so AWS may still hold it (${property} is ${displaySafe(held)}). To change it, declare the ${writeOnly} you want.`;
  }
  if (model !== undefined && (!has(model, property) || held === row.off)) return undefined;
  const missing = [property, writeOnly].filter((key) => !recorded(key)).join(' or ');
  const why = has(ids.desired, writeOnly)
    ? `the template still declares ${writeOnly}`
    : `no successful deploy recorded ${missing}, so it may not be this stack's`;
  return safeMsg`${where}: AWS still holds ${property} ${displaySafe(held)}, which the template does not declare. cdkd left it as it is: ${why}. If it should be off, turn it off yourself.`;
}

/**
 * An unconfirmed removal of a feature this stack owns keeps both properties recorded, or the next
 * deploy could no longer tell.
 */
export function withSwitchStillRecorded(
  ids: { resourceType: string; physicalId: string; previous?: Bag | undefined; desired: Bag },
  context: UpdateContext | undefined,
  result: ResourceUpdateResult
): ResourceUpdateResult {
  const { previous = {}, desired } = ids;
  const row = CC_SWITCHES.get(ids.resourceType);
  if (row === undefined || result.leftUnsettled?.includes(row.property) !== true) return result;
  const owner = switchOwner(ids.resourceType, ids.physicalId, previous, desired, context);
  if (owner !== 'record' && owner !== 'attempt') return result;
  const recorded = { ...previous, ...context?.unsettledRecordedValues };
  return {
    ...result,
    leftUnsettled: [...new Set([...result.leftUnsettled, row.writeOnly])].sort(),
    effectiveProperties: {
      ...(result.effectiveProperties ?? desired),
      [row.property]: recorded[row.property],
      [row.writeOnly]: recorded[row.writeOnly] ?? [],
    },
  };
}
