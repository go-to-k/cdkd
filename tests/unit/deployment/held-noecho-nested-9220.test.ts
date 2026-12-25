/**
 * A `{{resolve:...}}` reference a NoEcho parameter holds, handed to nested stacks through the real
 * provider, and what `cdkd diff` says about the same records.
 */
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

import { aws, kms, logged, resetDoubles } from './_held-reference-doubles.js';
import { PUBLIC, SECRET, SECURE, SHORT, type Bag } from './_held-reference-harness.js';
import { REGION, warnings, World } from './_held-reference-world.js';

const FUNCTION = 'AWS::Lambda::Function';
const reader = (name: string): Bag => ({
  Conditions: { IsValue: { 'Fn::Equals': [{ Ref: name }, 'plain-secret-value'] } },
  Resources: {
    F: {
      Type: FUNCTION,
      Properties: { Environment: { Variables: { X: { Ref: name } } } },
    },
    // `cdkd diff` reads no secret, so it can preview only the text side of this condition.
    G: {
      Type: FUNCTION,
      Properties: { Role: { 'Fn::If': ['IsValue', 'value', 'other'] } },
    },
  },
});

/** Where the resource that reads the value stands, and what hands the value to it. */
const LEVELS: Record<string, (world: World, token: string) => { template: Bag; stack: string }> = {
  'a child given Ref': (world, token) => ({
    stack: 'R~C',
    template: {
      Parameters: { P: { Type: 'String', NoEcho: true, Default: token } },
      Resources: {
        C: world.nested({ Parameters: { Q: { Type: 'String' } }, ...reader('Q') }, { Q: { Ref: 'P' } }),
      },
    },
  }),
  'a child whose own parameter is NoEcho': (world, token) => ({
    stack: 'R~C',
    template: {
      Parameters: { P: { Type: 'String', NoEcho: true, Default: token } },
      Resources: {
        C: world.nested(
          { Parameters: { Q: { Type: 'String', NoEcho: true } }, ...reader('Q') },
          { Q: { Ref: 'P' } }
        ),
      },
    },
  }),
  'a grandchild': (world, token) => ({
    stack: 'R~C~D',
    template: {
      Parameters: { P: { Type: 'String', NoEcho: true, Default: token } },
      Resources: {
        C: world.nested(
          {
            Parameters: { M: { Type: 'String' } },
            Resources: {
              D: world.nested(
                { Parameters: { Q: { Type: 'String' } }, ...reader('Q') },
                { Q: { Ref: 'M' } }
              ),
            },
          },
          { M: { Ref: 'P' } }
        ),
      },
    },
  }),
};

beforeEach(resetDoubles);

const cells = Object.keys(LEVELS).flatMap((level) =>
  [true, false].map((reported) => ({ level, reported }))
);

describe.each(cells)('$level (reported $reported)', ({ level, reported }) => {
  const world = (): World => new World(reported ? [] : ['Environment']);
  const variable = (w: World): unknown =>
    ((w.live.get('F')?.['Environment'] as Bag | undefined)?.['Variables'] as Bag | undefined)?.['X'];

  it('is sent the value once, compares the value, and shows it nowhere', async () => {
    const w = world();
    const { template } = LEVELS[level]!(w, SECRET);
    expect(await w.deploy(template)).toBeUndefined();
    expect(variable(w)).toBe('plain-secret-value');
    expect(w.live.get('G')?.['Role']).toBe('value');
    w.expectHidden('plain-secret-value');
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent).toEqual([]);
    expect(warnings()).toEqual([]);
    expect((await w.diff(template)).changed.filter((id) => !id.endsWith('/G'))).toEqual([]);
  });

  it('shows a short value nowhere', async () => {
    const w = world();
    expect(await w.deploy(LEVELS[level]!(w, SHORT).template)).toBeUndefined();
    expect(variable(w)).toBe('q7');
    w.expectHidden('q7');
  });

  it('is not sent a rotated secret, and is sent another reference', async () => {
    const w = world();
    const first = LEVELS[level]!(w, SHORT);
    await w.deploy(first.template);
    aws.secret = { long: 'plain-secret-value', short: 'z9' };
    expect(await w.deploy(first.template)).toBeUndefined();
    expect(w.sent).toEqual([]);
    expect(await w.deploy(LEVELS[level]!(w, SECURE).template)).toBeUndefined();
    expect(w.sent.filter(({ id }) => id === 'F')).toHaveLength(1);
    expect(variable(w)).toBe('plain-secure-value');
    w.expectHidden('plain-secure-value', 'z9', 'q7');
  });

  it('is sent the value where an earlier cdkd sent the text, once', async () => {
    const w = world();
    const { template, stack } = LEVELS[level]!(w, SECRET);
    await w.deploy(template);
    const text = { Environment: { Variables: { X: SECRET } } };
    w.sentTheText(stack, 'F', 'Environment', 'Q', SECRET, text);
    if (stack === 'R~C~D') w.sentTheText('R~C', 'D', 'Parameters', 'M', SECRET);
    w.sentTheText('R', 'C', 'Parameters', 'P', SECRET);
    const preview = await w.diff(template);
    expect(preview.changed).toContain('R/C');
    expect(preview.changed).toContain(`${stack}/F`);
    expect(preview.text).toMatch(/F\.Environment hold the text of a/);
    expect(preview.text).not.toContain('plain-secret-value');
    expect(preview.text).not.toContain(SECRET);
    expect(await w.deploy(template)).toBeUndefined();
    expect(variable(w)).toBe('plain-secret-value');
    w.expectHidden('plain-secret-value');
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent).toEqual([]);
  });
});

