import { describe, expect, it } from 'vite-plus/test';
import fc from 'fast-check';
import {
  sendWithEmptyKeyRetry,
  withUndeclaredEmptyMembersRemoved,
} from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import { appliedModel, isPlainObject, toPointer } from '../../../src/provisioning/cc-patch-model.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

/**
 * go-to-k/cdkd#8579: the up-front undeclared-empty removals (#8078) never
 * leave an object empty. A Redshift cluster with logging off reads back
 * `LoggingProperties: {"LogExports": []}`; removing `LogExports` sent
 * `LoggingProperties: {}`, and the handler called `EnableLogging` with no
 * bucket, so every update of the cluster failed.
 */

const ALL = () => true;
const isEmpty = (v: unknown): boolean => v === '' || (Array.isArray(v) && v.length === 0);

/** Every object member below the root, with its path, its holder and its value. */
function members(
  node: unknown,
  tokens: string[] = []
): { at: string[]; holder: Record<string, unknown>; value: unknown }[] {
  if (Array.isArray(node)) return node.flatMap((e, i) => members(e, [...tokens, String(i)]));
  if (!isPlainObject(node)) return [];
  return Object.entries(node).flatMap(([k, v]) => [
    { at: [...tokens, k], holder: node, value: v },
    ...(isEmpty(v) ? [] : members(v, [...tokens, k])),
  ]);
}

/** Every non-root object in `node`, by pointer. */
function objects(node: unknown, tokens: string[] = []): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  const visit = (n: unknown, t: string[]): void => {
    if (Array.isArray(n)) n.forEach((e, i) => visit(e, [...t, String(i)]));
    else if (isPlainObject(n)) {
      if (t.length > 0) out.set(toPointer(t), n);
      for (const [k, v] of Object.entries(n)) visit(v, [...t, k]);
    }
  };
  visit(node, tokens);
  return out;
}

const KEYS = ['A', 'B', 'C', 'D'] as const;
const { model } = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: 'small' },
    fc.constantFrom<unknown>([], '', 1, 'x', ['x']),
    tie('object'),
    fc.array(tie('object'), { minLength: 1, maxLength: 2 })
  ),
  object: fc.dictionary(fc.constantFrom(...KEYS), tie('value'), { minKeys: 1, maxKeys: 3 }),
  model: fc.dictionary(fc.constantFrom(...KEYS), tie('value'), { minKeys: 1, maxKeys: 4 }),
}));

describe('withUndeclaredEmptyMembersRemoved never empties an object (go-to-k/cdkd#8579)', () => {
  it('the request keeps every object the read model holds non-empty, and removes every other undeclared empty', () => {
    let removedSome = 0;
    let keptBack = 0;
    fc.assert(
      fc.property(model, (raw) => {
        // The patch writes one unrelated top-level key; the template declares only it.
        const live = { ...(raw as Record<string, unknown>), CdkdOp: 1 };
        const patch: JsonPatchOp[] = [{ op: 'replace', path: '/CdkdOp', value: 2 }];
        const out = withUndeclaredEmptyMembersRemoved(patch, { CdkdOp: 2 }, live, ALL);
        const sent = appliedModel(live, out);
        expect(sent).toBeDefined();
        // 1. No object the read model holds non-empty is sent empty.
        const before = objects(live);
        for (const [path, obj] of objects(sent)) {
          if (Object.keys(obj).length === 0) {
            expect(Object.keys(before.get(path) ?? {}).length, path).toBe(0);
          }
        }
        // 2. An undeclared empty whose object keeps a member is removed; one
        //    whose object holds nothing else goes out as the read model has it.
        const removed = new Set(out.slice(patch.length).map((op) => op.path));
        for (const { at, holder, value } of members(live)) {
          if (!isEmpty(value) || at.length === 0) continue;
          const allEmpty = Object.values(holder).every(isEmpty);
          const topLevel = at.length === 1;
          if (topLevel || !allEmpty) {
            expect(removed.has(toPointer(at)), toPointer(at)).toBe(true);
            removedSome++;
          } else {
            expect(removed.has(toPointer(at)), toPointer(at)).toBe(false);
            keptBack++;
          }
        }
      }),
      { numRuns: 500, seed: 8579 }
    );
    // Both arms are reached.
    expect(removedSome).toBeGreaterThan(50);
    expect(keptBack).toBeGreaterThan(50);
  });

  it('a Redshift cluster with logging off keeps LoggingProperties as read, and still drops the undeclared empty lists', () => {
    const live = {
      ClusterIdentifier: 'c',
      LoggingProperties: { LogExports: [] },
      Tags: [],
      IamRoles: [],
      ClusterSecurityGroups: [],
      SnapshotCopyRetentionPeriod: 1,
    };
    const desired = { ClusterIdentifier: 'c', SnapshotCopyRetentionPeriod: 2 };
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/SnapshotCopyRetentionPeriod', value: 2 }];
    expect(withUndeclaredEmptyMembersRemoved(patch, desired, live, ALL)).toEqual([
      ...patch,
      { op: 'remove', path: '/Tags' },
      { op: 'remove', path: '/IamRoles' },
      { op: 'remove', path: '/ClusterSecurityGroups' },
    ]);
  });

  it('removes an undeclared empty beside a member its object keeps', () => {
    const live = { LoggingProperties: { LogExports: [], LogDestinationType: 'cloudwatch' } };
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/Other', value: 1 }];
    expect(withUndeclaredEmptyMembersRemoved(patch, {}, { ...live, Other: 0 }, ALL)).toEqual([
      ...patch,
      { op: 'remove', path: '/LoggingProperties/LogExports' },
    ]);
  });

  it('keeps an object\'s only empty member back on a drift --revert bag too (the read model\'s request; a refusal naming it is the empty-value retry\'s)', () => {
    const live = { Other: 0, Match: { HttpMatch: { HeaderMatches: [] } } };
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/Other', value: 1 }];
    expect(withUndeclaredEmptyMembersRemoved(patch, { Other: 1 }, live, ALL, true)).toEqual(patch);
  });

  it('looks up the schema when every candidate of an object would be kept back, so a narrower schema still removes one (review M1)', async () => {
    // A removable, B not: the schema-free precheck must see both candidates,
    // or the real pass, which removes A beside the kept B, never runs.
    const live = { Other: 0, Obj: { A: [], B: [] } };
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/Other', value: 1 }];
    let sent: readonly JsonPatchOp[] = [];
    let lookups = 0;
    await sendWithEmptyKeyRetry({
      patch,
      desired: { Other: 1 },
      resourceType: 'AWS::Cdkd::Probe',
      removable: () => {
        lookups++;
        return Promise.resolve((tokens: readonly string[]) => tokens.at(-1) !== 'B');
      },
      send: (ops) => {
        sent = ops;
        return Promise.resolve('ok');
      },
      readLiveModel: () => Promise.resolve(live),
      onRetry: () => undefined,
    });
    expect(lookups).toBe(1);
    expect(sent).toEqual([...patch, { op: 'remove', path: '/Obj/A' }]);
  });
});
