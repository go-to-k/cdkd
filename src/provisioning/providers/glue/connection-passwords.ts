/**
 * GetConnection must pass HidePassword: true; UpdateConnection sent without the password clears it
 * or is refused.
 */
import { ConnectionPropertyKey } from '@aws-sdk/client-glue';
import { asRecord } from './shared.js';
import { hasOwnKey } from '../../../utils/own-keys.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';

export const CONNECTION_PASSWORD_KEYS: readonly string[] = Object.values(
  ConnectionPropertyKey
).filter((key) => key.endsWith('PASSWORD'));

export const CONNECTION_PASSWORD_PATHS: readonly string[] = CONNECTION_PASSWORD_KEYS.map(
  (key) => `ConnectionInput.ConnectionProperties.${key}`
);

export function connectionPasswordRevertRefusal(
  sent: unknown,
  template: unknown
): string | undefined {
  const declared = asRecord(asRecord(template)?.['ConnectionProperties']);
  if (declared === undefined) return undefined;
  const sentProperties = asRecord(asRecord(sent)?.['ConnectionProperties']) ?? {};
  const missing = CONNECTION_PASSWORD_KEYS.filter(
    (key) =>
      hasOwnKey(declared, key) && declared[key] !== undefined && !hasOwnKey(sentProperties, key)
  );
  if (missing.length === 0) return undefined;
  return (
    `the template declares ${missing.join(', ')} in ConnectionProperties, which cdkd never ` +
    `reads back, and this revert did not fill in the template's value; an update without it ` +
    `would clear the stored password. Apply the template with ` +
    proseQuoted(cdkdRemedy('cdkd deploy'))
  );
}
