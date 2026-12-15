import type { JsonPatchOp } from './json-patch-generator.js';
import type { UpdateContext } from '../types/resource.js';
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

function observedSetting(model: Bag | undefined, physicalId: string): unknown {
  if (model && Object.hasOwn(model, 'UserPoolId') && model['UserPoolId'] !== physicalId)
    return undefined;
  return model?.[verification];
}

/** A rollback restores the last observed setting even when it was kept
 * outside the template. Never send an arbitrary value from persisted state. */
export function restoreCognitoVerification(
  previous: Bag,
  desired: Record<string, unknown>,
  before: Record<string, unknown>,
  physicalId: string,
  context: UpdateContext | undefined,
  warn: () => void
): void {
  if (!context?.replayingState || has(desired, verification)) return;
  const changedFactor = VERIFICATION_COMPANIONS.some(
    (key) => has(previous, key) && !has(desired, key)
  );
  if (!has(previous, verification) && !changedFactor) return;
  const restored = context.restoredObservedProperties;
  const value = observedSetting(restored, physicalId);
  if (validSetting(value)) {
    desired[verification] = value;
  } else if (
    restored &&
    restored['UserPoolId'] === physicalId &&
    !Object.hasOwn(restored, verification)
  ) {
    // The captured pool had no requirement. Undo a newly added setting.
    if (has(previous, verification)) before[verification] = previous[verification];
  } else {
    delete before[verification];
    warn();
  }
}

/**
 * Cognito reads each verification message back twice. Removing just one
 * spelling leaves the other in Cloud Control's request model, so the update
 * succeeds with the previous text still live (#8325). Only remove a mirror
 * of a previously declared field. An add of the entire template already
 * replaces its members, and a remove of that object covers every child.
 */
export async function withCognitoRemovals(
  patch: JsonPatchOp[],
  previous: Bag,
  desired: Bag,
  physicalId: string,
  read: () => Promise<Bag | undefined>,
  context?: UpdateContext
): Promise<JsonPatchOp[]> {
  const observed = observedSetting(context?.observedBeforeUpdate, physicalId);
  // A later deploy can introduce a factor after the template dropped the
  // setting. CloudFormation then clears it (#8326). Require both the recorded
  // observation and its live match, never an unrelated out-of-band change.
  const late =
    !context?.replayingState &&
    !context?.desiredFromAwsReadback &&
    !has(desired, verification) &&
    !has(previous, verification) &&
    validSetting(observed) &&
    VERIFICATION_COMPANIONS.some((key) => has(desired, key) && !has(previous, key));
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
