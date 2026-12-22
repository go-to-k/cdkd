import { awsEndpointOverrideUrl, getAssumedRoleCredentials } from './aws-client-defaults.js';
import { displaySafe } from './display-safe.js';
import { commandHole, isInertUnquoted, SHELL_ACTIVE, shellQuote } from './pasteable-command.js';

let explicitProfile: string | undefined;
let emulatorCaBundle: string | undefined;

export function setPasteableAwsCaBundle(path: string | undefined): void {
  emulatorCaBundle = path;
}

/** Pass only the run's explicit `--profile`; `undefined` clears it. */
export function setPasteableAwsProfile(profile: string | undefined): void {
  explicitProfile = profile;
}

/**
 * Unsafe profiles and assumed roles become a hole, never omitted or altered: quoting alone fails
 * inside pasted prose or backticks.
 */
export function pasteableAwsProfileFlag(): string {
  // Must come first: under `--aws-emulator` the pasting shell still holds real credentials.
  const emulator = awsEndpointOverrideUrl();
  if (emulator !== undefined) {
    const endpoint = `--endpoint-url ${isInertUnquoted(emulator) ? emulator : commandHole('endpoint-url')}`;
    const ca = emulatorCaBundle;
    if (ca === undefined) return endpoint;
    // cdkd-profile-display: a local file path the operator's own run wrote.
    return `${endpoint} --ca-bundle ${isInertUnquoted(ca) ? ca : commandHole('ca-bundle')}`;
  }
  // Must precede the no-profile arm: a bare command after a role run would use the ambient
  // identity.
  if (getAssumedRoleCredentials() !== undefined) {
    // cdkd-profile-display: a literal hole; the profile's value is not printed.
    return `--profile ${commandHole('role-profile')}`;
  }
  const profile = explicitProfile;
  if (profile === undefined || profile === '') return '';
  const safe = displaySafe(profile);
  if (safe !== profile || profile.startsWith('-') || SHELL_ACTIVE.test(profile)) {
    // cdkd-profile-display: a literal hole; the profile's value is not printed.
    return `--profile ${commandHole('profile')}`;
  }
  // cdkd-profile-display: gated above rather than by `isPasteableIdent`, which
  // would refuse a legitimate non-ASCII profile name (go-to-k/cdkd#3377).
  // Printed only when `displaySafe` leaves it byte-identical, it does not start
  // with `-` (an option), and it holds no whitespace or shell-active character,
  // so it is inert whether or not the surrounding paste keeps the quotes.
  return `--profile ${shellQuote(profile)}`;
}

/** Pass only cdkd-authored literal text, never a value from state or a template. */
export function withPasteableAwsProfile(literal: string): string {
  const flag = pasteableAwsProfileFlag();
  if (flag === '') return literal;
  return literal.replace(/(^|[\s;&|(])aws (?=[a-z]|$)/g, (_m, pre: string) => `${pre}aws ${flag} `);
}
