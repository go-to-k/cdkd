/**
 * go-to-k/cdkd#8490: a Glue connection's passwords, which cdkd never reads.
 *
 * Every `GetConnection` cdkd sends passes `HidePassword: true`: without it a
 * caller with no `kms:Decrypt` on the catalog's password key is refused the
 * whole read, and one with it gets the plaintext password. With it, AWS leaves
 * out every password key of `ConnectionProperties` (measured: `PASSWORD`,
 * `KAFKA_SASL_PLAIN_PASSWORD`, `KAFKA_CLIENT_KEY_PASSWORD`), so those keys
 * are drift-unknown on both comparison sides, and a `drift --revert` sends the
 * template's value back (`getDriftSendOnlyPaths`): `UpdateConnection` replaces
 * `ConnectionProperties` whole, and one without the password clears it
 * (measured on a KAFKA connection) or is refused (JDBC).
 */
import { ConnectionPropertyKey } from '@aws-sdk/client-glue';
import { asRecord } from './shared.js';
import { hasOwnKey } from '../../../utils/own-keys.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';

/**
 * The `ConnectionProperties` keys a `HidePassword` read leaves out: every
 * password key the SDK names (`PASSWORD`, `ENCRYPTED_PASSWORD`, the Kafka
 * ones and their `ENCRYPTED_` forms), so a key the SDK adds is covered.
 */
export const CONNECTION_PASSWORD_KEYS: readonly string[] = Object.values(
  ConnectionPropertyKey
).filter((key) => key.endsWith('PASSWORD'));

/** {@link CONNECTION_PASSWORD_KEYS} as drift paths. */
export const CONNECTION_PASSWORD_PATHS: readonly string[] = CONNECTION_PASSWORD_KEYS.map(
  (key) => `ConnectionInput.ConnectionProperties.${key}`
);

/**
 * Why a `drift --revert` must not send `sent` (the `ConnectionInput` built
 * from the read, with the template's passwords filled where they could be
 * sent), or `undefined` when it may: the template (`template`, the record's
 * `ConnectionInput`) declares a password key the update would go without
 * (the revert filled no template value in: one on an AWS emulator endpoint,
 * or one whose value cdkd could not send). Sent, the update would clear the
 * connection's stored password, so it is refused before any write.
 */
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
