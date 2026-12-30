/**
 * go-to-k/cdkd#9761: every write-only top-level list on a type Cloud Control updates has a verdict
 * for an entry taken out of it: a removal step, a review, or a warning to the user.
 */
import { describe, expect, it } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CFN_REFUSED_PROPERTY_SHAPES,
  PROPERTY_SHAPES,
} from '../../../src/provisioning/property-shape.generated.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { hasNoCloudControlHandlers } from '../../../src/provisioning/unsupported-types.js';
import { LIST_ENTRY_REMOVALS } from '../../../src/provisioning/cloud-control/list-entry-removals.js';
import {
  REQUEST_ONLY_LISTS,
  REVIEWED_LIST_SHRINKS,
  UNREVIEWED_LIST_SHRINKS,
} from '../../../src/provisioning/cloud-control/list-shrink-verdicts.js';

const { updateActions } = JSON.parse(
  readFileSync(resolve(__dirname, '../../fixtures/cfn-update-handler-actions.json'), 'utf8')
) as { updateActions: Record<string, unknown[]> };

const isTop = (path: readonly string[], key: string) => path.length === 1 && path[0] === key;

function isList(type: string, key: string): boolean {
  return [PROPERTY_SHAPES, CFN_REFUSED_PROPERTY_SHAPES].some((shapes) => {
    const node = (JSON.parse(shapes.get(type) ?? '{}') as Record<string, { $?: unknown }>)[key];
    return node?.$ === 'array';
  });
}

const population = [...WRITE_ONLY_PATHS_SNAPSHOT]
  .filter(([type]) => !hasNoCloudControlHandlers(type) && (updateActions[type]?.length ?? 0) > 0)
  .flatMap(([type, paths]) =>
    paths
      .filter((path) => path.length === 1 && isList(type, path[0]!))
      .filter((path) => !(CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).some((c) => isTop(c, path[0]!)))
      .map((path) => `${type} ${path[0]}`)
  )
  .sort();

const rows = (table: ReadonlyMap<string, readonly string[]>) =>
  [...table].flatMap(([type, keys]) => keys.map((key) => `${type} ${key}`));
const steps = rows(new Map([...LIST_ENTRY_REMOVALS].map(([t, r]) => [t, r.properties])));
const unreviewed = rows(UNREVIEWED_LIST_SHRINKS);
const decided = [...steps, ...Object.keys(REVIEWED_LIST_SHRINKS), ...REQUEST_ONLY_LISTS, ...unreviewed];

describe('entries taken out of a write-only list (#9761)', () => {
  it('sees the measured lists, so the population is not vacuous', () => {
    expect(population.length).toBeGreaterThanOrEqual(55);
    expect(population).toEqual(
      expect.arrayContaining([
        'AWS::RAM::ResourceShare ResourceArns',
        'AWS::PaymentCryptography::Key ReplicationRegions',
        'AWS::CloudFormation::StackSet StackInstancesGroup',
      ])
    );
  });

  it('gives each list exactly one verdict', () => {
    expect(
      population.filter((row) => !decided.includes(row)),
      'measure what CloudFormation and cdkd do with an entry taken out, then add a LIST_ENTRY_REMOVALS step or a review; never add it to UNREVIEWED_LIST_SHRINKS unmeasured without saying so in the PR'
    ).toEqual([]);
    expect(decided.filter((row) => !population.includes(row))).toEqual([]);
    expect(decided.length).toBe(new Set(decided).size);
  });

  it('the unreviewed lists only shrink', () => {
    expect(unreviewed.length).toBe(52);
  });
});
