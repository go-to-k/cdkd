/**
 * go-to-k/cdkd#8181 over the whole Cloud Control population, not the measured
 * MFA device alone: every Cloud Control-routed type
 * (`docs/_generated/provider-coverage.json` tier 2) × every top-level REQUIRED
 * property its schema declares (`TOP_LEVEL_REQUIRED`) — the keys a model
 * validation `required key [K] not found` can name when the read model omits
 * them. Each row goes through the resender with Cloud Control's refusal text,
 * a live model lacking the key, and the key declared unchanged:
 *
 * - re-sent ONCE with `add /K <declared>` unless the committed snapshots put
 *   the key at or above a create-only / read-only path or mark it write-only;
 * - never re-sent for those, the refusal propagating as it came.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { absentDeclaredKeyResender } from '../../../src/provisioning/cloud-control/update-absent-declared-keys.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import {
  TOP_LEVEL_DEFAULTS,
  TOP_LEVEL_PROPERTIES,
  TOP_LEVEL_REQUIRED,
} from '../../../src/provisioning/top-level-required.generated.js';
import {
  decideCcReadbackOmittedRemoval,
  decideCcReadbackOmittedRemovalOnLiveRead,
} from '../../../src/provisioning/cc-readback-omitted-removals.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';

const ROOT = resolve(__dirname, '../../..');
const coverage = JSON.parse(
  readFileSync(join(ROOT, 'docs/_generated/provider-coverage.json'), 'utf8')
) as { tier2: unknown[] };
const tier2 = coverage.tier2.map((t) => (typeof t === 'string' ? t : (t as { type: string }).type));

interface Row {
  type: string;
  key: string;
  resent: boolean;
}
const rows: Row[] = [];
for (const type of tier2) {
  const fixed = [
    ...(CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? []),
    ...(READ_ONLY_PATHS_SNAPSHOT.get(type) ?? []),
  ];
  const writeOnly = new Set((WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).map((p) => p[0]));
  for (const key of TOP_LEVEL_REQUIRED.get(type) ?? []) {
    rows.push({
      type,
      key,
      resent: !writeOnly.has(key) && !fixed.some((path) => path[0] === key),
    });
  }
}

const VALUE = ['cdkd-8181-declared'];
const SIBLING: JsonPatchOp = { op: 'replace', path: '/cdkd8181Sibling', value: 'v2' };

async function drive(row: Row): Promise<JsonPatchOp[][]> {
  const sent: JsonPatchOp[][] = [];
  const refusal = Object.assign(
    new Error(`Model validation failed (#: required key [${row.key}] not found)`),
    { name: 'ValidationException' }
  );
  const wrapped = absentDeclaredKeyResender({
    desired: { [row.key]: VALUE, cdkd8181Sibling: 'v2' },
    previous: { [row.key]: VALUE, cdkd8181Sibling: 'v1' },
    writeOnly: new Set((WRITE_ONLY_PATHS_SNAPSHOT.get(row.type) ?? []).map((p) => p[0]!)),
    schema: () =>
      Promise.resolve({
        createOnly: CREATE_ONLY_PATHS_SNAPSHOT.get(row.type) ?? [],
        readOnly: READ_ONLY_PATHS_SNAPSHOT.get(row.type) ?? [],
      }),
    readLiveModel: () => Promise.resolve({}),
    send: (patch) => {
      sent.push([...patch]);
      return sent.length === 1 ? Promise.reject(refusal) : Promise.resolve('ok');
    },
    onResend: () => {},
  });
  try {
    await wrapped([SIBLING]);
  } catch (error) {
    if (error !== refusal) throw error;
  }
  return sent;
}

describe('every Cloud Control type x top-level required key (go-to-k/cdkd#8181)', () => {
  it('has both classes, each well populated (a literal floor the fence does not derive)', () => {
    expect(rows.filter((r) => r.resent).length).toBeGreaterThan(1000);
    expect(rows.filter((r) => !r.resent).length).toBeGreaterThan(200);
    expect(rows).toContainEqual({ type: 'AWS::IAM::VirtualMFADevice', key: 'Users', resent: true });
  });

  it('re-sends exactly the declared key, once, where the schema allows it; never elsewhere', async () => {
    const wrong: string[] = [];
    for (const row of rows) {
      const sent = await drive(row);
      const expected = row.resent
        ? [[SIBLING], [SIBLING, { op: 'add', path: `/${row.key}`, value: VALUE }]]
        : [[SIBLING]];
      if (JSON.stringify(sent) !== JSON.stringify(expected)) wrong.push(`${row.type} ${row.key}`);
    }
    expect(wrong).toEqual([]);
  });
});

describe('the live-read removal decision agrees with #8185 (go-to-k/cdkd#8181)', () => {
  // Every Cloud Control type x top-level property, three recorded values: one
  // no default spells, an empty one, and the schema default where one exists.
  it('warns exactly where the plan-time decision warns on an observed bag lacking the key', () => {
    const disagree: string[] = [];
    let warned = 0;
    for (const type of tier2) {
      const defaults = TOP_LEVEL_DEFAULTS.get(type) ?? {};
      for (const property of TOP_LEVEL_PROPERTIES.get(type) ?? []) {
        const values: unknown[] = ['cdkd-8181-not-a-default', []];
        if (Object.hasOwn(defaults, property)) values.push(defaults[property]);
        for (const value of values) {
          const planTime = decideCcReadbackOmittedRemoval(type, property, {
            provisionedBy: 'cc-api',
            properties: { [property]: value },
            observedProperties: {},
          });
          const live = decideCcReadbackOmittedRemovalOnLiveRead(type, property, value);
          if (planTime.warned) warned++;
          if (planTime.warned !== live.warned || live.refused) {
            disagree.push(`${type} ${property} ${JSON.stringify(value)}`);
          }
        }
      }
    }
    expect(disagree).toEqual([]);
    expect(warned).toBeGreaterThan(5000);
  });
});
