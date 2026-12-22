const OFFSETLESS_DATE_TIME = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

/** CloudFormation reads an offset-less date-time as UTC; `new Date()` reads it as host-local time. */
export function parseCfnTimestamp(value: string): Date {
  return new Date(OFFSETLESS_DATE_TIME.test(value) ? `${value}Z` : value);
}
