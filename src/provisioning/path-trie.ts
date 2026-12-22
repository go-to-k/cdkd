/** Keep import-free: generators load this under Node's type stripping. */

/** No schema property is named `$`. */
export const VALUE_KEY = '$';

type TrieNode = { [segment: string]: TrieNode | unknown };

const segmentsOf = (path: string): string[] => path.replace(/\[\]/g, '.[]').split('.');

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
