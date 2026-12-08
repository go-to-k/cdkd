import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DescribeTableCommand } from '@aws-sdk/client-dynamodb';

/**
 * go-to-k/cdkd#7872: every capacity struct of `AWS::DynamoDB::GlobalTable`
 * whose removal CloudFormation refuses while the table stays PROVISIONED is
 * refused by cdkd before any AWS call. CloudFormation A/B (us-east-1,
 * 2026-12-08, #7683 batch 7): an emptied index read, replica-index read, index
 * write auto-scaling and table read were each refused by CloudFormation and
 * applied by cdkd (index read set to cdkd's default 5, index write
 * auto-scaling deregistered). The rows measured MATCH (SeedCapacity removals)
 * and the on-demand `{}` rows keep working.
 */

const { mockSend, mockAutoScalingSend, warnSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  mockAutoScalingSend: vi.fn(),
  warnSpy: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('@aws-sdk/client-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-dynamodb')>();
  return {
    ...actual,
    DynamoDBClient: vi.fn((cfg: { region?: string } | undefined) => ({
      send: mockSend,
      config: { region: () => Promise.resolve(cfg?.region ?? 'us-east-1') },
    })),
  };
});

vi.mock('@aws-sdk/client-application-auto-scaling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-application-auto-scaling')>();
  return {
    ...actual,
    ApplicationAutoScalingClient: vi.fn(() => ({ send: mockAutoScalingSend })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';

import {
  CAPACITY_REMOVAL_STRUCTS,
  capacityRemovalRefusal,
} from '../../../src/provisioning/providers/dynamodb-globaltable/capacity-removal.js';

type Rec = Record<string, unknown>;

const TABLE = 'capacity-removal-table';
const REGION = 'us-east-1';
const SCALING = {
  MinCapacity: 1,
  MaxCapacity: 5,
  TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
  SeedCapacity: 2,
};
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** The batch-7 `prov` template: every capacity struct declared. */
const PROVISIONED: Rec = {
  TableName: TABLE,
  BillingMode: 'PROVISIONED',
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  AttributeDefinitions: [
    { AttributeName: 'pk', AttributeType: 'S' },
    { AttributeName: 'gpk', AttributeType: 'S' },
  ],
  StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
  WriteProvisionedThroughputSettings: { WriteCapacityAutoScalingSettings: SCALING },
  ReadProvisionedThroughputSettings: { ReadCapacityUnits: 3 },
  GlobalSecondaryIndexes: [
    {
      IndexName: 'gsi1',
      KeySchema: [{ AttributeName: 'gpk', KeyType: 'HASH' }],
      Projection: { ProjectionType: 'ALL' },
      WriteProvisionedThroughputSettings: { WriteCapacityAutoScalingSettings: SCALING },
      ReadProvisionedThroughputSettings: { ReadCapacityUnits: 4 },
    },
  ],
  Replicas: [
    {
      Region: REGION,
      // A table-level read block needs settings replication (go-to-k/cdkd#2762).
      GlobalTableSettingsReplicationMode: 'ENABLED',
      ReadProvisionedThroughputSettings: { ReadCapacityAutoScalingSettings: SCALING },
      GlobalSecondaryIndexes: [
        { IndexName: 'gsi1', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 6 } },
      ],
    },
  ],
};

/**
 * Where a struct's capacity may come from instead (the declaration a removed
 * block falls back to; an emptied table or index block is refused even then,
 * measured, pinned below), removed from both sides of the generated case so
 * the struct alone carries the capacity.
 */
const FALLBACK: Partial<Record<keyof typeof CAPACITY_REMOVAL_STRUCTS, string>> = {
  ReadProvisionedThroughputSettings: 'Replicas[].ReadProvisionedThroughputSettings',
  'Replicas[].ReadProvisionedThroughputSettings': 'ReadProvisionedThroughputSettings',
  'GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings':
    'Replicas[].GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings',
  'Replicas[].GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings':
    'GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings',
};

/** The parent object and key of a schema path, `[]` read as the first entry. */
function locate(bag: Rec, path: string): [Rec, string] {
  const segments = path.split('.');
  let node: Rec = bag;
  for (const segment of segments.slice(0, -1)) {
    const key = segment.replace(/\[\]$/, '');
    const next = node[key];
    node = (segment.endsWith('[]') ? (next as Rec[])[0] : next) as Rec;
  }
  return [node, segments[segments.length - 1]!.replace(/\[\]$/, '')];
}
const setAt = (bag: Rec, path: string, value: unknown): Rec => {
  const [parent, key] = locate(bag, path);
  parent[key] = value;
  return bag;
};
const deleteAt = (bag: Rec, path: string): Rec => {
  const [parent, key] = locate(bag, path);
  delete parent[key];
  return bag;
};

describe('capacityRemovalRefusal population (#7872)', () => {
  const schema = JSON.parse(
    readFileSync('tests/fixtures/cfn-schemas/AWS-DynamoDB-GlobalTable.json', 'utf8')
  ) as { propertyShapes: Record<string, string> };

  it('has a row for every *ProvisionedThroughputSettings struct of the schema fixture', () => {
    const structs = Object.keys(schema.propertyShapes)
      .filter((path) => /(^|\.)\w*ProvisionedThroughputSettings$/.test(path))
      .sort();
    expect(structs.length).toBeGreaterThan(0);
    expect(Object.keys(CAPACITY_REMOVAL_STRUCTS).sort()).toEqual(structs);
  });

  describe.each(Object.keys(CAPACITY_REMOVAL_STRUCTS) as Array<keyof typeof CAPACITY_REMOVAL_STRUCTS>)(
    '%s',
    (path) => {
      const previous = (): Rec => {
        const bag = clone(PROVISIONED);
        const fallback = FALLBACK[path];
        return fallback === undefined ? bag : deleteAt(bag, fallback);
      };

      it.each([
        ['left empty', (bag: Rec) => setAt(bag, path, {})],
        ['removed', (bag: Rec) => deleteAt(bag, path)],
      ])('%s on a table that stays PROVISIONED is refused, naming the struct', (_label, edit) => {
        const refusal = capacityRemovalRefusal(edit(previous()), previous(), undefined, REGION);
        expect(refusal).toMatch(/ProvisionedThroughputSettings/);
        expect(refusal).toMatch(/PAY_PER_REQUEST|ReadCapacityAutoScalingSettings/);
      });

      it('left empty in a switch to PAY_PER_REQUEST is no refusal', () => {
        const desired = setAt(previous(), path, {});
        desired['BillingMode'] = 'PAY_PER_REQUEST';
        expect(capacityRemovalRefusal(desired, previous(), undefined, REGION)).toBeUndefined();
      });

      it('left empty in a switch from PAY_PER_REQUEST is no removal from a PROVISIONED table', () => {
        const recorded = previous();
        recorded['BillingMode'] = 'PAY_PER_REQUEST';
        const desired = setAt(previous(), path, {});
        // The table-level rules (#2762 / #7538) predate the switch guard and keep their scope.
        const tableLevel = !path.includes('[]');
        expect(capacityRemovalRefusal(desired, recorded, undefined, REGION) === undefined).toBe(
          !tableLevel
        );
      });

      it('left empty on a create (no recorded side) is no refusal', () => {
        expect(
          capacityRemovalRefusal(setAt(previous(), path, {}), undefined, undefined, REGION)
        ).toBeUndefined();
      });

      it('an unchanged template is no refusal', () => {
        expect(capacityRemovalRefusal(previous(), previous(), undefined, REGION)).toBeUndefined();
      });
    }
  );
});

describe('capacityRemovalRefusal: the batch-7 measured rows (#7872)', () => {
  const previous = (): Rec => clone(PROVISIONED);
  // Each row's own template: the replica index read rides on gsi1 with no
  // index-level read, as in the `prov2` stack.
  const prov2 = (): Rec => deleteAt(previous(), 'GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings');

  it.each<[string, () => Rec, (bag: Rec) => Rec, RegExp]>([
    [
      'GlobalSecondaryIndexes.*.ReadProvisionedThroughputSettings {} (the replica index declares its own)',
      () => setAt(previous(), 'Replicas[].GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings', { ReadCapacityAutoScalingSettings: SCALING }),
      (bag) => setAt(bag, 'GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings', {}),
      /^GlobalSecondaryIndexes gsi1: ReadProvisionedThroughputSettings no longer declares/,
    ],
    [
      'Replicas.*.GlobalSecondaryIndexes.*.ReadProvisionedThroughputSettings {}',
      prov2,
      (bag) => setAt(bag, 'Replicas[].GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings', {}),
      /^Replicas\[\]\.GlobalSecondaryIndexes us-east-1\/gsi1: /,
    ],
    [
      'GlobalSecondaryIndexes.*.WriteProvisionedThroughputSettings {}',
      previous,
      (bag) => setAt(bag, 'GlobalSecondaryIndexes[].WriteProvisionedThroughputSettings', {}),
      /^GlobalSecondaryIndexes gsi1: WriteProvisionedThroughputSettings cannot be removed/,
    ],
    [
      'ReadProvisionedThroughputSettings {} (every replica declares its own)',
      previous,
      (bag) => setAt(bag, 'ReadProvisionedThroughputSettings', {}),
      /^ReadProvisionedThroughputSettings no longer declares a read capacity/,
    ],
  ])('%s is refused, as CloudFormation refuses it', (_label, base, edit, says) => {
    expect(capacityRemovalRefusal(edit(base()), base(), undefined, REGION)).toMatch(says);
  });

  it.each<[string, (bag: Rec) => Rec]>([
    ['the table write SeedCapacity', (bag) => deleteAt(bag, 'WriteProvisionedThroughputSettings.WriteCapacityAutoScalingSettings.SeedCapacity')],
    ['the index write SeedCapacity', (bag) => deleteAt(bag, 'GlobalSecondaryIndexes[].WriteProvisionedThroughputSettings.WriteCapacityAutoScalingSettings.SeedCapacity')],
    ['the replica read SeedCapacity', (bag) => deleteAt(bag, 'Replicas[].ReadProvisionedThroughputSettings.ReadCapacityAutoScalingSettings.SeedCapacity')],
  ])('removing %s stays accepted (measured MATCH)', (_label, edit) => {
    expect(capacityRemovalRefusal(edit(previous()), previous(), undefined, REGION)).toBeUndefined();
  });

  it('the replica index SeedCapacity removal stays accepted (measured MATCH)', () => {
    const base = (): Rec =>
      setAt(previous(), 'Replicas[].GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings', {
        ReadCapacityAutoScalingSettings: SCALING,
      });
    const desired = deleteAt(
      base(),
      'Replicas[].GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings.ReadCapacityAutoScalingSettings.SeedCapacity'
    );
    expect(capacityRemovalRefusal(desired, base(), undefined, REGION)).toBeUndefined();
  });

  it('the on-demand {} rows of a PAY_PER_REQUEST table are no capacity removal', () => {
    const onDemand = (): Rec => ({
      ...clone(PROVISIONED),
      BillingMode: 'PAY_PER_REQUEST',
      WriteProvisionedThroughputSettings: undefined,
      ReadProvisionedThroughputSettings: undefined,
      WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 100 },
      ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 100 },
    });
    const desired = onDemand();
    desired['WriteOnDemandThroughputSettings'] = {};
    desired['ReadOnDemandThroughputSettings'] = {};
    expect(capacityRemovalRefusal(desired, onDemand(), undefined, REGION)).toBeUndefined();
  });

  it('a cross-region replica index read removed is refused even beside an index-level read, which reaches the deploy region only', () => {
    const twoRegions = (): Rec => {
      const bag = previous();
      (bag['Replicas'] as Rec[]).push({
        Region: 'us-west-2',
        ReadProvisionedThroughputSettings: { ReadCapacityUnits: 2 },
        GlobalSecondaryIndexes: [
          { IndexName: 'gsi1', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 7 } },
        ],
      });
      return bag;
    };
    const desired = twoRegions();
    delete ((desired['Replicas'] as Rec[])[1]!['GlobalSecondaryIndexes'] as Rec[])[0]![
      'ReadProvisionedThroughputSettings'
    ];
    expect(capacityRemovalRefusal(desired, twoRegions(), undefined, REGION)).toMatch(
      /^Replicas\[\]\.GlobalSecondaryIndexes us-west-2\/gsi1: /
    );
    // The region-free pre-flight cannot tell, and leaves it to update().
    expect(capacityRemovalRefusal(desired, twoRegions())).toBeUndefined();
  });

  it('an index literal WriteCapacityUnits (cdkd extension) removed is refused like its auto-scaling', () => {
    const literal = (): Rec =>
      setAt(previous(), 'GlobalSecondaryIndexes[].WriteProvisionedThroughputSettings', {
        WriteCapacityUnits: 3,
      });
    const desired = setAt(literal(), 'GlobalSecondaryIndexes[].WriteProvisionedThroughputSettings', {});
    expect(capacityRemovalRefusal(desired, literal(), undefined, REGION)).toMatch(
      /^GlobalSecondaryIndexes gsi1: WriteProvisionedThroughputSettings cannot be removed/
    );
  });

  it.each<[string, (bag: Rec) => Rec]>([
    [
      'the index read removed while every replica index declares its own',
      (bag) => deleteAt(bag, 'GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings'),
    ],
    [
      'the replica index read removed while the index declares its own',
      (bag) => deleteAt(bag, 'Replicas[].GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings'),
    ],
    [
      'the whole index dropped',
      (bag) => {
        bag['GlobalSecondaryIndexes'] = [];
        (bag['Replicas'] as Rec[])[0]!['GlobalSecondaryIndexes'] = [];
        return bag;
      },
    ],
  ])('%s is no refusal', (_label, edit) => {
    expect(capacityRemovalRefusal(edit(previous()), previous(), undefined, REGION)).toBeUndefined();
  });
});

