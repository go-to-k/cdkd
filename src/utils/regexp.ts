import { displaySafe } from './display-safe.js';

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Human-render paths only: never mutate `--json` payloads. */
export function stripControlChars(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
}

/**
 * Stripping or replacing can reassemble a secret: callers must mask before and after each of
 * `stripControlChars` and this.
 */
export function stripForDisplay(value: string): string {
  return displaySafe(stripControlChars(value));
}
