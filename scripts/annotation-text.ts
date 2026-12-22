/**
 * Actions runs any output line starting `::` as a command, so echoed untrusted text must never be
 * able to introduce a line break.
 */

export const LINE_BREAKING_CHARS = /[\r\n\u2028\u2029\u0085\v\f]/g;

export function foldAnnotationText(text: string): string {
  return text.replace(LINE_BREAKING_CHARS, ' ');
}

/**
 * Do not fold then collapse spaces: that also re-indents code quoted inside a
 * whitespace-preserving fence.
 */
export function foldAnnotationRuns(text: string): string {
  return text.replace(new RegExp(`(?:${LINE_BREAKING_CHARS.source})+`, 'g'), ' ');
}
