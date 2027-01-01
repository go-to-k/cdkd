/**
 * A template expanded with stand-in values deploys as the one CloudFormation expands with the real
 * values: inside `Fn::ToJsonString`, where every value holds a quote and a backslash
 * (go-to-k/cdkd#9909), and beside a macro that acts on the types it reads (go-to-k/cdkd#9910).
 *
 * Replay a failure with the `{ seed, path, endOnFailure: true }` fast-check prints, pasted into
 * the `fc.assert` parameters below.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';

vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  waitUntilChangeSetCreateComplete: vi.fn(async () => {
    if (failure !== undefined) throw new Error('FAILED');
    return {};
  }),
}));

import { expandMacros } from '../../../src/synthesis/macro-expander.js';
import { expandNestedTemplateMacros } from '../../../src/synthesis/nested-macro-expansion.js';
import { simulate } from './_language-extensions-sim.js';

type Bag = Record<string, unknown>;
const LE = 'AWS::LanguageExtensions';
const SAM = 'AWS::Serverless-2016-10-31';
const TRICKY = 'a"b\\c\nd';
let failure: string | undefined;

/** Acts on what it reads, as SAM does: a flag must be a boolean or a function; an ID is a hash. */
function serverless(template: Bag, values: Bag): Bag {
  const declared = (template['Parameters'] ?? {}) as Record<string, Bag>;
  // SAM resolves a parameter, but for one that is `NoEcho`.
  const settle = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(settle);
    if (node === null || typeof node !== 'object') return node;
    const { Ref } = node as Bag;
    const plain = typeof Ref === 'string' && declared[Ref] !== undefined && declared[Ref]['NoEcho'] !== true;
    if (plain) return values[Ref];
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, settle(v)]));
  };
  const idOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value) ?? '').digest('hex').slice(0, 10);
  const generated: [string, Bag][] = [];
  const Globals = template['Globals'] as Record<string, Bag> | undefined;
  for (const [id, { Type, Properties }] of Object.entries(template['Resources'] as Record<string, Bag>)) {
    const [, type] = /^AWS::Serverless::(\w+)$/.exec(String(Type)) ?? [];
    if (type === undefined) continue;
    const { Domain, CodeUri, AutoPublishAlias } = settle({ ...Globals?.[type], ...(Properties as Bag) }) as Record<string, Bag>;
    if (AutoPublishAlias !== undefined) generated.push([`${id}Version${idOf(CodeUri)}`, { CodeUri }]);
    if (Domain === undefined) continue;
    const { DomainName, Route53, AccessAssociation } = Domain as Record<string, Bag>;
    const zone = Route53?.['HostedZoneId'] ?? Route53?.['HostedZoneName'];
    generated.push([`Domain${idOf(DomainName)}`, { Domain }], [`Records${idOf(zone)}`, { zone }]);
    generated.push([`Access${idOf(AccessAssociation)}`, {}], [`${id}Deployment${idOf(Domain)}`, {}]);
  }
  const resources = Object.entries(template['Resources'] as Record<string, Bag>).map(([id, r]) => {
    if (r['Type'] !== 'Serverless') return [id, r];
    const { Enabled, ...properties } = r['Properties'] as Bag;
    if (typeof Enabled !== 'boolean' && (Enabled === null || typeof Enabled !== 'object')) {
      throw new Error("Type of property 'Enabled' is invalid.");
    }
    const hash = createHash('sha256').update(JSON.stringify(properties)).digest('hex');
    return [id, { ...r, Type: 'T', Properties: { ...properties, State: Enabled ? 'ON' : 'OFF' }, Metadata: { ...(r['Metadata'] as Bag | undefined), hash }, ...(r['Metadata'] !== undefined && { Hash: hash }) }];
  });
  return { ...template, Resources: { ...Object.fromEntries(resources), ...Object.fromEntries(generated) } as Bag };
}

const runMacros = (template: Bag, order: readonly string[], values: Bag): Bag => {
  const { Transform: _transform, ...body } = template;
  return order.reduce<Bag>(
    (t, macro) => (macro === SAM ? serverless(t, values) : simulate(t, { values, transform: true })),
    body
  );
};

const REAL: Bag = {
  Stage: 'prod',
  Text: TRICKY,
  Size: '5',
  Names: ['x"1', 'y'],
  Secret: TRICKY,
  Fixed: 'fixed',
  Tier: 'gold',
  Path: '/pa"th',
  'AWS::StackName': 'MyApp-prod',
  'AWS::StackId': 'arn:aws:cloudformation:us-east-1:123456789012:stack/MyApp-prod/1f2e',
};
const BASE: Bag = {
  Parameters: {
    Stage: { Type: 'String', Default: 'dev' },
    Text: { Type: 'String', Default: 'q"' },
    Size: { Type: 'Number', Default: 1 },
    Names: { Type: 'CommaDelimitedList', Default: 'q' },
    Secret: { Type: 'String', NoEcho: true },
    Fixed: { Type: 'String', Default: 'fixed' },
    Tier: { Type: 'String', Default: 'free', AllowedValues: ['free', 'gold'], MaxLength: 4 },
    Path: { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/absent' },
  },
  Mappings: { M: { prod: { v: 'm"p' }, fixed: { v: 'mf' } } },
  Conditions: {
    IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] },
    IsMe: { 'Fn::Equals': [{ Ref: 'AWS::StackName' }, 'MyApp-prod'] },
    IsSecret: { 'Fn::Equals': [{ Ref: 'Secret' }, 'x'] },
    IsFixed: { 'Fn::Equals': [{ Ref: 'Fixed' }, 'fixed'] },
    NotMe: { 'Fn::Not': [{ Condition: 'IsMe' }] },
    IsPart: {
      'Fn::Equals': [{ 'Fn::Select': [1, { 'Fn::Split': ['-', { Ref: 'AWS::StackName' }] }] }, 'prod'],
    },
    IsGold: { 'Fn::Equals': [{ Ref: 'Tier' }, 'gold'] },
    FixedOrSecret: { 'Fn::Or': [{ Condition: 'IsFixed' }, { Condition: 'IsSecret' }] },
    SecretOrFixed: { 'Fn::Or': [{ Condition: 'IsSecret' }, { Condition: 'IsFixed' }] },
    GoldAndSecret: { 'Fn::And': [{ Condition: 'IsGold' }, { Condition: 'IsSecret' }] },
    NeitherProd: { 'Fn::Not': [{ 'Fn::Or': [{ Condition: 'IsProd' }, { Condition: 'IsGold' }] }] },
  },
};

const NESTED = new Set(['Stage', 'Text', 'Size', 'Names', 'Secret', 'Tier', 'Path']);

