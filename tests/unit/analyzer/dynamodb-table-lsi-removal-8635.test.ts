import { describe, it, expect, vi } from 'vite-plus/test';

// go-to-k/cdkd#8635: CloudFormation REPLACES an `AWS::DynamoDB::Table` whose
// declared `LocalSecondaryIndexes` list is removed (new physical id,
// UPDATE_COMPLETE), as it does for an `AWS::DynamoDB::GlobalTable` (#5489).
// Before, the Table rule listed the property as updateable, so the diff
// planned an in-place update that Cloud Control refused ("Cannot update LSI
// for the table") and the SDK provider's update() refused too. Driven through
// the whole diff, then the stateful-replacement guard the deploy runs before
// a replacement.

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
import { refuseStatefulPropertyReplacement } from '../../../src/deployment/deploy-engine/update-replace/preflight.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

const TABLE = 'AWS::DynamoDB::Table';

const LSI = [
  {
    IndexName: 'lsi1',
    KeySchema: [
      { AttributeName: 'pk', KeyType: 'HASH' },
      { AttributeName: 'lsk', KeyType: 'RANGE' },
    ],
    Projection: { ProjectionType: 'KEYS_ONLY' },
  },
];
const LSI_INCLUDE = [
  { ...LSI[0], Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: ['a'] } },
];

const BASE = {
  TableName: 'cdkd-lsi-8635',
  BillingMode: 'PAY_PER_REQUEST',
  KeySchema: [
    { AttributeName: 'pk', KeyType: 'HASH' },
    { AttributeName: 'sk', KeyType: 'RANGE' },
  ],
};
const ATTRS = [
  { AttributeName: 'pk', AttributeType: 'S' },
  { AttributeName: 'sk', AttributeType: 'S' },
];
const ATTRS_WITH_LSK = [...ATTRS, { AttributeName: 'lsk', AttributeType: 'S' }];

const withLsi = (lsi: unknown): Record<string, unknown> => ({
  ...BASE,
  AttributeDefinitions: ATTRS_WITH_LSK,
  LocalSecondaryIndexes: lsi,
});
const withoutLsi: Record<string, unknown> = { ...BASE, AttributeDefinitions: ATTRS };

async function diff(
  before: Record<string, unknown>,
  after: Record<string, unknown>
): Promise<ResourceChange> {
  const state: StackState = {
    version: 1,
    stackName: 'Lsi8635',
    resources: {
      Table: { physicalId: 'cdkd-lsi-8635', resourceType: TABLE, properties: before, attributes: {} },
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const changes = await new DiffCalculator().calculateDiff(state, {
    Resources: { Table: { Type: TABLE, Properties: after } },
  });
  const change = changes.get('Table');
  if (change === undefined) throw new Error('no change for Table');
  return change;
}

const lsiChange = (change: ResourceChange) =>
  change.propertyChanges?.find((c) => c.path === 'LocalSecondaryIndexes');

describe('AWS::DynamoDB::Table LocalSecondaryIndexes removal (go-to-k/cdkd#8635)', () => {
  it('replaces the table when the declared list is removed with its attribute', async () => {
    const change = await diff(withLsi(LSI), withoutLsi);
    expect(lsiChange(change)?.requiresReplacement).toBe(true);
    // The dropped sort-key attribute alone never replaces.
    expect(
      change.propertyChanges?.find((c) => c.path === 'AttributeDefinitions')?.requiresReplacement
    ).toBe(false);
  });

  it('replaces the table when the declared list becomes []', async () => {
    const change = await diff(withLsi(LSI), withLsi([]));
    expect(lsiChange(change)?.requiresReplacement).toBe(true);
  });

  it.each([
    ['added to a table without one', withoutLsi, withLsi(LSI)],
    ['changed', withLsi(LSI), withLsi(LSI_INCLUDE)],
  ])(
    'keeps an LSI list %s an update, which the provider refuses (#5354)',
    async (_label, before, after) => {
      const change = await diff(before, after);
      expect(lsiChange(change)?.requiresReplacement).toBe(false);
    }
  );

  it('still needs --force-stateful-recreation for the replacement', async () => {
    const before = withLsi(LSI);
    const change = await diff(before, withoutLsi);
    const record = {
      physicalId: 'cdkd-lsi-8635',
      resourceType: TABLE,
      properties: before,
      observedProperties: before,
      attributes: {},
      dependencies: [],
      provisionedBy: 'cc-api',
    } as unknown as ResourceState;
    const guard = (forceStatefulRecreation: boolean): void =>
      refuseStatefulPropertyReplacement(
        { forceStatefulRecreation, replace: false, stackRegion: 'us-east-1' },
        {
          change,
          currentProps: before,
          currentResource: record,
          logicalId: 'Table',
          oldResourceType: TABLE,
          resourceType: TABLE,
          typeChanged: false,
        }
      );
    let refusal: unknown;
    try {
      guard(false);
    } catch (error) {
      refusal = error;
    }
    expect((refusal as { code?: string } | undefined)?.code).toBe('STATEFUL_REPLACE_BLOCKED');
    // The integ arm (dynamodb-gsi-update Phase L2) greps this phrase.
    expect((refusal as Error).message).toContain(
      'requires replacement (immutable property changed: LocalSecondaryIndexes'
    );
    expect(() => guard(true)).not.toThrow();
  });
});