describe.each([true, false])("a child's own default (reported %s)", (reported) => {
  const own = (w: World, token: string): Bag => ({
    Resources: {
      C: w.nested({
        Parameters: { Q: { Type: 'String', NoEcho: true, Default: token } },
        Resources: {
          F: { Type: FUNCTION, Properties: { Environment: { Variables: { X: { Ref: 'Q' } } } } },
        },
      }),
    },
  });

  it.each([true, false])('holding the text is corrected once (MAC %s)', async (mac) => {
    const w = new World(reported ? [] : ['Environment']);
    const template = own(w, SECRET);
    await w.deploy(template);
    expect((await w.diff(template)).changed).toEqual([]);
    await w.deploy(template);
    expect(w.sent).toEqual([]);

    w.sentTheText('R~C', 'F', 'Environment', 'Q', SECRET, {
      Environment: { Variables: { X: SECRET } },
    });
    if (!mac) delete w.states.get('R~C')!.resources['F']!.noEchoValueMacs;
    expect((await w.diff(template)).changed).toContain('R/C');
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.live.get('F')).toEqual({ Environment: { Variables: { X: 'plain-secret-value' } } });
    w.expectHidden('plain-secret-value');
    const runs = w.states.get('R~C')!.lastModified;
    await w.deploy(template);
    expect(w.sent).toEqual([]);
    expect(w.states.get('R~C')!.lastModified).toBe(runs);
    expect((await w.diff(template)).changed).toEqual([]);
  });

  it('that AWS already holds the value of is looked at once', async () => {
    const w = new World(reported ? [] : ['Environment']);
    const template = own(w, SECRET);
    await w.deploy(template);
    delete w.states.get('R~C')!.resources['F']!.noEchoValueMacs;
    await w.deploy(template);
    expect((await w.diff(template)).changed).toEqual([]);
  });
});

describe('cdkd diff of the stack itself', () => {
  const template = (token: string): Bag => ({
    Parameters: { P: { Type: 'String', NoEcho: true, Default: token } },
    Resources: {
      F: { Type: FUNCTION, Properties: { Environment: { Variables: { X: { Ref: 'P' } } } } },
    },
  });

  it('says the text is replaced, reads no secret and prints no reference of the parameter', async () => {
    const w = new World();
    await w.deploy(template(SECRET));
    expect((await w.diff(template(SECRET))).changed).toEqual([]);
    w.sentTheText('R', 'F', 'Environment', 'P', SECRET);
    const text = await w.diff(template(SECRET));
    expect(text.changed).toEqual(['R/F']);
    expect(text.text).toContain('an earlier cdkd sent the text');
    expect(text.text).not.toContain(SECRET);
  });

  it('shows another reference as a change', async () => {
    const w = new World();
    await w.deploy(template(SECRET));
    const { changed, text } = await w.diff(template(SHORT));
    expect(changed).toEqual(['R/F']);
    expect(text).toContain('whose value changed since the last deploy');
  });
});

