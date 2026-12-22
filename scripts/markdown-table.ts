/**
 * Apply to all author-written or AWS-sourced table cells (`|` splits even inside backticks); keep
 * this the only escape.
 */
export const escapeCell = (value: string): string =>
  value.replace(/[\r\n]+/g, ' ').replace(/([\\|])/g, '\\$1');
