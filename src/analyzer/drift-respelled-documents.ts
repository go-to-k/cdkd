import {
  respelledDocumentsEqual,
  respelledKeysOf,
} from '../provisioning/cc-read-back-respelled-strings.js';
import { defineOwnKey, hasOwnKey } from '../utils/own-keys.js';

/**
 * go-to-k/cdkd#8183: `state` with each measured respelled top-level key
 * (`CC_READ_BACK_RESPELLED_KEYS`) set to the AWS side's string where the two
 * are the same document by parsed value: an Amplify app's declared YAML
 * `CustomHeaders` against the JSON the read model returns. CloudFormation's
 * drift detection compares against the template's declared value, so a
 * respelling is not drift; an edited header still is. Both sides go through
 * the one `respelledDocumentsEqual`, so a template baseline (a record with no
 * `observedProperties`) and a read-back one compare alike. The input by
 * identity when no key applies, else a copy.
 */
export function alignRespelledDocuments(
  resourceType: string,
  state: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  let out = state;
  for (const key of respelledKeysOf(resourceType)) {
    if (!hasOwnKey(state, key) || !hasOwnKey(aws, key)) continue;
    if (state[key] === aws[key]) continue;
    if (!respelledDocumentsEqual(resourceType, key, state[key], aws[key])) continue;
    if (out === state) out = { ...state };
    defineOwnKey(out, key, aws[key]);
  }
  return out;
}
