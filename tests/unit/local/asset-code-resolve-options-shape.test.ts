import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import type {
  AssetCodeResolveOptions,
  resolveAssetCodeDirectory,
} from '../../../src/local/lambda-resolver.js';

/** This type assertion fails only under `vp run typecheck:test`, not `vp run test`. */
type OneBagParameter =
  Parameters<typeof resolveAssetCodeDirectory> extends [AssetCodeResolveOptions] ? true : never;
const ARITY_IS_ONE_BAG: OneBagParameter = true;

const RESOLVER = 'src/local/lambda-resolver/asset-code.ts';
const read = (p: string) =>
  readFileSync(join(import.meta.dirname, '..', '..', '..', p), 'utf-8');

describe('resolveAssetCodeDirectory declaration shape', () => {
  it('takes exactly one parameter, the options bag', () => {
    expect(ARITY_IS_ONE_BAG).toBe(true);
  });

  it('declares AssetCodeResolveOptions IMMEDIATELY above it', () => {
    // The final match is needed too: the gap checks alone pass when an undocumented declaration
    // sits between the doc block and the function.
    const src = read(RESOLVER);
    const iface = src.indexOf('export interface AssetCodeResolveOptions');
    expect(iface).toBeGreaterThan(-1);
    const close = src.indexOf('\n}\n', iface);
    expect(close, 'interface close brace not found at column 0').toBeGreaterThan(iface);
    const between = src.slice(close + 3, src.indexOf('export function resolveAssetCodeDirectory'));
    expect(between.trimStart().startsWith('/**'), `unexpected code between: ${between}`).toBe(true);
    expect(between.split('*/').length - 1, 'more than one block between').toBe(1);
    expect(src).toMatch(/\*\/\s*export function resolveAssetCodeDirectory\(/);
  });
});
