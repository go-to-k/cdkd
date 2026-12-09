import { describe, it, expect } from 'vite-plus/test';
import { findUnwrittenCreateOnlyRefusals } from '../../../src/cli/commands/diff-recursive.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#2790 — `cdkd diff` says which replacement rows `cdkd deploy`
 * refuses with `CREATE_ONLY_DROP_NEEDS_REPLACEMENT`, through the engine's own
 * predicate (`unwrittenCreateOnlyReplacement`).
 */
describe('findUnwrittenCreateOnlyRefusals', () => {
  const TYPE = 'AWS::EC2::Subnet';
  const DECLARED = { VpcId: 'vpc-1', CidrBlock: '10.0.0.0/24', OutpostArn: 'arn:aws:outposts:us-east-1:123456789012:outpost/op-1' };

  function change(replacing: Array<[string, unknown]>): ResourceChange {
    return {
      logicalId: 'MySubnet',
      changeType: 'UPDATE',
      resourceType: TYPE,
      desiredProperties: DECLARED,
      currentProperties: DECLARED,
      propertyChanges: replacing.map(([path, newValue]) => ({
        path,
        oldValue: undefined,
        newValue,
        requiresReplacement: true,
      })),
    };
  }

  function record(extra: Partial<ResourceState> = {}): ResourceState {
    return {
      physicalId: 'subnet-1',
      resourceType: TYPE,
      properties: DECLARED,
      provisionedBy: 'sdk',
      acceptedCreateOnlyDrops: ['OutpostArn'],
      ...extra,
    };
  }

  const ROW = change([['OutpostArn', 'arn:aws:outposts:us-east-1:123456789012:outpost/op-1']]);

  it('labels a row whose only replacement driver is a named, unchanged key', async () => {
    const reasons = await findUnwrittenCreateOnlyRefusals(new Map([['MySubnet', ROW]]), {
      MySubnet: record(),
    });
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain('MySubnet (AWS::EC2::Subnet)');
    expect(reasons[0]).toContain('CREATE_ONLY_DROP_NEEDS_REPLACEMENT');
    expect(reasons[0]).toContain('OutpostArn');
  });

  it.each([
    ['an imported record (no evidence)', { acceptedCreateOnlyDrops: undefined }],
    ['a cc-api record', { provisionedBy: 'cc-api' as const }],
    ['a record of another type', { resourceType: 'AWS::EC2::VPC' }],
  ])('does not label %s', async (_label, extra) => {
    expect(
      await findUnwrittenCreateOnlyRefusals(new Map([['MySubnet', ROW]]), { MySubnet: record(extra) })
    ).toEqual([]);
  });

  it('names every route-driving key in the keep list, an un-allowed sibling drop included', async () => {
    const row: ResourceChange = {
      ...ROW,
      desiredProperties: { ...DECLARED, EnableLniAtDeviceIndex: 1 },
      propertyChanges: [
        ...ROW.propertyChanges!,
        { path: 'EnableLniAtDeviceIndex', oldValue: undefined, newValue: 1, requiresReplacement: false },
      ],
    };
    const reasons = await findUnwrittenCreateOnlyRefusals(new Map([['MySubnet', row]]), {
      MySubnet: record(),
    });
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain(
      '--prefer-sdk-route AWS::EC2::Subnet:EnableLniAtDeviceIndex,AWS::EC2::Subnet:OutpostArn changes nothing'
    );
  });

  it('does not label a row another property also replaces', async () => {
    const row = change([
      ['OutpostArn', 'arn:aws:outposts:us-east-1:123456789012:outpost/op-1'],
      ['CidrBlock', '10.0.1.0/24'],
    ]);
    expect(
      await findUnwrittenCreateOnlyRefusals(new Map([['MySubnet', row]]), { MySubnet: record() })
    ).toEqual([]);
  });

  it('does not label a row whose value the template changed', async () => {
    const row = change([['OutpostArn', 'arn:aws:outposts:us-east-1:123456789012:outpost/op-2']]);
    expect(
      await findUnwrittenCreateOnlyRefusals(new Map([['MySubnet', row]]), { MySubnet: record() })
    ).toEqual([]);
  });

  it('ignores a row with no record', async () => {
    expect(await findUnwrittenCreateOnlyRefusals(new Map([['MySubnet', ROW]]), {})).toEqual([]);
  });
});
