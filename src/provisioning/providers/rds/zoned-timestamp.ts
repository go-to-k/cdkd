/**
 * Mirrors java.time.ZonedDateTime.parse as CloudFormation applies it to RestoreToTime: hours-only
 * offsets pass; no space separator or +hhmm.
 */
const ZONED_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])(\d{2})(?::(\d{2})(?::(\d{2}))?)?)(?:\[[^\]]+\])?$/;

export function parseZonedTimestamp(text: string): Date | undefined {
  const match = ZONED_DATE_TIME.exec(text);
  if (match === null) return undefined;
  const n = (i: number): number => (match[i] === undefined ? 0 : Number(match[i]));
  const [year, month, day, hour, minute, second] = [n(1), n(2), n(3), n(4), n(5), n(6)];
  const [offsetHours, offsetMinutes, offsetSeconds] = [n(9), n(10), n(11)];
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return undefined;
  // Java's ZoneOffset spans -18:00 to +18:00.
  if (offsetMinutes > 59 || offsetSeconds > 59) return undefined;
  if (offsetHours * 3600 + offsetMinutes * 60 + offsetSeconds > 18 * 3600) return undefined;
  if (day < 1 || new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) return undefined;
  const millis = Number((match[7] ?? '').padEnd(3, '0').slice(0, 3));
  const offsetMs =
    (match[8] === '-' ? -1 : 1) * (offsetHours * 3600 + offsetMinutes * 60 + offsetSeconds) * 1000;
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millis) - offsetMs);
  return Number.isNaN(date.getTime()) ? undefined : date;
}
