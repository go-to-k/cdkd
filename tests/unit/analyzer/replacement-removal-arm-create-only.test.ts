import { describe, it, expect, vi } from 'vite-plus/test';

// go-to-k/cdkd#8648 class sweep: a removal CloudFormation answers with a
// replacement that the diff planned in place. For a property the registry
// schema makes create-only, CloudFormation replaces on any change of it, a
// removal included. Generated over every create-only top-level property of
// every type in the committed snapshot, driven through the diff: each removal
// replaces, unless a REPLACEMENT_EVIDENCE row records a measured or deliberate
// non-replace verdict for that property.

vi.mock('../../../src/utils/logger.js', () => {
  const noop = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...noop, child: () => noop }) };
});

vi.mock('../../../src/provisioning/create-only-properties.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/provisioning/create-only-properties.js')
  >('../../../src/provisioning/create-only-properties.js');
  const { CREATE_ONLY_PATHS_SNAPSHOT } = await vi.importActual<
    typeof import('../../../src/provisioning/create-only-snapshot.generated.js')
  >('../../../src/provisioning/create-only-snapshot.generated.js');
  return {
    ...actual,
    getCreateOnlyPropertyPaths: async (type: string) =>
      actual.withSpecReplacementPaths(type, CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? []),
  };
});

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { REPLACEMENT_EVIDENCE } from '../../../src/analyzer/replacement-rules/evidence.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { withoutInPlaceTags } from '../../../src/provisioning/in-place-tag-types.js';
import type { StackState } from '../../../src/types/state.js';

/** Old values a removal is tried from: one of each JSON shape. */
const SAMPLES: readonly unknown[] = ['a', 7, true, ['a'], { A: 'b' }];

async function removalReplaces(type: string, key: string, sample: unknown): Promise<boolean> {
  const state = {
    version: 1,
    stackName: 'CreateOnlyRemoval',
    resources: {
      R: { physicalId: 'p-1', resourceType: type, properties: { [key]: sample }, attributes: {} },
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const changes = await new DiffCalculator().calculateDiff(state, {
    Resources: { R: { Type: type, Properties: {} } },
  });
  const pc = changes.get('R')?.propertyChanges?.find((c) => c.path === key);
  if (pc === undefined) throw new Error(`${type}#${key}: no property change`);
  return pc.requiresReplacement;
}

const population = [...CREATE_ONLY_PATHS_SNAPSHOT].flatMap(([type, paths]) =>
  withoutInPlaceTags(type, paths).filter((path) => path.length === 1).map((path) => ({ type, key: path[0]! }))
);

describe('a create-only top-level property replaces on its removal (go-to-k/cdkd#8648)', () => {
  it('reads the whole snapshot (floor, so an empty population cannot pass)', () => {
    expect(population.length).toBeGreaterThan(4000);
  });

  it('every removal replaces, or an evidence row records why not', async () => {
    const offenders: string[] = [];
    const excused = new Set<string>();
    for (const { type, key } of population) {
      const row = REPLACEMENT_EVIDENCE.get(`${type}#${key}`);
      for (const sample of SAMPLES) {
        if (await removalReplaces(type, key, sample)) continue;
        if (row !== undefined && row.verdict !== 'replace') excused.add(`${type}#${key}`);
        else offenders.push(`${type}#${key} from ${JSON.stringify(sample)}`);
      }
    }
    expect(offenders).toEqual([]);
    // The excused rows are deliberate: a Route 53 zone reference the predicate
    // compares by zone, and a Budget deviation (#7038). A new one is reviewed
    // here.
    expect([...excused].sort()).toEqual([
      'AWS::Budgets::Budget#NotificationsWithSubscribers',
      'AWS::Route53::RecordSet#HostedZoneId',
      'AWS::Route53::RecordSetGroup#HostedZoneId',
    ]);
  });
});

// The schema-mutable half of the same class: a `refused` row keeps the diff's
// `update` because an SDK provider's update() refuses the change before any
// call. A Cloud Control-routed record (an SDK-unwired property, or a sticky
// `cc-api` record) never runs that refusal: #8648's LogGroupClass reached AWS
// there and failed. Each row here is one whose CloudFormation outcome is not a
// measured replacement; a new `refused` row is reviewed against that gap
// (measure CloudFormation, and make it a replacement rule if it replaces).
describe('a refused evidence row is reviewed for the Cloud Control route (go-to-k/cdkd#8648)', () => {
  it('pins the refused rows', () => {
    const refused = [...REPLACEMENT_EVIDENCE]
      .filter(([, row]) => row.kind === 'refused')
      .map(([key]) => key)
      .sort();
    expect(refused).toEqual([
      'AWS::AppSync::GraphQLSchema#ApiId',
      'AWS::DynamoDB::GlobalTable#KeySchema',
      'AWS::Glue::Database#CatalogId',
      'AWS::Glue::Database#DatabaseInput.Name',
      'AWS::Lambda::Function#AcceleratorConfig',
    ]);
  });
});
