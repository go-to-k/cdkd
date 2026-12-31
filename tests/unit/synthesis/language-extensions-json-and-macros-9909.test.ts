/**
 * A template expanded with stand-in values deploys as the one CloudFormation expands with the real
 * values: inside `Fn::ToJsonString`, where every value holds a quote and a backslash
 * (go-to-k/cdkd#9909), and beside a macro that acts on the types it reads (go-to-k/cdkd#9910).
 *
 * Replay a failure with the `{ seed, path, endOnFailure: true }` fast-check prints, pasted into
 * the `fc.assert` parameters below.
 */
import { createHash } from 'node:crypto';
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
import { simulate } from './_language-extensions-sim.js';

type Bag = Record<string, unknown>;
const LE = 'AWS::LanguageExtensions';
const SAM = 'AWS::Serverless-2016-10-31';
const TRICKY = 'a"b\\c\nd';
let failure: string | undefined;

/** Acts on what it reads, as SAM does: a flag must be a boolean or a function; an ID is a hash. */
function serverless(template: Bag): Bag {
  const resources = Object.entries(template['Resources'] as Record<string, Bag>).map(([id, r]) => {
    if (r['Type'] !== 'Serverless') return [id, r];
    const { Enabled, ...properties } = r['Properties'] as Bag;
    if (typeof Enabled !== 'boolean' && (Enabled === null || typeof Enabled !== 'object')) {
      throw new Error("Type of property 'Enabled' is invalid.");
    }
    const hash = createHash('sha256').update(JSON.stringify(properties)).digest('hex');
    return [id, { ...r, Type: 'T', Properties: { ...properties, State: Enabled ? 'ON' : 'OFF' }, Metadata: { hash } }];
  });
  return { ...template, Resources: Object.fromEntries(resources) as Bag };
}

const runMacros = (template: Bag, order: readonly string[], values: Bag): Bag => {
  const { Transform: _transform, ...body } = template;
  return order.reduce<Bag>(
    (t, macro) => (macro === SAM ? serverless(t) : simulate(t, { values, transform: true })),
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

async function expand(
  template: Bag,
  order: readonly string[],
  stackName?: string,
  known: Record<string, string> = {}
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
      nested: new Set(['Stage', 'Text', 'Size', 'Names', 'Secret', 'Tier', 'Path']),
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
        const [first, second] = [await hash(t, order, 'MyApp'), await hash(t, order, 'MyApp')];
        // CloudFormation shows a macro that runs first the function, whatever its value is.
        if (order[0] === LE) expect(second).not.toEqual(first);
      }
    );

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
  });
});
