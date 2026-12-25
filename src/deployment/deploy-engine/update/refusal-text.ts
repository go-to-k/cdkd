import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import { recordedProtectionNote } from '../../../provisioning/recorded-protection.js';
import { safeMsg } from '../../../utils/display-safe.js';

/**
 * The text of the issue #2790 refusal. Exported for its unit test.
 *
 * It states only what holds in every case it fires on: the record holds the
 * key, the SDK provider never writes it, and this deploy routes the resource
 * through Cloud Control. It does NOT claim this deploy's flags omit the key,
 * since a sibling drop the flags do not cover routes the resource just the
 * same.
 *
 * `routeDriving` is every key that sends the resource to Cloud Control on this
 * deploy. Keeping the resource on its SDK provider needs ALL of them, and the
 * unwritten ones, allow-listed, since the route is per resource, so the
 * keep-dropping remedy names the union. `nested` drops `--recreate-via-cc-api`,
 * which cannot address a resource inside a nested stack's child.
 * `protectionEvidence` is `recordedProtectionEvidence`'s answer for the record.
 *
 * `nowWritten` is the subset of `unwritten` this type's SDK provider has
 * started writing since the record was made (issue #5572). No flag can keep
 * such a key dropped, so when it is non-empty the message says the provider
 * now writes it, names the route only when something still drives it to
 * Cloud Control, and offers removing the key from the template as the
 * keep-as-is remedy, beside `--prefer-sdk-route` for the remaining drops.
 *
 * @internal
 */
export function unwrittenCreateOnlyRefusal(input: {
  logicalId: string;
  resourceType: string;
  unwritten: readonly string[];
  routeDriving: readonly string[];
  nested: boolean;
  protectionEvidence?: string | undefined;
  nowWritten?: readonly string[] | undefined;
  evidence?: readonly string[] | undefined;
}): string {
  const { logicalId, resourceType, unwritten, routeDriving, nested, protectionEvidence } = input;
  const nowWritten = (input.nowWritten ?? []).filter((property) => unwritten.includes(property));
  if (nowWritten.length > 0) {
    return nowWrittenCreateOnlyRefusal({ ...input, nowWritten });
  }
  const one = unwritten.length === 1;
  const list = unwritten.join(', ');
  const keep = [...new Set([...unwritten, ...routeDriving])]
    .sort((a, b) => a.localeCompare(b))
    .map((property) => `${resourceType}:${property}`)
    .join(',');
  const replaceFlags = unwrittenReplaceFlags(logicalId, nested);
  const routed = [...routeDriving].sort((a, b) => a.localeCompare(b)).join(', ');
  return (
    safeMsg`${logicalId} (${resourceType}): ${list} ${one ? 'is' : 'are'} create-only, and the ` +
    `state record holds ${one ? 'it' : 'them'} although this type's SDK provider never ` +
    `writes ${one ? 'it' : 'them'}, so AWS does not. This deploy routes the resource through ` +
    safeMsg`Cloud Control (--prefer-sdk-route does not cover ${routed}), and applying a create-only ` +
    `property means replacing the resource, which cdkd does not do on its own. This ` +
    safeMsg`resource was not changed. To replace it and apply ${list}, re-run with ${replaceFlags}; a ` +
    `stateful resource also needs --force-stateful-recreation.` +
    (protectionEvidence !== undefined
      ? safeMsg` ${recordedProtectionNote(protectionEvidence, nested ? '--replace' : `--recreate-via-cc-api ${logicalId} or --replace`)}`
      : '') +
    safeMsg` To keep dropping ${one ? 'it' : 'them'}, re-run with --prefer-sdk-route ${keep}.`
  );
}

function unwrittenReplaceFlags(logicalId: string, nested: boolean): string {
  return nested
    ? '--replace (which creates the new resource before deleting the old one, so a ' +
        'resource holding a unique value other than its name, such as a CIDR block, collides)'
    : `--recreate-via-cc-api ${logicalId}, which deletes the old resource first ` +
        '(--replace also works, but creates the new one first, so a resource holding a ' +
        'unique value other than its name, such as a CIDR block, collides)';
}

