/**
 * The note built here joins messages that matchers read: no "not found" / "does not exist" / "no
 * such" or retryable-pattern text.
 */

// Keep in sync with the formats in `src/cli/options.ts`.
const TYPE_FORMAT = /^[A-Z][A-Za-z0-9]+(::[A-Z][A-Za-z0-9]+)+$/;
const PROPERTY_FORMAT = /^[A-Z][A-Za-z0-9]*$/;
const LOGICAL_ID_FORMAT = /^[A-Za-z][A-Za-z0-9]{0,254}$/;

/**
 * `--recreate-via-cc-api` cannot address nested-stack resources. Never print an unparseable
 * template string verbatim.
 */
export function ccAutoRouteUpdateFailureRemedy(
  logicalId: string,
  resourceType: string,
  autoRoutedProperties: readonly string[],
  nestedChild = false,
  idTranslated = false
): string {
  const id = LOGICAL_ID_FORMAT.test(logicalId) ? logicalId : '<logicalId>';
  const type = TYPE_FORMAT.test(resourceType) ? resourceType : '<Type>';
  const props = autoRoutedProperties.map((p) => (PROPERTY_FORMAT.test(p) ? p : '<Property>'));
  const shown = props.length > 0 ? props.join(', ') : 'a property';
  const override =
    props.length > 0 ? props.map((p) => `${type}:${p}`).join(',') : `${type}:<Property>`;
  const them = props.length === 1 ? 'that property' : 'those properties';
  const preferSdk = `keep it on the SDK provider without sending ${them} with --prefer-sdk-route ${override}`;
  return (
    `\nThis update moved the resource from its SDK provider to Cloud Control API, ` +
    `because the SDK provider does not handle ${shown}. ` +
    (idTranslated
      ? `cdkd addressed it by the Cloud Control identifier it built from the record. `
      : `Cloud Control addresses it by the physical id the SDK provider recorded, and for ` +
        `some types that is not an identifier Cloud Control accepts. `) +
    (nestedChild
      ? `It is in a nested stack, which --recreate-via-cc-api cannot address: ` +
        `${preferSdk}, or remove ${them} from the template.`
      : `Two ways through: re-create the resource on Cloud Control with ` +
        `--recreate-via-cc-api ${id} (destroys and re-creates it), or ${preferSdk}.`)
  );
}
