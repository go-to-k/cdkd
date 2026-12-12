/**
 * The path-trie spelling of the registry-wide measured pre-flight tables
 * (`src/provisioning/path-trie.ts`, go-to-k/cdkd#8099).
 */
import { describe, it, expect } from 'vite-plus/test';
import { decodePathTrie, encodePathTrie } from '../../../src/provisioning/path-trie.js';

describe('encodePathTrie / decodePathTrie', () => {
  it('round-trips nested paths, array-element markers, a node holding both a value and children, and odd names', () => {
    const rows: Array<[string, unknown]> = [
      ['A', ['x']],
      ['A.B', ['y', 'z']],
      ['A.B.C', []],
      ['Tags', 'array'],
      ['Tags[]', 'object'],
      ['Rules[][].Name', 'object'],
      ['__proto__.constructor', ['p']],
    ];
    const json = encodePathTrie(rows);
    const back = decodePathTrie(json);
    expect(new Map(back)).toEqual(new Map(rows));
    expect(back).toHaveLength(rows.length);
    // Each segment once: `A` is not repeated for `A.B` / `A.B.C`.
    expect(json.match(/"A"/g)).toHaveLength(1);
    expect(Object.getPrototypeOf({})).not.toHaveProperty('constructor', ['p']);
  });

  it('encodes nothing as an empty object', () => {
    expect(encodePathTrie([])).toBe('{}');
    expect(decodePathTrie('{}')).toEqual([]);
  });
});
