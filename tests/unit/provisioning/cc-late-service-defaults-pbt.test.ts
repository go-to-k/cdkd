/**
 * go-to-k/cdkd#9273, generated over every `LATE_SERVICE_DEFAULTS` row: the baseline takes the
 * settled value exactly when the template leaves the member undeclared, the baseline holds the
 * interim value and AWS holds anything else; every other member, and every other input, is left
 * as it was.
 */
import { describe, expect, it } from 'vite-plus/test';
import fc from 'fast-check';
import {
  LATE_SERVICE_DEFAULTS,
  withLateServiceDefaultsSettled,
} from '../../../src/provisioning/cloud-control/late-service-defaults.js';

type Bag = Record<string, unknown>;

const rows = [...LATE_SERVICE_DEFAULTS].flatMap(([type, entries]) =>
  entries.map((entry) => [type, entry] as const)
);

const at = (bag: unknown, path: readonly string[]): unknown =>
  path.reduce<unknown>(
    (node, key) =>
      typeof node === 'object' && node !== null && !Array.isArray(node)
        ? (node as Bag)[key]
        : undefined,
    bag
  );
const nest = (path: readonly string[], value: unknown, beside: Bag = {}): Bag =>
  path.reduceRight<unknown>((inner, key, i) => (i === 0 ? { ...beside, [key]: inner } : { [key]: inner }), value) as Bag;

/** Every (baseline, aws, declared) triple over the five value classes, so no cell depends on sampling. */
const combinations = (interim: unknown, settled: unknown): [unknown, unknown, unknown][] => {
  const values = [interim, settled, undefined, 7, 'x'];
  return values.flatMap((b) => values.flatMap((a) => values.map((d): [unknown, unknown, unknown] => [b, a, d])));
};

describe('late service defaults', () => {
  it('every row moves away from its interim value', () => {
    expect(rows.length).toBeGreaterThan(0);
    for (const [, entry] of rows) expect(entry.settled).not.toEqual(entry.interim);
  });

  it.each(rows)('%s %j settles only an undeclared interim baseline AWS has left', (type, entry) => {
    const value = fc.constantFrom(entry.interim, entry.settled, undefined, 7, 'x');
    fc.assert(
      fc.property(value, value, value, (baselineValue, awsValue, declaredValue) => {
        const baseline = nest(entry.path, baselineValue, { Beside: 'b' });
        const aws = nest(entry.path, awsValue, { Beside: 'a' });
        const properties = declaredValue === undefined ? {} : nest(entry.path, declaredValue);
        const out = withLateServiceDefaultsSettled(type, baseline, aws, properties);
        const settles =
          declaredValue === undefined &&
          baselineValue === entry.interim &&
          awsValue !== undefined &&
          awsValue !== entry.interim;
        if (!settles) {
          expect(out).toBe(baseline);
          return;
        }
        expect(at(out, entry.path)).toEqual(entry.settled);
        expect(out.Beside).toBe('b');
        expect(at(baseline, entry.path)).toBe(entry.interim);
      }),
      { examples: combinations(entry.interim, entry.settled) }
    );
  });

  it('leaves every other type alone', () => {
    fc.assert(
      fc.property(
        fc.string().filter((t) => !LATE_SERVICE_DEFAULTS.has(t)),
        (type) => {
          for (const [, entry] of rows) {
            const baseline = nest(entry.path, entry.interim);
            expect(
              withLateServiceDefaultsSettled(type, baseline, nest(entry.path, entry.settled), {})
            ).toBe(baseline);
          }
        }
      )
    );
  });
});
