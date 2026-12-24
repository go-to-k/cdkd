import { dispatchedIntrinsicKeyOf } from '../secret-redaction/dispatched-intrinsic.js';
import {
  holdsMaskLeaf,
  valueMentionsDynamicReference,
} from '../secret-redaction/recorded-secrecy.js';

/** Whether a template value holds an `Fn::Split`, whose result may be a piece of a secret. */
export function holdsSplit(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(holdsSplit);
  return dispatchedIntrinsicKeyOf(value) === 'Fn::Split' || Object.values(value).some(holdsSplit);
}

/**
 * Whether the text fingerprint is all that tells a recorded value from a piece of it: a comparison
 * keeps a reference whole in an `Fn::Split`, so both read as the same reference.
 */
export function recordsReferenceUnmasked(value: unknown): boolean {
  return valueMentionsDynamicReference(value) && !holdsMaskLeaf(value);
}