function nowWrittenCreateOnlyRefusal(input: {
  logicalId: string;
  resourceType: string;
  unwritten: readonly string[];
  routeDriving: readonly string[];
  nested: boolean;
  protectionEvidence?: string | undefined;
  nowWritten: readonly string[];
  evidence?: readonly string[] | undefined;
}): string {
  const { logicalId, resourceType, unwritten, routeDriving, nested, protectionEvidence } = input;
  const nowWritten = input.nowWritten;
  const one = unwritten.length === 1;
  const list = unwritten.join(', ');
  const written = nowWritten.join(', ');
  const writtenOne = nowWritten.length === 1;
  const stillDropped = unwritten.filter((property) => !nowWritten.includes(property));
  const keep = [...new Set([...stillDropped, ...routeDriving])]
    .filter((property) => !nowWritten.includes(property))
    .sort((a, b) => a.localeCompare(b))
    .map((property) => `${resourceType}:${property}`)
    .join(',');
  const routed = [...routeDriving].sort((a, b) => a.localeCompare(b)).join(', ');
  const replaceFlags = unwrittenReplaceFlags(logicalId, nested);
  return (
    safeMsg`${logicalId} (${resourceType}): ${list} ${one ? 'is' : 'are'} create-only, and the ` +
    `state record holds ${one ? 'it' : 'them'} although the SDK provider that built the ` +
    `resource did not write ${one ? 'it' : 'them'} (an earlier deploy accepted dropping ` +
    `${one ? 'it' : 'them'} with --prefer-sdk-route), so AWS does not. ` +
    safeMsg`This cdkd version's SDK provider writes ${written}, so no flag keeps ` +
    `${writtenOne ? 'it' : 'them'} dropped any more` +
    (routed.length > 0
      ? safeMsg`, and this deploy routes the resource through Cloud Control (--prefer-sdk-route does not cover ${routed})`
      : '') +
    `; applying a create-only property means replacing the resource, which cdkd does not ` +
    `do on its own. This ` +
    safeMsg`resource was not changed. To replace it and apply ${list}, re-run with ${replaceFlags}; a ` +
    `stateful resource also needs --force-stateful-recreation.` +
    (protectionEvidence !== undefined
      ? safeMsg` ${recordedProtectionNote(protectionEvidence, nested ? '--replace' : `--recreate-via-cc-api ${logicalId} or --replace`)}`
      : '') +
    safeMsg` To keep the resource as it is, remove ${written} from the template` +
    (keep.length > 0 ? safeMsg` and re-run with --prefer-sdk-route ${keep}.` : '.') +
    // `cdkd import` drops ALL of a record's evidence: offer it only when every evidence name is
    // one the provider now writes.
    (nested ||
    stillDropped.length > 0 ||
    (input.evidence ?? []).some((property) => !nowWritten.includes(property))
      ? ''
      : safeMsg` If AWS already holds ${written} (cdkd drift compares it), re-record the ` +
        safeMsg`resource instead: ${cdkdRemedy('cdkd import')} with --resource '${logicalId}=PHYSICAL_ID' (its physical ` +
        `id, quoted) and --force writes a record without this evidence and changes nothing in AWS.`)
  );
}

/** For a key whose record holds only the mask of a parameter that is `NoEcho` no more. */
export const staleKeyWarning = (logicalId: string, key: string, createOnly: boolean): string =>
  createOnly
    ? safeMsg`${logicalId}.${key} is recorded masked and reads a parameter whose NoEcho was removed, also outside the value it fed, so cdkd cannot prove the key unchanged and treats it as unchanged: a change to that parameter is not applied there. To apply one, deploy with --recreate-via-cc-api ${logicalId} or --recreate-via-sdk-provider ${logicalId}.`
    : safeMsg`${logicalId}.${key} is recorded masked and reads a parameter whose NoEcho was removed, also outside the value it fed, so cdkd cannot prove the key unchanged from its record: the readback decides this key.`;

/** For a create-only key kept because AWS does not show whether it holds the value. */
export const unconfirmedParameterWarning = (
  logicalId: string,
  key: string,
  why: string,
  staleOnly: boolean
): string =>
  staleOnly
    ? safeMsg`${logicalId}.${key} is a create-only property whose recorded value is only the NoEcho mask, and cdkd cannot confirm AWS holds its current value (${why}). It is not replaced, so a change to that value is not applied: to apply one, deploy with --recreate-via-cc-api ${logicalId} or --recreate-via-sdk-provider ${logicalId}.`
    : safeMsg`${logicalId}.${key} is a create-only property fed by a NoEcho parameter, and cdkd cannot confirm AWS holds its current value (${why}). It is not replaced, so a change to that value is not applied: to apply one, deploy with --recreate-via-cc-api ${logicalId} or --recreate-via-sdk-provider ${logicalId}.`;