describe.each([true, false])('a failed deploy (reported %s)', (reported) => {
  const template = (value: string, other: string): Bag => ({
    Parameters: { P: { Type: 'String', NoEcho: true, Default: value } },
    Resources: {
      F: { Type: FUNCTION, Properties: { Environment: { Variables: { X: { Ref: 'P' } } } } },
      G: { Type: FUNCTION, Properties: { Role: other }, DependsOn: ['F'] },
    },
  });
  const variable = (w: World): unknown =>
    ((w.live.get('F')?.['Environment'] as Bag | undefined)?.['Variables'] as Bag | undefined)?.['X'];

  it.each([
    ['a reference', SECURE, 'plain-secure-value'],
    ['a literal', 'literal-secret-value', 'literal-secret-value'],
  ])('that changed the reference to %s leaves no wrong value unnoticed', async (_label, other, value) => {
    const w = new World(reported ? [] : ['Environment']);
    expect(await w.deploy(template(SECRET, 'a'))).toBeUndefined();
    w.failing.add('G');
    expect(await w.deploy(template(other, 'b'))).toBeDefined();
    w.expectHidden('plain-secret-value', value);
    expect(await w.deploy(template(SECRET, 'a'))).toBeUndefined();
    expect(variable(w)).toBe('plain-secret-value');
    expect(await w.deploy(template(SECRET, 'a'))).toBeUndefined();
    expect(w.sent).toEqual([]);
  });

  it.each([true, false])('is finished by the next one (no rollback %s)', async (noRollback) => {
    const w = new World(reported ? [] : ['Environment']);
    await w.deploy(template(SECRET, 'a'));
    w.failing.add('G');
    expect(await w.deploy(template(SECURE, 'b'), { noRollback })).toBeDefined();
    expect(await w.deploy(template(SECURE, 'b'))).toBeUndefined();
    expect(variable(w)).toBe('plain-secure-value');
    expect(await w.deploy(template(SECURE, 'b'))).toBeUndefined();
    expect(w.sent).toEqual([]);
  });
});

describe('a custom resource in a child', () => {
  const template = (w: World, token: string, noEcho: boolean): Bag => ({
    Parameters: { P: { Type: 'String', NoEcho: true, Default: token } },
    Resources: {
      C: w.nested(
        {
          Parameters: { Q: { Type: 'String', ...(noEcho && { NoEcho: true }) } },
          Resources: {
            F: {
              Type: 'Custom::Thing',
              Properties: {
                ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f',
                Secret: { Ref: 'Q' },
              },
            },
          },
        },
        { Q: { Ref: 'P' } }
      ),
    },
  });
  const cell = [true, false].flatMap((noEcho) => [SECRET, SECURE].map((token) => ({ noEcho, token })));

  it.each(cell)('is given no secret its parent read ($token, NoEcho $noEcho)', async ({ noEcho, token }) => {
    const w = new World();
    expect(await w.deploy(template(w, token, noEcho))).toBeDefined();
    expect(w.sent).toEqual([]);
    w.expectHidden('plain-secret-value', 'plain-secure-value');
  });

  it.each([true, false])('is given the value of a plain parameter (NoEcho %s)', async (noEcho) => {
    const w = new World();
    expect(await w.deploy(template(w, PUBLIC, noEcho))).toBeUndefined();
    expect(w.live.get('F')?.['Secret']).toBe('public-text');
    expect(await w.deploy(template(w, PUBLIC, noEcho))).toBeUndefined();
    expect(w.sent).toEqual([]);
  });
});

