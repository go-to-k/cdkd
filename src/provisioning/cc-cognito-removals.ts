import type { JsonPatchOp } from './json-patch-generator.js';

type Bag = Readonly<Record<string, unknown>>;
const template = 'VerificationMessageTemplate';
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

/**
 * Cognito reads each verification message back twice. Removing just one
 * spelling leaves the other in Cloud Control's request model, so the update
 * succeeds with the previous text still live (#8325). Only remove a mirror
 * of a previously declared field. An add of the entire template already
 * replaces its members, and a remove of that object covers every child.
 */
export async function withCognitoMessageRemovals(
  patch: JsonPatchOp[],
  previous: Bag,
  desired: Bag,
  read: () => Promise<Bag | undefined>
): Promise<JsonPatchOp[]> {
  const written = new Set(patch.map((op) => op.path));
  const mirrors: JsonPatchOp[] = [];
  let model: Bag | undefined;
  for (const [legacy, field] of aliases) {
    if (has(desired, legacy) || has(desired[template], field)) continue;
    const top = '/' + legacy;
    const nested = '/' + template + '/' + field;
    const dropTop = has(previous[template], field) && !written.has(top);
    const dropNested =
      has(previous, legacy) && !written.has('/' + template) && !written.has(nested);
    if (!dropTop && !dropNested) continue;
    model ??= await read();
    if (!model)
      throw new Error(
        'Could not read the Cognito verification message aliases. Check access to the user pool and retry the update.'
      );
    if (dropTop && has(model, legacy)) mirrors.push({ op: 'remove', path: top });
    if (dropNested && has(model[template], field)) mirrors.push({ op: 'remove', path: nested });
  }
  return mirrors.length ? [...patch, ...mirrors] : patch;
}
