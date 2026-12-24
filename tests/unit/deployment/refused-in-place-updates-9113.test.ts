/** go-to-k/cdkd#9113: an update CloudFormation fails is refused at the plan, not mid-deploy. */
import { describe, expect, it } from 'vite-plus/test';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { REPLACEMENT_EVIDENCE } from '../../../src/analyzer/replacement-rules/evidence.js';
import { deployRefusalWarnings } from '../../../src/cli/commands/diff-recursive/refusals.js';
import { planCannotSettle } from '../../../src/deployment/deploy-engine/deploy-flow/plan-checks.js';
import {
  findRefusedInPlaceUpdates,
  REFUSED_IN_PLACE_UPDATES,
} from '../../../src/deployment/refused-in-place-updates.js';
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
    before: { CatalogId: '111111111111', DatabaseInput: { Name: 'd' } },
    after: { CatalogId: '222222222222', DatabaseInput: { Name: 'd' } },
    stateful: true,
    liftedByReplace: true,
  },
  {
    type: 'AWS::Glue::Database',
    property: 'DatabaseInput',
    evidence: 'DatabaseInput.Name',
    before: { CatalogId: '111111111111', DatabaseInput: { Name: 'd' } },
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
] as const;

type Bag = Record<string, unknown>;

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
    Promise.resolve(v)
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
  it('covers exactly the properties the evidence records as refused', () => {
    const refused = [...REPLACEMENT_EVIDENCE]
      .filter(([, { kind }]) => kind === 'refused')
      .map(([id]) => id)
      .sort();
    expect(CASES.map((c) => `${c.type}#${c.evidence}`).sort()).toEqual(refused);
    const rows = [...REFUSED_IN_PLACE_UPDATES].flatMap(([type, list]) =>
      list.map(({ property }) => `${type}#${property}`)
    );
    expect(CASES.map((c) => `${c.type}#${c.property}`).sort()).toEqual(rows.sort());
  });

  it.each(CASES)('$type $evidence is refused without flags', async (c) => {
    const hits = find(await plan(c.type, c.before, c.after));
    expect(hits.map(({ property }) => property)).toEqual([c.property]);
    expect(hits[0]!.message.includes('--force-stateful-recreation')).toBe(c.stateful);
    expect(hits[0]!.message.includes('--replace')).toBe(c.liftedByReplace);
  });

  it.each(CASES)('$type $evidence: what each flag lifts', async (c) => {
    const planned = await plan(c.type, c.before, c.after);
    expect(find(planned, { force: true })).toHaveLength(1);
    expect(find(planned, { replace: true })).toHaveLength(
      c.liftedByReplace && !c.stateful ? 0 : 1
    );
    expect(find(planned, { replace: true, force: true })).toHaveLength(c.liftedByReplace ? 0 : 1);
    expect(find(planned, { exempt: new Set(['R']) })).toEqual([]);
    expect(find(planned, { cc: true })).toEqual([]);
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
    expect(find(planned)).toHaveLength(1);
    expect(find(planned, { replace: true })).toEqual([]);
  });

  it('says that recorded deletion protection stops the replacement', async () => {
    const c = CASES[0];
    const Replicas = [{ Region: 'us-east-1', DeletionProtectionEnabled: true }];
    const [hit] = find(await plan(c.type, { ...c.before, Replicas }, { ...c.after, Replicas }));
    expect(hit!.message).toContain('DeletionProtectionEnabled');
  });

  it.each([
    ['an unrelated change', 'AWS::DynamoDB::GlobalTable', { KeySchema: key('a'), BillingMode: 'PROVISIONED' }],
    ['an unsettled value', 'AWS::DynamoDB::GlobalTable', { KeySchema: key('{{resolve:ssm:/k}}'), BillingMode: 'PAY_PER_REQUEST' }],
  ])('does not refuse %s', async (_name, type, after) => {
    expect(find(await plan(type, CASES[0].before, after))).toEqual([]);
  });

  it('does not refuse a database name that differs only in case', async () => {
    const planned = await plan(
      'AWS::Glue::Database',
      { DatabaseInput: { Name: 'Db' } },
      { DatabaseInput: { Name: 'db' } }
    );
    expect(find(planned)).toEqual([]);
  });
});