describe('cdkd diff hides the text of a NoEcho parameter', () => {
  const NODES: Record<string, unknown> = {
    Ref: { Ref: 'P' },
    Sub: { 'Fn::Sub': 'a-${P}' },
    Join: { 'Fn::Join': ['-', ['a', { Ref: 'P' }]] },
    'Select of a Split': { 'Fn::Select': [0, { 'Fn::Split': ['|', { Ref: 'P' }] }] },
  };
  const template = (token: string, resources: Bag, Outputs?: Bag): Bag => ({
    Parameters: { P: { Type: 'String', NoEcho: true, Default: token } },
    Resources: {
      F: { Type: FUNCTION, Properties: { Description: 'd', ...resources } },
    },
    ...(Outputs && { Outputs }),
  });
  const cell = Object.keys(NODES).flatMap((shape) =>
    [SECRET, SHORT, SECURE, PUBLIC].map((token) => ({ shape, token }))
  );

  it.each(cell)('$shape of $token: added, in an output, and moved', async ({ shape, token }) => {
    const node = NODES[shape];
    const w = new World();
    await w.deploy(template(token, {}));
    const withValue = template(
      token,
      { Environment: { Variables: { X: node } } },
      { O: { Value: node, Export: { Name: 'exported' } } }
    );
    const added = await w.diff(withValue);
    expect(added.changed).toEqual(['R/F']);
    expect(added.text + added.json).not.toContain('{{resolve:');
    await w.deploy(withValue);
    const unchanged = await w.diff(withValue);
    expect(unchanged.changed).toEqual([]);
    expect(unchanged.json).not.toMatch(/"outputChanges":\[\{/);
    const moved = await w.diff(template(token, { Environment: { Variables: { Y: node } } }));
    expect(moved.text + moved.json).not.toContain('{{resolve:');
  });

  it('in a new nested stack', async () => {
    const w = new World();
    await w.deploy(template(SECRET, {}));
    const next = template(SECRET, {});
    (next['Resources'] as Bag)['C'] = w.nested(
      { Parameters: { Q: { Type: 'String' } }, ...reader('Q') },
      { Q: { Ref: 'P' } }
    );
    const { text, json } = await w.diff(next);
    expect(text + json).not.toContain('{{resolve:');
  });
});

describe('a condition of a nested stack', () => {
  const template = (w: World, token: string, noEcho: boolean): Bag => ({
    Parameters: { P: { Type: 'String', NoEcho: true, Default: token } },
    Resources: {
      C: w.nested(
        {
          Parameters: { Q: { Type: 'String', ...(noEcho && { NoEcho: true }) } },
          Conditions: {
            IsText: { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'Q' }, 'plain-secret-value'] }] },
          },
          Resources: {
            Always: { Type: FUNCTION, Properties: { Description: { Ref: 'Q' } } },
            Gated: { Type: FUNCTION, Condition: 'IsText', Properties: { Description: 'd' } },
          },
        },
        { Q: { Ref: 'P' } }
      ),
    },
  });

  it.each([true, false])('is named with what it gates until a deploy compared the value (NoEcho %s)', async (noEcho) => {
    const w = new World();
    const t = template(w, SECRET, noEcho);
    await w.deploy(t);
    // As an earlier cdkd left it: it compared the text, and created the resource.
    const child = w.states.get('R~C')!;
    child.resources['Gated'] = {
      physicalId: 'Gated-1',
      resourceType: FUNCTION,
      properties: { Description: 'd' },
      attributes: {},
    } as never;
    const before = await w.diff(t);
    expect(before.text).toMatch(/Gated depend on a condition over a parameter that receives a secret or a hidden/);
    w.sentTheText('R', 'C', 'Parameters', 'P', SECRET);
    expect(await w.deploy(t)).toBeUndefined();
    expect(w.states.get('R~C')!.resources['Gated']).toBeUndefined();
  });
});