async function expand(
  template: Bag,
  order: readonly string[],
  stackName?: string,
  known: Record<string, string> = {},
  nested: ReadonlySet<string> | 'unknown' = NESTED
): Promise<Bag> {
  let processed: Bag | undefined;
  failure = undefined;
  const cfnClient = {
    send: vi.fn(async (command: { constructor: { name: string }; input: Bag }) => {
      const { input } = command;
      if (command.constructor.name === 'DescribeChangeSetCommand') {
        return { Status: 'FAILED', StatusReason: failure };
      }
      if (command.constructor.name === 'GetTemplateCommand') return { TemplateBody: processed };
      if (command.constructor.name !== 'CreateChangeSetCommand') return {};
      const name = input['StackName'] as string;
      const id = `arn:aws:cloudformation:us-east-1:123456789012:stack/${name}/0aa1b2c3-1111-2222-3333-444455556666`;
      const values: Bag = { 'AWS::StackName': name, 'AWS::StackId': id };
      for (const p of (input['Parameters'] ?? []) as Array<Record<string, string>>) {
        const value = p['ParameterValue']!;
        values[p['ParameterKey']!] = p['ParameterKey'] === 'Names' ? value.split(',') : value;
      }
      try {
        processed = runMacros(JSON.parse(input['TemplateBody'] as string) as Bag, order, values);
      } catch (error) {
        failure = (error as Error).message;
      }
      return { StackId: id };
    }),
  };
  return (await expandMacros(
    { ...template, Transform: order },
    {
      region: 'us-east-1',
      cfnClient: cfnClient as never,
      nested,
      nestedValues: new Map(Object.entries(known)),
      ...(stackName !== undefined && { stackName }),
    }
  )) as unknown as Bag;
}

const deployed = (expanded: Bag): unknown => {
  const { Resources } = simulate(expanded, { values: REAL, transform: false, suffix: '"\\' });
  return Object.fromEntries(
    Object.entries(Resources as Record<string, Bag>).map(([id, r]) => [id, r['Properties']])
  );
};

const condition = fc.constantFrom(...Object.keys(BASE['Conditions'] as Bag));
const { text } = fc.letrec<{ text: unknown }>((tie) => ({
  text: fc.oneof(
    { maxDepth: 3, withCrossShrink: true },
    fc.constantFrom<unknown>(
      'l"it',
      'IsProd',
      { 'Fn::Join': ['-', ['IsSecret', { Ref: 'Text' }]] },
      { Ref: 'Tier' },
      { Ref: 'Path' },
      { 'Fn::Select': [0, { 'Fn::Split': ['-', { Ref: 'AWS::StackName' }] }] },
      { Ref: 'Text' },
      { Ref: 'Stage' },
      { Ref: 'Size' },
      { Ref: 'Secret' },
      { Ref: 'Fixed' },
      { Ref: 'AWS::StackName' },
      { Ref: 'Other' },
      { 'Fn::GetAtt': ['Other', 'Arn'] },
      { 'Fn::Sub': '"${Text}"-${AWS::StackName}' },
      { 'Fn::Sub': '${Secret}/${Text}' },
      { 'Fn::Sub': '${Other}/${Text}' },
      { 'Fn::Select': [0, { Ref: 'Names' }] },
      { 'Fn::Join': ['"', { Ref: 'Names' }] },
      { 'Fn::FindInMap': ['M', { Ref: 'Stage' }, 'v'] },
      { 'Fn::Select': [1, { 'Fn::Split': ['"', { Ref: 'Text' }] }] }
    ),
    fc.tuple(condition, tie('text'), tie('text')).map((args): unknown => ({ 'Fn::If': args })),
    fc
      .array(tie('text'), { minLength: 1, maxLength: 3 })
      .map((parts): unknown => ({ 'Fn::Join': ['"', parts] })),
    tie('text').map((t): unknown => ({ 'Fn::Base64': t })),
    tie('text').map((t): unknown => ({ 'Fn::Sub': ['<${V}>${Text}', { V: t }] })),
    tie('text').map((t): unknown => ({ 'Fn::ToJsonString': { 'i"n': t } }))
  ),
}));
const document = fc
  .tuple(text, text)
  .map(([a, b]): unknown => ({ 'Fn::ToJsonString': { 'k"': a, list: [b, 1, true] } }));

const withResources = (resources: Bag): Bag => ({
  ...BASE,
  Resources: { Other: { Type: 'T' }, ...resources },
});

const MAPPED: Bag = {
  L: { a: { n: [1, 2], s: ['t', 'u'], p: 1 }, b: { n: [3, 4], s: ['v', 'w"'], p: 2 } },
  S: { a: { k: 'text' } },
};

/** `undefined` where cdkd stops with an error instead. */
async function outcome(
  template: Bag,
  order: readonly string[],
  name?: string,
  known?: Record<string, string>
): Promise<unknown> {
  let expanded: Bag;
  try {
    expanded = await expand(template, order, name, known);
  } catch (error) {
    expect((error as Error).message).toMatch(/cdkd cannot expand|received a stand-in for|cdkd cannot escape the value/);
    return undefined;
  }
  expect(JSON.stringify(expanded)).not.toMatch(/Cdkd(?:Stash|Out|Fn|Stack)|cdkd(?:hf|mx)/);
  expect(expanded['Parameters']).toEqual(BASE['Parameters']);
  return deployed(expanded);
}

