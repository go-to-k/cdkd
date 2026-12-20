/**
 * go-to-k/cdkd#8729, class closure for the #8165 named-member retry: its
 * re-send never carries PART of a subtree the template never declared.
 * CloudFormation's template-only request carries none of such a subtree; a
 * request holding the subtree minus the named member is a shape neither engine
 * sends (a Verified Access trust provider's undeclared `SseSpecification`
 * without its `KmsKeyArn`, refused as "Invalid value for parameter KmsKeyArn").
 *
 * Over random read models, templates, patches, refusal texts and schema
 * guards, every removal the retry adds:
 * - is of a member the template does not declare, that the guard allows, and
 *   that no op writes, reaches or lies below;
 * - lies below no ancestor that ITSELF is undeclared, allowed, non-empty and
 *   untouched by an op (that ancestor is removed instead);
 * - is the ancestor of (or is) a member the refusal names.
 */
import { describe, expect, it } from 'vite-plus/test';
import fc from 'fast-check';
import { namedMemberRetryPatch } from '../../../src/provisioning/cc-named-member-retry.js';
import { isPlainObject, isPrefix, parsePointer } from '../../../src/provisioning/cc-patch-model.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8729);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 300);

// Compound names, so the refusal's text names each one alone.
const KEYS = ['SseSpecification', 'KmsKeyArn', 'PolicyEnabled', 'LoggingConfig', 'ClientId'];

type Tree = { [key: string]: Tree | string | Tree[] };

const tree: fc.Arbitrary<Tree> = fc.letrec<{ node: Tree; value: Tree | string | Tree[] }>((tie) => ({
  node: fc.dictionary(fc.constantFrom(...KEYS), tie('value'), { maxKeys: 3 }) as fc.Arbitrary<Tree>,
  value: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.constantFrom('a', 'b'),
    tie('node'),
    fc.array(tie('node'), { maxLength: 2 })
  ) as fc.Arbitrary<Tree | string | Tree[]>,
})).node;

/** `live` with members dropped at random: what a template declares of it. */
function declaredPart(live: unknown, keep: () => boolean): unknown {
  if (Array.isArray(live)) return live.map((e) => declaredPart(e, keep));
  if (!isPlainObject(live)) return live;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(live)) if (keep()) out[k] = declaredPart(v, keep);
  return out;
}

function valueAt(node: unknown, tokens: readonly string[]): unknown {
  let at = node;
  for (const t of tokens) {
    if (Array.isArray(at)) at = at[Number(t)];
    else if (isPlainObject(at)) at = at[t];
    else return undefined;
  }
  return at;
}

/** Declared by the template under ANY element of an enclosing array. */
function declared(desired: unknown, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return desired !== undefined;
  if (desired === undefined) return false;
  if (Array.isArray(desired)) {
    if (!/^\d+$/.test(tokens[0]!)) return true;
    return desired.some((e) => declared(e, tokens.slice(1)));
  }
  if (!isPlainObject(desired)) return true;
  const [head, ...rest] = tokens as [string, ...string[]];
  return Object.hasOwn(desired, head) && declared(desired[head], rest);
}

function nonEmpty(v: unknown): boolean {
  if (v === undefined || v === null || v === '') return false;
  if (Array.isArray(v)) return v.length > 0;
  if (isPlainObject(v)) return Object.keys(v).length > 0;
  return true;
}

describe('the named-member retry removes whole undeclared subtrees (go-to-k/cdkd#8729)', () => {
  it('no removal leaves part of an undeclared subtree in the request', () => {
    let removalsSeen = 0;
    let liftedSeen = 0;
    fc.assert(
      fc.property(
        tree,
        fc.array(fc.boolean(), { minLength: 1, maxLength: 64 }),
        fc.subarray(KEYS, { minLength: 1 }),
        fc.subarray(KEYS),
        fc.option(fc.constantFrom(...KEYS), { nil: undefined }),
        (live, coin, named, guarded, opKey) => {
          let i = 0;
          const desired = declaredPart(live, () => coin[i++ % coin.length]!) as Record<string, unknown>;
          // A top-level op writes the template's value (or removes the member).
          const patch: JsonPatchOp[] =
            opKey === undefined
              ? []
              : desired[opKey] === undefined
                ? live[opKey] === undefined
                  ? []
                  : [{ op: 'remove', path: `/${opKey}` }]
                : [{ op: 'replace', path: `/${opKey}`, value: desired[opKey] }];
          const removable = (at: readonly string[]): boolean => !guarded.includes(at[at.length - 1]!);
          const message = `refused: ${named.join(' and ')} (Service: Ec2, Status Code: 400)`;
          const retry = namedMemberRetryPatch(patch, desired, live, message, removable);
          if (retry === undefined) return;
          expect(retry.slice(0, patch.length)).toEqual(patch);
          const sent = patch.reduce<Record<string, unknown>>((model, op) => {
            const copy = structuredClone(model);
            const key = op.path.slice(1);
            if (op.op === 'remove') delete copy[key];
            else copy[key] = (op as { value: unknown }).value;
            return copy;
          }, live);
          const opPaths = patch.map((op) => parsePointer(op.path)!);
          const qualifies = (at: readonly string[]): boolean =>
            nonEmpty(valueAt(sent, at)) &&
            !opPaths.some((op) => isPrefix(op, at) || isPrefix(at, op)) &&
            !declared(desired, at) &&
            removable(at);
          for (const op of retry.slice(patch.length)) {
            removalsSeen++;
            expect(op.op).toBe('remove');
            const at = parsePointer(op.path)!;
            expect(qualifies(at), op.path).toBe(true);
            // No ancestor (object member) qualifies: the outermost was taken.
            for (let n = 1; n < at.length; n++) {
              const ancestor = at.slice(0, n);
              if (/^\d+$/.test(ancestor[n - 1]!)) continue;
              expect(qualifies(ancestor), `${op.path} below ${ancestor.join('/')}`).toBe(false);
            }
            // The refusal names it or something below it.
            const value = valueAt(sent, at);
            const namesBelow = (node: unknown, key: string): boolean =>
              named.includes(key) ||
              (Array.isArray(node)
                ? node.some((e) => namesBelow(e, ''))
                : isPlainObject(node) && Object.entries(node).some(([k, v]) => namesBelow(v, k)));
            expect(namesBelow(value, at[at.length - 1]!), op.path).toBe(true);
            if (!named.includes(at[at.length - 1]!)) liftedSeen++;
          }
        }
      ),
      { seed: SEED, numRuns: NUM_RUNS }
    );
    // The generator reaches both arms: removals at the named member, and lifted ones.
    expect(removalsSeen).toBeGreaterThan(20);
    expect(liftedSeen).toBeGreaterThan(5);
  });
});
