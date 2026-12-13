/**
 * go-to-k/cdkd#8181 over the whole Cloud Control population, not the measured
 * MFA device alone: every Cloud Control-routed type (go-to-k/cdkd#8241: tier
 * 2, region-limited types, and SDK-provider types a record can route through
 * Cloud Control, read by `scripts/cc-update-population.ts`) × every top-level
 * REQUIRED property its schema declares (`TOP_LEVEL_REQUIRED`) — the keys a
 * model validation `required key [K] not found` can name when the read model
 * omits them. Top level only, as the resender is: it re-sends a key only for
 * a `#:` (root) refusal, never a `#/A:` member one. Each row goes through the
 * resender with Cloud Control's refusal text, a live model lacking the key,
 * and the key declared unchanged:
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
import { readCcRoutedTypes } from '../../../scripts/cc-update-population.ts';
import { PROPERTY_COVERAGE_BY_TYPE } from '../../../src/provisioning/property-coverage.generated.js';
import { TOP_LEVEL_REQUIRED } from '../../../src/provisioning/top-level-required.generated.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';

const ROOT = resolve(__dirname, '../../..');
/** Every Cloud Control-routed type (go-to-k/cdkd#8241): the reader #8244's update table uses. */
const ccRouted = readCcRoutedTypes(ROOT, PROPERTY_COVERAGE_BY_TYPE);

interface Row {
  type: string;
  key: string;
  resent: boolean;
}
const rows: Row[] = [];
for (const type of ccRouted) {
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
    expect(rows.filter((r) => r.resent).length).toBeGreaterThan(1400);
    // `TOP_LEVEL_REQUIRED` leaves out a type with none, so completeness is read
    // from the capture, which lists every type: one it lacks adds no row (#8241).
    const captured = (
      JSON.parse(
        readFileSync(join(ROOT, 'tests/fixtures/cfn-registry-top-level-required.json'), 'utf8')
      ) as { types: Record<string, unknown> }
    ).types;
    expect(ccRouted.filter((type) => !Object.hasOwn(captured, type))).toEqual([]);
    expect(rows.filter((r) => !r.resent).length).toBeGreaterThan(200);
    expect(rows).toContainEqual({ type: 'AWS::IAM::VirtualMFADevice', key: 'Users', resent: true });
    // go-to-k/cdkd#8241: an SDK-provider type a record can route through Cloud
    // Control, and a region-limited type the us-east-1 tiers never list.
    expect(rows).toContainEqual({ type: 'AWS::Lambda::Function', key: 'Role', resent: true });
    expect(rows).toContainEqual({ type: 'AWS::DeviceFarm::Project', key: 'Name', resent: true });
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
