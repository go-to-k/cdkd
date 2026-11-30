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
import { migrationNoEchoFedChildParameters } from '../../../src/cli/commands/import/nested-noecho.js';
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

function fed(
  synthRow: unknown,
  deployedRow: unknown = undefined,
  inherited: ReadonlySet<string> = new Set(),
  childTemplates: CloudFormationTemplate[] = []
): string[] {
  const synth = tpl(
    { ...producers, ...(synthRow !== undefined && { Child: synthRow }) },
    { Parameters: { ...parameters.Parameters, Inherited: { Type: 'String' } } }
  );
  const deployed =
    deployedRow === undefined ? undefined : tpl({ ...producers, Child: deployedRow }, parameters);
  return [
    ...migrationNoEchoFedChildParameters({
      parentSynthTemplate: synth,
      parentDeployedTemplate: deployed,
      parentInheritedNoEchoParameters: inherited,
      childLogicalId: 'Child',
      childTemplates,
    }),
  ].sort();
}

describe('the child parameters a parent row fills from a secret source (#7449)', () => {
  it.each([
    ['a NoEcho parameter', { Ref: 'Pw' }],
    ['a NoEcho parameter inside Fn::Join', { 'Fn::Join': ['-', ['a', { Ref: 'Pw' }]] }],
    ['a NoEcho parameter on either Fn::If branch', { 'Fn::If': ['C', 'plain', { Ref: 'Pw' }] }],
    ['a custom resource attribute', { 'Fn::GetAtt': ['Cr', 'Token'] }],
    ['a nested stack output', { 'Fn::GetAtt': ['Other', 'Outputs.Token'] }],
    ['an attribute echoing a NoEcho-fed property', { 'Fn::GetAtt': ['Echo', 'Value'] }],
    ['a secretsmanager dynamic reference', '{{resolve:secretsmanager:db:SecretString:pw}}'],
    ['an ssm-secure dynamic reference', 'x-{{resolve:ssm-secure:/p}}'],
  ])('names a parameter fed %s', (_label, value) => {
    expect(fed(row({ Fed: value, Open: 'plain' }))).toEqual(['Fed']);
  });

  it.each([
    ['a literal', 'plain'],
    ['a plain parameter', { Ref: 'Open' }],
    ['an ordinary attribute', { 'Fn::GetAtt': ['Plain', 'Value'] }],
    ['a nested stack attribute that is not an output', { 'Fn::GetAtt': ['Other', 'Arn'] }],
  ])('leaves a parameter fed %s', (_label, value) => {
    expect(fed(row({ Fed: value }))).toEqual([]);
  });

  it("names one only the deployed parent row fed a secret, and one only the parent's own parent fed", () => {
    expect(fed(row({ Fed: 'now-plain' }), row({ Fed: { Ref: 'Pw' } }))).toEqual(['Fed']);
    expect(fed(row({ Fed: { Ref: 'Inherited' } }))).toEqual([]);
    expect(fed(row({ Fed: { Ref: 'Inherited' } }), undefined, new Set(['Inherited']))).toEqual(['Fed']);
  });

  it('names every child parameter when the row builds its Parameters with an intrinsic, fail-closed', () => {
    const child = tpl({}, { Parameters: { A: { Type: 'String' } } });
    const deployedChild = tpl({}, { Parameters: { B: { Type: 'String' } } });
    expect(
      fed(row({ 'Fn::If': ['C', { A: 'x' }, { B: 'y' }] }), undefined, new Set(), [child, deployedChild])
    ).toEqual(['A', 'B']);
    expect(fed(row('not-a-map'), undefined, new Set(), [child])).toEqual(['A']);
    expect(fed(row({ Ref: 'Open' }), undefined, new Set(), [child])).toEqual(['A']);
  });

  it('reads nothing from a row without Parameters, or no row', () => {
    expect(fed(row(undefined))).toEqual([]);
    expect(fed(undefined)).toEqual([]);
  });

  it('reads a value too deep to walk as a secret, fail-closed', () => {
    let deep: unknown = { Ref: 'Open' };
    for (let i = 0; i < 20_000; i++) deep = [deep];
    expect(fed(row({ Fed: deep }))).toEqual(['Fed']);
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