describe.each([true, false])('a child given one value twice (reported %s)', (reported) => {
  const both = (w: World, hidden: string, open: string, noEcho: boolean): Bag => ({
    Parameters: {
      P: { Type: 'String', NoEcho: true, Default: hidden },
      O: { Type: 'String', Default: open },
    },
    Resources: {
      Src: { Type: FUNCTION, Properties: { Description: 'd' } },
      C: w.nested(
        {
          Parameters: {
            Q: { Type: 'String', ...(noEcho && { NoEcho: true }) },
            N: { Type: 'String' },
            Src: { Type: 'String' },
          },
          Resources: {
            F: {
              Type: FUNCTION,
              Properties: { Role: { Ref: 'Src' }, Environment: { Variables: { X: { Ref: 'Q' } } } },
            },
            G: {
              Type: FUNCTION,
              Properties: { Role: { Ref: 'Src' }, Environment: { Variables: { X: { Ref: 'N' } } } },
            },
          },
        },
        { Q: { Ref: 'P' }, N: { Ref: 'O' }, Src: { Ref: 'Src' } }
      ),
    },
  });

  it.each([
    ['one secret, hidden and not', SECRET, SECRET, true, 0, []],
    ['one secret, hidden and not, a child parameter without NoEcho', SECRET, SECRET, false, 0, []],
    // The ordinary parameter of a child, whose public value the diff does not read.
    ['one plain parameter', PUBLIC, PUBLIC, false, 0, ['R/C', 'R~C/G']],
    // The record names the reference whose value it equals, so its MACs do not settle it.
    [
      'a literal that equals the secret',
      'plain-secret-value',
      SECRET,
      false,
      reported ? 0 : 1,
      ['R/C', 'R~C/F'],
    ],
    ['two secrets', SECURE, SECRET, false, 0, []],
  ])('is sent each once: %s', async (_label, hidden, open, noEcho, again, shown) => {
    const w = new World(reported ? [] : ['Environment']);
    const template = both(w, hidden, open, noEcho);
    expect(await w.deploy(template)).toBeUndefined();
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent).toHaveLength(again);
    expect((await w.diff(template)).changed).toEqual(shown);
  });
});

describe.each([true, false])('two NoEcho parameters in one property (reported %s)', (reported) => {
  const template = (nested: boolean, w: World, node: Bag, q: string): Bag => {
    const F = { Type: FUNCTION, Properties: { Environment: { Variables: node } } };
    const Parameters = {
      P: { Type: 'String', NoEcho: true, Default: SECRET },
      Q: { Type: 'String', NoEcho: true, Default: q },
    };
    return nested
      ? {
          Parameters,
          Resources: {
            C: w.nested(
              { Parameters: { P: Parameters.P, Q: Parameters.Q }, Resources: { F } },
              { P: { Ref: 'P' }, Q: { Ref: 'Q' } }
            ),
          },
        }
      : { Parameters, Resources: { F } };
  };
  const nodes: Array<[string, Bag, Bag]> = [
    [
      'joined beside it',
      { A: { 'Fn::Join': ['', ['a-', { Ref: 'P' }]] }, B: { Ref: 'Q' } },
      { A: 'a-plain-secret-value', B: 'second-value' },
    ],
    [
      'joined to it',
      { A: { 'Fn::Join': ['-', [{ Ref: 'P' }, { Ref: 'Q' }]] } },
      { A: 'plain-secret-value-second-value' },
    ],
    [
      'read beside it',
      { A: { Ref: 'P' }, B: { Ref: 'Q' } },
      { A: 'plain-secret-value', B: 'second-value' },
    ],
  ];

  it.each(nodes.flatMap(([label, node, value]) => [false, true].map((nested) => [label, nested, node, value] as const)))(
    'the other one, %s, is sent when it changes in the upgrade (nested %s)',
    async (_label, nested, node, value) => {
      const w = new World(reported ? [] : ['Environment']);
      expect(await w.deploy(template(nested, w, node, 'first-value'))).toBeUndefined();
      // Only the MAC of P tells that its text was sent; the one of Q is of the value AWS holds.
      const stack = nested ? 'R~C' : 'R';
      const record = w.states.get(stack)!.resources['F'] as unknown as {
        noEchoValueMacs: { Environment: Bag };
      };
      const q = record.noEchoValueMacs.Environment['Q'];
      w.sentTheText(stack, 'F', 'Environment', 'P', SECRET);
      record.noEchoValueMacs.Environment['Q'] = q;

      const changed = template(nested, w, node, 'second-value');
      // The diff of a child names only what holds a text; the row above it names the change.
      expect((await w.diff(changed)).changed).toContain(nested ? 'R/C' : 'R/F');
      expect(await w.deploy(changed)).toBeUndefined();
      expect(w.live.get('F')).toEqual({ Environment: { Variables: value } });
      expect(await w.deploy(changed)).toBeUndefined();
      expect(w.sent).toEqual([]);
      expect((await w.diff(changed)).changed).toEqual([]);
    }
  );
});

