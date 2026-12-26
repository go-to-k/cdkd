/**
 * go-to-k/cdkd#9426: AWS answers an undeclared `CheckpointVersion.IsLatest` from the versions beside
 * the checkpoint, so an `AWS::Glue::SchemaVersion` the same deploy creates after the schema clears
 * it. Drift must not report that, nor `--revert` send it, while a moved checkpoint still reports.
 */
import { describe, expect, it } from 'vite-plus/test';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  SIBLING_DERIVED_MEMBERS,
  withSiblingDerivedMembersLive,
} from '../../../src/provisioning/cloud-control/late-service-defaults.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;

const TYPE = 'AWS::Glue::Schema';
const read = (versionNumber: number, isLatest: boolean): Bag => ({
  Name: 'orders',
  Compatibility: 'NONE',
  CheckpointVersion: { IsLatest: isLatest, VersionNumber: versionNumber },
});
const declaring = (checkpoint?: Bag): Bag => ({
  Name: 'orders',
  Compatibility: 'NONE',
  ...(checkpoint && { CheckpointVersion: checkpoint }),
});

const pathsOf = async (baseline: Bag, aws: Bag, properties: Bag): Promise<string[]> => {
  const resource: ResourceState = {
    physicalId: 'arn:aws:glue:us-east-1:111111111111:schema/r/orders',
    resourceType: TYPE,
    properties,
    observedProperties: baseline,
    provisionedBy: 'cc-api',
  };
  const changes = await computeDriftChanges({
    resource,
    logicalId: 'Sc',
    provider: new CloudControlProvider(),
    comparisonBaseline: baseline,
    aws,
    resolvePrincipalUniqueId: async () => undefined,
  });
  return changes.map(({ path }) => path);
};

describe('a Glue schema checkpoint beside later versions', () => {
  it.each([
    ['nothing', declaring()],
    ['the checkpoint number', declaring({ VersionNumber: 1 })],
  ])('reports nothing when the template declares %s', async (_what, properties) => {
    expect(await pathsOf(read(1, true), read(1, false), properties)).toEqual([]);
    expect(await pathsOf(read(1, false), read(1, true), properties)).toEqual([]);
  });

  it('reports a checkpoint moved outside cdkd by its number alone', async () => {
    expect(await pathsOf(read(1, true), read(2, false), declaring())).toEqual([
      'CheckpointVersion.VersionNumber',
    ]);
    expect(await pathsOf(read(1, false), read(2, true), declaring())).toEqual([
      'CheckpointVersion.VersionNumber',
    ]);
  });

  it('still compares a declared IsLatest', async () => {
    expect(await pathsOf(read(1, true), read(1, false), declaring({ IsLatest: true }))).toEqual([
      'CheckpointVersion.IsLatest',
    ]);
  });

  it("gives --revert's desired bag the live flag, so the patch leaves it alone", async () => {
    const pair = await new CloudControlProvider().canonicalizeDriftPair(
      TYPE,
      read(1, false),
      read(2, true),
      declaring()
    );
    expect(pair.baseline).toEqual(read(1, true));
  });
});

describe('every sibling-derived member', () => {
  const rows = [...SIBLING_DERIVED_MEMBERS].flatMap(([type, paths]) =>
    paths.map((path) => [type, path] as const)
  );
  const nest = (path: readonly string[], value: unknown): Bag =>
    path.reduceRight<unknown>((inner, key) => ({ [key]: inner }), value) as Bag;

  it.each(rows)('%s %j follows AWS only when both sides hold it and nothing declares it', (type, path) => {
    const values = [true, false, undefined];
    for (const held of values) {
      for (const live of values) {
        for (const declared of values) {
          const baseline = held === undefined ? { A: 1 } : nest(path, held);
          const out = withSiblingDerivedMembersLive(
            type,
            baseline,
            live === undefined ? {} : nest(path, live),
            declared === undefined ? {} : nest(path, declared)
          );
          const follows =
            declared === undefined && held !== undefined && live !== undefined && held !== live;
          if (follows) expect(out).toEqual(nest(path, live));
          else expect(out).toBe(baseline);
        }
      }
    }
  });

  it('leaves another type alone', () => {
    const baseline = read(1, true);
    expect(withSiblingDerivedMembersLive('AWS::Glue::Registry', baseline, read(1, false), {})).toBe(
      baseline
    );
  });
});
