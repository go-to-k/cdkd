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
  },
  Mappings: { M: { prod: { v: 'm"p' }, fixed: { v: 'mf' } } },
  Conditions: {
    IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] },
    IsMe: { 'Fn::Equals': [{ Ref: 'AWS::StackName' }, 'MyApp-prod'] },
    IsSecret: { 'Fn::Equals': [{ Ref: 'Secret' }, 'x'] },
    IsFixed: { 'Fn::Equals': [{ Ref: 'Fixed' }, 'fixed'] },
    NotMe: { 'Fn::Not': [{ Condition: 'IsMe' }] },
  },
};

async function expand(template: Bag, order: readonly string[], stackName?: string): Promise<Bag> {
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
      nested: new Set(['Stage', 'Text', 'Size', 'Names', 'Secret']),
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

const condition = fc.constantFrom('IsProd', 'IsMe', 'IsSecret', 'IsFixed', 'NotMe');
const { text } = fc.letrec<{ text: unknown }>((tie) => ({
  text: fc.oneof(
    { maxDepth: 3, withCrossShrink: true },
    fc.constantFrom<unknown>(
      'l"it',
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

/** `undefined` where cdkd stops with an error instead. */
async function outcome(template: Bag, order: readonly string[], name?: string): Promise<unknown> {
  let expanded: Bag;
  try {
    expanded = await expand(template, order, name);
  } catch (error) {
    expect((error as Error).message).toMatch(/cdkd cannot expand|received a stand-in text/);
    return undefined;
  }
  expect(JSON.stringify(expanded)).not.toMatch(/Cdkd(?:Stash|Out|Fn|Stack)|cdkd(?:hf|mx)/);
  expect(expanded['Parameters']).toEqual(BASE['Parameters']);
  return deployed(expanded);
}

describe('expanding with stand-in values', () => {
  it('writes the JSON text CloudFormation writes, for generated documents', async () => {
    let refused = 0;
    await fc.assert(
      fc.asyncProperty(document, async (value) => {
        const t = withResources({ Q: { Type: 'T', Properties: { V: value } } });
        const got = await outcome(t, [LE]);
        if (got === undefined) refused++;
        else expect(got).toEqual(deployed(runMacros(t, [LE], REAL)));
      }),
      { numRuns: 1500 }
    );
    expect(refused).toBeLessThan(150);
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

  it('hands the other macro the same text on every run', async () => {
    const t = withResources({
      Q: { Type: 'Serverless', Properties: { Enabled: true, V: { 'Fn::If': ['IsProd', { Ref: 'AWS::StackId' }, 'b'] } } },
    });
    for (const order of [[LE, SAM], [SAM, LE]]) {
      const hash = async (): Promise<unknown> =>
        ((await expand(t, order)) as { Resources: { Q: Bag } }).Resources.Q['Metadata'];
      expect(await hash()).toEqual(await hash());
    }
  });
});
