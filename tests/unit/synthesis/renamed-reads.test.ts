import { describe, expect, it } from 'vite-plus/test';
import { restoreNamesIn } from '../../../src/synthesis/renamed-reads.js';

describe('restoring the names of parameters', () => {
  const aliases = [
    { name: 'PCdkd1111', ref: 'P' },
    { name: 'PCdkd2222', ref: 'P' },
  ];

  it.each([
    ['two aliases of one parameter', { XPCdkd1111: { NoEcho: true }, XPCdkd2222: {} }],
    ['an alias before the name', { XPCdkd1111: 1, XP: 2 }],
    ['an alias after the name', { XP: 2, XPCdkd2222: 1 }],
  ])('refuses keys that become one: %s', (_name, node) => {
    expect(() => restoreNamesIn({ a: node }, aliases, 'Parameters')).toThrow(/two keys under "?Parameters\.a"? that both stand for "?XP/);
  });

  it('puts back keys that stay apart', () => {
    expect(restoreNamesIn({ APCdkd1111: 'PCdkd2222', B: 1 }, aliases, 'x')).toEqual({ AP: 'P', B: 1 });
  });
});