describe('expanding with stand-in values', () => {
  it.each<{ known: Record<string, string> }>([
    { known: {} },
    { known: { Stage: 'prod', Tier: 'gold', Text: TRICKY, Size: '5', Names: 'x"1,y' } },
  ])('writes the JSON text CloudFormation writes, for generated documents ($known)', async ({ known }) => {
    let compared = 0;
    await fc.assert(
      fc.asyncProperty(document, async (value) => {
        const t = withResources({ Q: { Type: 'T', Properties: { V: value } } });
        const got = await outcome(t, [LE], undefined, known);
        if (got === undefined) {
          expect(JSON.stringify(value)).toMatch(/OrSecret|SecretOr|AndSecret/);
          return;
        }
        compared++;
        expect(got).toEqual(deployed(runMacros(t, [LE], REAL)));
      }),
      { numRuns: 1500 }
    );
    expect(compared).toBeGreaterThan(1000);
  }, 60_000);

  it.each([
    { order: [SAM, LE], name: 'MyApp-prod', always: true },
    { order: [SAM, LE], name: undefined, always: true },
    { order: [LE, SAM], name: 'MyApp-prod', always: false },
    { order: [LE, SAM], name: undefined, always: false },
  ])('shows another macro what CloudFormation shows it ($order, name $name)', async ({ order, name, always }) => {
    const flag = fc.oneof(
      fc.boolean(),
      fc.tuple(condition, fc.boolean(), fc.boolean()).map((args): unknown => ({ 'Fn::If': args }))
    );
    let compared = 0;
    await fc.assert(
      fc.asyncProperty(flag, fc.oneof(text, document), condition, async (enabled, value, keep) => {
        const t = withResources({
          Q: {
            Type: 'Serverless',
            Properties: { V: value, Enabled: enabled },
            DeletionPolicy: { 'Fn::If': [keep, 'Retain', 'Delete'] },
          },
        });
        const got = await outcome(t, order, name);
        if (got !== undefined) {
          compared++;
          expect(got).toEqual(deployed(runMacros(t, order, REAL)));
        } else if (always) {
          expect(JSON.stringify(value)).toContain('Fn::ToJsonString');
        }
      }),
      { numRuns: 600 }
    );
    expect(compared).toBeGreaterThan(250);
  }, 60_000);

  it('settles a condition on the known stack name, and names what it cannot settle', async () => {
    const t = (c: string): Bag =>
      withResources({ Q: { Type: 'Serverless', Properties: { Enabled: { 'Fn::If': [c, false, true] } } } });
    expect(await outcome(t('IsMe'), [LE, SAM], 'MyApp-prod')).toMatchObject({ Q: { State: 'OFF' } });
    await expect(expand(t('IsProd'), [LE, SAM], 'MyApp-prod')).rejects.toThrow(
      /does not know the value of Stage before the deploy/
    );
    await expect(expand(t('NotMe'), [LE, SAM])).rejects.toThrow(/the value of AWS::StackName before/);
  });

  it('settles a condition over a part of the known stack name', async () => {
    const t = withResources({
      Q: { Type: 'Serverless', Properties: { Enabled: { 'Fn::If': ['IsPart', false, true] }, V: 1 } },
    });
    expect(await outcome(t, [LE, SAM], 'MyApp-prod')).toMatchObject({ Q: { State: 'OFF' } });
    expect(await outcome(t, [LE, SAM], 'MyApp-dev')).toMatchObject({ Q: { State: 'ON' } });
  });

  it('never escapes a dynamic reference that only the deploy picks', async () => {
    const TOKEN = '{{resolve:secretsmanager:pw}}';
    const t = (value: unknown): Bag => ({
      ...withResources({
        Q: { Type: 'T', Properties: { V: { 'Fn::ToJsonString': { a: value } } } },
      }),
      Mappings: { ...(BASE['Mappings'] as Bag), S: { dev: { v: TOKEN }, prod: { v: 'x' } } },
    });
    const picked = { 'Fn::FindInMap': ['S', { Ref: 'Stage' }, 'v'] };
    for (const value of [
      picked,
      { 'Fn::Join': ['-', ['u', picked]] },
      { 'Fn::Select': [{ Ref: 'Size' }, [TOKEN, 'x']] },
      { 'Fn::Join': ['${', [{ 'Fn::If': ['IsProd', TOKEN, 'x'] }, { Ref: 'Text' }]] },
    ]) {
      await expect(expand(t(value), [LE])).rejects.toThrow(/can yield a \{\{resolve:\.\.\.\}\} reference/);
    }
    for (const value of [
      { 'Fn::If': ['IsProd', TOKEN, 'x'] },
      { 'Fn::Join': ['-', [TOKEN, { Ref: 'Text' }]] },
      { 'Fn::Sub': `${TOKEN}/\${Text}` },
      { 'Fn::Join': ['-', [{ 'Fn::If': ['IsProd', TOKEN, 'x'] }, { Ref: 'Text' }]] },
    ]) {
      const expanded = await expand(t(value), [LE]);
      expect(deployed(expanded)).toEqual(deployed(runMacros(t(value), [LE], REAL)));
      const { Resources } = expanded;
      const marked: string[] = [];
      JSON.stringify(Resources, (key, node: unknown) => {
        if (key.startsWith('cdkd-json-text')) marked.push(JSON.stringify(node));
        return node;
      });
      expect(JSON.stringify(Resources)).toContain(TOKEN);
      expect(marked.join()).not.toContain('{{resolve:');
    }
  });

  it('refuses a stand-in between two macros', async () => {
    const json = withResources({
      Q: { Type: 'T', Properties: { V: { 'Fn::ToJsonString': { a: { Ref: 'Text' } } } } },
    });
    await expect(expand(json, [SAM, LE, 'Custom'])).rejects.toThrow(
      /read by a transform before and one after it/
    );
    await expect(expand(json, ['Custom', LE, SAM])).rejects.toThrow(
      /read by a transform before and one after it/
    );
  });

  it('refuses the length of a list the deploy knows, and of one it picks', async () => {
    const length = (args: unknown): Bag =>
      withResources({ Q: { Type: 'T', Properties: { V: { 'Fn::Length': args } } } });
    await expect(expand(length({ Ref: 'Names' }), [LE])).rejects.toThrow(/Fn::Length there reads parameter "?Names/);
    const split = { 'Fn::Split': ['-', { Ref: 'Stage' }] };
    await expect(expand(length(split), [LE])).rejects.toThrow(/Fn::Length there reads a value/);
  });

  it('writes the known stack name into a text', async () => {
    const t = withResources({ Q: { Type: 'T', Properties: { V: { 'Fn::Sub': '${AWS::StackName}/x' } } } });
    expect(await expand(t, [LE, SAM], 'MyApp')).toMatchObject({
      Resources: { Q: { Properties: { V: 'MyApp/x' } } },
    });
  });

  it.each<[string, unknown]>([
    ['numbers', { 'Fn::Select': [{ Ref: 'Size' }, [80, 443]] }],
    ['booleans', { 'Fn::Select': [{ Ref: 'Size' }, [true, false]] }],
    ['a branch of numbers', { 'Fn::Select': [{ Ref: 'Size' }, [{ 'Fn::If': ['IsFixed', 1, 2] }, 'a']] }],
    ['a list a branch picks', { 'Fn::Select': [{ Ref: 'Size' }, { 'Fn::If': ['IsFixed', [80, 443], [3, 4]] }] }],
    ['a list a mapping holds', { 'Fn::Select': [{ Ref: 'Size' }, { 'Fn::FindInMap': ['L', 'a', 'n'] }] }],
    ['a list a mapping defaults to', { 'Fn::Select': [{ Ref: 'Size' }, { 'Fn::FindInMap': ['L', 'b', 's', { DefaultValue: [1, 2] }] }] }],
    ['a nested pick', { 'Fn::Select': [{ Ref: 'Size' }, [{ 'Fn::Select': [{ Ref: 'Size' }, [1, 2]] }, 'a']] }],
    ['a length', { 'Fn::Select': [{ Ref: 'Size' }, [{ 'Fn::Length': [1, 2] }, 'a']] }],
    ['a numeric default', { 'Fn::FindInMap': ['S', 'a', { Ref: 'Size' }, { DefaultValue: 80 }] }],
    ['a branch as default', { 'Fn::FindInMap': ['S', 'a', { Ref: 'Size' }, { DefaultValue: { 'Fn::If': ['IsFixed', 80, 'x'] } }] }],
    ['a mapped number', { 'Fn::FindInMap': ['L', { Ref: 'Stage' }, 'p'] }],
  ])('refuses %s the expansion cannot pick in a JSON document', async (_n, value) => {
    const t = {
      ...withResources({ Q: { Type: 'T', Properties: { V: { 'Fn::ToJsonString': { value } } } } }),
      Mappings: MAPPED,
    };
    await expect(expand(t, [LE])).rejects.toThrow(/Fn::ToJsonString there holds a function/);
    const known = { Size: '1', Stage: 'a' };
    const got = deployed(await expand(t, [LE], undefined, known));
    expect(got).toEqual(deployed(runMacros(t, [LE], { ...REAL, ...known })));
  });

  it.each<[string, unknown]>([
    ['a list a branch picks', { 'Fn::Select': [{ Ref: 'Size' }, { 'Fn::If': ['IsFixed', ['a', 'b"'], ['c', 'd']] }] }],
    ['a text beside a mapped number', { 'Fn::Select': [0, { 'Fn::FindInMap': ['L', { Ref: 'Tier' }, 's', { DefaultValue: ['x"'] }] }] }],
    ['a mapped list', { 'Fn::Select': [{ Ref: 'Size' }, { 'Fn::FindInMap': ['L', 'b', 's', { DefaultValue: ['x', 'y'] }] }] }],
    ['a split text', { 'Fn::Select': [{ Ref: 'Size' }, { 'Fn::Split': ['c', { Ref: 'Text' }] }] }],
    ['a text default', { 'Fn::FindInMap': ['S', 'a', { Ref: 'Size' }, { DefaultValue: 'd"' }] }],
  ])('escapes the member of %s the deploy picks', async (_n, value) => {
    const t = {
      ...withResources({ Q: { Type: 'T', Properties: { V: { 'Fn::ToJsonString': { value } } } } }),
      Mappings: MAPPED,
    };
    const real = { ...REAL, Size: '1' };
    const { Resources } = simulate(await expand(t, [LE]), { values: real, transform: false });
    const { Resources: wanted } = simulate(runMacros(t, [LE], real), { values: real, transform: false });
    expect(Resources).toEqual(wanted);
  });

  it('leaves a variable the template names itself unescaped', async () => {
    const V = { 'Fn::Sub': ['${CdkdJsonText1}', { CdkdJsonText1: { Ref: 'Text' } }] };
    const t = withResources({ Q: { Type: 'T', Properties: { V } } });
    expect(await outcome(t, [LE])).toMatchObject({ Q: { V: TRICKY } });
  });

  it('refuses JSON documents nested deeper than the marker counts', async () => {
    let value: unknown = { Ref: 'Text' };
    for (let i = 0; i < 10; i++) value = { 'Fn::ToJsonString': { value } };
    const t = withResources({ Q: { Type: 'T', Properties: { V: value } } });
    await expect(expand(t, [LE])).rejects.toThrow(/nest deeper than 9/);
  });

  describe('what a macro that hashes its input derives', () => {
    const queue = (properties: Bag): Bag =>
      withResources({ Q: { Type: 'Serverless', Properties: { Enabled: true, ...properties } } });
    const hash = async (
      template: Bag,
      order: readonly string[],
      name?: string,
      known?: Record<string, string>
    ): Promise<unknown> =>
      ((await expand(template, order, name, known)) as { Resources: { Q: Bag } }).Resources.Q['Metadata'];
    const ORDERS = [[SAM], [LE, SAM], [SAM, LE]];
    const VALUES: Record<string, unknown> = {
      whole: { Ref: 'Stage' },
      'part of a text': { 'Fn::Sub': 'x/${Stage}' },
      'a mapping row': { 'Fn::FindInMap': ['M', { Ref: 'Stage' }, 'v'] },
      'a branch': { 'Fn::If': ['IsProd', 'a', 'b'] },
      'beside the stack ID': { 'Fn::Base64': { 'Fn::Sub': '${AWS::StackId}:${Stage}' } },
      'beside the stack name': { 'Fn::Select': [0, { 'Fn::Split': ['.', { 'Fn::Sub': '${AWS::StackName}:${Stage}.x' }] }] },
    };

    it.each(ORDERS.flatMap((order) => Object.keys(VALUES).map((shape) => ({ order, shape }))))(
      'never goes stale over an unknown value, and is stable over a known one ($order, $shape)',
      async ({ order, shape }) => {
        const t = queue({ V: VALUES[shape] });
        const known = { Stage: 'prod' };
        expect(await hash(t, order, 'MyApp', known)).toEqual(await hash(t, order, 'MyApp', known));
        // CloudFormation derives another ID for another value only where a transform settled it.
        const other = await hash(t, order, 'MyApp', { Stage: 'fixed' });
        if (order[0] === LE) expect(other).not.toEqual(await hash(t, order, 'MyApp', known));
        const [first, second] = [await hash(t, order, 'MyApp'), await hash(t, order, 'MyApp')];
        // CloudFormation shows a macro that runs first the function, whatever its value is.
        if (order[0] === LE) expect(second).not.toEqual(first);
      }
    );

    it('follows a known value through the conditions and mappings a parked text names', async () => {
      const V = {
        'Fn::Base64': {
          'Fn::Join': ['', [{ Ref: 'AWS::StackId' }, { 'Fn::If': ['IsGold', 'x', 'y'] }, { 'Fn::FindInMap': ['M', 'prod', 'v'] }]],
        },
      };
      const t = queue({ V });
      const of = (template: Bag, Tier: string): Promise<unknown> => hash(template, [LE, SAM], 'MyApp', { Tier });
      const gold = await of(t, 'gold');
      expect(await of(t, 'gold')).toEqual(gold);
      expect(await of(t, 'free')).not.toEqual(gold);
      const Mappings = { M: { prod: { v: 'other' } } };
      expect(await of({ ...t, Mappings }, 'gold')).not.toEqual(gold);
    });

    it('follows a mapping that a loop variable names beside one the text names', async () => {
      const lookup = (map: unknown) => ({ 'Fn::FindInMap': [map, 'prod', 'v'] });
      const Mappings = { M: { prod: { v: 'm' } }, Blue: { prod: { v: 'b1' } } };
      const looped = (part: unknown): Bag => ({
        ...withResources({
          'Fn::ForEach::L': [
            'N',
            ['Blue'],
            { 'Q${N}': { Type: 'Serverless', Properties: { Enabled: true, V: { 'Fn::Base64': { 'Fn::Join': ['', [{ Ref: 'AWS::StackId' }, part]] } } } } },
          ],
        }),
        Mappings,
      });
      const of = async (t: Bag): Promise<unknown> =>
        ((await expand(t, [LE, SAM], 'MyApp')) as { Resources: { QBlue: Bag } }).Resources.QBlue['Hash'];
      const both = looped({ 'Fn::Join': ['', [lookup('M'), lookup({ 'Fn::Sub': '${N}' })]] });
      const moved = { ...both, Mappings: { ...Mappings, Blue: { prod: { v: 'b2' } } } };
      expect(await of(both)).toMatch(/^[0-9a-f]{64}$/);
      expect(await of(both)).toEqual(await of(both));
      expect(await of(moved)).not.toEqual(await of(both));
    });

    it.each(ORDERS)('does not change with the name or ID of a stack (%s, %s)', async (...order) => {
      const orders = order.filter((macro) => macro !== undefined);
      for (const V of [
        { Ref: 'AWS::StackId' },
        { 'Fn::Sub': '${AWS::StackName}-x' },
        { 'Fn::Select': [0, { 'Fn::Split': ['-', { Ref: 'AWS::StackName' }] }] },
        { 'Fn::If': ['IsMe', { Ref: 'AWS::StackId' }, 'b'] },
      ]) {
        const t = queue({ V });
        const first = await hash(t, orders);
        expect(await hash(t, orders)).toEqual(first);
        const { Resources, Parameters } = t as Record<string, Bag>;
        const added = {
          ...t,
          Parameters: { New: { Type: 'String' }, ...Parameters },
          Resources: { New: { Type: 'T', Properties: { V: { Ref: 'Stage' } } }, ...Resources },
        };
        expect(await hash(added, orders)).toEqual(first);
      }
    });

    it('does not change with the ID of a stack where a third macro runs first', async () => {
      const t = queue({ V: { 'Fn::Sub': '${AWS::StackId}-x' } });
      const order = ['Custom', LE, SAM];
      expect(await hash(t, order, "MyApp")).toEqual(await hash(t, order, "MyApp"));
    });

    describe('the domain of an API', () => {
      const APIS = ['Api', 'HttpApi', 'WebSocketApi'];
      const MEMBERS = [
        'DomainName',
        'CertificateArn',
        'SecurityPolicy',
        'Route53.HostedZoneId',
        'Route53.HostedZoneName',
        'AccessAssociation.VpcEndpointId',
      ];
      const put = (path: string, value: unknown): Bag =>
        path.split('.').reduceRight<unknown>((inner, key) => ({ [key]: inner }), value) as Bag;
      const generatedOf = async (template: Bag, order: readonly string[]): Promise<[string, unknown][]> => {
        const { Resources } = (await expand(template, order, 'MyApp')) as { Resources: Bag };
        return Object.entries(Resources).filter(([id]) => /^(Domain|Records|Access|\w+(Version|Deployment))[0-9a-f]{10}$/.test(id));
      };
      const api = (type: string, Domain: Bag, more: Bag = {}): Bag =>
        withResources({ A: { Type: `AWS::Serverless::${type}`, Properties: { Domain } }, ...more });
      const READS = [
        { Ref: 'Stage' },
        { Ref: 'Size' },
        { 'Fn::Sub': '${Stage}.example.com' },
        { 'Fn::Select': [0, { Ref: 'Names' }] },
        { 'Fn::If': ['IsProd', { Ref: 'Stage' }, 'b'] },
      ];

      it.each(ORDERS.flatMap((order) => MEMBERS.map((member) => ({ order, member }))))(
        'keeps its logical IDs over an unknown $member ($order)',
        async ({ order, member }) => {
          for (const type of APIS) {
            for (const read of READS) {
              const t = api(type, put(member, read));
              const first = await generatedOf(t, order);
              expect(first).toHaveLength(4);
              expect(await generatedOf(t, order)).toEqual(first);
            }
            const Domain = put(member, { Ref: 'Stage' });
            const shared = { ...withResources({ A: { Type: `AWS::Serverless::${type}`, Properties: {} } }), Globals: { [type]: { Domain } } };
            const first = await generatedOf(shared, order);
            expect(first).toHaveLength(4);
            expect(await generatedOf(shared, order)).toEqual(first);
          }
        }
      );

      it.each(ORDERS.map((order) => ({ order })))('restores the reads it names ($order)', async ({ order }) => {
        const Domain = { DomainName: { Ref: 'Stage' }, CertificateArn: { Ref: 'Size' }, Route53: { HostedZoneId: { Ref: 'Tier' } } };
        const found = new Map((await generatedOf(api('Api', Domain), order)).map(([id, v]) => [id.slice(0, 6), v]));
        expect(found.get('Domain')).toEqual({ Domain });
        expect(found.get('Record')).toEqual({ zone: { Ref: 'Tier' } });
      });

      it.each(ORDERS.map((order) => ({ order })))('tells two parameters apart ($order)', async ({ order }) => {
        const of = async (name: string) =>
          (await generatedOf(api('Api', { DomainName: { Ref: name } }), order)).find(([id]) => id.startsWith('Domain'))![0];
        expect(await of('Stage')).not.toBe(await of('Tier'));
      });

      it.each(ORDERS.map((order) => ({ order })))(
        'still publishes a version for the same parameter in CodeUri ($order)',
        async ({ order }) => {
          const CodeUri = { Bucket: 'b', Key: { Ref: 'Stage' } };
          const t = api('Api', { DomainName: { Ref: 'Stage' } }, { F: { Type: 'AWS::Serverless::Function', Properties: { CodeUri, AutoPublishAlias: 'live' } } });
          const [first, second] = [await generatedOf(t, order), await generatedOf(t, order)];
          const version = ([id]: [string, unknown]) => id.startsWith('FVersion');
          expect(second.filter((r) => !version(r))).toEqual(first.filter((r) => !version(r)));
          expect(second.find(version)![0]).not.toBe(first.find(version)![0]);
          expect(second.find(version)![1]).toEqual({ CodeUri });
        }
      );

      it('leaves a base path and the domain of another resource to each run', async () => {
        const deployment = async (t: Bag, order = [LE, SAM]) => (await generatedOf(t, order)).find(([id]) => /Deployment/.test(id))![0];
        const base = api('Api', { BasePath: { Ref: 'Stage' } });
        expect(await deployment(base, [SAM])).not.toBe(await deployment(base, [SAM]));
        const other = withResources({ A: { Type: 'AWS::Serverless::Other', Properties: { Domain: { DomainName: { Ref: 'Stage' } } } } });
        expect(await deployment(other)).not.toBe(await deployment(other));
      });
    });

    /** What cdkd 0.388 handed a macro that runs first: the text of the template. */
    it.each([[[SAM]], [[SAM, LE]]])('keeps the IDs of an app whose macro runs first (%s)', async (order) => {
      const properties = {
        DefinitionBody: {
          info: { title: { Ref: 'AWS::StackName' }, id: { 'Fn::Sub': '${AWS::StackId}/${Stage}' } },
          uri: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::StackName' }, { Ref: 'Stage' }]] },
          secret: { Ref: 'Secret' },
        },
      };
      const expected = createHash('sha256').update(JSON.stringify(properties)).digest('hex');
      for (const name of ['MyApp', undefined]) {
        expect(await hash(queue(properties), order, name)).toEqual({ hash: expected });
      }
    });
  });

  it('refuses a loop over an item the deploy picks', async () => {
    const pick = { 'Fn::Select': [{ Ref: 'Size' }, ['a', 'b']] };
    const t = withResources({
      'Fn::ForEach::L': ['N', ['x', pick], { 'Q${N}': { Type: 'T', Properties: {} } }],
    });
    await expect(expand(t, [LE])).rejects.toThrow(/its Fn::ForEach collection/);
  });

  it('leaves a variable of Fn::Sub that hides a parameter', async () => {
    const V = { 'Fn::Sub': ['${Stage}', { Stage: 'own' }] };
    const t = withResources({ Q: { Type: 'T', Properties: { V } } });
    for (const order of [[LE], [LE, SAM], [SAM, LE]]) {
      expect(await expand(t, order)).toMatchObject({ Resources: { Q: { Properties: { V: 'own' } } } });
    }
  });

  it('settles a loop over the known stack name', async () => {
    const t = withResources({
      'Fn::ForEach::L': ['N', [{ Ref: 'AWS::StackName' }], { 'Q${N}': { Type: 'T', Properties: { V: { Ref: 'N' } } } }],
    });
    const expanded = await expand(t, [LE], 'MyApp');
    expect(expanded).toMatchObject({ Resources: { QMyApp: { Properties: { V: 'MyApp' } } } });
    await expect(expand(t, [LE])).rejects.toThrow(/AWS::StackName/);
  });

  describe('authorization AWS::Serverless generates', () => {
    const P = { Ref: 'Stage' };
    const FN = 'AWS::Serverless::Function';
    const auth = (Type: string, Properties: Bag): Bag => ({ Resources: { R: { Type, Properties } } });
    const event = (Auth: unknown): Bag => ({ Events: { E: { Type: 'Api', Properties: { Auth } } } });
    const PLACES: Record<string, (value: unknown) => Bag> = {
      'an API': (v) => auth('AWS::Serverless::Api', { Auth: { DefaultAuthorizer: v } }),
      'an HTTP API': (v) => auth('AWS::Serverless::HttpApi', { Auth: { EnableIamAuthorizer: v } }),
      'an event': (v) => auth(FN, event({ Authorizer: v })),
      'an event a loop writes': (v) =>
        auth(FN, { Events: { 'Fn::ForEach::E': ['N', ['a'], { 'E${N}': (event({ Authorizer: v })["Events"] as Bag)["E"] }] } }),
      'a function a loop writes': (v) => ({
        Resources: { 'Fn::ForEach::F': ['N', ['a'], { 'F${N}': (auth(FN, event(v))["Resources"] as Bag)["R"] }] },
      }),
      'a function URL': (v) => auth(FN, { FunctionUrlConfig: { AuthType: v } }),
      'a branch of a function URL': (v) =>
        auth(FN, { FunctionUrlConfig: { 'Fn::If': ['IsFixed', { AuthType: v }, { Ref: 'AWS::NoValue' }] } }),
      'the globals of an API': (v) => ({ Globals: { Api: { Auth: { DefaultAuthorizer: v } } }, Resources: {} }),
      'the globals of a function URL': (v) => ({
        Globals: { Function: { FunctionUrlConfig: { AuthType: v } } },
        Resources: {},
      }),
    };

    it.each(
      Object.keys(PLACES).flatMap((place) =>
        [[SAM], [LE, SAM], [SAM, LE], ['Custom', SAM]].map((order) => ({ place, order }))
      )
    )('is refused over an unknown value in $place ($order)', async ({ place, order }) => {
      const at = (value: unknown): Bag => ({ ...BASE, ...PLACES[place]!(value) });
      const values = [P, { Ref: 'Secret' }, { 'Fn::Sub': 'x${Stage}' }, { 'Fn::If': ['IsProd', 'NONE', 'AWS_IAM'] }];
      for (const value of values) {
        await expect(expand(at(value), order)).rejects.toThrow(
          /reads parameter "?(?:Stage|Secret).*without the authorization.*Pass a literal value/s
        );
      }
      for (const value of ['AWS_IAM', { Ref: 'Fixed' }, { Ref: 'AWS::StackName' }]) {
        expect(await expand(at(value), order)).toBeDefined();
      }
      expect(await expand(at(P), order, undefined, { Stage: 'AWS_IAM' })).toBeDefined();
    });

    it('is refused where an unknown condition chooses the setting itself', async () => {
      const FunctionUrlConfig = { 'Fn::If': ['IsProd', { AuthType: 'AWS_IAM' }, { AuthType: 'NONE' }] };
      const t = { ...BASE, ...auth(FN, { FunctionUrlConfig }) };
      await expect(expand(t, [SAM])).rejects.toThrow(/reads parameter "?Stage/);
    });

    it('is not looked for elsewhere, nor without AWS::Serverless', async () => {
      const Properties = { Environment: { Variables: { Auth: P, AuthType: P } } };
      expect(await expand({ ...BASE, ...auth(FN, Properties) }, [SAM])).toBeDefined();
      expect(await expand({ ...BASE, ...auth('T', { Auth: P }) }, [SAM])).toBeDefined();
      const Cors = { 'Fn::If': ['IsProd', { Cors: {} }, { Ref: 'AWS::NoValue' }] };
      expect(await expand({ ...BASE, ...auth(FN, { FunctionUrlConfig: Cors }) }, [SAM])).toBeDefined();
      expect(await expand({ ...BASE, ...PLACES['an API']!(P) }, [LE])).toBeDefined();
    });

    const member = (path: string, value: unknown): unknown =>
      path
        .split('.')
        .reduceRight<unknown>((inner, key) => (key === '[]' ? [inner] : { [key]: inner }), value);
    const apiAuth = (path: string, value: unknown): Bag =>
      auth('AWS::Serverless::Api', { Auth: member(path, value) });
    const ORDERS = [[SAM], [LE, SAM], [SAM, LE], ['Custom', SAM]];
    const POLICY = ['IpRange', 'AwsAccount', 'IntrinsicVpc', 'IntrinsicVpce'].flatMap((name) => [
      `ResourcePolicy.${name}Whitelist`,
      `ResourcePolicy.${name}Blacklist`,
    ]);
    const LISTS = ['Authorizers.A.AuthorizationScopes', 'AuthorizationScopes', ...POLICY];
    const GRAPHQL = [
      'UserPool.UserPoolId',
      'UserPool.AwsRegion',
      'UserPool.AppIdClientRegex',
      'OpenIDConnect.Issuer',
      'OpenIDConnect.ClientId',
      'LambdaAuthorizer.AuthorizerUri',
    ];
    const IDENTITY = ['Headers', 'QueryStrings', 'StageVariables', 'Context'].map(
      (name) => `Authorizers.A.Identity.${name}`
    );
    const STATEMENT = 'ResourcePolicy.CustomStatements.[]';
    const settled = ({ Globals, ...t }: Bag): unknown => {
      const Resources = { ...(t['Resources'] as Bag), Globals: { Type: 'G', Properties: { Globals } } };
      return simulate({ ...t, Resources }, { values: REAL, transform: false })['Resources'];
    };

    it.each([
      'Authorizers.A.UserPoolArn',
      'Authorizers.A.UserPoolArn.[]',
      'Authorizers.A.FunctionArn',
      'Authorizers.A.FunctionInvokeRole',
      'Authorizers.A.IdentitySource',
      'Authorizers.A.Identity.Header',
      'Authorizers.A.Identity.ValidationExpression',
      'Authorizers.A.Identity.ReauthorizeEvery',
      'Authorizers.A.JwtConfiguration.issuer',
      'Authorizers.A.JwtConfiguration.audience',
      'Authorizers.A.JwtConfiguration.audience.[]',
      ...LISTS.map((path) => `${path}.[]`),
      `${STATEMENT}.Principal.AWS`,
      `${STATEMENT}.Resource`,
      `${STATEMENT}.Action.[]`,
      'InvokeRole',
      'UsagePlan.Tags.[].Value',
      'UsagePlan.UsagePlanName',
      'UsagePlan.Description',
      'UsagePlan.Quota.Limit',
      'UsagePlan.Quota.Period',
      'UsagePlan.Throttle.RateLimit',
      'UsagePlan.Throttle.BurstLimit',
      ...GRAPHQL,
      ...GRAPHQL.map((path) => `Additional.[].${path}`),
    ])('is kept over an unknown value AWS::Serverless only copies: %s', async (path) => {
      const Mappings = { M: { prod: { v: 1 }, dev: { v: 2 } } };
      const values = [
        P,
        { Ref: 'Size' },
        { Ref: 'Secret' },
        { 'Fn::Sub': 'x${Stage}' },
        { 'Fn::Join': ['/', ['x', P]] },
        { 'Fn::If': ['IsProd', 100, P] },
        { 'Fn::Select': [0, { Ref: 'Names' }] },
        { 'Fn::FindInMap': ['M', P, 'v'] },
      ];
      const places = [
        (v: unknown): Bag => apiAuth(path, v),
        (v: unknown): Bag => auth(FN, event(member(path, v))),
        (v: unknown): Bag => ({ Globals: { Api: { Auth: member(path, v) } }, Resources: {} }),
      ];
      for (const order of [[SAM], [LE, SAM], [SAM, LE]]) {
        for (const at of places) {
          for (const value of values) {
            const t = at(value);
            const got = await expand({ ...BASE, Mappings, ...t }, order);
            expect(settled({ ...got, Mappings }), JSON.stringify(value)).toEqual(settled({ ...BASE, Mappings, ...t }));
          }
        }
      }
    });

    it.each([
      'DefaultAuthorizer',
      'Authorizer',
      'ApiKeyRequired',
      'EnableIamAuthorizer',
      'OverrideApiAuth',
      'Authorizers.A.AuthorizerPayloadFormatVersion',
      'Authorizers.A.EnableSimpleResponses',
      'AddDefaultAuthorizerToCorsPreflight',
      'Type',
      'Unheard',
      'UsagePlan',
      'UsagePlan.CreateUsagePlan',
      'Authorizers',
      'Authorizers.A',
      'Authorizers.A.FunctionPayloadType',
      'Authorizers.A.DisableFunctionDefaultPermissions',
      'Authorizers.A.Identity',
      'Authorizers.A.JwtConfiguration',
      'ResourcePolicy',
      'ResourcePolicy.SourceVpcWhitelist.[]',
      'ResourcePolicy.SourceVpcBlacklist.[]',
      'ResourcePolicy.CustomStatements',
      STATEMENT,
    ])('is refused over an unknown value that decides it: %s', async (path) => {
      for (const order of ORDERS) {
        await expect(expand({ ...BASE, ...apiAuth(path, P) }, order)).rejects.toThrow(/reads parameter "?Stage/);
      }
    });

    it.each([...LISTS, ...IDENTITY, ...IDENTITY.map((path) => `${path}.[]`), 'Authorizers.A.UserPoolArn'])(
      'takes an unknown list only where AWS::Serverless reads the parameter itself: %s',
      async (path) => {
        const at = (value: unknown): Bag => ({ ...BASE, Mappings: { L: { prod: { v: ['a'] } } }, ...apiAuth(path, value) });
        const value = path.endsWith('[]') ? P : { Ref: 'Names' };
        for (const order of [[SAM], [SAM, LE]]) expect(await expand(at(value), order)).toBeDefined();
        await expect(expand(at(value), [LE, SAM])).rejects.toThrow(/reads parameter "?(Names|Stage)/);
        for (const list of [{ 'Fn::Split': [',', P] }, { 'Fn::FindInMap': ['Absent', P, 'v'] }, { 'Fn::FindInMap': ['L', P, 'v'] }]) {
          await expect(expand(at(list), [LE, SAM])).rejects.toThrow(/reads parameter "?Stage/);
        }
      }
    );

    it('takes an unknown list in any order where AWS::Serverless copies one', async () => {
      const Names = { Ref: 'Names' };
      const Condition = { IpAddress: { 'aws:SourceIp': Names }, StringEquals: { 'aws:SourceVpc': P } };
      const statement = { Effect: 'Allow', Principal: '*', Action: Names, Resource: Names, Condition };
      for (const order of ORDERS) {
        for (const t of [apiAuth('Authorizers.A.JwtConfiguration.audience', Names), apiAuth(STATEMENT, statement)]) {
          expect((await expand({ ...BASE, ...t }, order))['Resources']).toEqual(t['Resources']);
        }
      }
    });

    it('is refused where a function above the setting reads an unknown value', async () => {
      const fns = (v: unknown): unknown[] => [
        { Ref: v },
        { 'Fn::FindInMap': ['M', { Ref: v }, 'v'] },
        { 'Fn::Select': [{ Ref: v }, [{}, {}]] },
      ];
      const places = (v: unknown): Bag[] => [
        auth(FN, v as Bag),
        auth(FN, { Events: v }),
        auth(FN, { Events: { E: v } }),
        auth(FN, { Events: { E: { Type: 'Api', Properties: v } } }),
        auth(FN, { FunctionUrlConfig: v }),
        { Globals: v, Resources: {} },
        { Globals: { Api: v }, Resources: {} },
      ];
      for (const order of ORDERS) {
        for (const t of fns('Stage').flatMap(places)) {
          await expect(expand({ ...BASE, ...t }, order), JSON.stringify(t)).rejects.toThrow(/reads parameter "?Stage/);
        }
      }
      for (const t of fns('Fixed').flatMap(places)) expect(await expand({ ...BASE, ...t }, [SAM])).toBeDefined();
    });

    it('is refused where a snippet beside it can bring it in and a value is unknown', async () => {
      const Include = { 'Fn::Transform': { Name: 'AWS::Include', Parameters: { Location: 's3://b/k' } } };
      const at: Bag[] = [
        auth(FN, { ...Include, Handler: 'h' }),
        auth(FN, { Events: Include }),
        auth(FN, { Events: { E: { Type: 'Api', Properties: Include } } }),
        auth(FN, { FunctionUrlConfig: Include }),
        auth('AWS::Serverless::Api', { Auth: Include }),
        auth('AWS::Serverless::Api', { Auth: { ...Include, ApiKeyRequired: true } }),
        { Globals: Include, Resources: {} },
        { Globals: { Api: Include }, Resources: {} },
      ];
      const { Parameters: _parameters, Conditions: _conditions, ...none } = BASE;
      for (const t of at) {
        await expect(expand({ ...BASE, ...t }, [SAM]), JSON.stringify(t)).rejects.toThrow(/can read parameter/);
        const known = await expand({ ...none, ...t }, [SAM], undefined, {}, new Set()).catch(String);
        expect(String(known)).not.toMatch(/can read parameter/);
      }
      const body = auth('AWS::Serverless::Api', { StageName: 's', DefinitionBody: Include });
      expect(String(await expand({ ...BASE, ...body }, [SAM]).catch(String))).not.toMatch(/can read parameter/);
    });

    it('takes a snippet beside a NoEcho parameter, which CloudFormation hides from it too', async () => {
      const Include = { 'Fn::Transform': { Name: 'AWS::Include', Parameters: { Location: 's3://b/k' } } };
      const Parameters = { Secret: { Type: 'String', NoEcho: true } };
      const body = auth(FN, { ...Include, Events: Include });
      for (const t of [body, { ...body, Globals: Include }]) {
        expect(String(await expand({ ...t, Parameters }, [SAM]).catch(String))).not.toMatch(/can read parameter/);
      }
      const direct = { ...auth(FN, event({ ...Include, Authorizer: { Ref: 'Secret' } })), Parameters };
      await expect(expand(direct, [SAM])).rejects.toThrow(/reads parameter "?Secret/);
      const table = auth('AWS::Serverless::SimpleTable', Include);
      for (const t of [table, { ...table, Globals: { SimpleTable: Include } }]) {
        expect(String(await expand({ ...BASE, ...t }, [SAM]).catch(String))).not.toMatch(/can read parameter/);
      }
    });

    it('is refused under a key a loop writes, unless the loop shows another name', async () => {
      const loop = (items: unknown, key: string, value: unknown): Bag => ({ 'Fn::ForEach::S': ['K', items, { [key]: value }] });
      const Auth = { DefaultAuthorizer: P };
      const Api = 'AWS::Serverless::Api';
      const refused = [
        auth(Api, loop(['Auth'], '${K}', Auth)),
        auth(Api, loop(['Au'], '${K}th', Auth)),
        auth(Api, loop(['A-uth'], '&{K}', Auth)),
        auth(Api, loop([{ 'Fn::Sub': '${Fixed}' }], '${K}', Auth)),
        auth(Api, loop([{ Ref: 'Path' }], '${K}', Auth)),
        auth(FN, loop(['Events'], '${K}', event(Auth)['Events'])),
        auth(FN, { FunctionUrlConfig: loop(['AuthType'], '${K}', P) }),
        auth(Api, { 'Fn::ForEach::O': ['J', ['Auth'], loop(['x'], '${J}', Auth)] }),
        { Globals: loop(['Api'], '${K}', { Auth }), Resources: {} },
        { Resources: loop(['Api'], 'R${K}', { Type: 'AWS::Serverless::${K}', Properties: { Auth } }) },
      ];
      for (const t of refused) {
        await expect(expand({ ...BASE, ...t }, [LE, SAM]), JSON.stringify(t)).rejects.toThrow(/reads parameter "?Stage/);
      }
      for (const other of [loop(['Name', 'Description'], '${K}', P), loop(['Na-me'], '&{K}', P)]) {
        expect(await expand({ ...BASE, ...auth(Api, other) }, [LE, SAM])).toBeDefined();
      }
      const Domain = { BasePath: P };
      const base = { Resources: loop(['Api'], 'R${K}', { Type: 'AWS::Serverless::${K}', Properties: { Domain } }) };
      await expect(expand({ ...BASE, ...base }, [LE, SAM])).rejects.toThrow(/root of the domain/);
    });

    it('reads the collection of such a loop from the parameters cdkd knows', async () => {
      const at = (items: unknown, value: unknown, more: Bag = {}): Bag => ({
        ...auth('AWS::Serverless::Api', { 'Fn::ForEach::S': ['K', items, { '${K}': value }] }),
        Parameters: {
          Stage: { Type: 'String' },
          Names: { Type: 'CommaDelimitedList', Default: 'Name, Description' },
          One: { Type: 'String', Default: 'Name' },
          Secret: { Type: 'CommaDelimitedList', NoEcho: true, Default: 'Name' },
          ...more,
        },
      });
      const run = (t: Bag, known: Record<string, string> = {}) =>
        expand(t, [LE, SAM], undefined, known, new Set(['Stage', ...Object.keys(known)]));
      const names = { Ref: 'Names' };
      const refused = /reads parameter "?Stage/;
      expect(await run(at(names, P))).toMatchObject({ Resources: { R: { Properties: { Name: P, Description: P } } } });
      expect(await run(at([{ Ref: 'One' }, 'Description'], P))).toMatchObject({ Resources: { R: { Properties: { Name: P, Description: P } } } });
      const Auth = { DefaultAuthorizer: P };
      await expect(run(at(names, Auth, { Names: { Type: 'CommaDelimitedList', Default: 'Name, Auth' } }))).rejects.toThrow(refused);
      await expect(run(at(names, Auth), { Names: 'Name,Auth' })).rejects.toThrow(refused);
      await expect(run(at([{ Ref: 'One' }], Auth, { One: { Type: 'String', Default: 'Auth' } }))).rejects.toThrow(refused);
      const unknown = at(names, P);
      await expect(expand(unknown, [LE, SAM], undefined, {}, new Set(['Stage', 'Names']))).rejects.toThrow(refused);
      await expect(run(at({ Ref: 'Secret' }, P))).rejects.toThrow(refused);
      const ssm = { Names: { Type: 'AWS::SSM::Parameter::Value<List<String>>', Default: 'Name' } };
      await expect(run(at(names, P, ssm))).rejects.toThrow(refused);
    });

    it('is refused over a computed name, which can be any parameter', async () => {
      const names = [{ 'Fn::Join': ['', ['Sta', 'ge']] }, 'Sta${X}'];
      for (const Ref of names) {
        for (const path of ['DefaultAuthorizer', 'Authorizers.A.UserPoolArn']) {
          await expect(expand({ ...BASE, ...apiAuth(path, { Ref }) }, [LE, SAM])).rejects.toThrow(/can read parameter/);
        }
      }
    });

    it('is refused by its whole path', async () => {
      const t = auth(FN, { Events: { Get: { Type: 'Api', Properties: { Auth: { Authorizer: P } } } } });
      await expect(expand({ ...BASE, ...t }, [SAM])).rejects.toThrow(
        'Resources.R.Properties.Events.Get.Properties.Auth.Authorizer'
      );
    });

    it('is refused where an unknown value decides that a copied member is there', async () => {
      const none = { Ref: 'AWS::NoValue' };
      const pool = { UserPoolArn: P };
      const cases: Bag[] = [
        apiAuth('Authorizers.A', { 'Fn::If': ['IsProd', pool, none] }),
        apiAuth('Authorizers', { 'Fn::If': ['IsProd', { A: pool }, none] }),
        apiAuth('Authorizers.A.UserPoolArn', { 'Fn::If': ['IsProd', P, none] }),
        apiAuth('Authorizers.A.UserPoolArn', { 'Fn::If': ['IsProd', ['a'], 'b'] }),
        apiAuth('Authorizers.A.UserPoolArn', { 'Fn::If': ['IsProd', { 'Fn::Select': [0, [none]] }, 'b'] }),
        apiAuth('Authorizers', { 'Fn::ForEach::L': ['N', { Ref: 'Names' }, { 'A${N}': { UserPoolArn: 'x' } }] }),
        auth('AWS::Serverless::Api', { 'Fn::If': ['IsProd', { Auth: { Authorizers: { A: pool } } }, {}] }),
      ];
      for (const t of cases) {
        for (const order of ORDERS) {
          await expect(expand({ ...BASE, ...t }, order), JSON.stringify(t)).rejects.toThrow(/reads parameter/);
        }
      }
    });

    it('holds the pool a parent makes in the authorizer of its child', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-9913-'));
      try {
        const child = join(dir, 'child.json');
        const securityOf = (t: Bag): unknown => (t['Resources'] as Record<string, Bag>)['Api'];
        const Api = {
          Type: 'AWS::Serverless::Api',
          Properties: {
            StageName: 's',
            Auth: { DefaultAuthorizer: 'Pool', Authorizers: { Pool: { UserPoolArn: { Ref: 'PoolArn' } } } },
          },
        };
        for (const order of [[SAM], [SAM, LE], [LE, SAM]]) {
          const template = { Transform: order, Parameters: { PoolArn: { Type: 'String' } }, Resources: { Api } };
          writeFileSync(child, JSON.stringify(template));
          const seen: { passed: unknown; values: unknown }[] = [];
          let expanded: Bag | undefined;
          const parent = {
            Resources: {
              Pool: { Type: 'AWS::Cognito::UserPool' },
              Child: {
                Type: 'AWS::CloudFormation::Stack',
                Properties: { Parameters: { PoolArn: { 'Fn::GetAtt': ['Pool', 'Arn'] } } },
              },
            },
          };
          await expandNestedTemplateMacros(
            { template: parent, stackName: 'Parent', nestedTemplates: { Child: child } },
            async (t, _path, passed, values) => {
              seen.push({ passed, values });
              const { Transform: _transform, ...body } = t as unknown as Bag;
              expanded = await expand(body, order, undefined, Object.fromEntries(values), passed);
              return expanded as never;
            }
          );
          expect(seen).toEqual([{ passed: new Set(['PoolArn']), values: new Map() }]);
          expect(securityOf(expanded!)).toEqual(Api);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('does not concern what else AWS::Serverless reads', async () => {
      const Properties = {
        CodeUri: { Bucket: P, Key: P },
        Role: P,
        Timeout: { Ref: 'Size' },
        Environment: { Variables: { A: P } },
        VpcConfig: { SubnetIds: { Ref: 'Names' }, SecurityGroupIds: [P] },
        Policies: [{ SQSSendMessagePolicy: { QueueName: P } }],
        Events: { Q: { Type: 'SQS', Properties: { Queue: P } } },
      };
      const DefinitionBody = { swagger: '2.0', info: { title: P }, paths: { '/p': { get: { uri: P } } } };
      const Resources = {
        F: { Type: FN, Properties },
        Api: { Type: 'AWS::Serverless::Api', Properties: { StageName: P, DefinitionBody } },
      };
      for (const order of ORDERS) {
        expect((await expand({ ...BASE, Resources }, order))['Resources']).toEqual(Resources);
      }
    });
  });
});
