import type { JsonPatchOp } from './json-patch-generator.js';
import type { UpdateContext } from '../types/resource.js';
import { mayBeHeld, wasRecorded } from './cc-unread-previous.js';
import { VERIFICATION_COMPANIONS } from './cc-top-level-removals-batch-8.js';

type Bag = Readonly<Record<string, unknown>>;
const template = 'VerificationMessageTemplate';
const verification = 'WebAuthnUserVerification';
const aliases = [
  ['EmailVerificationMessage', 'EmailMessage'],
  ['EmailVerificationSubject', 'EmailSubject'],
  ['SmsVerificationMessage', 'SmsMessage'],
] as const;

function has(bag: unknown, field: string): boolean {
  return (
    typeof bag === 'object' &&
    bag !== null &&
    Object.hasOwn(bag, field) &&
    (bag as Bag)[field] != null
  );
}

function validSetting(value: unknown): value is 'required' | 'preferred' {
  return value === 'required' || value === 'preferred';
}

function observedSetting(
  model: Bag | undefined,
  physicalId: string,
  key: string = verification
): unknown {
  if (model && Object.hasOwn(model, 'UserPoolId') && model['UserPoolId'] !== physicalId)
    return undefined;
  return model?.[key];
}

/** Never send an arbitrary value from persisted state. */
export async function restoreCognitoVerification(
  previous: Bag,
  desired: Record<string, unknown>,
  before: Record<string, unknown>,
  physicalId: string,
  context: UpdateContext | undefined,
  read: () => Promise<Bag | undefined>,
  warn: () => void
): Promise<void> {
  if (!context?.replayingState || has(desired, verification)) return;
  const restored = context.restoredObservedProperties;
  const value = observedSetting(restored, physicalId);
  const explicit = has(previous, verification);
  // Replay copies write-only `EnabledMfas` onto the restored side, so verification may still need
  // restoring then.
  const factor = VERIFICATION_COMPANIONS.some(
    (key) =>
      mayBeHeld(key, previous, context) &&
      (!has(desired, key) || context.replayKeptProperties?.has(key))
  );
  if (!explicit && !(factor && validSetting(value))) return;
  const knownAbsent =
    restored?.['UserPoolId'] === physicalId && !Object.hasOwn(restored, verification);
  delete before[verification];
  if (!validSetting(value) && !knownAbsent) {
    warn();
    return;
  }
  const model = await read();
  if (!model) throw new Error('Could not verify the Cognito user pool before rollback.');
  if (explicit ? model[verification] !== previous[verification] : has(model, verification)) return;
  if (validSetting(value)) {
    desired[verification] = value;
  } else {
    before[verification] = previous[verification];
  }
}

/**
 * Cognito reads each verification message back under two spellings: remove both or the old text
 * stays live. Only mirror a previously declared field.
 */
export async function withCognitoRemovals(
  patch: JsonPatchOp[],
  previous: Bag,
  desired: Bag,
  physicalId: string,
  read: () => Promise<Bag | undefined>,
  context?: UpdateContext
): Promise<JsonPatchOp[]> {
  patch = withCognitoMfaOff(patch, previous, desired, physicalId, context);
  const observed = observedSetting(context?.observedBeforeUpdate, physicalId);
  // CloudFormation clears a dropped setting even if first observed later; protect changes made
  // since that observation.
  const late =
    !context?.replayingState &&
    !context?.desiredFromAwsReadback &&
    !has(desired, verification) &&
    !has(previous, verification) &&
    validSetting(observed) &&
    VERIFICATION_COMPANIONS.some(
      (key) => has(desired, key) && !wasRecorded(key, previous, context)
    );
  const textPaths = new Set(['/' + template, ...aliases.map(([legacy]) => '/' + legacy)]);
  const needsRead =
    patch.some(
      (op) => op.op === 'remove' && (textPaths.has(op.path) || op.path === '/' + verification)
    ) ||
    aliases.some(
      ([legacy, field]) =>
        has(previous[template], field) && !has(desired[template], field) && !has(desired, legacy)
    );
  if (!needsRead && !late) return patch;
  const model = await read();
  if (!model)
    throw new Error(
      'Could not read the Cognito verification message aliases. Check access to the user pool and retry the update.'
    );
  const result = patch.filter(
    (op) =>
      op.op !== 'remove' ||
      (!textPaths.has(op.path) && op.path !== '/' + verification) ||
      has(model, op.path.slice(1))
  );
  if (late && model[verification] === observed)
    result.push({ op: 'remove', path: '/' + verification });
  const written = new Set(patch.map((op) => op.path));
  for (const [legacy, field] of aliases) {
    if (has(desired, legacy) || has(desired[template], field)) continue;
    const top = '/' + legacy;
    const nested = '/' + template + '/' + field;
    const dropTop = has(previous[template], field) && !written.has(top);
    const dropNested =
      has(previous, legacy) && !written.has('/' + template) && !written.has(nested);
    if (dropTop && has(model, legacy)) result.push({ op: 'remove', path: top });
    if (dropNested && has(model[template], field)) result.push({ op: 'remove', path: nested });
  }
  return result;
}

/**
 * Cloud Control's `remove /MfaConfiguration` leaves MFA on; if `EnabledMfas` goes too, send OFF
 * with `EnabledMfas: []` (OFF alone keeps the token factor).
 */
export function withCognitoMfaOff(
  patch: JsonPatchOp[],
  previous: Bag,
  desired: Bag,
  physicalId: string,
  context?: UpdateContext
): JsonPatchOp[] {
  const removed = patch.some((op) => op.op === 'remove' && op.path === '/MfaConfiguration');
  if (!removed || has(desired, 'MfaConfiguration') || has(desired, 'EnabledMfas')) return patch;
  if (!wasRecorded('EnabledMfas', previous, context)) {
    const replaying = context?.replayingState === true;
    const baseline = replaying
      ? context.restoredObservedProperties
      : context?.currentRecordObservedProperties;
    const wasOff = observedSetting(baseline, physicalId, 'MfaConfiguration') === 'OFF';
    const attempted = mayBeHeld('EnabledMfas', previous, context);
    // CloudFormation keeps MFA on when the template never declared a factor.
    if (!wasOff || (!replaying && !attempted)) return patch;
    return [
      ...patch.filter((op) => op.path !== '/MfaConfiguration'),
      { op: 'add', path: '/MfaConfiguration', value: 'OFF' },
      ...(attempted ? [{ op: 'add' as const, path: '/EnabledMfas', value: [] }] : []),
    ];
  }
  return [
    ...patch.filter((op) => op.path !== '/MfaConfiguration' && op.path !== '/EnabledMfas'),
    { op: 'add', path: '/MfaConfiguration', value: 'OFF' },
    { op: 'add', path: '/EnabledMfas', value: [] },
  ];
}
