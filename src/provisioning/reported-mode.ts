/**
 * go-to-k/cdkd#7462: a readback member gated on a mode AWS REPORTS (a
 * DynamoDB table's `BillingModeSummary.BillingMode`, a Kinesis stream's
 * `StreamModeDetails.StreamMode`) is skipped only when AWS reports the mode
 * that excludes it. AWS omits such a field in some cases (DynamoDB reports no
 * `BillingModeSummary` for a table created PROVISIONED), and a gate written as
 * "read only under the including mode" then read the absence as "not that
 * mode": the member was never read, the drift baseline never held it, and
 * `cdkd drift` reported no drift for a change it never compared (the class of
 * go-to-k/cdkd#6696). An absent or unrecognised value reads the member.
 *
 * @param reported the mode AWS reported, `undefined` when it reported none
 * @param excluding the mode under which the member does not exist
 */
export function readUnlessReported(reported: string | undefined, excluding: string): boolean {
  return reported !== excluding;
}
