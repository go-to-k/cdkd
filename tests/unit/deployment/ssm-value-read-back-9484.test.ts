/**
 * Resources that read back, through `Fn::GetAtt`, a value another resource built from a secret
 * reference: an unchanged template sends nothing, and a new value reaches each reader once.
 */
import { beforeEach, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', async () =>
  (await import('./_held-reference-doubles.js')).loggerModule()
);
vi.mock('../../../src/utils/aws-clients.js', async () =>
  (await import('./_held-reference-doubles.js')).awsClientsModule()
);
vi.mock('@aws-sdk/client-cloudformation', async (actual) =>
  (await import('./_held-reference-doubles.js')).cloudFormationModule(await actual<object>())
);
vi.mock('@aws-sdk/client-secrets-manager', async (actual) =>
  (await import('./_held-reference-doubles.js')).secretsManagerModule(await actual<object>())
);
vi.mock('@aws-sdk/client-ssm', async (actual) =>
  (await import('./_held-reference-doubles.js')).ssmModule(await actual<object>())
);
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);

import { aws, resetDoubles } from './_held-reference-doubles.js';
import { SECRET, SHORT, type Bag } from './_held-reference-harness.js';
import { World } from './_held-reference-world.js';

const parameter = (Value: unknown, rest: Bag = {}): Bag => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, ...rest },
});
const READ = { 'Fn::GetAtt': ['Whole', 'Value'] };
const READERS: Record<string, unknown> = {
  whole: READ,
  join: { 'Fn::Join': ['/', ['pre', READ]] },
  sub: { 'Fn::Sub': 'pre/${Whole.Value}' },
};
const template = (reader: unknown, whole: unknown, rest: Bag = {}): Bag => ({
  Resources: {
    Whole: parameter(whole),
    Reader: parameter(reader, rest),
    // Reads the value one more step away.
    Chained: parameter({ 'Fn::GetAtt': ['Reader', 'Value'] }),
  },
});
const sentIds = (world: World): string[] => world.sent.map(({ id }) => id).sort();
const valueOf = (world: World, id: string): unknown => world.live.get(id)!['Value'];

beforeEach(() => {
  resetDoubles();
  aws.secret = { long: 'first-made-up-value', short: 'second-made-up-value' };
});

for (const [name, reader] of Object.entries(READERS)) {
  for (const around of ['', 'postgres://app:']) {
    it(`${name}, of a value ${around === '' ? 'that is the reference' : 'around it'}`, async () => {
      const world = new World();
      const holding = (reference: string): Bag => template(reader, `${around}${reference}`);
      const prefix = name === 'whole' ? '' : 'pre/';

      expect(await world.deploy(holding(SECRET))).toBeUndefined();
      expect(sentIds(world)).toEqual(['Chained', 'Reader', 'Whole']);
      expect(valueOf(world, 'Reader')).toBe(`${prefix}${around}first-made-up-value`);
      expect((await world.diff(holding(SECRET))).changed).toEqual([]);
      await world.deploy(holding(SECRET));
      expect(sentIds(world)).toEqual([]);

      expect((await world.diff(holding(SHORT))).changed).toEqual(['R/Chained', 'R/Reader', 'R/Whole']);
      expect(await world.deploy(holding(SHORT))).toBeUndefined();
      expect(sentIds(world)).toEqual(['Chained', 'Reader', 'Whole']);
      expect(valueOf(world, 'Chained')).toBe(`${prefix}${around}second-made-up-value`);
      expect((await world.diff(holding(SHORT))).changed).toEqual([]);
      await world.deploy(holding(SHORT));
      expect(sentIds(world)).toEqual([]);
    });
  }
}

it.each([1, 2])('a reader follows a rotated value, after %i deploys', async (deploys) => {
  const world = new World();
  const described = (Description: string): Bag => {
    const out = template(READ, SECRET);
    ((out['Resources'] as Bag)['Whole'] as Bag)['Properties'] = {
      Type: 'String',
      Value: SECRET,
      Description,
    };
    return out;
  };
  for (let n = 0; n < deploys; n++) await world.deploy(described('one'));
  aws.secret = { long: 'rotated-made-up-value', short: 'unused-value' };

  // A rotation alone sends nothing, as in CloudFormation.
  await world.deploy(described('one'));
  expect(sentIds(world)).toEqual([]);

  expect((await world.diff(described('two'))).changed).toEqual(['R/Chained', 'R/Reader', 'R/Whole']);
  await world.deploy(described('two'));
  for (const id of ['Whole', 'Reader', 'Chained']) {
    expect(valueOf(world, id)).toBe('rotated-made-up-value');
  }
  await world.deploy(described('two'));
  expect(sentIds(world)).toEqual([]);
});

it('a short value is sent once, and is no reason to rewrite text that happens to hold it', async () => {
  aws.secret = { long: 'q7', short: 'z' };
  const world = new World();
  const holding = template(READ, SECRET, { Description: 'faq7 for the team' });
  await world.deploy(holding);
  expect((await world.diff(holding)).changed).toEqual([]);
  await world.deploy(holding);
  expect(sentIds(world)).toEqual([]);
  expect(world.states.get('R')!.resources['Reader']!.properties['Description']).toBe(
    'faq7 for the team'
  );
});

it('a literal equal to the value stays as written', async () => {
  const world = new World();
  const holding = template(READ, SECRET, { Description: 'first-made-up-value' });
  await world.deploy(holding);
  expect((await world.diff(holding)).changed).toEqual([]);
  await world.deploy(holding);
  expect(sentIds(world)).toEqual([]);
});

it('a record that holds the value itself is sent once more and is then quiet', async () => {
  const world = new World();
  const holding = template(READ, SECRET);
  await world.deploy(holding);
  const { properties, attributes } = world.states.get('R')!.resources['Reader']!;
  properties['Value'] = attributes!['Value'] = 'first-made-up-value';
  await world.deploy(holding);
  expect(sentIds(world)).toContain('Reader');
  await world.deploy(holding);
  expect(sentIds(world)).toEqual([]);
});
