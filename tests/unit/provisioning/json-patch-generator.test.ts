import { describe, it, expect } from 'vite-plus/test';
import { JsonPatchGenerator } from '../../../src/provisioning/json-patch-generator.js';

describe('JsonPatchGenerator.generatePatch', () => {
  it('emits a remove op for a removed property named after an Object.prototype member', () => {
    const gen = new JsonPatchGenerator();
    const patches = gen.generatePatch({ Name: 'a', constructor: 'x' }, { Name: 'a' });
    expect(patches).toEqual([{ op: 'remove', path: '/constructor' }]);
  });
  it('emits an add op for an added property named after an Object.prototype member', () => {
    const gen = new JsonPatchGenerator();
    const patches = gen.generatePatch({ Name: 'a' }, { Name: 'a', constructor: 'x' });
    expect(patches).toEqual([{ op: 'add', path: '/constructor', value: 'x' }]);
  });

  // JSON.parse on purpose: it gives an own `__proto__` key.
  it('emits an op when a nested own __proto__ key is replaced by a different key', () => {
    const gen = new JsonPatchGenerator();
    const previous = { Cfg: JSON.parse('{"__proto__": {}}') as Record<string, unknown> };
    const desired = { Cfg: { B: {} } };
    const patches = gen.generatePatch(previous, desired);
    expect(patches).toEqual([{ op: 'add', path: '/Cfg', value: { B: {} } }]);
  });

  it('emits nothing for an unchanged property named after an Object.prototype member', () => {
    const gen = new JsonPatchGenerator();
    expect(gen.generatePatch({ constructor: 'x' }, { constructor: 'x' })).toEqual([]);
  });

  it('emits nothing for an unchanged nested own __proto__ key present on both sides', () => {
    const gen = new JsonPatchGenerator();
    const bag = (): Record<string, unknown> => ({
      Cfg: JSON.parse('{"__proto__": {}}') as Record<string, unknown>,
    });
    expect(gen.generatePatch(bag(), bag())).toEqual([]);
  });

  // Cloud Control's read model can omit recorded keys (e.g. empty lists): `replace` then fails
  // with noSuchPath, `add` does not.
  it('emits add, never replace, for a changed top-level property', () => {
    const gen = new JsonPatchGenerator();
    const patches = gen.generatePatch(
      { Name: 'pb', RejectedPatches: [], Description: 'v1', Rules: { A: 1 } },
      { Name: 'pb', RejectedPatches: ['kernel*'], Description: 'v2', Rules: { A: 2 } }
    );
    expect(patches).toEqual([
      { op: 'add', path: '/RejectedPatches', value: ['kernel*'] },
      { op: 'add', path: '/Description', value: 'v2' },
      { op: 'add', path: '/Rules', value: { A: 2 } },
    ]);
    expect(patches.some((op) => op.op === 'replace')).toBe(false);
  });
});
