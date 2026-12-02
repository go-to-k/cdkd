/**
 * go-to-k/cdkd#7449: a `--migrate-from-cloudformation` import of a nested
 * child counts as `NoEcho` each child parameter its parent's row fills from a
 * secret source, as `cdkd deploy` does (`inheritedNoEchoParameters`). The
 * command wiring (overlay blocker, deployed-only id mask, positional arm, a
 * grandchild) is fenced in `import.test.ts`; this file fences the
 * classification, and the premise that keeps an attribute-sourced position
 * out of the import's positional arm.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  migrationNoEchoFedChildParameters,
  verdictsIndependentOfParameters,
} from '../../../src/cli/commands/import/nested-noecho.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));
const { resolveImportedProperties } = await import('../../../src/cli/commands/import.js');
const { getLogger } = await import('../../../src/utils/logger.js');

const tpl = (
  resources: Record<string, unknown>,
  extra: Record<string, unknown> = {}
): CloudFormationTemplate => ({ Resources: resources, ...extra }) as unknown as CloudFormationTemplate;

const row = (parameters: unknown) => ({
  Type: 'AWS::CloudFormation::Stack',
  Properties: { TemplateURL: 'u', ...(parameters !== undefined && { Parameters: parameters }) },
});

const producers = {
  Cr: { Type: 'Custom::Maker', Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:f' } },
  Other: row(undefined),
  Echo: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: { Ref: 'Pw' } } },
  Plain: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: 'public' } },
};
const parameters = {
  Parameters: { Pw: { Type: 'String', NoEcho: true }, Open: { Type: 'String' } },
};

function both(
  synthRow: unknown,
  deployedRow: unknown = undefined,
  inherited: ReadonlySet<string> = new Set(),
  childTemplates: CloudFormationTemplate[] = [],
  parentConditions?: Record<string, boolean>
): { secret: string[]; positioned: string[] } {
  const synth = tpl(
    { ...producers, ...(synthRow !== undefined && { Child: synthRow }) },
    { Parameters: { ...parameters.Parameters, Inherited: { Type: 'String' } } }
  );
  const deployed =
    deployedRow === undefined ? undefined : tpl({ ...producers, Child: deployedRow }, parameters);
  const answer = migrationNoEchoFedChildParameters({
    parentSynthTemplate: synth,
    parentDeployedTemplate: deployed,
    parentInherited: { secret: inherited, positioned: inherited },
    parentConditions,
    childLogicalId: 'Child',
    childTemplates,
  });
  return { secret: [...answer.secret].sort(), positioned: [...answer.positioned].sort() };
}

/** The `secret` set: what the child's overlay blocker and id mask read. */
const fed = (...args: Parameters<typeof both>): string[] => both(...args).secret;

