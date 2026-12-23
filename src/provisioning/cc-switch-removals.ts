import { displaySafe, safeMsg } from '../utils/display-safe.js';
import { has, mayBeHeld, wasRecorded } from './cc-unread-previous.js';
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
  if (has(desired, row.property) || has(desired, row.writeOnly)) return undefined;
  if (wasRecorded(row.writeOnly, previous, context)) return 'record';
  const replaying = context?.replayingState === true;
  const before = replaying
    ? context.restoredObservedProperties
    : context?.currentRecordObservedProperties;
  const wasOff =
    before?.[row.property] === row.off && (before[row.id] ?? physicalId) === physicalId;
  // MFA protects sign-ins: on a deploy, someone may have turned it on since the failed update.
  const sent = resourceType === COGNITO ? replaying : mayBeHeld(row.writeOnly, previous, context);
  return wasOff && sent ? 'attempt' : 'unknown';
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

/** `read` runs only for a feature of unknown owner. */
export async function switchWarning(
  ids: {
    logicalId: string;
    resourceType: string;
    physicalId: string;
    previous?: Bag | undefined;
    desired: Bag;
    context: UpdateContext | undefined;
  },
  read: () => Promise<Bag | undefined>
): Promise<string | undefined> {
  const { previous = {}, context } = ids;
  const owner = switchOwner(ids.resourceType, ids.physicalId, previous, ids.desired, context);
  const row = CC_SWITCHES.get(ids.resourceType);
  if (row === undefined || owner === undefined || owner === 'record') return undefined;
  const where = safeMsg`${displaySafe(ids.logicalId)} (${displaySafe(ids.physicalId)})`;
  if (owner === 'attempt') {
    const value = previous[row.property];
    if (value === row.off || wasRecorded(row.property, previous, context)) return undefined;
    return safeMsg`${where}: cdkd turned ${row.property} off (it was ${displaySafe(value)}): a failed update of this stack had set it, and AWS showed it off before that update.`;
  }
  const model = await read().catch(() => undefined);
  if (model !== undefined && (!has(model, row.property) || model[row.property] === row.off)) {
    return undefined;
  }
  const held = model === undefined ? 'a value cdkd could not read' : model[row.property];
  return safeMsg`${where}: AWS still holds ${row.property} ${displaySafe(held)}, which the template does not declare. cdkd left it as it is: no successful deploy recorded ${row.writeOnly}, so it may not be this stack's. If it should be off, turn it off yourself.`;
}

/**
 * An unconfirmed removal of a recorded feature keeps both properties recorded, or the next deploy
 * could no longer tell that this stack owns it.
 */
export function withSwitchStillRecorded(
  ids: { resourceType: string; physicalId: string; previous?: Bag | undefined; desired: Bag },
  context: UpdateContext | undefined,
  result: ResourceUpdateResult
): ResourceUpdateResult {
  const { previous = {}, desired } = ids;
  const row = CC_SWITCHES.get(ids.resourceType);
  if (row === undefined || result.leftUnsettled?.includes(row.property) !== true) return result;
  if (switchOwner(ids.resourceType, ids.physicalId, previous, desired, context) !== 'record') {
    return result;
  }
  const recorded = { ...previous, ...context?.unsettledRecordedValues };
  return {
    ...result,
    leftUnsettled: [...new Set([...result.leftUnsettled, row.writeOnly])].sort(),
    effectiveProperties: {
      ...(result.effectiveProperties ?? desired),
      [row.property]: recorded[row.property],
      [row.writeOnly]: recorded[row.writeOnly],
    },
  };
}
