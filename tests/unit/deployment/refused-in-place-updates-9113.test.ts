/** go-to-k/cdkd#9113: an update CloudFormation fails is refused at the plan, not mid-deploy. */
import { describe, expect, it } from 'vite-plus/test';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { REPLACEMENT_EVIDENCE } from '../../../src/analyzer/replacement-rules/evidence.js';
import { deployRefusalWarnings } from '../../../src/cli/commands/diff-recursive/refusals.js';
import { planCannotSettle } from '../../../src/deployment/deploy-engine/deploy-flow/plan-checks.js';
import { REFUSED_IN_PLACE_UPDATES } from '../../../src/deployment/refused-in-place-update-rows.js';
import { findRefusedInPlaceUpdates } from '../../../src/deployment/refused-in-place-updates.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const key = (name: string) => [{ AttributeName: name, KeyType: 'HASH' }];

const CASES = [
  {
    type: 'AWS::DynamoDB::GlobalTable',
    property: 'KeySchema',
    evidence: 'KeySchema',
    before: { KeySchema: key('a'), BillingMode: 'PAY_PER_REQUEST' },
    after: { KeySchema: key('b'), BillingMode: 'PAY_PER_REQUEST' },
    stateful: true,
    liftedByReplace: true,
  },
  {
    type: 'AWS::DynamoDB::GlobalTable',
    property: 'LocalSecondaryIndexes',
    evidence: undefined,
    before: { KeySchema: key('a') },
    after: { KeySchema: key('a'), LocalSecondaryIndexes: [{ IndexName: 'i', KeySchema: key('a') }] },
    stateful: true,
    liftedByReplace: true,
  },
  ...(
    [
      ['UsernameAttributes', undefined, ['email']],
      ['AliasAttributes', ['email'], ['phone_number']],
      ['UsernameConfiguration', { CaseSensitive: true }, { CaseSensitive: false }],
      ['Schema', [{ Name: 'c', AttributeDataType: 'String' }], [{ Name: 'c', AttributeDataType: 'Number' }]],
    ] as const
  ).map(([property, a, b]) => ({
    type: 'AWS::Cognito::UserPool',
    property,
    evidence: undefined,
    before: { UserPoolName: 'n', ...(a !== undefined && { [property]: a }) },
    after: { UserPoolName: 'n', [property]: b },
    stateful: true,
    liftedByReplace: true,
  })),
  {
    type: 'AWS::AppSync::GraphQLSchema',
    property: 'ApiId',
    evidence: 'ApiId',
    before: { ApiId: 'one', Definition: 'x' },
    after: { ApiId: 'two', Definition: 'x' },
    stateful: false,
    liftedByReplace: true,
  },
  {
    type: 'AWS::Glue::Database',
    property: 'CatalogId',
    evidence: 'CatalogId',
    before: { CatalogId: '111111111111', DatabaseInput: { Name: 'p' } },
    after: { CatalogId: '222222222222', DatabaseInput: { Name: 'p' } },
    stateful: true,
    liftedByReplace: true,
  },
  {
    type: 'AWS::Glue::Database',
    property: 'DatabaseInput',
    evidence: 'DatabaseInput.Name',
    before: { CatalogId: '111111111111', DatabaseInput: { Name: 'p' } },
    after: { CatalogId: '111111111111', DatabaseInput: { Name: 'e' } },
    stateful: true,
    liftedByReplace: true,
  },
  {
    type: 'AWS::Lambda::Function',
    property: 'AcceleratorConfig',
    evidence: 'AcceleratorConfig',
    before: { AcceleratorConfig: { AcceleratorMemorySize: 1 }, Role: 'r' },
    after: { Role: 'r' },
    stateful: false,
    liftedByReplace: false,
  },
];

type Bag = Record<string, unknown>;

