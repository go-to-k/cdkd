/**
 * go-to-k/cdkd#8232: every type whose ordinary delete may leave a resource
 * the service created on the user's behalf has a verdict:
 *
 * - a `DELETE_COMPANION_ROWS` row: measured to leave one, named after the
 *   delete;
 * - a `DELETE_LEAVES_NOTHING` entry: measured to leave nothing;
 * - or a line of `scripts/cc-delete-companion-unreviewed-baseline.txt`, a
 *   ratchet that only shrinks.
 *
 * The population is the schema capture's candidates
 * (`scripts/cc-delete-companion-population.ts`) plus every type another
 * table already MEASURED leaving something after a delete: the failed-CREATE
 * remnant rows (#7997) and the stateful replacement leftovers (#7126).
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { deleteCompanionPopulation } from '../../../scripts/cc-delete-companion-population.ts';
import { parseBaseline } from '../../../scripts/cc-model-dependent-delete-population.ts';
import {
  DELETE_COMPANION_ROWS,
  DELETE_LEAVES_NOTHING,
} from '../../../src/provisioning/cloud-control/delete-companions.js';
import { REMNANT_COMPANION_READERS } from '../../../src/provisioning/cloud-control/remnant-companions.js';
import { STATEFUL_REPLACE_LEFTOVERS } from '../../../src/provisioning/stateful-types.js';
import { SDK_PROVIDER_NON_PROVISIONABLE_TYPES } from '../../../src/provisioning/unsupported-types.js';
import { EFSProvider } from '../../../src/provisioning/providers/efs-provider.js';
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';

const root = resolve(__dirname, '../../..');
const read = (p: string): string => readFileSync(resolve(root, p), 'utf8');

const capture = deleteCompanionPopulation(
  read('tests/fixtures/cfn-create-handler-verbs.json'),
  read('tests/fixtures/cfn-delete-handler-actions.json')
);
const measuredElsewhere = new Set([
  ...Object.keys(REMNANT_COMPANION_READERS),
  ...STATEFUL_REPLACE_LEFTOVERS.keys(),
]);
// A type with no Cloud Control handlers (SDK_PROVIDER_NON_PROVISIONABLE_TYPES): routing never
// picks Cloud Control for it, and Cloud Control refuses its operations, so it has no handler
// behavior to measure.
const population = new Set(
  [...capture.keys(), ...measuredElsewhere].filter((t) => !SDK_PROVIDER_NON_PROVISIONABLE_TYPES.has(t))
);
const baseline = parseBaseline(read('scripts/cc-delete-companion-unreviewed-baseline.txt'));
const rows = new Set(Object.keys(DELETE_COMPANION_ROWS));
const nothing = new Set(Object.keys(DELETE_LEAVES_NOTHING));
const coverage = JSON.parse(read('docs/_generated/provider-coverage.json')) as {
  tier1: unknown[];
  tier2: unknown[];
};
const typeOf = (t: unknown): string => (typeof t === 'string' ? t : (t as { type: string }).type);

describe('ordinary-delete companion population (#8232)', () => {
  it('the capture is the full schema bundle, and the population is not vacuous', () => {
    // Literal floors, not read from the pool they guard.
    expect(Object.keys(JSON.parse(read('tests/fixtures/cfn-create-handler-verbs.json')).createVerbs).length)
      .toBeGreaterThanOrEqual(1800);
    expect(capture.size).toBeGreaterThanOrEqual(90);
  });

  it('flags the measured Logs integration by the services its delete cannot clean', () => {
    expect(capture.get('AWS::Logs::Integration')).toEqual(['aoss', 'es', 'opensearch']);
  });

  it('every type of the population has a verdict', () => {
    const inBaseline = new Set(baseline);
    const undecided = [...population].filter(
      (t) => !rows.has(t) && !nothing.has(t) && !inBaseline.has(t)
    );
    expect(
      undecided,
      'measure each type\'s Cloud Control delete on AWS and add a DELETE_COMPANION_ROWS row or a ' +
        'DELETE_LEAVES_NOTHING entry; never add it to the baseline'
    ).toEqual([]);
  });

  it('a type another table measured leaving something after a delete has a row', () => {
    expect([...measuredElsewhere].filter((t) => !rows.has(t))).toEqual([]);
  });

  it('the baseline only shrinks: no decided type, no type outside the population, no duplicate', () => {
    expect(baseline.filter((t) => rows.has(t) || nothing.has(t))).toEqual([]);
    expect(baseline.filter((t) => !population.has(t))).toEqual([]);
    expect(baseline.length).toBe(new Set(baseline).size);
    // The ratchet's ceiling: a literal, lowered when a line leaves.
    expect(baseline.length).toBeLessThanOrEqual(96);
  });

  it('no type is both a row and leaves nothing', () => {
    expect([...rows].filter((t) => nothing.has(t))).toEqual([]);
  });

  it('every row is a Cloud Control type with no SDK provider, so CloudControlProvider.delete reaches it', () => {
    const sdk = new Set(coverage.tier1.map(typeOf));
    const cc = new Set(coverage.tier2.map(typeOf));
    // go-to-k/cdkd#8546: an SDK type reaches it only through the properties its
    // provider routes to Cloud Control, which the row names.
    expect(
      [...rows].filter(
        (t) => !cc.has(t) && !(sdk.has(t) && (DELETE_COMPANION_ROWS[t]!.routedToCloudControlBy ?? []).length > 0)
      )
    ).toEqual([]);
  });

  it("an SDK type's row names properties its provider routes to Cloud Control (#8546)", () => {
    const providers: Record<string, { unhandledByDesign: ReadonlyMap<string, ReadonlyMap<string, string>> }> = {
      'AWS::EFS::FileSystem': new EFSProvider(),
      'AWS::RDS::DBInstance': new RDSProvider(),
    };
    for (const [type, row] of Object.entries(DELETE_COMPANION_ROWS)) {
      if (row.routedToCloudControlBy === undefined) continue;
      const byDesign = providers[type]?.unhandledByDesign.get(type);
      expect(byDesign, `${type}: add its SDK provider to this map`).toBeDefined();
      for (const property of row.routedToCloudControlBy) {
        expect(byDesign!.has(property), `${type}.${property}`).toBe(true);
      }
    }
  });
});
