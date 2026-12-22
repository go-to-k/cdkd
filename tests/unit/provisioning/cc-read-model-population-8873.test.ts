/**
 * Every type of the registry capture, not the measured ones alone: whatever member a refusal names
 * as an incomplete object is left out when undeclared, unless it touches a create-only or
 * read-only path, and `aws:` tags survive a tag removal in either tag shape.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { CC_READ_BACK_EXCLUSIVE_KEYS } from '../../../src/provisioning/cc-read-back-exclusive-keys.js';
import { CC_READ_MODEL_ROWS } from '../../../src/provisioning/cc-read-model-rows.js';
import { readModelSchemaOf } from '../../../src/provisioning/cc-read-model-refusals.js';
import { immutablePathsBeyondSchema } from '../../../src/provisioning/cc-update-immutable-paths.js';
import { readModelReconcilingSend } from '../../../src/provisioning/cloud-control/read-model-reconcile.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

const FIXTURES = join(resolve(__dirname, '../../..'), 'tests/fixtures');
const capture = <T>(name: string): Record<string, T> =>
  (
    JSON.parse(readFileSync(join(FIXTURES, `cfn-registry-${name}.json`), 'utf8')) as {
      types: Record<string, T>;
    }
  ).types;
const shapes = capture<Record<string, string> | null>('property-shapes');
const createOnly = capture<string[][] | null>('create-only-paths');
const readOnly = capture<string[][] | null>('read-only-paths');
const topLevel = capture<string[][] | null>('top-level-properties');

const pointers = (paths: string[][] | null | undefined): string[] =>
  (paths ?? []).map((path) => `/properties/${path.join('/')}`);
const schemaOf = (type: string) =>
  readModelSchemaOf(type, {
    properties: Object.fromEntries((topLevel[type] ?? []).map((path) => [path[0]!, {}])),
    createOnlyProperties: pointers(createOnly[type]),
    readOnlyProperties: pointers(readOnly[type]),
  });
const overlaps = (a: readonly string[], b: readonly string[]): boolean =>
  a.slice(0, b.length).every((token, i) => token === b[i] || token === '*' || b[i] === '*');

const PATCH: JsonPatchOp = { op: 'add', path: '/Cdkd8873Sibling', value: 'v2' };

async function drive(
  type: string,
  live: Record<string, unknown>,
  patch: JsonPatchOp[],
  text: string
): Promise<JsonPatchOp[][]> {
  const sent: JsonPatchOp[][] = [];
  const send = readModelReconcilingSend({
    resourceType: type,
    desired: {},
    previous: {},
    readLiveModel: () => Promise.resolve(structuredClone(live)),
    owner: {},
    schema: () => Promise.resolve(schemaOf(type)),
    send: (ops) => {
      sent.push([...ops]);
      return sent.length > 1
        ? Promise.resolve()
        : Promise.reject(
            Object.assign(new Error(text), {
              name: 'ValidationException',
              $metadata: { httpStatusCode: 400 },
            })
          );
    },
  });
  await send(patch).catch(() => undefined);
  return sent;
}

describe('read-model corrections over the registry population (go-to-k/cdkd#8873)', () => {
  it('leaves out every named incomplete object that is free of fixed paths, and no other', async () => {
    const wrong: string[] = [];
    let removed = 0;
    let kept = 0;
    for (const [type, members] of Object.entries(shapes)) {
      if (CC_READ_MODEL_ROWS.has(type)) continue;
      const fixed = [
        ...(createOnly[type] ?? []),
        ...(readOnly[type] ?? []),
        ...immutablePathsBeyondSchema(type),
      ];
      for (const [path, shape] of Object.entries(members ?? {})) {
        if (shape !== 'object' || /[^A-Za-z0-9_.]/.test(path)) continue;
        const at = path.split('.');
        const live: Record<string, unknown> = {};
        let node = live;
        for (const token of at) node = (node[token] = {}) as Record<string, unknown>;
        const pointer = `/${at.join('/')}`;
        const sent = await drive(
          type,
          live,
          [PATCH],
          `Model validation failed (#${pointer}: required key [Cdkd8873Member] not found)`
        );
        const expected = fixed.some((p) => overlaps(p, at))
          ? [[PATCH]]
          : [[PATCH], [PATCH, { op: 'remove', path: pointer }]];
        expected.length === 1 ? kept++ : removed++;
        if (JSON.stringify(sent) !== JSON.stringify(expected)) wrong.push(`${type} ${pointer}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(removed).toBeGreaterThan(1000);
    expect(kept).toBeGreaterThan(1000);
  });

  it('carries aws: tags over a removed Tags on every type that has one', async () => {
    const wrong: string[] = [];
    const seen = { array: 0, object: 0 };
    for (const [type, properties] of Object.entries(topLevel)) {
      if (!properties?.some((path) => path[0] === 'Tags')) continue;
      const shape = shapes[type]?.['Tags'] === 'object' ? 'object' : 'array';
      seen[shape]++;
      const system = shape === 'object' ? { 'aws:x': '1' } : [{ Key: 'aws:x', Value: '1' }];
      const own = shape === 'object' ? { a: 'b' } : [{ Key: 'a', Value: 'b' }];
      const live = {
        Tags: shape === 'object' ? { ...own, ...system } : [...(own as []), ...(system as [])],
      };
      const sent = await drive(
        type,
        live,
        [{ op: 'remove', path: '/Tags' }],
        'aws: prefixed tag key names are not allowed for external use.'
      );
      if (JSON.stringify(sent[1]) !== JSON.stringify([{ op: 'add', path: '/Tags', value: system }])) {
        wrong.push(type);
      }
    }
    expect(wrong).toEqual([]);
    expect(seen.array).toBeGreaterThan(500);
    expect(seen.object).toBeGreaterThan(50);
  });

  it('every measured row names a type the registry publishes, and Route every alias target', () => {
    for (const [type, row] of CC_READ_MODEL_ROWS) {
      expect(topLevel[type], type).toBeTruthy();
      expect(row.evidence.length, type).toBeGreaterThan(20);
    }
    const targets = CC_READ_BACK_EXCLUSIVE_KEYS['AWS::EC2::Route']![0]!.writtenAs;
    const fixed = new Set([
      ...(createOnly['AWS::EC2::Route'] ?? []).map((p) => p[0]),
      ...(readOnly['AWS::EC2::Route'] ?? []).map((p) => p[0]),
      'GatewayId',
    ]);
    const mutable = topLevel['AWS::EC2::Route']!.map((p) => p[0]!).filter((k) => !fixed.has(k));
    expect([...targets].sort()).toEqual(mutable.sort());
  });
});
