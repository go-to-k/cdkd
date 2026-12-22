import { describe, it, expect } from 'vite-plus/test';
import { escapeCell } from '../../../scripts/markdown-table.ts';

describe('escapeCell', () => {
  it.each([
    ['invoke|start-api|run-task', 'invoke\\|start-api\\|run-task'],
    ['<databaseName>|<tableName>', '<databaseName>\\|<tableName>'],
    ['a \\| b', 'a \\\\\\| b'],
    ['C:\\path', 'C:\\\\path'],
    ['a\nb', 'a b'],
    ['a\r\nb', 'a b'],
    ['a\rb', 'a b'],
    ['a\n\n\nb', 'a b'],
    ['a\nb|c', 'a b\\|c'],
  ])('escapes %j', (input, expected) => {
    expect(escapeCell(input as string)).toBe(expected as string);
  });

  it.each([
    ['  padded  '],
    ['a\tb'],
    ['a<br>b'],
    ['a ` b'],
    [''],
  ])('passes %j through unchanged', (input) => {
    expect(escapeCell(input as string)).toBe(input as string);
  });

  it('leaves an adversarial value with no live delimiter and no line ending', () => {
    const nasty = 'a|b \\| c \\\\| d\ne|f';
    const escaped = escapeCell(nasty);

    expect(escaped).not.toMatch(/[\r\n]/);
    // Match backslash pairs, not `\\\|`: `\\\\|` is an escaped backslash followed by a live
    // delimiter.
    expect(escaped.replace(/\\[\s\S]/g, '')).not.toContain('|');
    expect(nasty.replace(/\\[\s\S]/g, '')).toContain('|');

    expect(escaped.replace(/\\([\s\S])/g, '$1')).toBe(nasty.replace(/[\r\n]+/g, ' '));
  });
});
