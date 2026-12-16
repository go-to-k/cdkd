/**
 * go-to-k/cdkd#8430: one scalar spelled in two JSON types.
 *
 * A template carries a value in the type its CloudFormation schema gives it
 * (an ELBv2 listener's OIDC `SessionTimeout` is a string, `"604800"`), while
 * the service's API holds one typed value and reads it back in its own type
 * (`604800`). The two are the same value: AWS stores one thing for both
 * spellings. So the drift comparison, a list's sort key and a provider's
 * declared-member projection all treat a string and a number or boolean whose
 * text is identical as one value, through this one predicate.
 *
 * Only an IDENTICAL text: `"07"` and `7`, `"7.0"` and `7`, or `"True"` and
 * `true` stay different, since nothing proves AWS stores them alike. Two
 * values of one type are never folded here. A LEAF: no imports.
 */
export function sameScalarText(a: unknown, b: unknown): boolean {
  return isScalar(a) && isScalar(b) && typeof a !== typeof b && scalarText(a) === scalarText(b);
}

/** The text a scalar is compared by: a string as it is, a number or boolean as `String()`. */
export function scalarText(value: string | number | boolean): string {
  return typeof value === 'string' ? value : String(value);
}

/** A JSON scalar other than `null`. */
export function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}
