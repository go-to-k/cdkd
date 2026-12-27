import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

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
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { resetDoubles } from './_held-reference-doubles.js';
import { PUBLIC, type Bag } from './_held-reference-harness.js';
import { World } from './_held-reference-world.js';

beforeEach(resetDoubles);

const child: Bag = {
  Parameters: {
    Mode: { Type: 'String', Default: 'off' },
    Token: { Type: 'String', Default: PUBLIC },
  },
  Conditions: { On: { 'Fn::Equals': [{ Ref: 'Mode' }, 'on'] } },
  Resources: {
    T: {
      Type: 'AWS::SNS::Topic',
      Properties: { DisplayName: { 'Fn::If': ['On', { Ref: 'Token' }, 'plain'] } },
    },
  },
};

const whole = (w: World, block: unknown): Bag => {
  const row = w.nested(child);
  return { ...row, Properties: { ...(row['Properties'] as Bag), Parameters: block } };
};
const parent = (flag: string, row: Bag): Bag => ({
  Parameters: { Flag: { Type: 'String', Default: flag } },
  Conditions: { UseA: { 'Fn::Equals': [{ Ref: 'Flag' }, 'yes'] } },
  Resources: { C: row },
});

/** Rows that pass `Mode: on` to the child, so `T` reads `Token`. */
const PASSING: Record<string, (w: World) => Bag> = {
  'a literal': (w) => parent('yes', w.nested(child, { Mode: 'on' })),
  'a whole-block Fn::If': (w) =>
    parent('yes', whole(w, { 'Fn::If': ['UseA', { Mode: 'on' }, { Ref: 'AWS::NoValue' }] })),
  'a whole-block Fn::If, its other branch passing another value': (w) =>
    parent('no', whole(w, { 'Fn::If': ['UseA', { Mode: 'off' }, { Mode: 'on' }] })),
  'a per-name Fn::If': (w) =>
    parent('yes', w.nested(child, { Mode: { 'Fn::If': ['UseA', 'on', { Ref: 'AWS::NoValue' }] } })),
};

describe.each(Object.keys(PASSING))('the text an earlier cdkd sent, under %s', (shape) => {
  it('is corrected by one deploy, and shown by cdkd diff first', async () => {
    const w = new World();
    const template = PASSING[shape]!(w);
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.live.get('T')).toEqual({ DisplayName: 'public-text' });
    w.states.get('R~C')!.resources['T']!.properties = { DisplayName: PUBLIC };
    w.live.set('T', { DisplayName: PUBLIC });

    expect((await w.diff(template)).changed).toContain('R/C');
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.live.get('T')).toEqual({ DisplayName: 'public-text' });
    const runs = w.states.get('R~C')!.lastModified;
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.states.get('R~C')!.lastModified).toBe(runs);
  });
});

describe('a row whose taken branch passes nothing', () => {
  it('is checked with the defaults, and its child is not run', async () => {
    const w = new World();
    const template = parent(
      'no',
      whole(w, { 'Fn::If': ['UseA', { Mode: 'on' }, { Ref: 'AWS::NoValue' }] })
    );
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.live.get('T')).toEqual({ DisplayName: 'plain' });
    const runs = w.states.get('R~C')!.lastModified;
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.states.get('R~C')!.lastModified).toBe(runs);
  });
});
