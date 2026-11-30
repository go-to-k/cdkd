/**
 * go-to-k/cdkd#7422 / #7431: a `--migrate-from-cloudformation` import treats
 * a value read from a `NoEcho` source as secret the same way it treats a
 * dynamic reference: a deployed-only row's printed physical id is masked when
 * its deployed properties read a `NoEcho` ATTRIBUTE (#7422), and the deployed
 * overlay is refused where the code now reads a `NoEcho` parameter or
 * attribute and the deployed template held something else, a literal
 * typically (#7431), so the literal never reaches state.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { planDeployedOnlyResources } from '../../../src/cli/commands/import/deployed-only.js';
import { importOne } from '../../../src/cli/commands/import/import-one.js';
import { getLogger } from '../../../src/utils/logger.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  deployedPropertiesBlocker,
  migrationNoEchoSources,
  overlayDeployedProperties,
  readsMigrationNoEchoSource,
} from '../../../src/cli/commands/import/deployed-properties.js';
import { readsNoEchoSource } from '../../../src/deployment/secret-redaction.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ConsoleLogger } from '../../../src/utils/logger.js';

const tpl = (
  resources: CloudFormationTemplate['Resources'],
  extra: Record<string, unknown> = {}
): CloudFormationTemplate => ({ Resources: resources, ...extra }) as CloudFormationTemplate;

const SECRET = 'hunter2-literal';

describe('the printed physical id of a deployed-only row (#7422)', () => {
  const producers = {
    Cr: { Type: 'Custom::SecretMaker', Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:f' } },
    Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'https://x/child.json' } },
    Param: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: { Ref: 'Secret' } } },
    Plain: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: 'public' } },
  };
  const synth = tpl(producers, { Parameters: { Secret: { Type: 'String', NoEcho: true } } });

  it.each([
    ['a custom resource attribute', { 'Fn::GetAtt': ['Cr', 'Name'] }],
    ['a custom resource attribute through Fn::Sub', { 'Fn::Sub': '${Cr.Name}-t' }],
    ['a nested stack output', { 'Fn::GetAtt': ['Child', 'Outputs.Name'] }],
    ['an attribute echoing a NoEcho-fed property', { 'Fn::GetAtt': ['Param', 'Value'] }],
  ])('masks an id whose deployed properties read %s', (_label, topicName) => {
    const deployed = tpl({
      ...producers,
      Gone: { Type: 'AWS::SNS::Topic', Properties: { TopicName: topicName } },
    });
    const plan = planDeployedOnlyResources(
      synth,
      deployed,
      new Map([['Gone', `arn:aws:sns:us-east-1:1:${SECRET}`]])
    );
    expect(plan.adoptable.map((r) => [r.logicalId, r.idFromSecret])).toEqual([['Gone', true]]);
  });

  it.each([
    ['an ordinary attribute', { 'Fn::GetAtt': ['Plain', 'Value'] }],
    ['a nested stack attribute that is not an output', { 'Fn::GetAtt': ['Child', 'Arn'] }],
  ])('prints the id of one reading %s', (_label, topicName) => {
    const deployed = tpl({
      ...producers,
      Gone: { Type: 'AWS::SNS::Topic', Properties: { TopicName: topicName } },
    });
    const plan = planDeployedOnlyResources(
      synth,
      deployed,
      new Map([['Gone', 'arn:aws:sns:us-east-1:1:plain']])
    );
    expect(plan.adoptable.map((r) => [r.logicalId, r.idFromSecret])).toEqual([['Gone', false]]);
  });

  it('masks a blocked row too, and survives a cycle between echoing attributes', () => {
    const deployed = tpl({
      A: { Type: 'AWS::SSM::Parameter', Properties: { Value: { 'Fn::GetAtt': ['B', 'Value'] } } },
      B: { Type: 'AWS::SSM::Parameter', Properties: { Value: { 'Fn::GetAtt': ['A', 'Value'] } } },
      Gone: {
        Type: 'AWS::SNS::Topic',
        Properties: { TopicName: { 'Fn::GetAtt': ['Cr', 'Name'] }, X: { Ref: 'Missing' } },
      },
      Cyc: { Type: 'AWS::SNS::Topic', Properties: { TopicName: { 'Fn::GetAtt': ['A', 'Value'] } } },
    });
    const plan = planDeployedOnlyResources(
      synth,
      deployed,
      new Map([
        ['Gone', SECRET],
        ['A', 'a'],
        ['B', 'b'],
        ['Cyc', 'c'],
      ])
    );
    expect(plan.blocked.find((r) => r.logicalId === 'Gone')?.idFromSecret).toBe(true);
    expect(plan.adoptable.find((r) => r.logicalId === 'Cyc')?.idFromSecret).toBe(false);
  });
});

describe('echoing attributes read through a cycle (#7422, review round 1)', () => {
  it('masks a row reading an attribute whose only route to the secret runs through an attribute read before it', () => {
    const ssm = (value: unknown) => ({ Type: 'AWS::SSM::Parameter', Properties: { Value: value } });
    const topic = (target: string) => ({
      Type: 'AWS::SNS::Topic',
      Properties: { TopicName: { 'Fn::GetAtt': [target, 'Value'] } },
    });
    const deployed = tpl({
      ReadsA: topic('A'),
      ReadsB: topic('B'),
      A: ssm({ 'Fn::Join': ['-', [{ 'Fn::GetAtt': ['B', 'Value'] }, { 'Fn::GetAtt': ['C', 'Value'] }]] }),
      B: ssm({ 'Fn::GetAtt': ['A', 'Value'] }),
      C: ssm({ Ref: 'Secret' }),
    });
    const plan = planDeployedOnlyResources(
      tpl({}, { Parameters: { Secret: { Type: 'String', NoEcho: true } } }),
      deployed,
      new Map(['ReadsA', 'ReadsB', 'A', 'B', 'C'].map((id) => [id, `${id}-${SECRET}`]))
    );
    const masked = Object.fromEntries(plan.adoptable.map((r) => [r.logicalId, r.idFromSecret]));
    expect(masked).toEqual({ ReadsA: true, ReadsB: true, A: true, B: true, C: true });
  });
});

describe('an echoing attribute either template feeds from a NoEcho source (#7422, review round 3)', () => {
  it('masks a row reading it when only the DEPLOYED row reads the source', () => {
    const parameters = { Parameters: { Secret: { Type: 'String', NoEcho: true } } };
    const plan = planDeployedOnlyResources(
      tpl({ Ssm: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'plain' } } }, parameters),
      tpl({
        Ssm: { Type: 'AWS::SSM::Parameter', Properties: { Value: { Ref: 'Secret' } } },
        Gone: { Type: 'AWS::SNS::Topic', Properties: { TopicName: { 'Fn::GetAtt': ['Ssm', 'Value'] } } },
      }),
      new Map([['Gone', SECRET]])
    );
    expect(plan.adoptable.map((r) => [r.logicalId, r.idFromSecret])).toEqual([['Gone', true]]);
  });
});

describe('the deployed overlay over a NoEcho source (#7431)', () => {
  const base = tpl(
    {
      Cr: { Type: 'Custom::SecretMaker', Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:f' } },
    },
    { Parameters: { DbPassword: { Type: 'String', NoEcho: 'true' }, Stage: { Type: 'String' } } }
  );

  it.each([
    ['a Ref', { Ref: 'DbPassword' }],
    ['a Fn::Sub', { 'Fn::Sub': 'pw=${DbPassword}' }],
    ['a Fn::Join', { 'Fn::Join': ['', ['pw=', { Ref: 'DbPassword' }]] }],
    ['an Fn::GetAtt', { 'Fn::GetAtt': ['Cr', 'Password'] }],
  ])('refuses %s to a NoEcho source where CloudFormation deployed a literal, naming the path only', (_label, synthValue) => {
    const reason = deployedPropertiesBlocker(
      { Env: { PASSWORD: SECRET } },
      { Env: { PASSWORD: synthValue } },
      base,
      base
    );
    expect(reason).toBe(
      'the synthesized properties read a NoEcho value at Env.PASSWORD where the deployed ones hold something else'
    );
    expect(reason).not.toContain(SECRET);
  });

  it('admits the same NoEcho read on both sides, and a non-NoEcho parameter read', () => {
    expect(
      deployedPropertiesBlocker(
        { Env: { PASSWORD: { Ref: 'DbPassword' } }, Name: 'old' },
        { Env: { PASSWORD: { Ref: 'DbPassword' } }, Name: 'new' },
        base,
        base
      )
    ).toBeUndefined();
    expect(
      deployedPropertiesBlocker({ Env: { STAGE: 'dev' } }, { Env: { STAGE: { Ref: 'Stage' } } }, base, base)
    ).toBeUndefined();
    // Added by the code since the last deploy: the record lacks it, so no
    // deployed value is recorded there, and the next deploy sends it.
    expect(
      deployedPropertiesBlocker(
        { Env: {} },
        { Env: { PASSWORD: { 'Fn::GetAtt': ['Cr', 'Password'] } } },
        base,
        base
      )
    ).toBeUndefined();
  });

  it.each([
    ['a moved list element', { L: ['a', { Ref: 'DbPassword' }] }, { L: [SECRET] }, 'L'],
    ['a numeric literal', { Pin: { Ref: 'DbPassword' } }, { Pin: 1234 }, 'Pin'],
    [
      'a parent of another kind',
      { Config: { Password: { Ref: 'DbPassword' } } },
      { Config: `password=${SECRET}` },
      'Config',
    ],
    [
      'a renamed key',
      { Variables: { PASSWORD_V2: { Ref: 'DbPassword' } } },
      { Variables: { PASSWORD: SECRET } },
      'Variables.PASSWORD_V2',
    ],
  ])('refuses %s whose deployed literal the code now reads from a NoEcho source', (_label, synthBag, deployedBag, path) => {
    const reason = deployedPropertiesBlocker(deployedBag, synthBag, base, base);
    expect(reason).toBe(
      `the synthesized properties read a NoEcho value at ${path} where the deployed ones hold something else`
    );
  });

  it.each([
    [
      'an edited Fn::Join around the same custom resource attribute',
      { Url: { 'Fn::Join': ['', ['https://', { 'Fn::GetAtt': ['Cr', 'Endpoint'] }, '/v1']] } },
      { Url: { 'Fn::Join': ['', ['https://', { 'Fn::GetAtt': ['Cr', 'Endpoint'] }, '/v2']] } },
    ],
    [
      'another NoEcho read',
      { V: { 'Fn::GetAtt': ['CrOld', 'Value'] } },
      { V: { 'Fn::GetAtt': ['Cr', 'Value'] } },
    ],
    ['a read of an ordinary parameter', { V: { Ref: 'Stage' } }, { V: { Ref: 'DbPassword' } }],
    [
      'a NoEcho read added beside an edited sibling literal',
      { Variables: { MODE: 'v1' } },
      { Variables: { MODE: 'v2', EP: { 'Fn::GetAtt': ['Cr', 'Endpoint'] } } },
    ],
  ])('admits %s where the code now reads a NoEcho source: no literal to record', (_label, deployedBag, synthBag) => {
    const deployed = tpl(
      {
        ...base.Resources,
        CrOld: { Type: 'Custom::SecretMaker', Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:f' } },
      },
      { Parameters: (base as unknown as { Parameters: unknown }).Parameters }
    );
    expect(deployedPropertiesBlocker(deployedBag, synthBag, base, deployed, new Set(['CrOld']))).toBeUndefined();
  });

  it('still refuses a dynamic reference inside a NoEcho read the code added', () => {
    expect(
      deployedPropertiesBlocker(
        { Env: {} },
        { Env: { X: { 'Fn::Sub': '{{resolve:secretsmanager:s}}-${DbPassword}' } } },
        base,
        base
      )
    ).toBe(
      'the synthesized properties hold a dynamic reference at Env.X.Fn::Sub where the deployed ones do not'
    );
  });

  it('reads a bag too deep to walk as a NoEcho source (fail-closed)', () => {
    let deep: unknown = { Ref: 'Stage' };
    for (let i = 0; i < 20000; i++) deep = { 'Fn::Join': ['', [deep]] };
    const sources = migrationNoEchoSources(base, base);
    expect(() => readsNoEchoSource(deep, sources)).toThrow(RangeError);
    expect(readsMigrationNoEchoSource(deep, sources)).toBe(true);
    expect(deployedPropertiesBlocker({ N: SECRET }, { N: deep }, base, base)).toBe(
      'the synthesized properties read a NoEcho value at N where the deployed ones hold something else'
    );
  });

  it('refuses a deployed literal nested deeper than the literal scan reads (fail-closed)', () => {
    let deployedValue: unknown = SECRET;
    for (let i = 0; i < 300; i++) deployedValue = { 'Fn::Join': ['', [deployedValue]] };
    expect(
      deployedPropertiesBlocker(
        { N: deployedValue },
        { N: { 'Fn::Join': ['', [{ Ref: 'DbPassword' }]] } },
        base,
        base
      )
    ).toBe('the synthesized properties read a NoEcho value at N where the deployed ones hold something else');
  });

  it('refuses a literal beside a NoEcho read in a deployed object where the code reads the source', () => {
    expect(
      deployedPropertiesBlocker(
        { V: { A: { Ref: 'DbPassword' }, B: SECRET } },
        { V: { 'Fn::Sub': '${DbPassword}' } },
        base,
        base
      )
    ).toBe('the synthesized properties read a NoEcho value at V where the deployed ones hold something else');
  });

  it('refuses a deployed bag too deep to scan even when the synthesized one is too', () => {
    let deployedValue: unknown = SECRET;
    let synthValue: unknown = { Ref: 'DbPassword' };
    for (let i = 0; i < 300; i++) {
      deployedValue = { 'Fn::Join': ['', [deployedValue]] };
      synthValue = { 'Fn::Join': ['', [synthValue]] };
    }
    expect(deployedPropertiesBlocker({ N: deployedValue }, { N: synthValue }, base, base)).toBe(
      'the synthesized properties read a NoEcho value at N where the deployed ones hold something else'
    );
  });

  it.each([
    [
      'a NoEcho read one level below a shifted list element',
      { Environment: [{ Name: 'PW', Value: SECRET }] },
      { Environment: [{ Name: 'MODE', Value: 'x' }, { Name: 'PW', Value: { Ref: 'DbPassword' } }] },
      'Environment',
    ],
    [
      'a NoEcho read one level below a renamed key',
      { Config: { Legacy: { Password: SECRET } } },
      { Config: { Inner: { Password: { Ref: 'DbPassword' } } } },
      'Config.Inner',
    ],
    [
      'an added NoEcho read beside a deleted literal key (cannot be told from a rename)',
      { Env: { OLD: 'v1-value' } },
      { Env: { NEW: { 'Fn::GetAtt': ['Child', 'Outputs.X'] } } },
      'Env.NEW',
    ],
    [
      'a computed attribute name where a literal was deployed',
      { V: SECRET },
      { V: { 'Fn::GetAtt': ['Plain', { Ref: 'Stage' }] } },
      'V',
    ],
    [
      'a second read of a source the list already reads, where a literal was deployed',
      { Environment: [{ Name: 'PW', Value: { Ref: 'DbPassword' } }, { Name: 'PW2', Value: SECRET }] },
      { Environment: [{ Name: 'PW', Value: { Ref: 'DbPassword' } }, { Name: 'PW2', Value: { Ref: 'DbPassword' } }] },
      'Environment',
    ],
    [
      'a source read moved to where a literal was deployed, in a list of one length',
      { L: [{ A: SECRET }, { B: { Ref: 'DbPassword' } }] },
      { L: [{ A: { Ref: 'DbPassword' } }, { B: 'y' }] },
      'L.0.A',
    ],
  ])('refuses %s (orchestrator review)', (_label, deployedBag, synthBag, path) => {
    const withChild = tpl(
      {
        ...base.Resources,
        Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'https://x/c.json' } },
      },
      { Parameters: (base as unknown as { Parameters: unknown }).Parameters }
    );
    expect(deployedPropertiesBlocker(deployedBag, synthBag, withChild, withChild)).toBe(
      `the synthesized properties read a NoEcho value at ${path} where the deployed ones hold something else`
    );
  });

  it.each([
    [
      'a literal dropped from an Fn::Join around the same attribute',
      { TopicName: { 'Fn::Join': ['', ['old-', { 'Fn::GetAtt': ['Cr', 'Arn'] }]] } },
      { TopicName: { 'Fn::Join': ['', [{ 'Fn::GetAtt': ['Cr', 'Arn'] }]] } },
    ],
    [
      'a NoEcho read prepended to a list whose literal the code still spells',
      { L: ['x'] },
      { L: [{ 'Fn::GetAtt': ['Cr', 'Arn'] }, 'x'] },
    ],
    [
      'a tag reading a NoEcho attribute prepended to unchanged tags',
      { Tags: [{ Key: 'a', Value: 'b' }] },
      { Tags: [{ Key: 'k', Value: { 'Fn::GetAtt': ['Cr', 'V'] } }, { Key: 'a', Value: 'b' }] },
    ],
    [
      'an added read beside a deleted literal key whose value the code spells elsewhere',
      { Env: { OLD: 'kept-value' } },
      { Env: { NEW: { 'Fn::GetAtt': ['Cr', 'V'] } }, Description: 'kept-value' },
    ],
  ])('admits %s (orchestrator review)', (_label, deployedBag, synthBag) => {
    expect(deployedPropertiesBlocker(deployedBag, synthBag, base, base)).toBeUndefined();
  });

  it("keeps a nested-stack row's synthesized Parameters, warned, when the deployed row passed a literal", () => {
    const row = (password: unknown) => ({
      Type: 'AWS::CloudFormation::Stack',
      Properties: { TemplateURL: 'https://x/child.json', Parameters: { Password: password } },
    });
    const synth = tpl({ Child: row({ Ref: 'DbPassword' }) }, {
      Parameters: { DbPassword: { Type: 'String', NoEcho: true } },
    });
    const deployed = tpl({ Child: row(SECRET) });
    const warn = vi.fn();
    const out = overlayDeployedProperties(
      synth,
      deployed,
      { warn, info: vi.fn(), debug: vi.fn() } as unknown as ConsoleLogger,
      'S'
    );
    expect(out.template.Resources['Child']).toEqual(synth.Resources['Child']);
    expect(out.overlaid.has('Child')).toBe(false);
    expect(JSON.stringify(out.template)).not.toContain(SECRET);
    const text = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toContain('read a NoEcho value at Parameters.Password');
    expect(text).not.toContain(SECRET);
  });
});

describe("a failed import of a deployed-only row whose id reads a secret (#7422, security review)", () => {
  const failing = (overrideReadsSecret: boolean, id = `arn:aws:sns:us-east-1:111111111111:${SECRET}`) => {
    const registry = {
      hasProvider: () => true,
      getProviderFor: () => ({
        provider: {
          import: () => {
            throw new Error(`Topic ${id.split(':').pop()} does not exist (${id})`);
          },
        },
        provisionedBy: 'sdk',
      }),
    } as unknown as ProviderRegistry;
    return importOne({
      logicalId: 'Gone',
      resource: { Type: 'AWS::SNS::Topic', Properties: {} },
      stackName: 'S',
      region: 'us-east-1',
      providerRegistry: registry,
      override: id,
      overrides: new Map(),
      overrideFromCloudFormation: true,
      overrideReadsSecret,
    });
  };

  it.each([['an ARN', undefined], ['a bare name', `${SECRET}-topic`]])("masks the id (%s), and the name an ARN ends in, in AWS's error text", async (_label, id) => {
    const error = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
    const row = await failing(true, id);
    const printed = error.mock.calls.map((c) => String(c[0])).join('\n');
    expect(row.outcome).toBe('failed');
    expect(printed).toContain('Failed to import Gone');
    expect(printed).not.toContain(SECRET);
    expect(row.reason).not.toContain(SECRET);
  });

  it('prints it for a row whose id reads no secret', async () => {
    const error = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
    const row = await failing(false);
    expect(error.mock.calls.map((c) => String(c[0])).join('\n')).toContain(SECRET);
    expect(row.reason).toContain(SECRET);
  });
});
