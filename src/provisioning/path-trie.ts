/**
 * A compact JSON spelling of a `path -> value` table whose dotted paths share
 * long prefixes (go-to-k/cdkd#8099): each path segment is written once, as a
 * nested object key, and a path's value sits under {@link VALUE_KEY} at its
 * node. An array-element marker (`Tags[]`) is its own `[]` segment.
 *
 * The registry-wide measured pre-flight tables (closed objects, property
 * shapes, nested `required` lists) are generated in this spelling: QuickSight's
 * three Definition trees alone repeated multi-kilobyte prefixes thousands of
 * times. Import-free, so generators load it under Node's type stripping.
 */

/** The key a node's own value sits under; no schema property is named `$`. */
export const VALUE_KEY = '$';

type TrieNode = { [segment: string]: TrieNode | unknown };

const segmentsOf = (path: string): string[] => path.replace(/\[\]/g, '.[]').split('.');

/** Encode `[path, value]` rows as a trie JSON string; rows keep their order. */
export function encodePathTrie(rows: ReadonlyArray<readonly [string, unknown]>): string {
  const root: TrieNode = Object.create(null) as TrieNode;
  for (const [path, value] of rows) {
    let node = root;
    for (const segment of segmentsOf(path)) {
      if (!Object.hasOwn(node, segment)) node[segment] = Object.create(null) as TrieNode;
      node = node[segment] as TrieNode;
    }
    node[VALUE_KEY] = value;
  }
  return JSON.stringify(root);
}

/** Decode {@link encodePathTrie}'s string back into `[path, value]` rows. */
export function decodePathTrie<T>(json: string): Array<[string, T]> {
  const rows: Array<[string, T]> = [];
  const walk = (node: TrieNode, path: string): void => {
    for (const [segment, child] of Object.entries(node)) {
      if (segment === VALUE_KEY) {
        rows.push([path, child as T]);
        continue;
      }
      const next = segment === '[]' ? `${path}[]` : path === '' ? segment : `${path}.${segment}`;
      walk(child as TrieNode, next);
    }
  };
  walk(JSON.parse(json) as TrieNode, '');
  return rows;
}
