/**
 * A property bag holding `list` at a snapshot unordered path, in the shape AWS
 * reads it back (go-to-k/cdkd#7271, #7274, #7279): an intermediate segment the
 * snapshot also names is a one-element list, `<key>` is a real map key (one
 * holding a `.`, as a Cognito role-mapping key does), and `<item>` makes the
 * list one element of an array of arrays.
 */
export const SAMPLE_MAP_KEY = 'idp.example.com:client';

export function bagAt(
  segments: readonly string[],
  list: unknown[],
  arrays: ReadonlySet<string>
): Record<string, unknown> {
  let value: unknown = list;
  for (let i = segments.length - 1; i >= 0; i--) {
    const segment = segments[i]!;
    if (segment === '<item>') {
      value = [value];
      continue;
    }
    const node: Record<string, unknown> = { [segment === '<key>' ? SAMPLE_MAP_KEY : segment]: value };
    if (i === 0) return node;
    const parent = segments.slice(0, i).join('.');
    value = arrays.has(parent) || segments[i - 1] === '<item>' ? [node] : node;
  }
  return value as Record<string, unknown>;
}