describe.each([1, 2])("a child's own default without a usable KMS key (depth %s)", (depth) => {
  const own = (w: World): Bag => {
    let child: Bag = {
      Parameters: {
        Given: { Type: 'String' },
        Q: { Type: 'String', NoEcho: true, Default: SECRET },
        Open: { Type: 'String', Default: SECRET },
      },
      Resources: {
        F: {
          Type: FUNCTION,
          Properties: { Role: { Ref: 'Given' }, Environment: { Variables: { X: { Ref: 'Q' } } } },
        },
        // Reads its own text beside what only the parent knows.
        G: {
          Type: FUNCTION,
          Properties: { Environment: { Variables: { X: { Ref: 'Open' }, Y: { Ref: 'Given' } } } },
        },
      },
    };
    for (let i = 1; i < depth; i++) {
      child = {
        Parameters: { Given: { Type: 'String' } },
        Resources: { C: w.nested(child, { Given: { Ref: 'Given' } }) },
      };
    }
    return { Resources: { C: w.nested(child, { Given: 'r' }) } };
  };

  it.each([true, false])('is corrected as it is at the top level (reported %s)', async (reported) => {
    const w = new World(reported ? [] : ['Environment']);
    const template = own(w);
    expect(await w.deploy(template)).toBeUndefined();
    w.sentTheText(depth === 1 ? 'R~C' : 'R~C~C', 'F', 'Environment', 'Q', SECRET, {
      Role: 'r',
      Environment: { Variables: { X: SECRET } },
    });
    kms.usable = false;
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.live.get('F')).toEqual({
      Role: 'r',
      Environment: { Variables: { X: 'plain-secret-value' } },
    });
    expect(logged.all.filter((l) => l.includes('not found (not a resource'))).toEqual([]);
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent).toHaveLength(reported ? 0 : 1);
    expect(logged.warn.filter((l) => l.includes('kms:GenerateMac'))).toHaveLength(reported ? 0 : 1);
  });
});

describe.each([true, false])('a reference that cannot be read, in a nested stack (NoEcho %s)', (noEcho) => {
  const P = { Type: 'String', ...(noEcho && { NoEcho: true }), Default: SECRET };
  const readBy = (node: unknown) => ({
    F: { Type: FUNCTION, Properties: { Description: node } },
  });
  const forms: Array<[string, unknown]> = [
    ['Ref', { Ref: 'P' }],
    ['Sub', { 'Fn::Sub': 'x-${P}' }],
    ['Sub map', { 'Fn::Sub': ['x-${A}', { A: { Ref: 'P' } }] }],
    ['Join', { 'Fn::Join': ['-', ['x', { Ref: 'P' }]] }],
  ];

  it.each(forms)("stops the child that reads its own default with %s", async (_label, node) => {
    const w = new World();
    aws.missing = true;
    const template = {
      Resources: { C: w.nested({ Parameters: { P }, Resources: readBy(node) }) },
    };
    expect(await w.deploy(template)).toBeDefined();
    expect(w.live.has('F')).toBe(false);
    expect(JSON.stringify(w.written)).not.toContain('${P}');
  });

  it.each(forms)('stops the parent that passes it on with %s', async (_label, node) => {
    const w = new World();
    aws.missing = true;
    const child = { Parameters: { Q: { Type: 'String' } }, Resources: readBy({ Ref: 'Q' }) };
    const template = { Parameters: { P }, Resources: { C: w.nested(child, { Q: node }) } };
    expect(await w.deploy(template)).toBeDefined();
    expect(w.live.has('F')).toBe(false);
    expect(JSON.stringify(w.written)).not.toContain('${P}');
  });
});