describe('the child parameters a parent row fills from a secret source (#7449)', () => {
  it.each([
    ['a NoEcho parameter', { Ref: 'Pw' }, true],
    ['a NoEcho parameter inside Fn::Join', { 'Fn::Join': ['-', ['a', { Ref: 'Pw' }]] }, true],
    ['a NoEcho parameter on either Fn::If branch', { 'Fn::If': ['C', 'plain', { Ref: 'Pw' }] }, true],
    ['an attribute echoing a NoEcho-fed property', { 'Fn::GetAtt': ['Echo', 'Value'] }, true],
    // Secret, but not positioned: the deploy positions neither (review round 1).
    ['a custom resource attribute', { 'Fn::GetAtt': ['Cr', 'Token'] }, false],
    ['a nested stack output', { 'Fn::GetAtt': ['Other', 'Outputs.Token'] }, false],
    ['a secretsmanager dynamic reference', '{{resolve:secretsmanager:db:SecretString:pw}}', false],
    ['an ssm-secure dynamic reference', 'x-{{resolve:ssm-secure:/p}}', false],
  ])('names a parameter fed %s', (_label, value, positioned) => {
    expect(both(row({ Fed: value, Open: 'plain' }))).toEqual({
      secret: ['Fed'],
      positioned: positioned ? ['Fed'] : [],
    });
  });

  it.each([
    ['a literal', 'plain'],
    ['a plain parameter', { Ref: 'Open' }],
    ['an ordinary attribute', { 'Fn::GetAtt': ['Plain', 'Value'] }],
    ['a nested stack attribute that is not an output', { 'Fn::GetAtt': ['Other', 'Arn'] }],
  ])('leaves a parameter fed %s', (_label, value) => {
    expect(both(row({ Fed: value }))).toEqual({ secret: [], positioned: [] });
  });

  it("names one only the deployed parent row fed a secret, and one only the parent's own parent fed", () => {
    const fedBoth = { secret: ['Fed'], positioned: ['Fed'] };
    // Positioned off the synthesized row only, as the deploy reads its desired template.
    expect(both(row({ Fed: 'now-plain' }), row({ Fed: { Ref: 'Pw' } }))).toEqual({
      secret: ['Fed'],
      positioned: [],
    });
    expect(both(row({ Fed: { Ref: 'Inherited' } }))).toEqual({ secret: [], positioned: [] });
    expect(both(row({ Fed: { Ref: 'Inherited' } }), undefined, new Set(['Inherited']))).toEqual(fedBoth);
  });

  it("positions a parameter only from the parent's own positioned ones", () => {
    const answer = migrationNoEchoFedChildParameters({
      parentSynthTemplate: tpl({ Child: row({ FromSecret: { Ref: 'S' }, FromPositioned: { Ref: 'P' } }) }),
      parentDeployedTemplate: undefined,
      parentInherited: { secret: new Set(['S', 'P']), positioned: new Set(['P']) },
      parentConditions: undefined,
      childLogicalId: 'Child',
      childTemplates: [],
    });
    expect([...answer.secret].sort()).toEqual(['FromPositioned', 'FromSecret']);
    expect([...answer.positioned]).toEqual(['FromPositioned']);
  });

  it("positions by the parent's condition verdict, as the deploy does; a secret reads both branches", () => {
    const fedIf = row({ Fed: { 'Fn::If': ['C', { Ref: 'Pw' }, 'literal'] } });
    const secretOnly = { secret: ['Fed'], positioned: [] };
    expect(both(fedIf, undefined, new Set(), [], { C: false })).toEqual(secretOnly);
    expect(both(fedIf, undefined, new Set(), [], { C: true })).toEqual({
      secret: ['Fed'],
      positioned: ['Fed'],
    });
    // A verdict the import could not evaluate: both branches, as everywhere.
    expect(both(fedIf, undefined, new Set(), [], { Other: true })).toEqual({
      secret: ['Fed'],
      positioned: ['Fed'],
    });
  });

  it('positions no parameter only the DEPLOYED parent declared NoEcho', () => {
    const answer = migrationNoEchoFedChildParameters({
      parentSynthTemplate: tpl({ Child: row({ Fed: { Ref: 'Old' } }) }, { Parameters: { Old: { Type: 'String' } } }),
      parentDeployedTemplate: tpl({}, { Parameters: { Old: { Type: 'String', NoEcho: true } } }),
      parentInherited: { secret: new Set(), positioned: new Set() },
      parentConditions: undefined,
      childLogicalId: 'Child',
      childTemplates: [],
    });
    expect([...answer.secret]).toEqual(['Fed']);
    expect([...answer.positioned]).toEqual([]);
  });

  it('names every child parameter when the row builds its Parameters with an intrinsic, fail-closed', () => {
    const child = tpl({}, { Parameters: { A: { Type: 'String' } } });
    const deployedChild = tpl({}, { Parameters: { B: { Type: 'String' } } });
    expect(
      fed(row({ 'Fn::If': ['C', { A: 'x' }, { B: 'y' }] }), undefined, new Set(), [child, deployedChild])
    ).toEqual(['A', 'B']);
    expect(fed(row('not-a-map'), undefined, new Set(), [child])).toEqual(['A']);
    expect(fed(row({ Ref: 'Open' }), undefined, new Set(), [child])).toEqual(['A']);
    // Positioned by no guess: the deploy positions what it resolves the row to.
    expect(both(row('not-a-map'), undefined, new Set(), [child]).positioned).toEqual([]);
  });

  it('reads nothing from a row without Parameters, or no row', () => {
    expect(fed(row(undefined))).toEqual([]);
    expect(fed(undefined)).toEqual([]);
  });

  it('reads a value too deep to walk as a secret, fail-closed', () => {
    let deep: unknown = { Ref: 'Open' };
    for (let i = 0; i < 20_000; i++) deep = [deep];
    expect(both(row({ Fed: deep }))).toEqual({ secret: ['Fed'], positioned: ['Fed'] });
    // One that cannot be serialized (a cycle; no parsed template holds one).
    const cyclic: Record<string, unknown> = { Ref: 'Open' };
    const holder: Record<string, unknown> = { 'Fn::Join': ['-', [cyclic]] };
    cyclic['Self'] = holder;
    expect(fed(row({ Fed: holder }))).toEqual(['Fed']);
  });
});

/**
 * Why the import's positional arm keeps the deploy's attribute rule rather
 * than the migration's fail-closed one (#7449's second half): at import a
 * custom resource records no attributes (its `import` answers `{}`) and a
 * nested-stack row records no `Outputs.<Key>`, so a position reading either
 * holds no attribute value to mask. The custom resource's import is pinned
 * here and the nested row's record in `import.test.ts` (#7449 describe): if
 * either starts recording one, those fail, and the positional arm needs the
 * fail-closed set.
 */
