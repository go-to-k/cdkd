import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import {
  CC_READ_BACK_SHAPE_KEYS,
  withCcReadBackShapeKeyRemovals,
} from '../../../src/provisioning/cc-read-back-shape-keys.js';
import { appliedModel } from '../../../src/provisioning/cc-patch-model.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

/**
 * Class closure for go-to-k/cdkd#8730: for EVERY listed shape, whatever the
 * live model, the template's declarations and the patch, a request whose live
 * or requested model holds the marker carries no undeclared read-back key of
 * the other shape; every other op is sent unchanged, and a request with the
 * marker on neither side is not touched.
 */
const rows = Object.entries(CC_READ_BACK_SHAPE_KEYS).flatMap(([type, shapes]) =>
  shapes.map((shape) => ({ type, ...shape }))
);
const OTHER = 'UnrelatedSetting';
const value = fc.oneof(fc.constant('v'), fc.constant(''), fc.constant([]), fc.constant(null));

describe('CC_READ_BACK_SHAPE_KEYS invariant (go-to-k/cdkd#8730)', () => {
  it('lists at least one shape', () => {
    expect(rows.length).toBeGreaterThan(0);
  });

  for (const { type, marker, readBack } of rows) {
    const keys = [marker, ...readBack, OTHER];
    const scenario = fc
      .record({
        live: fc.dictionary(fc.constantFrom(...keys), value),
        declared: fc.subarray(keys),
        ops: fc.array(
          fc.record({
            key: fc.constantFrom(...keys),
            op: fc.constantFrom('add', 'replace', 'remove'),
            value,
          }),
          { maxLength: 6 }
        ),
        revert: fc.boolean(),
      })
      .map(({ live, declared, ops, revert }) => {
        // Valid RFC 6902 only: a remove/replace on a key the model holds, once per key.
        const seen = new Set<string>();
        const patch: JsonPatchOp[] = [{ op: 'add', path: `/${OTHER}`, value: 'new' }];
        seen.add(OTHER);
        for (const { key, op, value: v } of ops) {
          if (seen.has(key)) continue;
          seen.add(key);
          if (op === 'add') patch.push({ op, path: `/${key}`, value: v });
          else if (Object.hasOwn(live, key)) {
            patch.push(op === 'remove' ? { op, path: `/${key}` } : { op, path: `/${key}`, value: v });
          }
        }
        return { live, declared: new Set(declared), patch, revert };
      });

    it(`${type}: no undeclared ${readBack.join('/')} beside ${marker}`, async () => {
      await fc.assert(
        fc.asyncProperty(scenario, async ({ live, declared, patch, revert }) => {
          const desired = revert
            ? { ...live, ...appliedModel(live, patch) }
            : Object.fromEntries([...declared].map((k) => [k, 'declared']));
          const context = revert
            ? { desiredFromAwsReadback: true, declaredSetProperties: declared }
            : undefined;
          const result = await withCcReadBackShapeKeyRemovals(
            type,
            patch,
            desired,
            () => Promise.resolve(live),
            context
          );
          const before = appliedModel(live, patch)!;
          const after = appliedModel(live, result);
          expect(after).toBeDefined();
          const has = (m: Record<string, unknown>) =>
            Object.hasOwn(m, marker) && m[marker] !== null && m[marker] !== '';
          if (!has(live) && !has(before)) {
            expect(result).toBe(patch);
            return;
          }
          for (const key of readBack) {
            // Undeclared: absent, or a null that adds no `remove` (no value is sent).
            if (!declared.has(key)) expect(after![key] ?? null).toBeNull();
            if (!declared.has(key) && live[key] === null) {
              expect(result.filter((op) => op.path === `/${key}`)).toEqual([]);
            }
          }
          // Everything else is sent exactly as generated, in order.
          const untouched = (op: JsonPatchOp) =>
            !readBack.some((k) => op.path === `/${k}`) || declared.has(op.path.slice(1));
          expect(result.filter(untouched)).toEqual(patch.filter(untouched));
          for (const key of [marker, OTHER]) expect(after![key]).toEqual(before[key]);
        }),
        { numRuns: 400 }
      );
    });
  }
});
