import {
  respelledDocumentsEqual,
  respelledKeysOf,
} from '../provisioning/cc-read-back-respelled-strings.js';
import { defineOwnKey, hasOwnKey } from '../utils/own-keys.js';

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