describe('a position reading a custom resource or nested-stack attribute at import (#7449)', () => {
  it("a custom resource's import records no attribute", async () => {
    const { importImpl } = await import(
      '../../../src/provisioning/providers/custom-resource/response.js'
    );
    const result = await importImpl.call({} as never, {
      knownPhysicalId: 'cr-id',
    } as never);
    expect(result).toEqual({ physicalId: 'cr-id', attributes: {} });
  });

  it('holds no attribute value', async () => {
    const template = tpl({
      Cr: { Type: 'Custom::X', Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:f' } },
      Child: row(undefined),
      ReadsCr: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: { 'Fn::GetAtt': ['Cr', 'Token'] } } },
      ReadsChild: {
        Type: 'AWS::SSM::Parameter',
        Properties: { Type: 'String', Value: { 'Fn::GetAtt': ['Child', 'Outputs.Token'] } },
      },
    });
    const record = (id: string): ResourceState =>
      ({
        physicalId: `${id}-id`,
        resourceType: (template.Resources[id] as { Type: string }).Type,
        properties: structuredClone(
          (template.Resources[id] as { Properties: Record<string, unknown> }).Properties
        ),
        attributes: {},
      }) as ResourceState;
    const state = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      stackName: 's',
      region: 'us-east-1',
      resources: Object.fromEntries(
        ['Cr', 'Child', 'ReadsCr', 'ReadsChild'].map((id) => [id, record(id)])
      ),
      outputs: {},
      lastModified: 0,
    } as StackState;
    await resolveImportedProperties(state, template, 'us-east-1', {} as never, getLogger());
    // The custom resource's physical id (the resolver's warned fallback), and
    // the nested read left unresolved: neither is an attribute's value.
    expect(state.resources['ReadsCr']!.properties['Value']).toBe('Cr-id');
    expect(state.resources['ReadsChild']!.properties['Value']).toEqual({
      'Fn::GetAtt': ['Child', 'Outputs.Token'],
    });
  });
});

/**
 * ARM 4 (the observed-baseline refusal over deployed parameters): a child
 * parameter its parent fills from a secret source is never proven equal to
 * its `Default`, as a `NoEcho` one is not, so a reader of it captures no live
 * baseline (security review of #7449).
 */
describe('a parent-fed secret parameter in the deployed-parameter comparison (#7449)', () => {
  const template = tpl(
    {
      Reader: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: { Ref: 'Fed' } } },
    },
    { Parameters: { Fed: { Type: 'String', Default: 'same-value' } } }
  );
  async function refused(secret: ReadonlySet<string>): Promise<boolean> {
    const { DeployedParameters } = await import('../../../src/cli/commands/import-deployed-parameters.js');
    const state = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      stackName: 'child',
      region: 'us-east-1',
      resources: {
        Reader: {
          physicalId: '/r',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Type: 'String', Value: { Ref: 'Fed' } },
          attributes: {},
        } as ResourceState,
      },
      outputs: {},
      lastModified: 0,
    } as StackState;
    const refusals = await resolveImportedProperties(
      state,
      template,
      'us-east-1',
      {} as never,
      getLogger(),
      DeployedParameters.fromDescribeStacks([{ ParameterKey: 'Fed', ParameterValue: 'same-value' }]),
      { secret, positioned: new Set() }
    );
    return refusals.has('Reader');
  }

  it('refuses the baseline of a reader of one, and proves a plain one equal as before', async () => {
    expect(await refused(new Set(['Fed']))).toBe(true);
    expect(await refused(new Set())).toBe(false);
  });
});

describe("a nested child's condition verdicts handed to its own children (#7449)", () => {
  it('drops a verdict that reads a declared parameter, directly or through another condition', () => {
    const template = tpl(
      {},
      {
        Parameters: { Stage: { Type: 'String', Default: 'prod' } },
        Conditions: {
          Direct: { 'Fn::Equals': [{ Ref: 'Stage' }, 'dev'] },
          Through: { 'Fn::Not': [{ Condition: 'Direct' }] },
          Pseudo: { 'Fn::Equals': [{ Ref: 'AWS::Region' }, 'us-east-1'] },
          Literal: { 'Fn::Equals': ['a', 'b'] },
          // Evaluated without the stack's name (go-to-k/cdkd#7592).
          Named: { 'Fn::Equals': [{ Ref: 'AWS::StackName' }, 'x'] },
          Identified: { 'Fn::Equals': [{ Ref: 'AWS::StackId' }, 'x'] },
        },
      }
    );
    expect(
      verdictsIndependentOfParameters(template, {
        Direct: false,
        Through: true,
        Pseudo: true,
        Literal: false,
        Named: false,
        Identified: false,
      })
    ).toEqual({ Pseudo: true, Literal: false });
    expect(verdictsIndependentOfParameters(template, undefined)).toBeUndefined();
  });
});
