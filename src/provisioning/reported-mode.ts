/**
 * AWS can omit the mode (DynamoDB does for a table created PROVISIONED), so absence must not count
 * as the excluding mode.
 */
export function readUnlessReported(reported: string | undefined, excluding: string): boolean {
  return reported !== excluding;
}