describe('a rotation alone, beside a NoEcho value', () => {
  const OTHER = '{{resolve:secretsmanager:app:SecretString:short::}}';
  const env = (name: string) => ({
    Type: FUNCTION,
    Properties: { Role: { Ref: 'Src' }, Environment: { Variables: { X: { Ref: name } } } },
  });
  const child = {
    Parameters: { Q: { Type: 'String' }, N: { Type: 'String' }, Src: { Type: 'String' } },
    Resources: { F: env('N'), H: env('Q') },
  };
  const OTHERS: Record<string, (text: string) => unknown> = {
    inline: (text) => text,
    parameter: () => ({ Ref: 'O' }),
    mapping: () => ({ 'Fn::FindInMap': ['M', 'a', 'b'] }),
    condition: () => ({ 'Fn::If': ['Yes', { Ref: 'O' }, 'no'] }),
  };
  const SOURCES: Record<string, unknown> = {
    id: { Ref: 'Role' },
    attribute: { 'Fn::GetAtt': ['Role', 'Arn'] },
    literal: 'x',
  };
  const templateOf = (w: World, other: string, source: string, text = SECRET): Bag => ({
    Parameters: {
      P: { Type: 'String', NoEcho: true, Default: 'hidden-literal-x' },
      O: { Type: 'String', Default: text },
    },
    Mappings: { M: { a: { b: text } } },
    Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
    Resources: {
      Role: { Type: 'AWS::IAM::Role', Properties: { RoleName: 'r1' } },
      C: w.nested(child, { Q: { Ref: 'P' }, N: OTHERS[other]!(text), Src: SOURCES[source] }),
      Own: {
        Type: FUNCTION,
        Properties: {
          Role: SOURCES[source],
          Environment: { Variables: { A: { Ref: 'P' }, B: OTHERS[other]!(text) } },
        },
      },
    },
  });
  const sentIds = (w: World): string[] => w.sent.map((call) => call.id).sort();
  const rotate = (): void => {
    aws.secret = { ...aws.secret, long: 'rotated-secret-value' };
  };
  const rows = Object.keys(OTHERS).flatMap((other) =>
    Object.keys(SOURCES).flatMap((source) =>
      [true, false].map((reported) => [other, source, reported] as const)
    )
  );

  it.each(rows)('%s, source %s, reported %s: nothing is sent', async (other, source, reported) => {
    const w = new World(reported ? [] : ['Environment']);
    const template = templateOf(w, other, source);
    expect(await w.deploy(template)).toBeUndefined();
    await w.deploy(template);
    expect(sentIds(w)).toEqual([]);
    // Behind a parameter or a mapping only the nested stack can tell a rotation, so it runs, as before.
    const runs = /Updating nested stack/.test(logged.all.join('\n'));
    expect(runs).toBe(other !== 'inline');
    rotate();
    expect(await w.deploy(template)).toBeUndefined();
    expect(sentIds(w)).toEqual([]);
  });

  it.each(rows)(
    '%s, source %s, reported %s: another text is sent',
    async (other, source, reported) => {
      const w = new World(reported ? [] : ['Environment']);
      await w.deploy(templateOf(w, other, source));
      expect(await w.deploy(templateOf(w, other, source, OTHER))).toBeUndefined();
      expect(sentIds(w)).toEqual(['F', 'Own']);
      expect(JSON.stringify(w.sent)).not.toContain('plain-secret-value');
    }
  );

  it.each(['Fn::Sub', 'Fn::Join'])('another text joined to it by %s is sent', async (join) => {
    const node =
      join === 'Fn::Sub' ? { [join]: '${P}-${O}' } : { [join]: ['-', [{ Ref: 'P' }, { Ref: 'O' }]] };
    const w = new World(['Environment']);
    const of = (text: string): Bag => ({
      Parameters: {
        P: { Type: 'String', NoEcho: true, Default: 'hidden-literal-x' },
        O: { Type: 'String', Default: text },
      },
      Resources: {
        Own: { Type: FUNCTION, Properties: { Environment: { Variables: { A: node } } } },
      },
    });
    await w.deploy(of(SECRET));
    expect(await w.deploy(of(OTHER))).toBeUndefined();
    expect(sentIds(w)).toEqual(['Own']);
  });

  it.each(rows)(
    'without the key, %s, source %s, reported %s: only an inline reference reaches its reader',
    async (other, source, reported) => {
      kms.usable = false;
      const w = new World(reported ? [] : ['Environment']);
      const template = templateOf(w, other, source);
      await w.deploy(template);
      await w.deploy(template);
      rotate();
      expect(await w.deploy(template)).toBeUndefined();
      const expected = [...(other === 'inline' ? ['F'] : []), ...(reported ? [] : ['H', 'Own'])];
      expect(sentIds(w)).toEqual(expected);
    }
  );
});
