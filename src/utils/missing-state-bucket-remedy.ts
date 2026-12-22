import { awsEndpointOverrideActive } from './aws-client-defaults.js';
import { cdkdRemedy, proseQuoted } from './pasteable-command.js';

/**
 * Under --aws-emulator the suggested `cdkd bootstrap` must carry that flag, or pasting it
 * bootstraps the real account.
 */
export function missingStateBucketRemedy(what: string): string {
  if (!awsEndpointOverrideActive())
    return `Run ${proseQuoted(cdkdRemedy('cdkd bootstrap'))} to create ${what}.`;
  return (
    'AWS Emulator keeps nothing across restarts, so a new or restarted emulator has no cdkd ' +
    'bootstrap yet. A cdkd deploy without --dry-run creates the state bucket on its own; or ' +
    `bootstrap the emulator now with:\n${cdkdRemedy('cdkd bootstrap')}`
  );
}