/** `P` is a parameter and `Other` a deployed resource, as the real resolver would answer. */
const resolved = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(resolved);
  if (typeof value !== 'object' || value === null) return value;
  const bag = value as Bag;
  if (bag['Ref'] === 'P') return 'new';
  if (bag['Ref'] === 'AWS::NoValue') return undefined;
  if ('Fn::GetAtt' in bag) return 'two';
  return Object.fromEntries(
    Object.entries(bag).flatMap(([k, v]) => {
      const r = resolved(v);
      return r === undefined ? [] : [[k, r]];
    })
  );
};

async function plan(type: string, before: Bag, after: Bag, extra: Bag = {}, recordExtra: Bag = {}) {
  const record = {
    physicalId: 'p',
    resourceType: type,
    properties: before,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
    ...recordExtra,
  } as unknown as ResourceState;
  const state = {
    version: 19,
    stackName: 'S',
    region: 'us-east-1',
    resources: { R: record },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const template = {
    Resources: { R: { Type: type, Properties: after, ...extra } },
  } as unknown as CloudFormationTemplate;
  const changes = await new DiffCalculator().calculateDiff(state, template, (v: unknown) =>
    Promise.resolve(resolved(v))
  );
  return { changes, stateResources: state.resources, template };
}

const find = (
  planned: Awaited<ReturnType<typeof plan>>,
  flags: { replace?: boolean; force?: boolean; exempt?: ReadonlySet<string>; cc?: boolean } = {}
) =>
  findRefusedInPlaceUpdates({
    ...planned,
    stackRegion: 'us-east-1',
    routesToCloudControl: () => flags.cc === true,
    cannotSettle: planCannotSettle,
    replace: flags.replace === true,
    forceStatefulRecreation: flags.force === true,
    ...(flags.exempt && { exempt: flags.exempt }),
  });

describe('updates refused in place (go-to-k/cdkd#9113)', () => {
  it('covers every property the evidence records as refused', () => {
    const refused = [...REPLACEMENT_EVIDENCE]
      .filter(([, { kind }]) => kind === 'refused')
      .map(([id]) => id)
      .sort();
    expect(CASES.flatMap((c) => (c.evidence ? [`${c.type}#${c.evidence}`] : [])).sort()).toEqual(refused);
    const rows = [...REFUSED_IN_PLACE_UPDATES].flatMap(([type, list]) =>
      list.map(({ property }) => `${type}#${property}`)
    );
    expect(rows).toEqual(expect.arrayContaining(CASES.map((c) => `${c.type}#${c.property}`)));
  });

  it.each(CASES)('$type $evidence is refused without flags', async (c) => {
    const hits = await find(await plan(c.type, c.before, c.after));
    expect(hits.map(({ property }) => property)).toEqual([c.property]);
    expect(hits[0]!.message.includes('--force-stateful-recreation')).toBe(c.stateful);
    expect(hits[0]!.message.includes('--replace')).toBe(c.liftedByReplace);
  });

  it.each(CASES)('$type $evidence: what each flag lifts', async (c) => {
    const planned = await plan(c.type, c.before, c.after);
    expect(await find(planned, { force: true })).toHaveLength(1);
    expect(await find(planned, { replace: true })).toHaveLength(
      c.liftedByReplace && !c.stateful ? 0 : 1
    );
    expect(await find(planned, { replace: true, force: true })).toHaveLength(c.liftedByReplace ? 0 : 1);
    expect(await find(planned, { exempt: new Set(['R']) })).toEqual([]);
    expect(await find(planned, { cc: true })).toEqual([]);
  });

  it.each(CASES)('$type $evidence: diff and validate preview it', async (c) => {
    const { changes, stateResources, template } = await plan(c.type, c.before, c.after);
    const uncertain = new Set<string>();
    const reasons = await deployRefusalWarnings(changes, stateResources, {
      template,
      ccRouteUnavailableReason: undefined,
      conditionSettled: () => true,
      stackRegion: 'us-east-1',
      uncertain,
    });
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain(c.property);
    expect(uncertain.size).toBe(0);
  });

  it('lets --replace through on a stateful resource whose old copy is retained', async () => {
    const c = CASES[0];
    const planned = await plan(c.type, c.before, c.after, { UpdateReplacePolicy: 'Retain' });
    expect(await find(planned)).toHaveLength(1);
    expect(await find(planned, { replace: true })).toEqual([]);
  });

  it('says that recorded deletion protection stops the replacement', async () => {
    const c = CASES[0];
    const Replicas = [{ Region: 'us-east-1', DeletionProtectionEnabled: true }];
    const [hit] = await find(await plan(c.type, { ...c.before, Replicas }, { ...c.after, Replicas }));
    expect(hit!.message).toContain('DeletionProtectionEnabled');
  });

  it.each([
    ['an unrelated change', 'AWS::DynamoDB::GlobalTable', { KeySchema: key('a'), BillingMode: 'PROVISIONED' }],
    ['an unsettled value', 'AWS::DynamoDB::GlobalTable', { KeySchema: key('{{resolve:ssm:/k}}'), BillingMode: 'PAY_PER_REQUEST' }],
  ])('does not refuse %s', async (_name, type, after) => {
    expect(await find(await plan(type, CASES[0].before, after))).toEqual([]);
  });

  const DB = 'AWS::Glue::Database';
  it.each<[string, string, Bag, Bag, number]>([
    ['a name equal to the physical id but not to the record', DB, { DatabaseInput: { Name: 'old' } }, { DatabaseInput: { Name: 'p' } }, 0],
    ['a name differing only in case', DB, { DatabaseInput: { Name: 'x' } }, { DatabaseInput: { Name: 'P' } }, 0],
    ['a name added to a generated one', DB, { DatabaseInput: {} }, { DatabaseInput: { Name: 'mine' } }, 1],
    ['a declared name removed', DB, { DatabaseInput: { Name: 'p' } }, { DatabaseInput: { Description: 'd' } }, 0],
    ['a rename beside an unsettled description', DB, { DatabaseInput: { Name: 'p' } }, { DatabaseInput: { Name: 'q', Description: '{{resolve:ssm:/d}}' } }, 1],
    ['an unusable recorded catalog', DB, { CatalogId: '' }, { CatalogId: '222222222222' }, 0],
    ['a catalog declared over the default', DB, {}, { CatalogId: '222222222222' }, 0],
    ['a rename whose recorded name is a secret reference', DB, { DatabaseInput: { Name: '{{resolve:ssm:/old}}' } }, { DatabaseInput: { Name: 'q' } }, 1],
    ['a catalog change beside a name the physical id lacks', DB, { DatabaseInput: { Name: 'q' } }, { DatabaseInput: { Name: 'q' }, CatalogId: '222222222222' }, 1],
    ['a custom attribute added', 'AWS::Cognito::UserPool', { Schema: [{ Name: 'c', Mutable: true }] }, { Schema: [{ Mutable: 'true', Name: 'c' }, { Name: 'd' }] }, 0],
    ['a reordered attribute list', 'AWS::Cognito::UserPool', { AliasAttributes: ['email', 'phone_number'], UserPoolName: 'a' }, { AliasAttributes: ['phone_number', 'email'], UserPoolName: 'b' }, 0],
    ['a key named by a parameter', 'AWS::DynamoDB::GlobalTable', { KeySchema: key('a') }, { KeySchema: [{ AttributeName: { Ref: 'P' }, KeyType: 'HASH' }] }, 1],
    ['an API read from a deployed resource', 'AWS::AppSync::GraphQLSchema', { ApiId: 'one' }, { ApiId: { 'Fn::GetAtt': ['Other', 'ApiId'] } }, 1],
    ['the same API read from a deployed resource', 'AWS::AppSync::GraphQLSchema', { ApiId: 'two', Definition: 'a' }, { ApiId: { 'Fn::GetAtt': ['Other', 'ApiId'] }, Definition: 'b' }, 0],
    ['a name from a parameter', DB, { DatabaseInput: { Name: 'p' } }, { DatabaseInput: { Name: { Ref: 'P' } } }, 1],
    ['a removal through NoValue', 'AWS::Lambda::Function', { AcceleratorConfig: { AcceleratorMemorySize: 1 } }, { AcceleratorConfig: { Ref: 'AWS::NoValue' } }, 1],
    ['a removal of a masked config', 'AWS::Lambda::Function', { AcceleratorConfig: { AcceleratorMemorySize: '***' }, Role: 'r' }, { Role: 'r' }, 1],
    ['an added attribute beside another boolean spelling', 'AWS::Cognito::UserPool', { Schema: [{ Name: 'c', Mutable: true }] }, { Schema: [{ Name: 'c', Mutable: 'True' }, { Name: 'd' }] }, 0],
    ['an added attribute beside an upper-case boolean', 'AWS::Cognito::UserPool', { Schema: [{ Name: 'c', Mutable: true }] }, { Schema: [{ Name: 'c', Mutable: 'TRUE' }, { Name: 'd' }] }, 0],
    ['a removed key', 'AWS::DynamoDB::GlobalTable', { KeySchema: key('a') }, { BillingMode: 'PROVISIONED' }, 1],
    ['a key the record lacks', 'AWS::DynamoDB::GlobalTable', { BillingMode: 'PROVISIONED' }, { KeySchema: key('a') }, 1],
  ])('%s', async (_name, type, before, after, refused) => {
    expect(await find(await plan(type, before, after))).toHaveLength(refused);
  });

  it('never lets --replace through for a removed key: the create needs one', async () => {
    const planned = await plan('AWS::DynamoDB::GlobalTable', { KeySchema: key('a') }, { BillingMode: 'PROVISIONED' });
    expect(await find(planned, { replace: true, force: true })).toHaveLength(1);
  });

  it('does not refuse a DeletionPolicy change alone', async () => {
    const bag = { DatabaseInput: { Name: 'q' } };
    expect(await find(await plan(DB, bag, bag, { DeletionPolicy: 'Retain' }))).toEqual([]);
  });

  it('never prints a schema attribute name', async () => {
    const [hit] = await find(
      await plan('AWS::Cognito::UserPool', { Schema: [{ Name: 'CANARY' }] }, { Schema: [{ Name: 'x' }] })
    );
    expect(hit!.message).toContain('Schema');
    expect(hit!.message).not.toContain('CANARY');
  });

  it('asks for the key back when it is removed', async () => {
    const [hit] = await find(
      await plan('AWS::DynamoDB::GlobalTable', { KeySchema: key('a') }, { BillingMode: 'PROVISIONED' })
    );
    expect(hit!.message).toContain('Restore the deployed KeySchema');
    expect(hit!.message).not.toContain('logical ID');
  });

  it('says a retained table keeps its name, and asks for no data-loss flag', async () => {
    const c = CASES[0];
    const planned = await plan(c.type, c.before, c.after, { UpdateReplacePolicy: 'Retain' });
    const [hit] = await find(planned);
    expect(hit!.message).toContain('change the physical name the template declares, or declare one');
    expect(hit!.message).not.toContain('--force-stateful-recreation');
  });

  it.each([
    ['sdk', 1],
    ['cc-api', 0],
  ] as const)('the preview follows a route to %s', async (provisionedBy, refused) => {
    const c = CASES[0];
    const { changes, stateResources, template } = await plan(c.type, c.before, c.after, {}, { provisionedBy: 'cc-api' });
    const reasons = await deployRefusalWarnings(changes, stateResources, {
      template,
      createRouteOf: (() => ({ provisionedBy })) as never,
      ccRouteUnavailableReason: undefined,
      conditionSettled: () => true,
      stackRegion: 'us-east-1',
    });
    expect(reasons).toHaveLength(refused);
  });
});
