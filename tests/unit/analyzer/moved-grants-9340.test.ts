/** go-to-k/cdkd#9340: what each kind of producer change means for a permission that reads it. */
import { describe, expect, it } from 'vite-plus/test';
import { settleMovedGrants } from '../../../src/analyzer/moved-grants.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
const NARROW = '10.0.0.0/8';
const OPEN = '0.0.0.0/0';
const read = (attribute: string) => ({ 'Fn::GetAtt': ['Source', attribute] });
const rule = (CidrIp: unknown, Description: unknown = 'd') => ({ IpProtocol: '-1', CidrIp, Description });

function resolveOver(value: unknown, records: Readonly<Record<string, ResourceState>>): unknown {
  if (Array.isArray(value)) return value.map((item) => resolveOver(item, records));
  if (value === null || typeof value !== 'object') return value;
  const get = (value as Bag)['Fn::GetAtt'] as [string, string] | undefined;
  if (get) return records[get[0]]?.attributes?.[get[1]];
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveOver(v, records)]));
}

async function settle(args: {
  type?: string;
  attribute?: string;
  /** What the attribute serves in the record. */
  served?: unknown;
  row?: Partial<PropertyChange>;
  after?: unknown;
  rules?: unknown[];
  before?: unknown[];
  resolve?: (value: unknown, records: Readonly<Record<string, ResourceState>>) => unknown;
  unknownCondition?: boolean;
}) {
  const { type = 'AWS::SSM::Parameter', attribute = 'Value', after = OPEN, served = NARROW } = args;
  const rules = args.rules ?? [rule(read(attribute))];
  const before = args.before ?? [rule(NARROW)];
  const changes: ResourceChange[] = [
    {
      logicalId: 'Source',
      changeType: 'UPDATE',
      resourceType: type,
      desiredProperties: { Value: after },
      propertyChanges: [
        { path: 'Value', oldValue: NARROW, newValue: after, requiresReplacement: false, ...args.row },
      ],
    },
    {
      logicalId: 'Sg',
      changeType: 'UPDATE',
      resourceType: 'AWS::EC2::SecurityGroup',
      desiredProperties: { SecurityGroupIngress: rules },
      propertyChanges: [
        {
          path: 'SecurityGroupIngress',
          oldValue: before,
          newValue: rules,
          requiresReplacement: false,
          inPlacePropagated: true,
        },
      ],
    },
  ];
  const { changes: plan, unjudged } = await settleMovedGrants({
    changes: new Map(changes.map((c) => [c.logicalId, c])),
    records: {
      Source: {
        physicalId: 'source',
        resourceType: type,
        properties: { Value: NARROW },
        attributes: { [attribute]: served },
      },
    } as Record<string, ResourceState>,
    template: {
      Resources: { Source: { Type: type, Properties: { Value: after } } },
    } as unknown as CloudFormationTemplate,
    resolve: async (value, records) => (args.resolve ?? resolveOver)(value, records),
    readsUnknownCondition: () => args.unknownCondition === true,
  });
  return {
    row: plan.find((c) => c.logicalId === 'Sg')!.propertyChanges![0]!,
    unjudged: (unjudged.get('Sg') ?? []).map(({ path, mayWiden }) => ({ path, mayWiden })),
  };
}
const LEFT = [{ path: 'SecurityGroupIngress', mayWiden: true }];

describe('settleMovedGrants', () => {
  it('judges the value the producer will serve', async () => {
    const { row, unjudged } = await settle({});
    expect(row.newValue).toEqual([rule(OPEN)]);
    expect(row.inPlacePropagated).toBeUndefined();
    expect(unjudged).toEqual([]);
  });

  it('takes the new value only where the template reads it, keeping a masked sibling', async () => {
    const { row } = await settle({
      rules: [rule(read('Value'), { Ref: 'Secret' })],
      before: [rule(NARROW, '***')],
      resolve: (value, records) =>
        JSON.parse(JSON.stringify(resolveOver(value, records)).replace('{"Ref":"Secret"}', '"plain"')),
    });
    expect(row.newValue).toEqual([rule(OPEN, '***')]);
  });

  it('leaves an attribute that does not serve the property to the deploy', async () => {
    const { row, unjudged } = await settle({ served: '10.0.0.0/8 (normalized)' });
    expect(row.inPlacePropagated).toBe(true);
    expect(unjudged).toEqual(LEFT);
  });

  it('leaves a custom resource to the deploy, even an attribute named like its property', async () => {
    expect((await settle({ type: 'Custom::Cidr' })).unjudged).toEqual(LEFT);
  });

  it('leaves a value it cannot resolve to the deploy', async () => {
    const { unjudged } = await settle({
      resolve: (value, records) => {
        if (Array.isArray(value)) throw new Error('no answer');
        return resolveOver(value, records);
      },
    });
    expect(unjudged).toEqual(LEFT);
  });

  it('leaves a computed attribute name and an unsettled condition to the deploy', async () => {
    const computed = [rule({ 'Fn::GetAtt': ['Source', { Ref: 'Which' }] })];
    expect((await settle({ rules: computed })).unjudged).toEqual(LEFT);
    expect((await settle({ unknownCondition: true })).unjudged).toEqual(LEFT);
  });

  it('judges an undeclared attribute late when updated in place, never when replaced', async () => {
    expect((await settle({ attribute: 'Other' })).unjudged).toEqual(LEFT);
    expect((await settle({ attribute: 'Other', served: [NARROW] })).unjudged).toEqual(LEFT);
    const named = await settle({ attribute: 'Other', served: 'sg-0123456789abcdef0' });
    expect(named.unjudged).toEqual([{ path: 'SecurityGroupIngress', mayWiden: false }]);
    const replaced = await settle({ attribute: 'Other', row: { requiresReplacement: true } });
    expect(replaced.unjudged).toEqual([]);
    expect(replaced.row.inPlacePropagated).toBe(true);
  });

  it('fails closed on a masked value that changed, not on one that cannot be compared', async () => {
    const changed = await settle({ row: { maskedExpressionChanged: true } });
    expect(changed.row.maskedExpressionChanged).toBe(true);
    const promoted = await settle({ row: { noEchoPromoted: true } });
    expect(promoted.row.inPlacePropagated).toBe(true);
    expect(promoted.unjudged).toEqual([]);
  });
});
