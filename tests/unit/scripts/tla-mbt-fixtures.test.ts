/**
 * The committed model-based-testing traces (`tests/fixtures/tla-mbt/*.json`,
 * written by `specs/tla/run.sh mbt <model>`; README "Model-based testing")
 * parse, and name only labels their model's mapper knows. Whether they are
 * CURRENT needs TLC (Docker or Java): CI's `tla-models` job runs
 * `specs/tla/run.sh mbt all check`.
 */
import { describe, it, expect } from 'vite-plus/test';
import { knownLabel, loadTraces } from '../deployment/_mbt.js';
import { parseState, parseValue } from '../../../scripts/tla-mbt.ts';

describe('tla-mbt fixtures', () => {
  it.each(['journal', 'segments', 'traits', 'dag'] as const)('%s.json parses and names known labels only', (model) => {
    const file = loadTraces(model);
    expect(file.model).toBe(model);
    expect(file.generatedBy).toBe(`specs/tla/run.sh mbt ${model}`);
    expect(file.targets.labels.length).toBeGreaterThan(0);
    expect(file.traces.some((t) => t.kind === 'witness')).toBe(true);
    expect(file.traces.some((t) => t.kind === 'coverage')).toBe(true);
    const unknown = new Set<string>();
    for (const t of file.traces) {
      expect(t.steps.length).toBeGreaterThan(0);
      expect(t.steps[0]!.action).toBe('Init');
      if (t.kind === 'witness') expect(t.violates).toMatch(/^\w+$/);
      for (const s of t.steps) if (!knownLabel(model, s.label)) unknown.add(s.label);
    }
    for (const l of file.targets.labels) if (!knownLabel(model, l)) unknown.add(l);
    expect([...unknown]).toEqual([]);
  });

  it('reads the TLA+ values TLC prints', () => {
    expect(parseValue('<<1, "a", TRUE>>')).toEqual([1, 'a', true]);
    expect(parseValue('{3, 1}')).toEqual([1, 3]);
    expect(parseValue('[r |-> "none", pid |-> 0]')).toEqual({ r: 'none', pid: 0 });
    expect(parseValue('(a :> 0 @@ b :> 2)')).toEqual({ a: 0, b: 2 });
    expect(parseValue('{[ph |-> "rb", op |-> [k |-> "del", r |-> "P"]]}')).toEqual([{ ph: 'rb', op: { k: 'del', r: 'P' } }]);
    expect(parseState('/\\ x = 1\n/\\ y = <<a, b>>')).toEqual({ x: 1, y: ['a', 'b'] });
  });
});
