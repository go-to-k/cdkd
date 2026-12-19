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

function observedSetting(
  model: Bag | undefined,
  physicalId: string,
  key: string = verification
): unknown {
  if (model && Object.hasOwn(model, 'UserPoolId') && model['UserPoolId'] !== physicalId)
    return undefined;
  return model?.[key];
}

/** A rollback restores the last observed setting even when it was kept
 * outside the template. Never send an arbitrary value from persisted state. */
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
  // Completed-op replay copies non-removable write-only EnabledMfas onto the restored
  // side too. The verification setting can still need restoring in that case.
  const factor = VERIFICATION_COMPANIONS.some(
    (key) => has(previous, key) && (!has(desired, key) || context.replayKeptProperties?.has(key))
  );
  if (!explicit && !(factor && validSetting(value))) return;
  const knownAbsent =
    restored?.['UserPoolId'] === physicalId && !Object.hasOwn(restored, verification);
  delete before[verification];
  if (!validSetting(value) && !knownAbsent) {
    warn();
    return;
  }
  // A failed attempt need not have reached AWS. Undo an explicit write
  // only if still present, and a factor-only clear only if still absent.
  const model = await read();
  if (!model) throw new Error('Could not verify the Cognito user pool before rollback.');
  if (explicit ? model[verification] !== previous[verification] : has(model, verification)) return;
  if (validSetting(value)) {
    desired[verification] = value;
  } else {
    // The captured pool had no requirement. Undo a newly added setting.
    before[verification] = previous[verification];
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
  const restoreOff =
    context?.replayingState === true &&
    observedSetting(context.restoredObservedProperties, physicalId, 'MfaConfiguration') === 'OFF';
  patch = withCognitoMfaOff(patch, previous, desired, restoreOff);
  const observed = observedSetting(context?.observedBeforeUpdate, physicalId);
  // A later deploy can introduce a factor after the template dropped the
  // setting. CloudFormation clears even a setting first observed during a
  // tag update (#8326). Protect changes made since that observation.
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

/**
 * go-to-k/cdkd#8672: `MfaConfiguration` removed together with `EnabledMfas`.
 * CloudFormation turns MFA off and clears the software-token factor. Cloud
 * Control applies `remove /MfaConfiguration` to its read model and the
 * handler leaves MFA as it was (measured: `OPTIONAL` kept, the deploy
 * reporting success), and `EnabledMfas` is write-only, so no op names it.
 * The pair is sent as `MfaConfiguration: OFF` with `EnabledMfas: []`,
 * measured (us-east-1, 2026-12-20) to leave the pool as CloudFormation does:
 * MFA `OFF`, no software-token configuration. `OFF` alone left the
 * software-token factor enabled. Only that shape: the previous side held
 * both, the desired side holds neither, and the patch removes
 * `MfaConfiguration` (the write-only guard refuses the `EnabledMfas` removal
 * otherwise, `cc-write-only-removals.ts`). Measured with `SOFTWARE_TOKEN_MFA`
 * and with `SMS_MFA` (#8681: both engines ended at `OFF`, the pool's
 * `SmsConfiguration` kept).
 *
 * go-to-k/cdkd#8681: MFA `ON` / `OPTIONAL` with no `EnabledMfas` (an SMS
 * pool's default factor) keeps the plain removal. CloudFormation keeps MFA
 * there, and so does Cloud Control's `remove` (both levels measured
 * us-east-1 2026-12-20, with `SmsConfiguration` kept or removed beside it).
 * A rollback replay (`restoreOff`) instead puts back the `OFF` observed
 * before the failed deploy, sent alone (measured the same day: MFA `OFF`,
 * `SmsConfiguration` kept).
 */
export function withCognitoMfaOff(
  patch: JsonPatchOp[],
  previous: Bag,
  desired: Bag,
  restoreOff = false
): JsonPatchOp[] {
  const removed = patch.some((op) => op.op === 'remove' && op.path === '/MfaConfiguration');
  if (!removed || has(desired, 'MfaConfiguration') || has(desired, 'EnabledMfas')) return patch;
  if (!has(previous, 'EnabledMfas')) {
    if (!restoreOff) return patch;
    return [
      ...patch.filter((op) => op.path !== '/MfaConfiguration'),
      { op: 'add', path: '/MfaConfiguration', value: 'OFF' },
    ];
  }
  return [
    ...patch.filter((op) => op.path !== '/MfaConfiguration' && op.path !== '/EnabledMfas'),
    { op: 'add', path: '/MfaConfiguration', value: 'OFF' },
    { op: 'add', path: '/EnabledMfas', value: [] },
  ];
}