describe('DynamoDBGlobalTableProvider.update capacity removals (#7872)', () => {
  let provider: DynamoDBGlobalTableProvider;

  beforeEach(() => {
    mockSend.mockReset();
    mockAutoScalingSend.mockReset();
    warnSpy.mockReset();
    provider = new DynamoDBGlobalTableProvider();
    mockSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DescribeTableCommand) {
        return { Table: { TableName: TABLE, TableStatus: 'ACTIVE' } };
      }
      return {};
    });
    mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
  });

  it.each<[string, string]>([
    ['GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings', 'GlobalSecondaryIndexes gsi1'],
    ['GlobalSecondaryIndexes[].WriteProvisionedThroughputSettings', 'GlobalSecondaryIndexes gsi1'],
    ['ReadProvisionedThroughputSettings', 'ReadProvisionedThroughputSettings no longer'],
  ])('%s left empty is refused before any AWS call', async (path, says) => {
    // cdkd refuses a table-level read beside a replica's own on its own
    // (go-to-k/cdkd#2762), so the table-level case declares the read once.
    const previous = (): Rec =>
      path === 'ReadProvisionedThroughputSettings'
        ? deleteAt(clone(PROVISIONED), 'Replicas[].ReadProvisionedThroughputSettings')
        : clone(PROVISIONED);
    const desired = setAt(previous(), path, {});
    await expect(
      provider.update('T', TABLE, 'AWS::DynamoDB::GlobalTable', desired, previous())
    ).rejects.toThrow(new RegExp(`T: ${says}.*Nothing was applied to the table`));
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockAutoScalingSend).not.toHaveBeenCalled();
  });

  it.each([
    ['a rollback revert', { replayingState: true }],
    ['drift --revert', { desiredFromAwsReadback: true }],
  ])('%s (a state-borne bag) is not refused: it has no template to fix', async (_label, context) => {
    const desired = setAt(
      clone(PROVISIONED),
      'GlobalSecondaryIndexes[].WriteProvisionedThroughputSettings',
      {}
    );
    let thrown: unknown;
    try {
      await provider.update(
        'T',
        TABLE,
        'AWS::DynamoDB::GlobalTable',
        desired,
        clone(PROVISIONED),
        context as never
      );
    } catch (error) {
      thrown = error;
    }
    expect(String(thrown ?? '')).not.toMatch(/cannot be removed from an index/);
    expect(mockSend).toHaveBeenCalled();
  });

  it('a replica index read left empty with no index-level read is refused before any write', async () => {
    const previous = deleteAt(clone(PROVISIONED), 'GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings');
    const desired = setAt(
      clone(previous),
      'Replicas[].GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings',
      {}
    );
    await expect(
      provider.update('T', TABLE, 'AWS::DynamoDB::GlobalTable', desired, previous)
    ).rejects.toThrow(/T: Replicas\[\]\.GlobalSecondaryIndexes us-east-1\/gsi1: .*Nothing was applied to the table/);
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockAutoScalingSend).not.toHaveBeenCalled();
  });
});
